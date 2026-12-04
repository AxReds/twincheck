"""Planning and execution of file moves: organisation by date, duplicates to the
"_Duplicates_" folder, and undo.  Every write is preceded by a plan (dry-run)
stored in ``plan_items`` and confirmed by the user; execution re-validates each
item and never overwrites anything."""
from __future__ import annotations

import json
import os
import hashlib
import math

from ..db.manager import log
from ..db.schema import utcnow
from ..fsutil import DUPLICATES_FOLDER, PathError, path_hash, sha256_file, move_disk_info, mounts
from ..jobs import JobContext, register
from ..mover import MoveError, move_file
from . import access, review_state
from .companions import group_directory, renamed_companion, stem
from .dedupe import duplicates_folder_target, group_members
from .scan import iter_dirs


def preview_disks(core, items: list[dict]) -> dict | None:
    moving = [item for item in items if item["dst"] and item["kind"] in ("organize", "dup_move", "undo_move")]
    if not moving:
        return None
    table = mounts()
    sizes = {row["id"]: row["size"] for row in core.db.query(
        "SELECT f.id,f.size FROM files f JOIN plan_items p ON p.file_id=f.id WHERE p.plan_job_id=?",
        (moving[0]["plan_job_id"],))}
    result = {"network": False, "different_disk": False, "files": len(moving), "bytes": 0}
    seconds = 0
    for item in moving:
        info = move_disk_info(item["src"], item["dst"], table)
        size = sizes.get(item["file_id"], 0)
        result["bytes"] += size
        result["network"] |= info["network"]
        result["different_disk"] |= info["different_disk"]
        seconds += (0.1 + 2 * size / ((20 if info["network"] else 100) * 1024 ** 2)) if info["different_disk"] else (
            0.05 if info["network"] else 0.003)
    return {**result, "estimate_seconds": max(1, math.ceil(seconds))}


def indexed_snapshot(app, db, owner: str, params: dict) -> dict:
    """Cheap stored-input fingerprint, also used by the dashboard."""
    def digest(value):
        return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()

    user = app.user(owner)
    root, dest = params["root"], params["dest"]
    source_id = params["source_id"]
    analysis = db.query_one("SELECT id FROM jobs WHERE owner_id=? AND kind='analyze_library' "
                            "AND status='completed' ORDER BY id DESC LIMIT 1", (owner,))
    files = db.query("SELECT id,cur_path,size,mtime_ns,sha256,present,chosen_date,status,phase_meta,phase_org "
                     "FROM files WHERE owner_id=? AND source_id=? ORDER BY id", (owner, source_id))
    reviews = db.query("SELECT r.id,r.status,r.decision,r.skipped_at,r.recheck_reason,r.applied "
                       "FROM review_items r JOIN files f ON f.id=r.file_id "
                       "WHERE f.owner_id=? AND f.source_id=? ORDER BY r.id", (owner, source_id))
    patterns = app.settings_section("scan").get("exclude", [])
    return {"scope": digest([root, dest, (user or {}).get("sources"), app.settings_section("organize"),
                             app.library_timezone, patterns]),
            "analysis": digest(analysis), "decisions": digest(reviews), "indexed_files": digest(files)}


def organize_snapshot(app, db, owner: str, params: dict) -> dict:
    """Fingerprint planning inputs, including disk identity before any move."""
    snapshot = indexed_snapshot(app, db, owner, params)
    files = db.query("SELECT id,cur_path,size,mtime_ns,sha256,present,chosen_date,status,phase_meta,phase_org "
                     "FROM files WHERE owner_id=? AND source_id=? ORDER BY id", (owner, params["source_id"]))
    disk = []
    patterns = app.settings_section("scan").get("exclude", [])
    root, dest = params["root"], params["dest"]
    for boundary in sorted({root, dest}):
        for _, directory, entries in iter_dirs(boundary, patterns):
            disk.append((directory, "directory"))
            for entry in entries:
                try:
                    st = entry.stat(follow_symlinks=False)
                    disk.append((entry.path, st.st_size, st.st_mtime_ns, st.st_ino, st.st_dev))
                except OSError as exc:
                    disk.append((entry.path, "unreadable", exc.errno))
    return {**snapshot, "files": hashlib.sha256(json.dumps([files, disk], sort_keys=True, default=str).encode()).hexdigest()}


def _candidate_names(name: str, n: int) -> str:
    if n == 0:
        return name
    if "." in name:
        s, e = name.rsplit(".", 1)
        return f"{s}_{n}.{e}"
    return f"{name}_{n}"


def unique_names(dst_dir: str, name: str, companions: list[str], reserved: set[str], *, duplicates: bool = False) -> tuple[str, dict[str, str]]:
    """Smallest numeric suffix so that the primary AND all companions are free."""
    n = 0
    while True:
        if duplicates and n:
            base, extension = os.path.splitext(name)
            new = f"{base} ({n + 1}){extension}"
        else:
            new = _candidate_names(name, n)
        mapping = {c: renamed_companion(c, name, new) for c in companions}
        paths = [os.path.join(dst_dir, new)] + [os.path.join(dst_dir, m) for m in mapping.values()]
        if all(not os.path.lexists(p) and p not in reserved for p in paths):
            reserved.update(paths)
            return new, mapping
        n += 1


def _insert_plan(db, plan_id, owner, kind, seq, file_id, src, dst, payload, status="planned", note=None):
    db.execute("INSERT INTO plan_items (plan_job_id, owner_id, kind, seq, file_id, src, dst, payload, status, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
               (plan_id, owner, kind, seq, file_id, src, dst, json.dumps(payload, ensure_ascii=False), status, note))


def _owner_area(ctx: JobContext) -> dict:
    p = ctx.params
    return {"id": p["source_id"], "path": p["root"], "dest": p["dest"]}


@register("organize_plan", auto_resume=True)
def organize_plan(ctx: JobContext) -> dict:
    db = ctx.db
    area = _owner_area(ctx)
    ctx.params["preview_snapshot"] = organize_snapshot(ctx.app, db, ctx.owner_id, ctx.params)
    db.execute("UPDATE jobs SET params=? WHERE id=?", (json.dumps(ctx.params), ctx.id))
    org = ctx.app.settings_section("organize")
    no_date = org.get("no_date_folder", "No_date")
    dup_folder = org.get("duplicates_folder", "Duplicates")
    db.execute("DELETE FROM plan_items WHERE plan_job_id=?", (ctx.id,))
    reserved: set[str] = set()
    cache: dict[str, tuple] = {}
    stats = {"planned": 0, "already": 0, "not_analysed": 0, "no_date": 0, "skipped_duplicates": 0, "needs_recheck": 0, "review_skipped": 0}
    seq = 0
    last = 0
    dup_root = os.path.join(area["dest"], dup_folder)
    library_where, library_args = access.library_filter(ctx.app, ctx.owner_id)
    while True:
        ctx.check()
        rows = db.query("SELECT * FROM files WHERE owner_id=? AND source_id=? AND present=1 AND media_kind IN ('image','video') "
                        f"AND {library_where} AND id>? ORDER BY id LIMIT 500", (ctx.owner_id, area["id"], *library_args, last))
        if not rows:
            break
        for f in rows:
            last = f["id"]
            user = ctx.app.user(ctx.owner_id)
            if not access.file_in_scope(ctx.app.settings.data_dir.as_posix(), user, f):
                continue
            block = review_state.organize_block(db, f["id"])
            if block:
                seq += 1
                _insert_plan(db, ctx.id, ctx.owner_id, "organize", seq, f["id"], f["cur_path"], None, {},
                             status="skipped", note=block)
                stats[block] += 1
                continue
            if f["status"] in ("dup_moved", "duplicate") or f["cur_path"].startswith(dup_root + "/"):
                stats["skipped_duplicates"] += 1
                continue
            if f["phase_meta"] not in ("analysed", "done"):
                stats["not_analysed"] += 1
                continue
            d = os.path.dirname(f["cur_path"])
            if d not in cache:
                if len(cache) > 2000:
                    cache.clear()
                try:
                    cache[d] = group_directory(os.listdir(d))
                except OSError:
                    cache[d] = ({}, set())
            groups, taken = cache[d]
            if f["name"] in taken:
                continue                                  # moves with its primary
            date = f["chosen_date"]
            if date:
                target = os.path.join(area["dest"], date[0:4], date[5:7], date[8:10])
            else:
                target = os.path.join(area["dest"], no_date)
                stats["no_date"] += 1
            if d == target:
                stats["already"] += 1
                continue
            comps = groups.get(f["name"], [])
            new, mapping = unique_names(target, f["name"], comps, reserved)
            comp_rows = []
            for c in comps:
                cp = os.path.join(d, c)
                cf = db.query_one("SELECT id FROM files WHERE owner_id=? AND cur_path_hash=?", (ctx.owner_id, path_hash(cp)))
                comp_rows.append({"file_id": cf["id"] if cf else None, "src": cp, "dst": os.path.join(target, mapping[c])})
            seq += 1
            _insert_plan(db, ctx.id, ctx.owner_id, "organize", seq, f["id"], f["cur_path"], os.path.join(target, new),
                         {"companions": comp_rows, "date": date, "renamed": new != f["name"]})
            stats["planned"] += 1
        ctx.progress(done=stats["planned"], total=0, phase="plan")
    return stats


@register("dedupe_plan", auto_resume=True)
def dedupe_plan(ctx: JobContext) -> dict:
    """Plan moving non-keepers inside their source, independently of Destination."""
    db = ctx.db
    scope = ctx.params.get("scope", f"user:{ctx.owner_id}")
    folder = DUPLICATES_FOLDER
    db.execute("DELETE FROM plan_items WHERE plan_job_id=?", (ctx.id,))
    reserved: set[str] = set()
    seq, recoverable = 0, 0
    users = ctx.app.vault.snapshot()["users"]
    actor = users.get(ctx.owner_id)
    library_where, library_args = access.library_filter(ctx.app, ctx.owner_id if scope.startswith("user:") else None)
    library_ids = {row["id"] for row in db.query(f"SELECT id FROM files WHERE {library_where}", library_args)}
    for g in db.query("SELECT * FROM dup_groups WHERE " + ("scope<>'global'" if scope == "all" else "scope=?") +
                      " AND status='pending' ORDER BY id", () if scope == "all" else (scope,)):
        ctx.check()
        members = [m for m in group_members(db, g, actor, ctx.app.settings.data_dir.as_posix()) if m["id"] in library_ids and m["status"] != "dup_moved"]
        if len(members) < 2 or not any(m["id"] == g["keeper_file_id"] for m in members):
            continue
        for m in members:
            if m["id"] == g["keeper_file_id"] or m["status"] == "dup_moved":
                continue
            owner = users.get(m["owner_id"])
            area = None
            if owner:
                for a in access.areas(ctx.app.settings.data_dir.as_posix(), owner):
                    if m["cur_path"].startswith(a["path"].rstrip("/") + "/") or m["cur_path"].startswith(a["dest"].rstrip("/") + "/"):
                        area = a
                        break
            if area is None:
                continue
            if f"/{folder}/" in m["cur_path"]:
                continue
            target = duplicates_folder_target(area, m["cur_path"], folder)
            d = os.path.dirname(m["cur_path"])
            try:
                groups, _ = group_directory(os.listdir(d))
            except OSError:
                groups = {}
            name = os.path.basename(m["cur_path"])
            comps = groups.get(name, [])
            new, mapping = unique_names(os.path.dirname(target), name, comps, reserved, duplicates=True)
            comp_rows = [{"file_id": None, "src": os.path.join(d, c), "dst": os.path.join(os.path.dirname(target), mapping[c])} for c in comps]
            for cr in comp_rows:
                cf = db.query_one("SELECT id FROM files WHERE owner_id=? AND cur_path_hash=?", (m["owner_id"], path_hash(cr["src"])))
                cr["file_id"] = cf["id"] if cf else None
            seq += 1
            recoverable += g["size"]
            _insert_plan(db, ctx.id, m["owner_id"], "dup_move", seq, m["id"], m["cur_path"], os.path.join(os.path.dirname(target), new),
                         {"group_id": g["id"], "keeper_id": g["keeper_file_id"], "companions": comp_rows})
        ctx.progress(done=seq, total=0, phase="plan")
    return {"planned": seq, "recoverable_bytes": recoverable}


def _validate(ctx: JobContext, owner_id: str, entries: list[dict]) -> str | None:
    db = ctx.db
    user = ctx.app.user(owner_id)
    outside = ctx.params.get("outside_sources") and access.is_builtin(ctx.app.user(ctx.owner_id))
    for e in entries:
        if not os.path.lexists(e["src"]):
            return "source_missing"
        if os.path.islink(e["src"]) or not os.path.isfile(e["src"]):
            return "source_not_regular"
        if outside:
            try:
                from ..fsutil import confine
                confine(ctx.app.settings.data_dir, e["src"])
                confine(ctx.app.settings.data_dir, e["dst"], must_exist=False)
            except PathError:
                return "outside_source"
        elif not user or not all(access.can_change_file(
                ctx.app.settings.data_dir.as_posix(), user, {"owner_id": owner_id, "cur_path": e[key]})
                for key in ("src", "dst")):
            return "outside_source"
        if os.path.lexists(e["dst"]):
            return "destination_exists"
        if e.get("file_id"):
            f = db.query_one("SELECT size, sha256, owner_id, cur_path FROM files WHERE id=?", (e["file_id"],))
            if not f or f["owner_id"] != owner_id or not outside and not access.can_change_file(ctx.app.settings.data_dir.as_posix(), user, f):
                return "outside_source"
            if f["cur_path"] != e["src"] or os.path.getsize(e["src"]) != f["size"] or sha256_file(e["src"]) != f["sha256"]:
                return "file_changed"
    return None


def run_move_plan(ctx: JobContext) -> dict:
    db = ctx.db
    plan_id = ctx.params["plan_job_id"]
    owner_filter = None if ctx.params.get("all_owners") or ctx.params.get("outside_sources") else ctx.owner_id
    q = "SELECT * FROM plan_items WHERE plan_job_id=? AND status='planned'" + (" AND owner_id=?" if owner_filter else "") + " ORDER BY seq"
    args = (plan_id, owner_filter) if owner_filter else (plan_id,)
    total = int(db.scalar("SELECT COUNT(*) AS n FROM plan_items WHERE plan_job_id=?", (plan_id,)) or 0)
    done = total - len(db.query(q, args))
    counts = {"moved": 0, "skipped": 0, "cross_volume": 0}
    for item in db.query(q, args):
        ctx.check()
        payload = json.loads(item["payload"] or "{}")
        entries = [{"file_id": item["file_id"], "src": item["src"], "dst": item["dst"]}] + payload.get("companions", [])
        undo_problem = None
        if item["kind"] == "undo_move":
            from .undo import later_dependency
            manifest = db.query_one("SELECT * FROM manifest WHERE id=?", (payload["manifest_id"],))
            if not manifest or manifest["undone_at"] or later_dependency(db, manifest):
                undo_problem = "undo_dependency"
            elif manifest["new_path"] != item["src"] or manifest["orig_path"] != item["dst"]:
                undo_problem = "file_changed"
            elif payload.get("expected_sha") and os.path.isfile(item["src"]) and sha256_file(item["src"]) != payload["expected_sha"]:
                undo_problem = "file_changed"
            if ctx.params.get("outside_sources") and not undo_problem:
                where, args = access.library_filter(ctx.app, path_column="new_path", include_destinations=True)
                if db.scalar(f"SELECT id FROM manifest WHERE id=? AND {where}", (manifest["id"], *args)):
                    undo_problem = "outside_source"
        block = next((reason for entry in entries if entry.get("file_id")
                      if (reason := review_state.organize_block(db, entry["file_id"]))), None) if item["kind"] == "organize" else None
        if item["kind"] == "organize" and not block:
            file = db.query_one("SELECT chosen_date FROM files WHERE id=?", (item["file_id"],))
            if not file or file["chosen_date"] != payload.get("date"):
                block = "file_changed"
        problem = undo_problem or block or _validate(ctx, item["owner_id"], entries)
        if problem:
            with db.transaction():
                db.execute("UPDATE plan_items SET status='skipped', note=? WHERE id=?", (problem, item["id"]))
                log(db, "MOVE_SKIPPED", level="WARNING", job_id=ctx.id, owner_id=item["owner_id"], src=item["src"], reason=problem)
                if not block:
                    db.execute("INSERT INTO review_items (owner_id, file_id, kind, details, proposals, status, created_at, job_id, applied) "
                               "VALUES (?,?,?,?,?,?,?,?,?)", (item["owner_id"], item["file_id"], "move_conflict",
                                                              json.dumps({"src": item["src"], "dst": item["dst"], "reason": problem}), "[]",
                                                              "pending", utcnow(), ctx.id, 0))
            counts["skipped"] += 1
            done += 1
            ctx.progress(done=done, total=total, phase="move")
            continue
        action = {"organize": "move", "dup_move": "dup_move", "undo_move": "restore"}[item["kind"]]
        failed = None
        for idx, e in enumerate(entries):
            f = db.query_one("SELECT * FROM files WHERE id=?", (e["file_id"],)) if e.get("file_id") else None
            with db.transaction():
                mid = db.insert("INSERT INTO manifest (job_id, owner_id, file_id, action, orig_path, new_path, sha256_before, sha256_after, "
                                "meta_before, meta_after, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                                (ctx.id, item["owner_id"], e.get("file_id"), action, e["src"], e["dst"], f["sha256"] if f else None,
                                 f["sha256"] if f else None, f["meta_before"] if f else None, f["meta_after"] if f else None, utcnow()))

            def on_done(e=e, idx=idx, mid=mid):
                if e.get("file_id"):
                    status_sql = {"organize": "status=CASE WHEN status IN ('indexed','unique','normalized','review') THEN 'moved' ELSE status END, phase_org='done'",
                                  "dup_move": "status='dup_moved'",
                                  "undo_move": "status=CASE WHEN status='dup_moved' THEN 'duplicate' ELSE 'unique' END, phase_org='pending'"}[item["kind"]]
                    db.execute(f"UPDATE files SET cur_path=?, cur_path_hash=?, name=?, {status_sql}, file_changed_at=?, updated_at=? WHERE id=?",
                               (e["dst"], path_hash(e["dst"]), os.path.basename(e["dst"]), utcnow(), utcnow(), e["file_id"]))
                if item["kind"] == "undo_move" and idx == 0 and payload.get("manifest_id"):
                    db.execute("UPDATE manifest SET undone_at=?, undo_job_id=? WHERE id=?", (utcnow(), ctx.id, payload["manifest_id"]))
                if item["kind"] == "undo_move" and idx > 0 and e.get("manifest_id"):
                    db.execute("UPDATE manifest SET undone_at=?, undo_job_id=? WHERE id=?", (utcnow(), ctx.id, e["manifest_id"]))
            try:
                res = move_file(db, job_id=ctx.id, owner_id=item["owner_id"], file_id=e.get("file_id"), src=e["src"], dst=e["dst"],
                                sha256=f["sha256"] if f else None, on_done=on_done)
                counts["cross_volume"] += 1 if res["cross_volume"] else 0
            except MoveError as exc:
                db.execute("UPDATE manifest SET undone_at=?, meta_after=? WHERE id=?", (utcnow(), json.dumps({"error": exc.code}), mid))
                failed = exc.code
                break
        with db.transaction():
            db.execute("UPDATE plan_items SET status=?, note=? WHERE id=?", ("done" if not failed else "failed", failed, item["id"]))
            if failed:
                log(db, "MOVE_SKIPPED", level="WARNING", job_id=ctx.id, owner_id=item["owner_id"], src=item["src"], reason=failed)
        counts["moved" if not failed else "skipped"] += 1
        done += 1
        ctx.progress(done=done, total=total, phase="move")
    return counts


@register("organize_apply", writes_files=True)
def organize_apply(ctx: JobContext) -> dict:
    plan = ctx.db.query_one("SELECT params FROM jobs WHERE id=?", (ctx.params["plan_job_id"],))
    params = json.loads(plan["params"])
    started = ctx.db.query_one("SELECT id FROM plan_items WHERE plan_job_id=? AND status='done' LIMIT 1",
                               (ctx.params["plan_job_id"],))
    if params.get("discarded_at") or not started and params.get("preview_snapshot") != organize_snapshot(
            ctx.app, ctx.db, ctx.owner_id, params):
        raise ValueError("preview_stale")
    return run_move_plan(ctx)


@register("dedupe_apply", writes_files=True)
def dedupe_apply(ctx: JobContext) -> dict:
    res = run_move_plan(ctx)
    db = ctx.db
    plan_id = ctx.params["plan_job_id"]
    for r in db.query("SELECT DISTINCT payload FROM plan_items WHERE plan_job_id=? AND status='done'", (plan_id,)):
        gid = json.loads(r["payload"]).get("group_id")
        if gid:
            db.execute("UPDATE dup_groups SET status='applied' WHERE id=?", (gid,))
    return res


def stem_of(name: str) -> str:
    return stem(name)
