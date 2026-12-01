"""Undo of moves and metadata changes, read from the manifest of the CURRENT
database.  Operations done with another database can only be undone by going
back to it (or after migrating its data)."""
from __future__ import annotations

import json
import os

from ..db.schema import utcnow
from ..exif import ExifError, ExifTool
from ..fsutil import sha256_file
from ..jobs import JobContext, register
from .moves import run_move_plan
from . import access


def later_dependency(db, manifest: dict) -> int | None:
    row = db.query_one(
        "SELECT job_id FROM manifest WHERE id>? AND undone_at IS NULL "
        "AND action IN ('move','dup_move','metadata') AND "
        "((file_id IS NOT NULL AND file_id=?) OR orig_path IN (?,?) OR new_path IN (?,?)) "
        "ORDER BY id DESC LIMIT 1",
        (manifest["id"], manifest["file_id"], manifest["orig_path"], manifest["new_path"],
         manifest["orig_path"], manifest["new_path"]))
    return row["job_id"] if row else None


@register("undo_moves_plan", auto_resume=True)
def undo_moves_plan(ctx: JobContext) -> dict:
    db = ctx.db
    db.execute("DELETE FROM plan_items WHERE plan_job_id=?", (ctx.id,))
    only_job = ctx.params.get("job_id")
    outside = bool(ctx.params.get("outside_sources"))
    if outside and not access.is_builtin(ctx.app.user(ctx.owner_id)):
        raise ValueError("forbidden")
    where, args = access.library_filter(ctx.app, None if outside else ctx.owner_id, "new_path", include_destinations=True)
    sql = (f"SELECT * FROM manifest WHERE {'NOT ' if outside else ''}{where} "
           "AND action IN ('move','dup_move') AND undone_at IS NULL"
           + (" AND job_id=?" if only_job else "") + " ORDER BY id DESC")
    rows = db.query(sql, (*args, only_job) if only_job else args)
    # companions (no file_id or sidecars) of the same job follow their primary entry
    seq, blocked = 0, 0
    reserved: set[str] = set()
    for m in rows:
        ctx.check()
        note = None
        dependency = later_dependency(db, m)
        if dependency:
            note = "undo_dependency"
        elif not os.path.lexists(m["new_path"]):
            note = "source_missing"
        elif os.path.lexists(m["orig_path"]) or m["orig_path"] in reserved:
            note = "origin_occupied"
        reserved.add(m["orig_path"])
        seq += 1
        db.execute("INSERT INTO plan_items (plan_job_id, owner_id, kind, seq, file_id, src, dst, payload, status, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
                   (ctx.id, m["owner_id"], "undo_move", seq, m["file_id"], m["new_path"], m["orig_path"],
                    json.dumps({"manifest_id": m["id"], "expected_sha": m["sha256_after"],
                                "blocked_by": dependency, "companions": []}), "blocked" if note else "planned", note))
        blocked += 1 if note else 0
    return {"planned": seq - blocked, "blocked": blocked}


@register("undo_moves_apply", writes_files=True)
def undo_moves_apply(ctx: JobContext) -> dict:
    return run_move_plan(ctx)


@register("undo_meta_plan", auto_resume=True)
def undo_meta_plan(ctx: JobContext) -> dict:
    db = ctx.db
    db.execute("DELETE FROM plan_items WHERE plan_job_id=?", (ctx.id,))
    only_job = ctx.params.get("job_id")
    sql = ("SELECT m.*, COALESCE(f.cur_path,m.new_path) AS cur_path FROM manifest m LEFT JOIN files f ON f.id=m.file_id WHERE m.owner_id=? AND m.action='metadata' "
           "AND m.undone_at IS NULL" + (" AND m.job_id=?" if only_job else "") + " ORDER BY m.id DESC")
    seq = 0
    for m in db.query(sql, (ctx.owner_id, only_job) if only_job else (ctx.owner_id,)):
        ctx.check()
        changes = db.query("SELECT tag, before_value, after_value FROM meta_changes WHERE manifest_id=? AND undone_at IS NULL", (m["id"],))
        if not changes:
            continue
        seq += 1
        dependency = later_dependency(db, m)
        allowed = access.can_change_file(ctx.app.settings.data_dir.as_posix(), ctx.app.user(ctx.owner_id), m)
        note = "undo_dependency" if dependency else "outside_source" if not allowed else None
        db.execute("INSERT INTO plan_items (plan_job_id, owner_id, kind, seq, file_id, src, payload, status,note) VALUES (?,?,?,?,?,?,?,?,?)",
                   (ctx.id, ctx.owner_id, "meta_restore", seq, m["file_id"], m["cur_path"],
                    json.dumps({"manifest_id": m["id"], "restore": {c["tag"]: json.loads(c["before_value"]) for c in changes},
                                "expected": {c["tag"]: json.loads(c["after_value"]) for c in changes}}),
                    "blocked" if note else "planned", note))
    return {"planned": seq}


def restore_meta_item(ctx: JobContext, item: dict, et: ExifTool) -> str:
    db = ctx.db
    payload = json.loads(item["payload"])
    f = db.query_one("SELECT * FROM files WHERE id=?", (item["file_id"],))
    path = f["cur_path"] if f else item["src"]
    if not access.can_change_file(ctx.app.settings.data_dir.as_posix(), ctx.app.user(ctx.owner_id),
                                   {"owner_id": item["owner_id"], "cur_path": path}) or not os.path.exists(path):
        return "file_missing"
    manifest = db.query_one("SELECT * FROM manifest WHERE id=?", (payload["manifest_id"],))
    if not manifest or manifest["undone_at"] or later_dependency(db, manifest):
        return "undo_dependency"
    if not manifest["sha256_after"] or sha256_file(path) != manifest["sha256_after"]:
        return "file_changed"
    current = et.read([path]).get(path, {})
    if any(current.get(tag) != value for tag, value in payload.get("expected", {}).items()):
        return "value_changed"
    restore = payload["restore"]
    try:
        et.write(path, restore, create_only=False)
    except ExifError as exc:
        return exc.args[0]
    st = os.stat(path)
    sha = sha256_file(path)
    with db.transaction():
        db.execute("UPDATE meta_changes SET undone_at=? WHERE manifest_id=?", (utcnow(), payload["manifest_id"]))
        db.execute("UPDATE manifest SET undone_at=?, undo_job_id=? WHERE id=?", (utcnow(), ctx.id, payload["manifest_id"]))
        db.execute("UPDATE files SET sha256=?, size=?, mtime_ns=?, phase_meta='analysed', meta_after=NULL, updated_at=? WHERE id=?",
                   (sha, st.st_size, st.st_mtime_ns, utcnow(), f["id"] if f else None))
        ctx.log("META_RESTORED", path=path, tags=", ".join(sorted(restore)))
    return "done"


@register("undo_meta_apply", writes_files=True)
def undo_meta_apply(ctx: JobContext) -> dict:
    from .metadata import run_meta_plan
    return run_meta_plan(ctx)
