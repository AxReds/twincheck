"""Final verification and reconciliation with the disk (both read-only on disk).

Differences are reported and queued for review, never corrected automatically.
"""
from __future__ import annotations

import json
import os
import random

from ..db.schema import utcnow
from ..fsutil import PathError, confine, path_hash, sha256_file
from ..jobs import JobContext, register
from . import access
from .scan import iter_dirs


def _review(db, owner, file_id, kind, details, job_id):
    db.execute("INSERT INTO review_items (owner_id, file_id, kind, details, proposals, status, created_at, job_id, applied) VALUES (?,?,?,?,?,?,?,?,?)",
               (owner, file_id, kind, json.dumps(details, ensure_ascii=False), "[]", "pending", utcnow(), job_id, 0))


@register("verify", auto_resume=True)
def verify(ctx: JobContext) -> dict:
    """Verify current sources and their latest manifest destinations, never orphan index rows."""
    db = ctx.db
    if ctx.checkpoint.get("scope_version") != 1:
        ctx.save_checkpoint(scope_version=1, last_id=0, last_manifest_id=0, stats={})
    last = ctx.checkpoint.get("last_id", 0)
    stats = ctx.checkpoint.get("stats") or {"checked": 0, "mismatches": 0}
    for key in ("ok", "moved", "missing", "changed"):
        stats.setdefault(key, 0)
    user = ctx.app.user(ctx.owner_id)
    all_libraries = ctx.params.get("scope") == "all" and access.is_admin_role(user)
    owner = None if all_libraries else ctx.owner_id
    where, args = access.library_filter(ctx.app, owner)
    origin_where, origin_args = access.library_filter(ctx.app, owner, "m.orig_path", "m.owner_id")
    target_where, target_args = access.library_filter(ctx.app, owner, "m.new_path", "m.owner_id")
    manifest_where = (
        f"({origin_where} OR {target_where}) AND m.undone_at IS NULL "
        "AND m.action IN ('move','dup_move','metadata','restore') "
        "AND NOT EXISTS (SELECT id FROM manifest n WHERE n.id>m.id AND "
        "((m.file_id IS NOT NULL AND n.file_id=m.file_id) OR n.orig_path=m.new_path OR n.new_path=m.new_path)) "
        f"AND NOT EXISTS (SELECT id FROM files WHERE {where} AND (cur_path=m.new_path OR id=m.file_id))")
    manifest_args = (*origin_args, *target_args, *args)
    stats["scope"] = "all" if all_libraries else "user"
    if "owners" not in stats:
        stats["owners"] = {}
        for row in db.query(f"SELECT owner_id,COUNT(*) AS n FROM files WHERE {where} AND id<=? GROUP BY owner_id",
                            (*args, last)):
            stats["owners"][row["owner_id"]] = int(row["n"])
        for row in db.query(f"SELECT m.owner_id,COUNT(*) AS n FROM manifest m WHERE {manifest_where} AND m.id<=? GROUP BY m.owner_id",
                            (*manifest_args, ctx.checkpoint.get("last_manifest_id", 0))):
            stats["owners"][row["owner_id"]] = stats["owners"].get(row["owner_id"], 0) + int(row["n"])
    total = int(db.scalar(f"SELECT COUNT(*) FROM files WHERE {where}", args) or 0)
    total += int(db.scalar(f"SELECT COUNT(*) FROM manifest m WHERE {manifest_where}", manifest_args) or 0)

    def check_file(path, size, expected_hash):
        try:
            target = confine(ctx.app.settings.data_dir, path)
            if size is not None and target.stat().st_size != size:
                return "size_changed"
            if expected_hash and sha256_file(str(target), stop=ctx.check) != expected_hash:
                return "hash_changed"
        except (PathError, FileNotFoundError, NotADirectoryError):
            return "missing"
        except OSError:
            return "unreadable"
        return None

    def record(reason, file_owner, moved=False):
        category = "missing" if reason == "missing" else "changed" if reason else "moved" if moved else "ok"
        stats[category] += 1
        stats["mismatches"] += int(bool(reason))
        stats["checked"] += 1
        stats["owners"][file_owner] = stats["owners"].get(file_owner, 0) + 1
        ctx.progress(done=stats["checked"], total=total, phase="verify")

    while True:
        ctx.check()
        rows = db.query(f"SELECT id,owner_id,cur_path,size,sha256 FROM files WHERE {where} AND id>? ORDER BY id LIMIT 200",
                        (*args, last))
        if not rows:
            break
        for f in rows:
            ctx.check()
            last = f["id"]
            m = db.query_one("SELECT action,new_path,sha256_after FROM manifest WHERE file_id=? AND action IN ('move','dup_move','restore') "
                             "AND (undone_at IS NULL OR action='restore') ORDER BY id DESC LIMIT 1", (f["id"],))
            reason = check_file(f["cur_path"], f["size"], f["sha256"])
            moved = bool(m and m["new_path"] == f["cur_path"])
            if reason == "missing" and m and m["new_path"] != f["cur_path"]:
                reason = check_file(m["new_path"], None, m["sha256_after"] or f["sha256"])
                moved = not reason
            elif not reason and m and m["new_path"] != f["cur_path"]:
                reason = "manifest_mismatch"
            if reason:
                ctx.log("VERIFY_MISMATCH", level="WARNING", path=f["cur_path"], reason=reason)
                _review(db, f["owner_id"], f["id"], "verify_mismatch", {"reason": reason}, ctx.id)
            record(reason, f["owner_id"], moved=moved)
        ctx.save_checkpoint(last_id=last, stats=stats)
    manifest_last = ctx.checkpoint.get("last_manifest_id", 0)
    while True:
        rows = db.query(
            f"SELECT m.* FROM manifest m WHERE {manifest_where} AND m.id>? ORDER BY m.id LIMIT 200",
            (*manifest_args, manifest_last))
        if not rows:
            break
        for manifest in rows:
            ctx.check()
            manifest_last = manifest["id"]
            path = manifest["new_path"]
            reason = check_file(path, None, manifest["sha256_after"] or manifest["sha256_before"])
            if reason:
                ctx.log("VERIFY_MISMATCH", level="WARNING", path=path, reason=reason)
                _review(db, manifest["owner_id"], None, "verify_mismatch", {"path": path, "reason": reason}, ctx.id)
            record(reason, manifest["owner_id"], moved=manifest["action"] != "metadata")
        ctx.save_checkpoint(last_id=last, last_manifest_id=manifest_last, stats=stats)
    if not stats["mismatches"]:
        ctx.log("VERIFY_OK", count=stats["checked"])
    return stats


@register("reconcile", auto_resume=True)
def reconcile(ctx: JobContext) -> dict:
    """After a database switch: compare the stored state with the disk.
    hash_mode: none | sample | full."""
    db = ctx.db
    mode = ctx.params.get("hash_mode", "none")
    data_dir = ctx.app.settings.data_dir.as_posix()
    cp = ctx.checkpoint
    stats = cp.get("stats") or {"missing": 0, "modified": 0, "new": 0, "moved": 0, "checked": 0}
    last = cp.get("last_id", 0)
    phase = cp.get("phase", "index")
    rnd = random.Random(ctx.id)
    total = int(db.scalar("SELECT COUNT(*) AS n FROM files WHERE present=1") or 0)
    if phase == "index":
        while True:
            ctx.check()
            rows = db.query("SELECT id, owner_id, cur_path, size, mtime_ns, sha256 FROM files WHERE present=1 AND id>? ORDER BY id LIMIT 500", (last,))
            if not rows:
                break
            with db.transaction():
                for f in rows:
                    last = f["id"]
                    stats["checked"] += 1
                    try:
                        st = os.lstat(f["cur_path"])
                    except OSError:
                        _review(db, f["owner_id"], f["id"], "reconcile_missing", {"path": f["cur_path"], "size": f["size"], "sha256": f["sha256"]}, ctx.id)
                        stats["missing"] += 1
                        continue
                    changed = st.st_size != f["size"] or st.st_mtime_ns != f["mtime_ns"]
                    if not changed and f["sha256"] and (mode == "full" or (mode == "sample" and rnd.random() < 0.02)):
                        changed = sha256_file(f["cur_path"]) != f["sha256"]
                    if changed:
                        _review(db, f["owner_id"], f["id"], "reconcile_modified", {"path": f["cur_path"]}, ctx.id)
                        stats["modified"] += 1
            ctx.progress(done=stats["checked"], total=total, phase="index")
            ctx.save_checkpoint(phase="index", last_id=last, stats=stats)
        ctx.save_checkpoint(phase="disk", stats=stats, user_index=0)
    # new files on disk (and moved = missing + new with identical content)
    users = [u for u in ctx.app.vault.snapshot()["users"].values() if u.get("sources")]
    users.sort(key=lambda u: u["id"])
    missing = {}
    for r in db.query("SELECT r.id, f.size, f.sha256, f.owner_id FROM review_items r JOIN files f ON f.id=r.file_id "
                      "WHERE r.kind='reconcile_missing' AND r.job_id=?", (ctx.id,)):
        missing.setdefault((r["owner_id"], r["size"]), []).append(r)
    start = ctx.checkpoint.get("user_index", 0)
    for ui, u in enumerate(users):
        if ui < start:
            continue
        for a in access.areas(data_dir, u):
            for root in {a["path"], a["dest"]}:
                if not os.path.isdir(root):
                    continue
                for _rel, _d, files in iter_dirs(root, ctx.app.settings_section("scan").get("exclude", [])):
                    ctx.check()
                    for e in files:
                        p = e.path
                        if db.query_one("SELECT id FROM files WHERE owner_id=? AND cur_path_hash=?", (u["id"], path_hash(p))):
                            continue
                        size = e.stat(follow_symlinks=False).st_size
                        cands = missing.get((u["id"], size))
                        kind, details = "reconcile_new", {"path": p, "size": size}
                        if cands:
                            sha = sha256_file(p)
                            hit = next((c for c in cands if c["sha256"] == sha), None)
                            if hit:
                                kind, details = "reconcile_moved", {"path": p, "review_missing_id": hit["id"]}
                                stats["moved"] += 1
                        if kind == "reconcile_new":
                            stats["new"] += 1
                        _review(db, u["id"], None, kind, details, ctx.id)
                        ctx.log("RECONCILE_DIFF", kind=kind, path=p)
        ctx.save_checkpoint(phase="disk", stats=stats, user_index=ui + 1)
    ctx.log("RECONCILE_DONE", **{k: stats[k] for k in ("missing", "modified", "new", "moved")})
    return stats
