"""Tool endpoints (every role, on the caller's own sources)."""
from __future__ import annotations

import csv
import io
import json
import os
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from ..events import EVENTS
from ..db.schema import utcnow
from ..fsutil import PathError, media_kind, is_within, confine
from ..previews import ensure as ensure_preview
from ..services import access, review_state
from ..services.dedupe import group_capture_date, group_members, keeper_decision, set_keeper
from ..services.metadata import FIELDS, WRITABLE, date_candidate, field_table, mtime_proposal, parse_dt, review_fills
from ..services.scan import iter_dirs
from ..services.moves import organize_snapshot
from . import common
from .app import router
from .common import csv_disposition, disp, fail, is_admin, need_db, own_row, owner_filter, paging, table_paging, require, require_file_owner, scoped_file, scoped_rows
from .framework import JSONResponse, Request, StreamResponse, file_response

APPLY_KIND = {"organize_plan": "organize_apply", "dedupe_plan": "dedupe_apply", "metadata_analyze": "metadata_apply",
              "analyze_library": "metadata_apply",
              "review_plan": "metadata_apply", "undo_moves_plan": "undo_moves_apply", "undo_meta_plan": "undo_meta_apply"}


def _picker_path(req: Request, purpose: str, path: str, create: bool = False):
    core = common.app()
    if not isinstance(purpose, str) or not isinstance(path, str):
        fail(400, "invalid_path")
    if core.recovery_mode and purpose not in ("database", "database_new"):
        fail(503, "db_recovery")
    if purpose == "folder":
        root = core.settings.data_dir
    elif purpose in ("database", "database_new"):
        require(req, "switch_database")
        root = core.settings.state_dir
    elif purpose in ("import", "export"):
        require(req, "transfer_database")
        root = core.settings.state_dir
    else:
        fail(400, "invalid_value", field="purpose")
    try:
        target = confine(root, path, must_exist=not create)
        if purpose in ("database", "database_new") and target != root.resolve():
            if target.parent != root.resolve() or target.is_dir():
                fail(400, "invalid_path")
        if purpose == "folder" and target != root.resolve():
            access.check_path_allowed(root.as_posix(), req.user, str(target), must_exist=not create)
        return root.resolve(), target
    except PathError as exc:
        fail(400, exc.code)


def _picker_owner(req: Request, owner):
    if owner is None:
        return req.user["id"]
    if not isinstance(owner, str):
        fail(400, "invalid_value", field="owner_id")
    require(req, "manage_users")
    target = common.app().user(owner) if owner else None
    if owner and not target:
        fail(404, "not_found")
    if target and req.user["role"] == "administrator" and target["role"] != "user":
        fail(403, "forbidden")
    return owner


def _picker_conflict(owner, path):
    core = common.app()
    conflict = access.assignment_conflict(core.vault.snapshot(), owner, str(path), str(core.settings.data_dir))
    return {**conflict, "path": "/data/" + conflict["path"]} if conflict else None


@router.get("/api/picker", maintenance_ok=True)
def picker(req: Request):
    purpose = req.query.get("purpose", "folder")
    root, target = _picker_path(req, purpose, req.query.get("path", ""))
    if not target.is_dir():
        fail(400, "not_a_directory")
    owner = _picker_owner(req, req.query.get("owner_id")) if purpose == "folder" else None
    off, limit = paging(req, 200, 500)
    rows = []
    hidden_files = 0
    if purpose == "folder" and target == root and not is_admin(req):
        names = {area["path"] for area in access.areas(str(root), req.user)}
    else:
        try:
            names = {entry.path for entry in os.scandir(target)}
        except OSError:
            fail(400, "not_readable")
    for name in names:
        path = os.path.relpath(name, root)
        try:
            resolved = confine(root, path)
            if purpose == "folder" and not is_admin(req):
                access.check_path_allowed(str(root), req.user, str(resolved))
            stat = resolved.stat()
        except (PathError, OSError):
            if not is_admin(req) or purpose in ("database", "database_new"):
                continue
            rows.append({"name": os.path.basename(name), "path": path, "directory": False,
                         "selectable": False, "size": None, "date": None})
            continue
        directory = resolved.is_dir()
        if purpose == "folder" and not directory and req.query.get("show_files") != "1":
            hidden_files += 1
            continue
        suffix = resolved.suffix.lower()
        if purpose in ("database", "database_new") and (
                directory or resolved.parent != root or suffix not in (".sqlite3", ".db") or
                os.path.basename(name).startswith(".")):
            continue
        selectable = directory if purpose == "folder" else not directory and (
            suffix in (".sqlite3", ".db") if purpose.startswith("database") else suffix == ".tcarc")
        conflict = _picker_conflict(owner, resolved) if purpose == "folder" and directory else None
        rows.append({"name": os.path.basename(name), "path": path, "directory": directory,
                     "reserved_duplicates": directory and os.path.basename(name) == "_Duplicates_",
                     "selectable": selectable and not conflict, "overlap": conflict,
                     "size": None if directory else stat.st_size,
                     "date": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat().replace("+00:00", "Z")})
    rows.sort(key=lambda row: (not row["directory"], row["name"]))
    return JSONResponse({"root": "/data" if purpose == "folder" else "/state", "path": "" if target == root else os.path.relpath(target, root),
                         "current_selectable": purpose == "folder" and target != root and not _picker_conflict(owner, target),
                         "current_overlap": _picker_conflict(owner, target) if purpose == "folder" and target != root else None,
                         "entries": rows[off:off + limit], "total": len(rows), "offset": off, "hidden_files": hidden_files})


@router.post("/api/picker/validate", maintenance_ok=True)
def picker_validate(req: Request):
    body = req.json()
    if not isinstance(body, dict):
        fail(400, "bad_json")
    purpose = body.get("purpose", "folder")
    new_name = body.get("new_name", "")
    if not isinstance(new_name, str):
        fail(400, "invalid_path")
    path = body.get("path", "")
    if new_name:
        if purpose not in ("database_new", "export") or not isinstance(new_name, str) or \
                "/" in new_name or "\\" in new_name or new_name.startswith("."):
            fail(400, "invalid_path")
        path = os.path.join(path, new_name)
    root, target = _picker_path(req, purpose, path, create=bool(new_name))
    if new_name and target.exists():
        fail(409, "already_exists")
    if purpose == "folder":
        if not target.is_dir() or target == root:
            fail(400, "source_is_data_root" if target == root else "not_a_directory")
        conflict = _picker_conflict(_picker_owner(req, body.get("owner_id")), target)
        if conflict:
            fail(400, "source_overlap_other_user", **conflict)
    elif purpose.startswith("database"):
        if target.parent != root or target.suffix.lower() not in (".sqlite3", ".db") or target.is_dir():
            fail(400, "bad_sqlite_name")
    elif target.suffix.lower() != ".tcarc" or target.is_dir():
        fail(400, "invalid_path")
    return JSONResponse({"path": os.path.relpath(target, root), "absolute_path": str(target)})


def utcnow_from_mtime(mtime_ns) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime((mtime_ns or 0) / 1e9)) + "Z"


def _submit(req: Request, kind: str, params: dict, owner: str | None = None) -> JSONResponse:
    core = common.app()
    need_db()
    if core.maintenance:
        fail(503, "maintenance", reason=core.maintenance)
    if kind in {"scan", "analyze_library", "dedupe_analyze", "dedupe_plan", "metadata_analyze",
                "organize_plan", "review_plan"} and (
            owner not in (None, req.user["id"]) or not req.user.get("sources")):
        fail(403, "library_owner_only")
    try:
        with core.lock:
            jid, existing = core.jobs.submit_with_status(kind, owner or req.user["id"], params)
    except RuntimeError:
        fail(503, "maintenance")
    return JSONResponse({"job_id": jid, "existing": existing}, 200 if existing else 202)


def _area(req: Request, body: dict) -> dict:
    core = common.app()
    data_dir = core.settings.data_dir.as_posix()
    try:
        if body.get("owner") not in (None, "", req.user["id"]):
            fail(403, "library_owner_only")
        if body.get("path") is not None:
            area, selected = access.source_for_path(data_dir, req.user, body["path"], body.get("source_id"))
            return {**area, "path": selected, "owner_id": req.user["id"],
                    "partial_scan": selected != os.path.realpath(area["path"])}
        return access.find_area(data_dir, req.user, body.get("source_id") or "")
    except PathError as exc:
        fail(403 if exc.code in ("source_not_assigned", "outside_source") else 400, exc.code)


def _area_params(a: dict) -> dict:
    return {"source_id": a["id"], "root": a["path"], "dest": a["dest"], "roots": [a["path"]]}


# --- sources & browsing ------------------------------------------------------------------
@router.get("/api/sources")
def sources(req: Request):
    core = common.app()
    data_dir = core.settings.data_dir.as_posix()
    all_libraries = _analysis_owner(req) is None
    if all_libraries:
        require(req, "see_all_sources")
    users = core.vault.snapshot()["users"].values() if all_libraries else [req.user]
    out = [{"id": a["id"], "owner_id": user["id"], "label": (user["username"] + ": " if all_libraries else "") + a["label"],
            "path": disp(req, a["path"]), "path_rel": a["path_rel"], "dest": disp(req, a["dest"]),
            "path_container": a["path"], "dest_container": a["dest"],
            "same_as_source": a["path"] == a["dest"]} for user in users for a in access.areas(data_dir, user)]
    from ..fsutil import move_disk_info
    try:
        for source in out:
            source["disk"] = move_disk_info(source["path_container"], source["dest_container"])
    except PathError as exc:
        fail(400, exc.code)
    return JSONResponse({"sources": out, "can_browse": bool(out),
                         "scan_selection": None if all_libraries else _scan_selection(req)})


def _scan_selection(req: Request) -> dict | None:
    core = common.app()
    data_dir = core.settings.data_dir.as_posix()
    assigned = access.areas(data_dir, req.user)
    latest = core.db.query_one("SELECT params FROM jobs WHERE owner_id=? AND kind IN ('scan','analyze_library') ORDER BY id DESC LIMIT 1",
                              (req.user["id"],)) if core.db_ready and core.db else None
    candidates = []
    if latest:
        root = json.loads(latest["params"]).get("root")
        if root:
            candidates.append(root)
    if assigned:
        candidates.append(assigned[0]["path"])
    for path in candidates:
        try:
            real = access.check_path_allowed(data_dir, req.user, path)
        except PathError:
            continue                 # inaccessible history is not a usable default
        if not os.path.isdir(real) or not os.access(real, os.R_OK | os.X_OK):
            continue
        if is_admin(req):
            area = next((a for a in assigned if os.path.realpath(a["path"]) == real), None)
        else:
            try:
                area, real = access.source_for_path(data_dir, req.user, real)
            except PathError:
                continue
        return {"path": os.path.relpath(real, os.path.realpath(data_dir)) if real != os.path.realpath(data_dir) else "",
                "source_id": area["id"] if area else None}
    return None


@router.get("/api/fs/browse")
def browse(req: Request):
    """Directories under /data for admins, or within an assigned source for users."""
    core = common.app()
    data_dir = core.settings.data_dir.as_posix()
    boundary = os.path.realpath(data_dir)
    try:
        if is_admin(req):
            real = access.check_path_allowed(data_dir, req.user, req.query.get("path", ""))
        else:
            area, real = access.source_for_path(data_dir, req.user, req.query.get("path", ""))
            boundary = os.path.realpath(area["path"])
    except PathError as exc:
        fail(403 if not is_admin(req) and exc.code in ("outside_source", "source_not_assigned") else 400, exc.code)
    root = os.path.realpath(data_dir)
    dirs = []
    try:
        for e in sorted(os.scandir(real), key=lambda e: e.name):
            if e.is_dir(follow_symlinks=False) and not e.name.startswith("."):
                dirs.append(e.name)
    except OSError:
        fail(400, "not_readable")
    return JSONResponse({"path": os.path.relpath(real, root) if real != root else "", "dirs": dirs[:2000],
                         "root": os.path.relpath(boundary, root) if boundary != root else "", "display_path": disp(req, real)})


# --- jobs -------------------------------------------------------------------------------
def _verification_public(result: dict, scope: str = "user") -> dict:
    out = {key: value for key, value in result.items() if key != "owners"}
    out.setdefault("scope", scope)
    owners = []
    for uid, count in result.get("owners", {}).items():
        account = common.app().user(uid)
        owners.append({"id": uid, "user": account["username"] if account else uid, "count": count})
    out["owner_counts"] = sorted(owners, key=lambda row: row["user"].casefold())
    return out


def _job_public(req: Request, j: dict) -> dict:
    out = {k: j[k] for k in ("id", "kind", "owner_id", "status", "progress_done", "progress_total", "phase", "message", "error",
                             "created_at", "started_at", "updated_at", "finished_at", "parent_job_id")}
    params = json.loads(j["params"] or "{}")
    out["params"] = {k: (disp(req, v) if k in ("root", "dest", "archive") and isinstance(v, str) else v)
                     for k, v in params.items() if k not in ("roots", "token", "preview_snapshot")}
    if j["kind"] == "reset_analysis":
        target = common.app().user((params.get("options") or {}).get("owner"))
        out["params"]["target_username"] = target["username"] if target else None
    out["result"] = json.loads(j["result"]) if j.get("result") else None
    if j["kind"] == "analyze_library" and out["result"] and out["result"].get("scan", {}).get("unreadable"):
        paths = []
        for row in need_db().query("SELECT params FROM run_log WHERE job_id=? AND event='FILE_UNREADABLE' ORDER BY id LIMIT 20", (j["id"],)):
            path = json.loads(row["params"] or "{}").get("path")
            if isinstance(path, str) and (is_admin(req) or access.can_change_file(
                    common.app().settings.data_dir.as_posix(), req.user, {"owner_id": j["owner_id"], "path": path})):
                paths.append(disp(req, path))
        out["unreadable_paths"] = paths[:3]
    if j["kind"] == "verify" and out["result"] is not None:
        out["result"] = _verification_public(out["result"], params.get("scope", "user"))
    u = common.app().user(j["owner_id"]) if j["owner_id"] else None
    out["owner"] = u["username"] if u else None
    out["apply_kind"] = APPLY_KIND.get(j["kind"])
    out["can_write"] = _can_write_job(req, j)
    return out


def _can_write_job(req: Request, job: dict) -> bool:
    if job["owner_id"] != req.user["id"]:
        return False
    params = json.loads(job["params"] or "{}")
    if job["kind"] == "verify" and params.get("scope") == "all" and is_admin(req):
        return True
    if job["kind"] in ("export", "import", "migrate") and req.user["role"] == "admin":
        return True
    if params.get("outside_sources"):
        return req.user["role"] == "admin"
    root = params.get("root")
    if root and not access.can_change_file(common.app().settings.data_dir.as_posix(), req.user,
                                           {"owner_id": job["owner_id"], "root": root}):
        return False
    return bool(req.user.get("sources"))


@router.get("/api/jobs")
def jobs(req: Request):
    db = need_db()
    off, lim = table_paging(req)
    where, args = ["1=1"], []
    owner = owner_filter(req)
    if owner:
        where.append("owner_id=?")
        args.append(owner)
    if req.query.get("kind") == "maintenance":
        where.append("kind IN ('reset_analysis','remove_orphan_analysis')")
    elif req.query.get("kind") == "transfer":
        where.append("kind IN ('export','import','migrate')")
    elif req.query.get("kind"):
        where.append("kind=?")
        args.append(req.query["kind"])
    status_counts = {row["status"]: int(row["n"]) for row in
                     db.query("SELECT status,COUNT(*) AS n FROM jobs WHERE " + " AND ".join(where) + " GROUP BY status", args)}
    status_counts["all"] = sum(status_counts.values())
    status_counts["open"] = sum(status_counts.get(key, 0) for key in ("queued", "running", "paused", "interrupted"))
    st = req.query.get("status")
    if st == "open":
        where.append("status IN ('queued','running','paused','interrupted')")
    elif st and st != "all":
        where.append("status=?")
        args.append(st)
    w = " AND ".join(where)
    suffix = f" LIMIT {lim} OFFSET {off}" if lim is not None else ""
    if req.query.get("card") == "1":
        suffix = " LIMIT 1"
    order = ("CASE WHEN status='running' THEN 0 WHEN status='queued' THEN 1 "
             "WHEN status IN ('completed','failed','cancelled') THEN 2 ELSE 3 END,") if req.query.get("card") == "1" else ""
    rows = db.query(f"SELECT * FROM jobs WHERE {w} ORDER BY {order} id DESC{suffix}", args)
    if lim is None:
        rows = rows[off:]
    total = db.scalar(f"SELECT COUNT(*) AS n FROM jobs WHERE {w}", args)
    return JSONResponse({"items": [_job_public(req, j) for j in rows], "total": int(total or 0), "status_counts": status_counts})


@router.get("/api/jobs/{id:int}")
def job(req: Request):
    db = need_db()
    j = own_row(req, db.query_one("SELECT * FROM jobs WHERE id=?", (req.path_params["id"],)))
    return JSONResponse(_job_public(req, j))


@router.get("/api/progress")
def progress_updates(req: Request):
    """Small DB-only completion channel, shared by every open tool page."""
    db = need_db()
    owner = owner_filter(req)
    where, args = ("owner_id=?", [owner]) if owner else ("1=1", [])
    since = req.query.get("since", "")
    if since:
        try:
            datetime.fromisoformat(since.replace("Z", "+00:00"))
        except ValueError:
            fail(400, "invalid_value", field="since")
    now = utcnow()
    rows = db.query(f"SELECT id,kind,status,updated_at,finished_at FROM jobs WHERE {where} AND "
                    "(status IN ('queued','running','paused','interrupted') OR finished_at>=?) ORDER BY id",
                    (*args, since or now))
    return JSONResponse({"jobs": rows, "cursor": now})


@router.post("/api/jobs/{id:int}/{action}", maintenance_ok=True)
def job_action(req: Request):
    core = common.app()
    db = need_db()
    j = own_row(req, db.query_one("SELECT * FROM jobs WHERE id=?", (req.path_params["id"],)))
    if j["owner_id"] != req.user["id"]:
        fail(403, "library_owner_only")
    action = req.path_params["action"]
    if j["kind"] in ("reset_analysis", "remove_orphan_analysis"):
        require(req, "reset_analysis")
        fail(400, "reset_use_wizard")
    if j["kind"] in ("export", "import", "migrate") and req.user["role"] != "admin":
        fail(403, "forbidden")
    if action == "pause":
        core.jobs.pause(j["id"])
    elif action == "cancel":
        core.jobs.cancel(j["id"])
    elif action == "resume":
        if j["kind"] in {"scan", "analyze_library", "dedupe_analyze", "metadata_analyze",
                          "dedupe_plan", "organize_plan", "review_plan"} and not _can_write_job(req, j):
            fail(403, "library_owner_only")
        if core.maintenance:
            fail(503, "maintenance")
        if j["kind"] in ("export", "import", "migrate"):
            fail(400, "use_transfer_resume")
        try:
            with core.lock:
                core.jobs.resume(j["id"])
        except RuntimeError:
            fail(503, "maintenance")
    else:
        fail(404, "not_found")
    return JSONResponse({"ok": True})


# --- scan / duplicates / metadata / organise / undo / verify ---------------------------------
@router.post("/api/scan")
def start_scan(req: Request):
    body = req.json()
    a = _area(req, body)
    partial = bool(a.get("partial_scan"))
    if not os.path.isdir(a["path"]):
        fail(400, "not_found")
    params = _area_params(a)
    if partial:
        params.update(roots=[a["path"]], partial_scan=True)
    return _submit(req, "scan", params, owner=a.get("owner_id"))


@router.post("/api/library/analyze")
def analyze_library(req: Request):
    body = req.json()
    a = _area(req, body)
    partial = bool(a.get("partial_scan"))
    if not os.path.isdir(a["path"]):
        fail(400, "not_found")
    params = _area_params(a)
    if partial:
        params.update(roots=[a["path"]], partial_scan=True)
    return _submit(req, "analyze_library", params, owner=a.get("owner_id"))


@router.get("/api/library/status")
def library_status(req: Request):
    db = need_db()
    owner = req.user["id"]
    source_id = req.query.get("source_id")
    latest = _latest_analysis(req, source_id)
    core = common.app()
    active = None
    for job in db.query("SELECT id, status, phase, progress_done, progress_total, checkpoint, params, created_at "
                        "FROM jobs WHERE owner_id=? AND kind='analyze_library' "
                        "AND status IN ('queued','running','paused','interrupted') ORDER BY created_at DESC, id DESC", (owner,)):
        params = json.loads(job["params"] or "{}")
        if source_id and params.get("source_id") != source_id:
            continue
        if not params.get("root") or not access.path_in_scope(core.settings.data_dir.as_posix(), req.user, params["root"]):
            continue
        if latest and (job["created_at"], job["id"]) <= (latest["created_at"], latest["id"]):
            continue
        active = job
        break
    changes = {"new": 0, "changed": 0, "removed": 0}
    if latest:
        params = json.loads(latest["params"] or "{}")
        roots = params.get("roots") or [params.get("root")]
        roots = [root for root in roots if root and access.path_in_scope(core.settings.data_dir.as_posix(), req.user, root)]
        rows = db.query("SELECT * FROM files WHERE owner_id=?", (owner,))
        rows = [row for row in rows if any(is_within(row["cur_path"], root) for root in roots)
                and access.file_in_scope(core.settings.data_dir.as_posix(), req.user, row)]
        indexed = {row["cur_path"]: row for row in rows}
        patterns = [*core.settings_section("scan").get("exclude", []),
                    core.settings_section("organize").get("duplicates_folder", "Duplicates")]
        seen = set()
        for root in roots:
            for _, _, entries in iter_dirs(root, patterns):
                for entry in entries:
                    if media_kind(entry.name) == "other" or entry.path in seen:
                        continue
                    seen.add(entry.path)
                    row = indexed.get(entry.path)
                    if not row or not row["present"]:
                        changes["new"] += 1
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue  # read warnings alone do not invalidate a completed analysis
                    if ((st.st_size, st.st_mtime_ns) != (row["size"], row["mtime_ns"])
                            or row["inode"] is not None and (st.st_ino, st.st_dev) != (row["inode"], row["device"])
                            or row["file_changed_at"] and row["file_changed_at"] > latest["finished_at"]):
                        changes["changed"] += 1
        for row in rows:
            if row["cur_path"] in seen:
                continue
            if row["present"] and not os.path.lexists(row["cur_path"]) or not row["present"] and (
                    row["file_changed_at"] and row["file_changed_at"] > latest["finished_at"]):
                changes["removed"] += 1
    incomplete = bool(active and active["status"] in ("paused", "interrupted"))
    stale = bool(any(changes.values()) or incomplete)
    reason = "files_changed" if any(changes.values()) else "incomplete" if incomplete else None
    if not latest:
        legacy = db.query_one("SELECT id FROM jobs WHERE owner_id=? AND kind IN ('scan','metadata_analyze','dedupe_analyze') "
                              "AND status='completed' LIMIT 1", (owner,))
        reason = "older_version" if legacy else "never_analyzed"
    return JSONResponse({"exists": bool(latest), "empty": not bool(latest), "reason": reason,
                         "stale": stale, "changes": changes, "incomplete": incomplete,
                         "analyzed_at": latest["finished_at"] if latest else None,
                         "active_job": ({k: active[k] for k in ("id", "status", "phase", "progress_done", "progress_total")}
                                        if active else None)})


@router.get("/api/library/workflow")
def library_workflow(req: Request):
    db = need_db()
    dates = {}
    if req.user.get("sources"):
        owner = req.user["id"]
        latest = db.scalar("SELECT MAX(finished_at) FROM jobs WHERE owner_id=? AND kind='analyze_library' AND status='completed'", (owner,))
        if latest:
            dates[1] = latest
        where, args = access.library_filter(common.app(), owner, "new_path", include_destinations=True)
        for number, actions in ((2, ("dup_move", "metadata")), (3, ("move",))):
            marks = ",".join("?" for _ in actions)
            date = db.scalar(f"SELECT MAX(created_at) FROM manifest WHERE {where} AND undone_at IS NULL AND action IN ({marks})",
                             (*args, *actions))
            if date:
                dates[number] = date
        verified = db.scalar("SELECT MAX(finished_at) FROM jobs WHERE owner_id=? AND kind='verify' AND status='completed'", (owner,))
        if verified:
            dates[4] = verified
    return JSONResponse({"completed_steps": sorted(dates), "completed_dates": dates})


def _latest_analysis(req: Request, source_id: str | None = None) -> dict | None:
    core = common.app()
    owner = _analysis_owner(req)
    for row in need_db().query("SELECT * FROM jobs WHERE kind='analyze_library' AND status='completed' " +
                              ("AND owner_id=? " if owner else "") + "ORDER BY id DESC", (owner,) if owner else ()):
        params = json.loads(row["params"] or "{}")
        if source_id and params.get("source_id") != source_id:
            continue
        root = params.get("root")
        subject = core.user(row["owner_id"])
        assigned = access.areas(core.settings.data_dir.as_posix(), subject) if subject else []
        if root and any(is_within(os.path.realpath(root), os.path.realpath(area["path"])) for area in assigned):
            return row
    return None


def _analysis_owner(req: Request) -> str | None:
    if req.query.get("scope", "user") not in ("user", "all"):
        fail(400, "invalid_value", field="scope")
    if req.query.get("scope") == "all":
        require(req, "see_all_sources")
        return req.query.get("owner") or None
    return req.query.get("owner") if is_admin(req) and req.query.get("owner") else req.user["id"]


def _result_status(req: Request) -> dict:
    """Stored-result availability only; never traverse the library while polling."""
    db, core = need_db(), common.app()
    owner = _analysis_owner(req)
    subject = core.user(owner) if owner else None
    no_sources = not subject.get("sources") if subject else not any(
        user.get("sources") for user in core.vault.snapshot()["users"].values())
    latest = _latest_analysis(req, req.query.get("source_id"))
    legacy = db.scalar("SELECT COUNT(*) FROM jobs WHERE status='completed' AND kind IN ('scan','metadata_analyze','dedupe_analyze')" +
                       (" AND owner_id=?" if owner else ""), (owner,) if owner else ())
    return {"exists": bool(latest), "empty": not bool(latest), "no_sources": no_sources,
            "own_no_sources": not bool(req.user.get("sources")),
            "reason": None if latest else "older_version" if legacy else "never_analyzed",
            "analyzed_at": latest["finished_at"] if latest else None}


@router.get("/api/analysis/status")
def result_status(req: Request):
    return JSONResponse(_result_status(req))


@router.post("/api/duplicates/analyze")
def dup_analyze(req: Request):
    return _submit(req, "dedupe_analyze", {})


@router.post("/api/duplicates/plan")
def dup_plan(req: Request):
    scope = req.json().get("scope", "user")
    if scope == "all":
        fail(403, "library_owner_only")
    if scope != "user":
        fail(400, "invalid_value", field="scope")
    return _submit(req, "dedupe_plan", {"scope": f"user:{req.user['id']}"})


@router.get("/api/duplicates")
def duplicates(req: Request):
    return JSONResponse(duplicate_results(req))


def duplicate_results(req: Request, summary_only: bool = False) -> dict:
    db = need_db()
    off, lim = table_paging(req, 200)
    owner = _analysis_owner(req)
    sc = f"user:{owner}" if owner else None
    latest = _latest_analysis(req, req.query.get("source_id"))
    candidates = db.query("SELECT * FROM dup_groups WHERE status='pending' AND " +
                          ("scope=?" if sc else "scope<>'global'") + " ORDER BY size DESC, id", (sc,) if sc else ())
    visible = []
    total, recoverable = 0, 0
    data_dir = common.app().settings.data_dir.as_posix()
    library_where, library_args = access.library_filter(common.app(), req.user["id"] if sc and sc != "global" else None)
    library_ids = {row["id"] for row in db.query(f"SELECT id FROM files WHERE {library_where}", library_args)}
    for g in candidates:
        members = group_members(db, g, None if is_admin(req) else req.user, data_dir if not is_admin(req) else None,
                                include_metadata=not summary_only)
        members = [member for member in members if member["id"] in library_ids and member["status"] != "dup_moved"]
        if len(members) < 2:
            continue
        if not any(m["id"] == g["keeper_file_id"] for m in members):
            continue
        if req.query.get("search") and not any(
                req.query["search"].casefold() in os.path.basename(member["cur_path"]).casefold() for member in members):
            continue
        index = total
        total += 1
        recoverable += g["size"] * (len(members) - 1)
        if summary_only or index < off or lim is not None and index >= off + lim:
            continue
        decision = keeper_decision(members, g["keeper_file_id"])
        member_rows = []
        for m in members:
            member_date = group_capture_date([m])
            member_rows.append({"id": m["id"], "path": disp(req, m["cur_path"]),
                                "exif_date": member_date["capture_date"],
                                "exif_offset": member_date.get("capture_offset"),
                                "filesystem_date": utcnow_from_mtime(m["mtime_ns"]),
                                "date": decision["capture_date"],
                                "owner": (common.app().user(m["owner_id"]) or {}).get("username") if is_admin(req) else None})
        visible.append({"id": g["id"], "size": g["size"], "sha256": g["sha256"], "keeper_file_id": g["keeper_file_id"],
                        "can_write": all(access.can_change_file(data_dir, req.user, member) for member in members),
                        **decision, "recoverable": g["size"] * (len(members) - 1),
                        "members": member_rows})
    return {"groups": visible, "total": total, "recoverable": recoverable, "analysis_status": _result_status(req),
            "analyzed_at": latest["finished_at"] if latest else None}


@router.post("/api/duplicates/{gid:int}/keeper")
def dup_keeper(req: Request):
    db = need_db()
    g = db.query_one("SELECT * FROM dup_groups WHERE id=?", (req.path_params["gid"],))
    if not g or (g["scope"] != f"user:{req.user['id']}" and not is_admin(req)):
        fail(404, "not_found")
    if g["owner_id"] != req.user["id"] or g["scope"] == "global":
        fail(403, "library_owner_only")
    file_id = req.json().get("file_id")
    if not isinstance(file_id, int) or isinstance(file_id, bool):
        fail(400, "invalid_value", field="file_id")
    where, args = access.library_filter(common.app(), None if g["scope"] == "global" else g["owner_id"])
    if not db.scalar(f"SELECT id FROM files WHERE id=? AND {where}", (file_id, *args)):
        fail(404, "not_found")
    try:
        set_keeper(db, g["id"], int(req.json().get("file_id") or 0),
                   None if is_admin(req) else req.user,
                   common.app().settings.data_dir.as_posix() if not is_admin(req) else None)
    except ValueError as exc:
        fail(404 if str(exc) == "not_in_group" else 400, str(exc))
    return JSONResponse({"ok": True})


@router.get("/api/duplicates.csv")
def duplicates_csv(req: Request):
    db = need_db()
    _analysis_owner(req)
    scope = req.query.get("scope", "user")
    if scope in ("all", "global"):
        require(req, "see_all_sources" if scope == "all" else "global_dedupe")
    sc = None if scope == "all" else "global" if scope == "global" else f"user:{req.user['id']}"
    library_where, library_args = access.library_filter(common.app(), req.user["id"] if sc and sc != "global" else None)

    def factory():
        def gen():
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(["group_id", "sha256", "size", "role", "file_id", "path", "exif_date", "filesystem_date"] +
                       (["path_container"] if is_admin(req) else []))
            last = 0
            while True:
                rows = db.query("SELECT * FROM dup_groups WHERE " + ("scope=?" if sc else "scope<>'global'") +
                                " AND status='pending' AND id>? ORDER BY id LIMIT 200", (sc, last) if sc else (last,))
                if not rows:
                    break
                for g in rows:
                    last = g["id"]
                    members = group_members(db, g, None if is_admin(req) else req.user,
                                            None if is_admin(req) else common.app().settings.data_dir.as_posix())
                    members = [member for member in members if member["status"] != "dup_moved" and db.scalar(
                        f"SELECT id FROM files WHERE id=? AND {library_where}", (member["id"], *library_args))]
                    if len(members) < 2:
                        continue
                    if not any(member["id"] == g["keeper_file_id"] for member in members):
                        continue
                    for m in members:
                        if disp(req, m["cur_path"]) is None:
                            continue
                        capture = group_capture_date([m])
                        exif_date = capture["capture_date"] or ""
                        if exif_date and capture.get("capture_offset"):
                            exif_date += capture["capture_offset"]
                        w.writerow([g["id"], g["sha256"], g["size"], "keep" if m["id"] == g["keeper_file_id"] else "duplicate",
                                    m["id"], disp(req, m["cur_path"]), exif_date,
                                    utcnow_from_mtime(m["mtime_ns"])] + ([m["cur_path"]] if is_admin(req) else []))
                yield buf.getvalue().encode("utf-8")
                buf.seek(0)
                buf.truncate()
            db.close_thread()
        return gen()
    return StreamResponse(factory, content_type="text/csv; charset=utf-8",
                          headers=csv_disposition("duplicates-" + ("global" if sc == "global" else "own")))


@router.post("/api/metadata/analyze")
def meta_analyze(req: Request):
    body = req.json()
    params = {}
    if body.get("source_id"):
        params["source_id"] = _area(req, body)["id"]
    return _submit(req, "metadata_analyze", params)


@router.get("/api/metadata/results")
def meta_results(req: Request):
    db = need_db()
    latest = _latest_analysis(req, req.query.get("source_id"))
    summary = None
    writable_fields = 0
    if latest:
        result = json.loads(latest["result"] or "{}")
        if latest and isinstance(result.get("metadata"), dict):
            result = result["metadata"]
        summary = {"analysed": int(result.get("analysed") or 0),
                   "fills": int(result.get("fills") or 0),
                   "review": int(result.get("review") or 0)}
        fills = db.query("SELECT p.*, f.cur_path FROM plan_items p JOIN files f ON f.id=p.file_id "
                         "WHERE p.plan_job_id=? AND p.kind='meta_fill' AND p.status='planned' AND p.owner_id=?", (latest["id"], latest["owner_id"]))
        summary["fills"] = sum(1 for row in fills if access.file_in_scope(common.app().settings.data_dir.as_posix(), req.user, row))
        writable_fields = sum(len(json.loads(row["payload"] or "{}").get("fills") or {}) for row in fills
                              if access.file_in_scope(common.app().settings.data_dir.as_posix(), req.user, row))
    review_rows = _visible_reviews(req)
    counts, totals = _review_counts(review_rows)
    review_values = [review_fills(row) for row in review_rows
                     if row["status"] == "saved" and review_state.status(row) == "decided" and not row["applied"]]
    write_pending = sum(bool(values) for values in review_values)
    if summary:
        summary["review"] = totals["total"]
    population = _analysis_population(req, latest, review_rows, totals)
    return JSONResponse({"analyzed_at": latest["finished_at"] if latest else None, "summary": summary, "analysis_status": _result_status(req),
                         "population": population,
                         "plan_job_id": latest["id"] if latest else None,
                         "review_file_count": len({row["file_id"] for row in review_rows}),
                         "can_write": _analysis_owner(req) == req.user["id"] and bool(req.user.get("sources")),
                         "writable_fields": writable_fields,
                         "review_writable_fields": sum(len(values) for values in review_values),
                         "review_pending": totals["pending"], "review_counts": totals, "review_write_pending": write_pending})


@router.post("/api/organize/plan")
def organize_plan(req: Request):
    a = _area(req, req.json())
    return _submit(req, "organize_plan", _area_params(a), owner=req.json().get("owner"))


def _preview_state(j: dict) -> dict:
    core = common.app()
    params = json.loads(j["params"] or "{}")
    if params.get("discarded_at"):
        return {"stale": True, "reason": "discarded"}
    if not params.get("preview_snapshot") or not params["preview_snapshot"].get("indexed_files"):
        return {"stale": True, "reason": "older_version"}
    current = organize_snapshot(core, core.db, j["owner_id"], params)
    previous = params["preview_snapshot"]
    reason = next((key for key in ("scope", "analysis", "decisions", "files")
                   if current[key] != previous.get(key)), None)
    return {"stale": bool(reason), "reason": reason}


@router.get("/api/organize/preview")
def organize_preview(req: Request):
    db = need_db()
    owner = _analysis_owner(req)
    for j in db.query("SELECT * FROM jobs WHERE owner_id=? AND kind='organize_plan' AND status='completed' "
                      "ORDER BY id DESC", (owner,)):
        params = json.loads(j["params"] or "{}")
        if req.query.get("source_id") and params.get("source_id") != req.query["source_id"]:
            continue
        if not access.path_in_scope(common.app().settings.data_dir.as_posix(), req.user, params.get("root", "")):
            continue
        applied = db.query("SELECT result FROM jobs WHERE parent_job_id=? AND status='completed'", (j["id"],))
        if params.get("discarded_at") or any(json.loads(row["result"] or "{}").get("moved", 0) > 0 for row in applied):
            return JSONResponse({"preview": None})
        count = int(db.scalar("SELECT COUNT(*) FROM plan_items WHERE plan_job_id=?", (j["id"],)) or 0)
        return JSONResponse({"preview": {"id": j["id"], "date": j["finished_at"], "count": count, **_preview_state(j)}})
    return JSONResponse({"preview": None})


@router.post("/api/organize/preview/{id:int}/discard")
def discard_preview(req: Request):
    db = need_db()
    j = own_row(req, db.query_one("SELECT * FROM jobs WHERE id=?", (req.path_params["id"],)))
    if not _can_write_job(req, j):
        fail(403, "library_owner_only")
    if j["kind"] != "organize_plan" or j["owner_id"] != req.user["id"] and not is_admin(req):
        fail(404, "not_found")
    params = json.loads(j["params"] or "{}")
    params["discarded_at"] = utcnow()
    db.execute("UPDATE jobs SET params=? WHERE id=?", (json.dumps(params), j["id"]))
    return JSONResponse({"ok": True})


@router.post("/api/undo/{what}/plan")
def undo_plan(req: Request):
    what = req.path_params["what"]
    if what not in ("moves", "metadata"):
        fail(404, "not_found")
    body = req.json()
    params = {}
    if body.get("job_id") is not None:
        if not isinstance(body["job_id"], int) or isinstance(body["job_id"], bool) or body["job_id"] <= 0:
            fail(400, "invalid_value", field="job_id")
        job = own_row(req, need_db().query_one("SELECT * FROM jobs WHERE id=?", (body["job_id"],)))
        params["job_id"] = job["id"]
        if job["owner_id"] != req.user["id"] and not body.get("outside_sources"):
            fail(403, "library_owner_only")
    if body.get("outside_sources"):
        require(req, "reset_analysis")
        if what != "moves":
            fail(400, "invalid_value", field="outside_sources")
        params["outside_sources"] = True
    elif not req.user.get("sources"):
        fail(403, "library_owner_only")
    return _submit(req, "undo_moves_plan" if what == "moves" else "undo_meta_plan", params)


@router.post("/api/verify")
def start_verify(req: Request):
    scope = req.json().get("scope", "user")
    if scope == "all":
        require(req, "see_all_sources")
    elif scope != "user":
        fail(400, "invalid_value", field="scope")
    elif not req.user.get("sources"):
        fail(400, "source_not_assigned")
    return _submit(req, "verify", {"scope": scope})


@router.post("/api/review/plan")
def review_plan(req: Request):
    scope = req.json().get("scope", "user")
    if scope == "all":
        fail(403, "library_owner_only")
    elif scope != "user":
        fail(400, "invalid_value", field="scope")
    return _submit(req, "review_plan", {"scope": scope})


# --- plans (dry-run) and confirmation ------------------------------------------------------
@router.get("/api/plans/{id:int}")
def plan(req: Request):
    db = need_db()
    j = own_row(req, db.query_one("SELECT * FROM jobs WHERE id=?", (req.path_params["id"],)))
    off, lim = paging(req, 100, 500)
    owner = None if is_admin(req) else req.user["id"]
    where, args = "plan_job_id=?", [j["id"]]
    if owner:
        where += " AND owner_id=?"
        args.append(owner)
    if req.query.get("status"):
        where += " AND status=?"
        args.append(req.query["status"])
    items = db.query(f"SELECT * FROM plan_items WHERE {where} ORDER BY seq", args)
    if not is_admin(req):
        scoped_ids = {row["id"] for row in scoped_rows(req, db.query(
            "SELECT f.* FROM files f JOIN plan_items p ON p.file_id=f.id WHERE p.plan_job_id=?", (j["id"],)))}
        items = [item for item in items if item["file_id"] is None or item["file_id"] in scoped_ids]
    summary = []
    for it in items:
        key = (it["kind"], it["status"])
        found = next((s for s in summary if (s["kind"], s["status"]) == key), None)
        if found:
            found["n"] += 1
        else:
            summary.append({"kind": it["kind"], "status": it["status"], "n": 1})
    from ..services.moves import preview_disks
    try:
        disk_preview = preview_disks(common.app(), items)
    except PathError as exc:
        fail(400, exc.code)
    items = items[off:off + lim]
    out = []
    for it in items:
        p = json.loads(it["payload"] or "{}")
        comps = [{"src": disp(req, c["src"]), "dst": disp(req, c["dst"])} for c in p.get("companions", [])]
        fills = {k: {"value": v.get("value"), "from": v.get("from"), "source": v.get("source"), "tags": list(v.get("tags", {}))}
                 for k, v in (p.get("fills") or {}).items()}
        restore = list((p.get("restore") or {}).keys())
        keeper = db.query_one("SELECT cur_path FROM files WHERE id=?", (p["keeper_id"],)) if p.get("keeper_id") else None
        out.append({"id": it["id"], "kind": it["kind"], "file_id": it["file_id"], "src": disp(req, it["src"]),
                    "dst": disp(req, it["dst"]), "status": it["status"], "note": it["note"], "companions": comps,
                    "group_id": p.get("group_id"), "keeper": disp(req, keeper["cur_path"]) if keeper else None,
                    "fills": fills, "restore": restore, "renamed": p.get("renamed", False), "date": p.get("date")})
    applies = db.query("SELECT id, status FROM jobs WHERE parent_job_id=? ORDER BY id DESC", (j["id"],))
    preview = _preview_state(j) if j["kind"] == "organize_plan" else None
    unfiltered_total = int(db.scalar("SELECT COUNT(*) FROM plan_items WHERE plan_job_id=?" +
                                    (" AND owner_id=?" if owner else ""), (j["id"], owner) if owner else (j["id"],)) or 0)
    return JSONResponse({"job": _job_public(req, j), "items": out, "summary": summary, "apply_jobs": applies,
                         "preview": preview, "unfiltered_total": unfiltered_total, "disk": disk_preview,
                         "review_counts": _review_counts(_visible_reviews(req))[1],
                         "can_write": _can_write_job(req, j),
                         "can_confirm": _can_write_job(req, j) and j["status"] == "completed" and j["kind"] in APPLY_KIND
                         and any(row["status"] == "planned" and row["n"] > 0 for row in summary)
                         and not (preview and preview["stale"])})


@router.post("/api/plans/{id:int}/confirm")
def plan_confirm(req: Request):
    db = need_db()
    j = own_row(req, db.query_one("SELECT * FROM jobs WHERE id=?", (req.path_params["id"],)))
    if not _can_write_job(req, j):
        fail(403, "library_owner_only")
    items = db.query("SELECT owner_id,src,dst FROM plan_items WHERE plan_job_id=? AND status='planned'", (j["id"],))
    params = json.loads(j["params"] or "{}")
    if not params.get("outside_sources"):
        for item in items:
            require_file_owner(req, item)
    if j["kind"] not in APPLY_KIND or j["status"] != "completed":
        fail(409, "plan_not_ready")
    if j["kind"] == "dedupe_plan":
        from ..fsutil import DUPLICATES_FOLDER
        for item in items:
            subject = common.app().user(item["owner_id"])
            roots = [os.path.join(area["path"], DUPLICATES_FOLDER)
                     for area in access.areas(str(common.app().settings.data_dir), subject or {})
                     if is_within(item["src"], area["path"])]
            if not item["dst"] or not any(is_within(item["dst"], root) for root in roots):
                fail(409, "preview_stale")
    if not req.json().get("confirm"):
        fail(400, "confirmation_required")
    if j["kind"] == "dedupe_plan" and not db.scalar("SELECT COUNT(*) FROM plan_items WHERE plan_job_id=? AND status='planned'", (j["id"],)):
        fail(409, "no_duplicates")
    if not db.scalar("SELECT COUNT(*) FROM plan_items WHERE plan_job_id=? AND status='planned'", (j["id"],)):
        fail(409, "plan_not_ready")
    if j["kind"] == "organize_plan" and _preview_state(j)["stale"]:
        fail(409, "preview_stale")
    params = json.loads(j["params"] or "{}")
    if params.get("scope") in ("global", "all"):
        require(req, "see_all_sources" if j["kind"] == "review_plan" else "global_dedupe")
    running = db.query_one("SELECT id FROM jobs WHERE parent_job_id=? AND status IN ('queued','running')", (j["id"],))
    if running:
        fail(409, "already_running", job_id=running["id"])
    core = common.app()
    if core.maintenance:
        fail(503, "maintenance")
    if j["kind"] == "review_plan" and params.get("scope") == "all":
        owners = db.query("SELECT DISTINCT owner_id FROM plan_items WHERE plan_job_id=? AND status='planned'", (j["id"],))
        if not owners:
            fail(409, "plan_not_ready")
        ids = [core.jobs.submit_with_status("metadata_apply", owner["owner_id"], {"plan_job_id": j["id"]},
                                           parent_job_id=j["id"])[0] for owner in owners]
        return JSONResponse({"job_id": ids[0], "job_ids": ids}, 202)
    jid, existing = core.jobs.submit_with_status(
        APPLY_KIND[j["kind"]], j["owner_id"],
        {"plan_job_id": j["id"], "outside_sources": bool(params.get("outside_sources")),
         "all_owners": params.get("scope") in ("global", "all")}, parent_job_id=j["id"])
    return JSONResponse({"job_id": jid, "existing": existing}, 200 if existing else 202)


# --- review -----------------------------------------------------------------------------
def _review_row(req: Request, r: dict, full: bool = False) -> dict:
    db = common.app().db
    r = review_state.canonical(db, r)
    f = db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)) if r["file_id"] else None
    if not is_admin(req) and f and not access.file_in_scope(common.app().settings.data_dir.as_posix(), req.user, f):
        fail(404, "not_found")
    out = {"id": r["id"], "kind": r["kind"], "status": review_state.status(r), "created_at": r["created_at"],
           "can_write": access.can_change_file(common.app().settings.data_dir.as_posix(), req.user, f),
           "skipped_at": r.get("skipped_at"),
           "details": json.loads(r["details"] or "{}"), "proposals": json.loads(r["proposals"] or "[]"),
           "decision": json.loads(r["decision"]) if r["decision"] else None, "file_id": r["file_id"]}
    out["user"] = (common.app().user(r["owner_id"]) or {}).get("username", "")
    out.update(decision_source=r["decision_source"], decision_timezone=r["decision_timezone"],
               recheck_reason=r["recheck_reason"], library_timezone=common.app().library_timezone,
               applied=bool(r["applied"] or f and f["phase_org"] == "done"))
    if review_state.status(r) == "decided":
        decision = out["decision"] or {}
        out["decision_kind"] = decision.get("confirmation") or (
            "kept" if r["status"] == "kept" else "date" if decision.get("date") else "fields")
    for k in ("path", "src", "dst"):
        if isinstance(out["details"].get(k), str):
            out["details"][k] = disp(req, out["details"][k])
    if out["details"].get("fields"):
        for cands in out["details"]["fields"].values():
            for c in cands:
                c.pop("offset", None) if c.get("offset") is None else None
    if f:
        out["file"] = {"id": f["id"], "name": f["name"], "path": disp(req, f["cur_path"]), "folder": disp(req, os.path.dirname(f["cur_path"])),
                       "origin": disp(req, f["orig_path"]), "media_kind": f["media_kind"], "size": f["size"],
                       "chosen_date": f["chosen_date"], "chosen_date_source": f["chosen_date_source"], "date_flags": f["date_flags"],
                       "present": bool(f["present"]), "duration": f.get("duration_s")}
        username = out["user"]
        folder = out["file"]["folder"]
        if folder and username and folder != username and not folder.startswith(username + "/"):
            out["file"]["folder"] = username + "/" + folder
        if full:
            out["fields"] = field_table(f)
            offset = next((c["value"] for row in out["fields"] if row["field"] == "offset" for c in row["candidates"]), None)
            out["date_candidates"] = [date_candidate({**c, "offset": c.get("offset") or offset}, common.app().library_timezone)
                                      for row in out["fields"] if row["field"] in ("datetime_original", "create_date")
                                      for c in row["candidates"]]
            out["proposals"] = [mtime_proposal(f, common.app().library_timezone) if p.get("origin") == "mtime_utc" else p
                                for p in out["proposals"]]
            if r["recheck_reason"]:
                out["recheck_proposal"] = mtime_proposal(f, common.app().library_timezone)
    return out


@router.get("/api/review")
def review_list(req: Request):
    db = need_db()
    off, lim = table_paging(req)
    st = req.query.get("status", "pending")
    rows = _visible_reviews(req)
    counts, totals = _review_counts(rows)
    population = _analysis_population(req, _latest_analysis(req), rows, totals)
    statuses = {"pending", "skipped", "needs_recheck"} if st == "pending" else {st}
    rows = [row for row in rows if (st == "all" or review_state.status(row) in statuses)
            and (not req.query.get("kind") or row["kind"] == req.query["kind"])]
    if req.query.get("search"):
        term = req.query["search"].casefold()
        rows = [row for row in rows if term in os.path.basename(row["cur_path"]).casefold()]
    page = rows[off:None if lim is None else off + lim]
    return JSONResponse({"items": [_review_row(req, r) for r in page], "total": len(rows),
                         "counts": counts, "review_counts": totals, "population": population,
                         "fields": FIELDS, "writable": sorted(WRITABLE)})


def _visible_reviews(req: Request, compact: bool = False) -> list[dict]:
    owner = _analysis_owner(req)
    library_where, library_args = access.library_filter(common.app(), owner, "f.cur_path", "f.owner_id")
    columns = ("r.id,r.owner_id,r.file_id,r.kind,r.status,r.decision,r.applied,r.recheck_reason,r.skipped_at"
               if compact else "r.*,f.meta_read,f.media_kind,f.ext")
    rows = need_db().query(f"SELECT {columns}, f.cur_path FROM review_items r JOIN files f ON f.id=r.file_id "
                          f"AND f.owner_id=r.owner_id WHERE f.present=1 AND {library_where} "
                          "AND f.media_kind IN ('image','video') AND f.status<>'dup_moved' ORDER BY r.id", library_args)
    return review_state.active([row for row in rows if is_admin(req) or access.file_in_scope(common.app().settings.data_dir.as_posix(), req.user, row)])


def _review_counts(rows: list[dict]) -> tuple[dict, dict]:
    counts = {}
    for row in rows:
        state = review_state.status(row)
        counts[state] = counts.get(state, 0) + 1
    return counts, {"total": len(rows), "decided": counts.get("decided", 0),
                    "pending": sum(counts.get(s, 0) for s in ("pending", "skipped", "needs_recheck")),
                    "needs_recheck": counts.get("needs_recheck", 0)}


def _analysis_population(req: Request, latest: dict | None, reviews: list[dict], totals: dict) -> dict | None:
    if not latest:
        return None
    owner = _analysis_owner(req)
    library_where, library_args = access.library_filter(common.app(), owner)
    files = need_db().query("SELECT id,owner_id,cur_path,chosen_date,date_flags,chosen_date_source,phase_meta,phase_hash "
                            f"FROM files WHERE present=1 AND {library_where} "
                            "AND media_kind IN ('image','video') AND status<>'dup_moved'", library_args)
    if not is_admin(req):
        files = scoped_rows(req, files)
    review_ids = {row["file_id"] for row in reviews}
    reliable = sum(1 for row in files if row["id"] not in review_ids and row["chosen_date"]
                   and not row["date_flags"] and row["chosen_date_source"] not in ("mtime_utc", "filesystem_mtime", "unknown"))
    analysed = sum(row["phase_meta"] in ("analysed", "done", "error") for row in files)
    result = json.loads(latest["result"] or "{}")
    return {"analysed": analysed, "not_analysed": len(files) - analysed,
            "analysis_unreadable": int((result.get("scan") or {}).get("unreadable", 0)),
            "unreadable": sum(row["phase_meta"] == "error" or row["phase_hash"] == "error" for row in files),
            "unreadable_paths": [disp(req, row["cur_path"]) for row in files
                                 if row["phase_meta"] == "error" or row["phase_hash"] == "error"][:3],
            "analysis_job_id": latest["id"],
            "current": len(files), "reliable": reliable, "review_files": len(review_ids),
            "other": len(files) - reliable - len(review_ids), **totals}


def _ready_organize_preview(req: Request, owner: str | None) -> dict | None:
    db, core = need_db(), common.app()
    where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    from ..services.moves import indexed_snapshot
    for job in db.query(f"SELECT * FROM jobs WHERE {where} AND kind='organize_plan' AND status='completed' ORDER BY id DESC", args):
        params = json.loads(job["params"] or "{}")
        snapshot = params.get("preview_snapshot") or {}
        subject = core.user(job["owner_id"])
        if not subject or not any(area["id"] == params.get("source_id") for area in
                                  access.areas(core.settings.data_dir.as_posix(), subject)):
            continue
        if params.get("discarded_at") or not snapshot.get("indexed_files"):
            continue
        current = indexed_snapshot(core, db, job["owner_id"], params)
        if any(current[key] != snapshot.get(key) for key in current):
            continue
        if db.scalar("SELECT COUNT(*) FROM jobs WHERE parent_job_id=? AND status IN ('queued','running','completed')", (job["id"],)):
            continue
        count = int(db.scalar("SELECT COUNT(*) FROM plan_items WHERE plan_job_id=? AND status='planned'", (job["id"],)) or 0)
        if count:
            return {"id": job["id"], "count": count}
    return None


@router.get("/api/counters")
def counters(req: Request):
    """Current scoped snapshots only: no disk traversal, media reads or metrics."""
    db = need_db()
    owner = _analysis_owner(req)
    where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    analysis = _result_status(req)
    running = bool(db.scalar(f"SELECT COUNT(*) FROM jobs WHERE {where} AND kind='analyze_library' "
                             "AND status IN ('queued','running','paused','interrupted')", args))
    active_jobs = int(db.scalar(f"SELECT COUNT(*) FROM jobs WHERE {where} AND status IN ('queued','running')", args) or 0)
    result = {"scope": req.query.get("scope", "user"), "analysed": analysis["exists"],
              "analyzing": running, "duplicates": 0, "metadata": 0, "organize": False, "jobs": active_jobs}
    if analysis["exists"] and not running:
        rows = _visible_reviews(req, compact=True)
        file_where, file_args = access.library_filter(common.app(), owner, "f.cur_path", "f.owner_id")
        groups = int(db.scalar(
            "SELECT COUNT(*) FROM (SELECT g.id FROM dup_groups g JOIN files f ON "
            "f.owner_id=g.owner_id AND f.size=g.size AND f.sha256=g.sha256 "
            f"WHERE g.status='pending' AND g.scope<>'global' AND {file_where} AND f.present=1 "
            "AND f.media_kind IN ('image','video') AND f.status<>'dup_moved' GROUP BY g.id "
            "HAVING COUNT(*)>1 AND MAX(CASE WHEN f.id=g.keeper_file_id THEN 1 ELSE 0 END)=1) scoped_groups",
            file_args) or 0)
        result.update(duplicates=groups,
                      metadata=len({row["file_id"] for row in rows if review_state.status(row) != "decided"}),
                      organize=bool(_ready_organize_preview(req, owner)))
    return JSONResponse(result)


@router.get("/api/dashboard")
def dashboard(req: Request):
    from .app import system_info_data, admin_system_data

    db, core = need_db(), common.app()
    req.query.setdefault("scope", req.user.get("preferences", {}).get("scope", "all") if is_admin(req) else "user")
    owner = _analysis_owner(req)
    where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    file_where, file_args = access.library_filter(core, owner)
    status = _result_status(req)
    latest = _latest_analysis(req)
    reviews = _visible_reviews(req, compact=True)
    population = _analysis_population(req, latest, reviews, _review_counts(reviews)[1])
    rows = db.query(f"SELECT media_kind,COUNT(*) AS n,SUM(size) AS bytes FROM files WHERE {file_where} "
                    "AND present=1 GROUP BY media_kind", file_args)
    dup = duplicate_results(req, summary_only=True)
    jobs = {row["status"]: int(row["n"]) for row in db.query(
        f"SELECT status,COUNT(*) AS n FROM jobs WHERE {where} GROUP BY status", args)}
    since = datetime.fromtimestamp(time.time() - 86400, timezone.utc).isoformat().replace("+00:00", "Z")
    jobs["completed_24h"] = int(db.scalar(f"SELECT COUNT(*) FROM jobs WHERE {where} AND status='completed' AND finished_at>=?",
                                        (*args, since)) or 0)
    years = db.query(f"SELECT SUBSTR(chosen_date,1,4) AS year,media_kind,COUNT(*) AS n FROM files WHERE {file_where} "
                     "AND present=1 AND chosen_date IS NOT NULL AND media_kind IN ('image','video') "
                     "GROUP BY SUBSTR(chosen_date,1,4),media_kind ORDER BY year", file_args)
    types = db.query(f"SELECT CASE WHEN LOWER(ext) IN ('jpg','jpeg','.jpg','.jpeg') THEN 'JPG' "
                     "WHEN LOWER(ext) IN ('heic','heif','.heic','.heif') THEN 'HEIC' WHEN LOWER(ext) IN ('mp4','mov','.mp4','.mov') THEN 'MP4/MOV' "
                     f"ELSE 'Other' END AS type,COUNT(*) AS n FROM files WHERE {file_where} AND present=1 GROUP BY type", file_args)
    if types:
        types = [{"type": name, "n": next((row["n"] for row in types if row["type"] == name), 0)}
                 for name in ("JPG", "HEIC", "MP4/MOV", "Other")]
    extract = lambda field: (f"json_extract(meta_read,'$.fields.{field}.candidates[0].value')" if db.kind == "sqlite" else
                             f"JSON_UNQUOTE(JSON_EXTRACT(meta_read,'$.fields.{field}.candidates[0].value'))")
    cameras = db.query(f"SELECT {extract('make')} AS make,{extract('model')} AS model,COUNT(*) AS n FROM files WHERE {file_where} "
                       f"AND present=1 AND meta_read IS NOT NULL GROUP BY {extract('make')},{extract('model')} "
                       "ORDER BY n DESC LIMIT 10", file_args)
    cameras = [row for row in cameras if row["make"] or row["model"]]
    metrics = system_info_data(req)
    users = core.vault.snapshot()["users"]
    if owner:
        source_ids = {source["id"] for source in (core.user(owner) or {}).get("sources", [])}
        metrics["disks"] = [disk for disk in metrics["disks"] if disk["source_id"] in source_ids]
    for disk in metrics["disks"]:
        disk["owner"] = disk["label"].split(": ", 1)[0] if is_admin(req) else req.user["username"]
    manifest_rows = _manifest_rows(req)
    operation_where, operation_args = access.library_filter(core, owner, "new_path", include_destinations=True)
    current_manifest = {row["id"] for row in db.query(f"SELECT id FROM manifest WHERE {operation_where}", operation_args)}
    if owner:
        manifest_rows = [row for row in manifest_rows if row["id"] in current_manifest]
    operations, _ = _report_operations(req, owner, manifest_rows, current_manifest)
    if owner:
        operations = [operation for operation in operations if operation["count"]]
    operations = [{**operation, "job_id": operation["id"], "action": operation["type"], "n": operation["count"]}
                  for operation in operations[:5]]
    preview = _ready_organize_preview(req, owner)
    audit_rows = core.vault.snapshot().get("audit", [])
    groups = core.vault.snapshot().get("groups", {})
    locked = lambda user: not user.get("active", True) or any(not groups.get(group, {}).get("active", True) for group in user.get("groups", [])) or core.limiter.retry_after(["user:" + user["username"].lower()]) > 0
    admin_users = {"total": len(users), "active": sum(not locked(u) for u in users.values()),
                   "disabled": sum(locked(u) for u in users.values()),
                   "failed_24h": sum(row["event"] == "LOGIN_FAILED" and row["ts"] >= since for row in audit_rows)} if is_admin(req) else None
    return JSONResponse({"scope": req.query["scope"], "analysis_status": status,
                         "files": {"total": sum(row["n"] for row in rows), "photos": sum(row["n"] for row in rows if row["media_kind"] == "image"),
                                   "videos": sum(row["n"] for row in rows if row["media_kind"] == "video")},
                         "duplicates": {"groups": dup["total"], "recoverable": dup["recoverable"]},
                         "metadata": population, "preview": preview, "libraries": metrics["disks"], "data_volume": metrics["volumes"]["data"],
                         "jobs": jobs, "users": admin_users, "system": admin_system_data(req, metrics) if is_admin(req) else None,
                         "years": years, "undated": int(db.scalar(f"SELECT COUNT(*) FROM files WHERE {file_where} AND present=1 AND chosen_date IS NULL",
                                                                file_args) or 0),
                         "types": types, "cameras": cameras, "operations": operations})


@router.get("/api/review/{id:int}")
def review_get(req: Request):
    db = need_db()
    r = own_row(req, db.query_one("SELECT * FROM review_items WHERE id=?", (req.path_params["id"],)))
    r = review_state.canonical(db, r)
    if not is_admin(req):
        scoped_file(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)))
    out = _review_row(req, r, full=True)
    nxt = _next_review(req, r["owner_id"], r["id"])
    out["next_id"] = nxt["id"] if nxt else None
    return JSONResponse(out)


def validate_fields(fields: dict) -> dict:
    clean = {}
    for k, v in (fields or {}).items():
        if k not in WRITABLE:
            fail(400, "unknown_field", field=k)
        if v in (None, ""):
            continue                                  # empty stays empty
        v = str(v).strip()
        if k in ("datetime_original", "create_date"):
            p = parse_dt(v.replace("T", " ") if len(v) > 10 else v + " 00:00:00")
            if not p:
                fail(400, "invalid_date", field=k)
            v = p[0]
        elif k == "gps":
            parts = [x.strip() for x in v.split(",")]
            try:
                lat, lon = float(parts[0]), float(parts[1])
            except (ValueError, IndexError):
                fail(400, "invalid_coordinates", field=k)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                fail(400, "invalid_coordinates", field=k)
            v = f"{lat:.6f},{lon:.6f}"
        elif k == "offset":
            import re
            if not re.match(r"^[+\-](0\d|1[0-4]):[0-5]\d$", v):
                fail(400, "invalid_offset", field=k)
        elif k == "orientation":
            if v not in [str(i) for i in range(1, 9)]:
                fail(400, "invalid_orientation", field=k)
        elif len(v) > 2000:
            fail(400, "too_long", field=k)
        clean[k] = v
    return clean


@router.post("/api/review/{id:int}")
def review_decide(req: Request):
    db = need_db()
    r = own_row(req, db.query_one("SELECT * FROM review_items WHERE id=?", (req.path_params["id"],)))
    r = review_state.canonical(db, r)
    require_file_owner(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)))
    if not is_admin(req):
        scoped_file(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)))
    if r["owner_id"] != req.user["id"] and not is_admin(req):
        fail(404, "not_found")
    f = db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],))
    if r["applied"] or f and f["phase_org"] == "done":
        fail(409, "already_applied")
    body = req.json()
    action = body.get("action")
    if action not in ("save", "skip", "keep"):
        fail(400, "bad_action")
    if action == "skip" and review_state.status(r) not in ("pending", "skipped"):
        fail(409, "bad_action")
    fields = validate_fields(body.get("fields") or {}) if action == "save" else {}
    date = fields.get("datetime_original") or fields.get("create_date")
    if action == "save" and body.get("date"):
        p = parse_dt(str(body["date"]).replace("T", " "))
        if not p:
            fail(400, "invalid_date", field="date")
        date = p[0]
    source, applied_timezone = "manual", None
    provenance = {k: {"source": "manual", "timezone": None} for k in fields}
    selected = body.get("proposal")
    if action == "save" and selected is not None:
        if not f or not isinstance(selected, dict):
            fail(400, "invalid_proposal")
        candidates = _review_row(req, r, full=True)
        choices = candidates.get("date_candidates", []) + candidates["proposals"]
        if candidates.get("recheck_proposal"):
            choices.append(candidates["recheck_proposal"])
        match = next((c for c in choices if c.get("source", c.get("origin")) == selected.get("source")
                      and c["value"] == date and c.get("tag") == selected.get("tag")), None)
        if not match:
            fail(400, "invalid_proposal")
        source, applied_timezone = match.get("source", match.get("origin", "other")), match.get("timezone")
        for k in ("datetime_original", "create_date"):
            if fields.get(k) == date:
                provenance[k] = {"source": source, "timezone": applied_timezone}
    scope = body.get("scope", "item")
    targets = [r]
    if scope == "folder" and r.get("group_key"):
        targets = db.query("SELECT * FROM review_items WHERE owner_id=? AND status='pending' AND group_key=? AND kind=?",
                           (r["owner_id"], r["group_key"], r["kind"]))
        if r not in targets:
            targets.append(r)
    elif scope == "group" and r["file_id"]:
        f = db.query_one("SELECT dup_group_id, primary_file_id FROM files WHERE id=?", (r["file_id"],))
        ids = [r["file_id"]]
        if f and f["dup_group_id"]:
            ids += [x["id"] for x in db.query("SELECT id FROM files WHERE dup_group_id=?", (f["dup_group_id"],))]
        targets = [x for x in db.query("SELECT * FROM review_items WHERE owner_id=? AND status='pending' AND kind=?", (r["owner_id"], r["kind"]))
                   if x["file_id"] in ids] or [r]
    status = {"save": "saved", "skip": "pending", "keep": "kept"}[action]
    decision = {"fields": fields, "date": date, "offset": fields.get("offset"), "scope": scope,
                "source": source, "timezone": applied_timezone}
    if r["recheck_reason"] and action == "save" and date:
        decision["confirmation"] = "accepted" if selected else "stored" if date == json.loads(r["decision"] or "{}").get("date") else "date"
    if date:
        provenance["date"] = {"source": source, "timezone": applied_timezone}
    with db.transaction():
        updated = 0
        for t in targets:
            target_file = db.query_one("SELECT * FROM files WHERE id=?", (t["file_id"],))
            if t["applied"] or target_file and target_file["phase_org"] == "done":
                continue
            if not is_admin(req) and target_file and not access.file_in_scope(common.app().settings.data_dir.as_posix(), req.user, target_file):
                continue
            if t["recheck_reason"] and (action != "save" or not date):
                continue
            if action == "skip":
                if review_state.status(t) not in ("pending", "skipped"):
                    continue
                db.execute("UPDATE review_items SET status='pending', skipped_at=? WHERE id=?", (utcnow(), t["id"]))
            else:
                db.execute("UPDATE review_items SET status=?, decision=?, decided_by=?, decided_at=?, decision_source=?, "
                           "decision_timezone=?, decision_provenance=?, recheck_reason=NULL, skipped_at=NULL WHERE id=?",
                           (status, json.dumps(decision, ensure_ascii=False), req.user["id"], utcnow(), source,
                            applied_timezone, json.dumps(provenance), t["id"]))
            updated += 1
            if action == "save" and date and t["file_id"]:
                db.execute("UPDATE files SET chosen_date=?, chosen_date_source='review', date_flags='', updated_at=? WHERE id=?",
                           (date, utcnow(), t["file_id"]))
            if t["file_id"]:
                f = db.query_one("SELECT cur_path FROM files WHERE id=?", (t["file_id"],))
                from ..db.manager import log
                log(db, "REVIEW_SKIPPED" if action == "skip" else "REVIEW_DECIDED",
                    owner_id=t["owner_id"], actor=req.user["username"], decision=status, path=(f or {}).get("cur_path"))
    nxt = _next_review(req, r["owner_id"], r["id"]) or _next_review(req, r["owner_id"], 0)
    return JSONResponse({"ok": True, "updated": updated, "next_id": nxt["id"] if nxt else None})


def _next_review(req: Request, owner: str, after: int) -> dict | None:
    db = need_db()
    for row in _visible_reviews(req):
        if row["owner_id"] == owner and row["id"] > after and review_state.status(row) in ("pending", "skipped", "needs_recheck"):
            return {"id": row["id"]}
    return None


@router.post("/api/review/{id:int}/reopen")
def review_reopen(req: Request):
    db = need_db()
    r = own_row(req, db.query_one("SELECT * FROM review_items WHERE id=?", (req.path_params["id"],)))
    r = review_state.canonical(db, r)
    require_file_owner(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)))
    if not is_admin(req):
        scoped_file(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],)))
    f = db.query_one("SELECT phase_org FROM files WHERE id=?", (r["file_id"],))
    if r["applied"] or f and f["phase_org"] == "done":
        fail(409, "already_applied")
    db.execute("UPDATE review_items SET status='pending', skipped_at=NULL WHERE id=?", (r["id"],))
    if r["kind"] in review_state.METADATA_KINDS:
        db.execute("UPDATE review_items SET status='pending', skipped_at=NULL WHERE owner_id=? AND file_id=? "
                   "AND kind IN ('meta_conflict','no_date','date_utc') AND status='pending' AND skipped_at IS NOT NULL",
                   (r["owner_id"], r["file_id"]))
    return JSONResponse({"ok": True})


def _preview_response(req: Request, f: dict):
    core = common.app()
    pv = core.settings_section("previews")
    status, path = ensure_preview(core.settings.ffmpeg, core.settings.cache_dir, f,
                                  int(pv.get("transcode_height", 720)), int(pv.get("crf", 28)),
                                  core.settings.preview_cache_max_bytes)
    if req.query.get("probe"):
        return JSONResponse({"status": status, "media_kind": f["media_kind"]})
    if status == "original":
        return file_response(f["cur_path"], req)
    if status == "ready":
        return file_response(path, req, "video/mp4" if f["media_kind"] == "video" else "image/jpeg")
    return JSONResponse({"status": "pending"}, 202)


@router.get("/api/review/{id:int}/preview")
def review_preview(req: Request):
    db = need_db()
    r = own_row(req, db.query_one("SELECT * FROM review_items WHERE id=?", (req.path_params["id"],)))
    f = scoped_file(req, db.query_one("SELECT * FROM files WHERE id=?", (r["file_id"],))) if r["file_id"] else None
    if not f:
        fail(404, "not_found")
    return _preview_response(req, f)


# --- files (originals and previews, permission-checked) -------------------------------------
def _file(req: Request) -> dict:
    db = need_db()
    f = scoped_file(req, db.query_one("SELECT * FROM files WHERE id=?", (req.path_params["id"],)))
    core = common.app()
    try:
        access.check_path_allowed(core.settings.data_dir.as_posix(), req.user, f["cur_path"])
    except PathError:
        fail(404, "not_found")
    return f


@router.get("/api/files/{id:int}/content")
def file_content(req: Request):
    f = _file(req)
    return file_response(f["cur_path"], req)


@router.get("/api/files/{id:int}/preview")
def file_preview(req: Request):
    f = _file(req)
    return _preview_response(req, f)


# --- report, logs, manifest ---------------------------------------------------------------------
@router.get("/api/report")
def report(req: Request):
    db = need_db()
    req.query.setdefault("scope", req.user.get("preferences", {}).get("scope", "all") if is_admin(req) else "user")
    owner = _analysis_owner(req)
    w, a = ("owner_id=?", [owner]) if owner else ("1=1", [])
    library_where, library_args = access.library_filter(common.app(), owner)
    files = scoped_rows(req, db.query(f"SELECT * FROM files WHERE {library_where}", library_args))
    review_rows = _visible_reviews(req)
    review_ids = {row["file_id"] for row in review_rows if review_state.status(row) != "decided"}
    duplicate_ids = set()
    data_dir = common.app().settings.data_dir.as_posix()
    allowed_ids = {f["id"] for f in files}
    for g in db.query("SELECT * FROM dup_groups WHERE status='pending' AND scope<>'global'" + (" AND owner_id=?" if owner else ""),
                      (owner,) if owner else ()):
        members = [m for m in group_members(db, g, include_metadata=False) if m["id"] in allowed_ids and m["status"] != "dup_moved"]
        if len(members) > 1 and any(m["id"] == g["keeper_file_id"] for m in members):
            duplicate_ids.update(m["id"] for m in members if m["id"] != g["keeper_file_id"])
    by_status = []
    for f in files:
        if not f["present"]:
            continue
        file_status = "duplicate" if f["id"] in duplicate_ids else "review" if f["id"] in review_ids else f["status"]
        if file_status == "duplicate" and f["id"] not in duplicate_ids:
            file_status = "unique"
        if file_status == "review" and f["id"] not in review_ids:
            file_status = "normalized" if f["phase_meta"] == "done" else "unique"
        found = next((x for x in by_status if x["status"] == file_status and x["media_kind"] == f["media_kind"]), None)
        if found:
            found["n"] += 1
            found["bytes"] += f["size"]
        else:
            by_status.append({"status": file_status, "media_kind": f["media_kind"], "n": 1, "bytes": f["size"]})
    manifest_rows = _manifest_rows(req)
    current_where, current_args = access.library_filter(common.app(), owner, "new_path", include_destinations=True)
    current_manifest = {row["id"] for row in db.query(f"SELECT id FROM manifest WHERE {current_where}", current_args)}
    outside_rows = [row for row in manifest_rows if row["id"] not in current_manifest] if is_admin(req) else []
    manifest = []
    for m in manifest_rows:
        found = next((x for x in manifest if x["action"] == m["action"]), None)
        if found:
            found["n"] += 1
            found["undone"] += 1 if m["undone_at"] else 0
        else:
            manifest.append({"action": m["action"], "n": 1, "undone": 1 if m["undone_at"] else 0})
    review_rows = [r for r in db.query(f"SELECT * FROM review_items WHERE {w}", a) if r["file_id"] in allowed_ids]
    review = []
    for r in review_state.active(review_rows):
        state = review_state.status(r)
        found = next((x for x in review if x["status"] == state), None)
        if found:
            found["n"] += 1
        else:
            review.append({"status": state, "n": 1})
    duplicate_groups = 0
    recoverable = 0
    data_dir = common.app().settings.data_dir.as_posix()
    for g in db.query("SELECT * FROM dup_groups WHERE status='pending'" + (" AND scope=?" if owner else ""),
                      [f"user:{owner}"] if owner else []):
        if g["scope"] == "global":
            continue
        members = group_members(db, g, None if is_admin(req) else req.user, data_dir if not is_admin(req) else None)
        members = [m for m in members if m["id"] in allowed_ids and m["status"] != "dup_moved"]
        if len(members) > 1 and any(m["id"] == g["keeper_file_id"] for m in members):
            duplicate_groups += 1
            recoverable += g["size"] * (len(members) - 1)
    missing = sum(1 for f in files if not f["present"])
    ordered, operation_counts = _report_operations(req, owner, manifest_rows, current_manifest)
    verification = db.query_one("SELECT id,finished_at,result,params FROM jobs WHERE kind='verify' AND status='completed'" +
                                (" AND owner_id=?" if owner else "") + " ORDER BY id DESC LIMIT 1", (owner,) if owner else ())
    last_verification = ({"id": verification["id"], "date": verification["finished_at"],
                          **_verification_public(json.loads(verification["result"] or "{}"),
                                                 json.loads(verification["params"] or "{}").get("scope", "user"))} if verification else None)
    return JSONResponse({"files": by_status, "manifest": manifest, "review": review, "missing": int(missing or 0),
                         "manifest_count": len(manifest_rows), "operation_counts": operation_counts,
                         "last_verification": last_verification,
                         "outside_sources": {"count": len(outside_rows), "operations": [op for op in ordered if op["outside_sources"]]},
                         "no_sources": _result_status(req)["no_sources"],
                         "completed_steps": ([1] if _latest_analysis(req) else []) +
                             ([2] if any(row["action"] in ("metadata", "dup_move") for row in manifest_rows) else []) +
                             ([3] if any(row["action"] == "move" and not row["undone_at"] for row in manifest_rows) else []),
                         "review_counts": _review_counts(_visible_reviews(req))[1],
                         "operations": ordered,
                         "duplicates": {"groups": duplicate_groups, "recoverable": recoverable}})


def _report_operations(req: Request, owner: str | None, manifest_rows: list[dict],
                       current_manifest: set) -> tuple[list[dict], dict]:
    """Canonical operations for both Home and History, including outside-source history."""
    db = need_db()
    w, a = ("owner_id=?", [owner]) if owner else ("1=1", [])
    operations = {}
    for m in manifest_rows:
        if m["action"] not in ("move", "dup_move", "metadata"):
            continue
        key = (m["job_id"], m["action"], m["owner_id"])
        if key not in operations:
            user = common.app().user(m["owner_id"])
            operations[key] = {"id": m["job_id"], "type": m["action"], "date": m["created_at"],
                               "owner_id": m["owner_id"], "user": user["username"] if user else m["owner_id"],
                               "count": 0, "undone": 0, "outside_sources": False, "can_undo": True, "undo_reason": None}
        operations[key]["count"] += 1
        operations[key]["undone"] += int(bool(m["undone_at"]))
        operation = operations[key]
        operation["outside_sources"] = operation["outside_sources"] or m["id"] not in current_manifest
        from ..services.undo import later_dependency
        can_write = (m["owner_id"] == req.user["id"] and m["id"] in current_manifest or
                     req.user["role"] == "admin" and m["id"] not in current_manifest and m["action"] != "metadata")
        if not can_write:
            operation.update(can_undo=False, undo_reason="library_owner_only")
        elif not m["undone_at"] and later_dependency(db, m):
            operation.update(can_undo=False, undo_reason="undo_dependency")
    kinds = {"organize_apply": "move", "dedupe_apply": "dup_move", "metadata_apply": "metadata"}
    for job in db.query(f"SELECT id,kind,owner_id,created_at,status FROM jobs WHERE {w} "
                        "AND kind IN ('organize_apply','dedupe_apply','metadata_apply')", a):
        key = (job["id"], kinds[job["kind"]], job["owner_id"])
        if key not in operations:
            user = common.app().user(job["owner_id"])
            operations[key] = {"id": job["id"], "type": kinds[job["kind"]], "date": job["created_at"] or "",
                               "owner_id": job["owner_id"], "user": user["username"] if user else job["owner_id"],
                               "count": 0, "undone": 0, "outside_sources": False, "can_undo": False, "undo_reason": None}
    operation_counts = dict(done=0, undone=0, failed=0, in_progress=0)
    for operation in operations.values():
        job = db.query_one("SELECT status FROM jobs WHERE id=?", (operation["id"],))
        state = "undone" if operation["count"] and operation["undone"] == operation["count"] else (
            "failed" if job and job["status"] == "failed" else "in_progress" if job and job["status"] in
            ("queued", "running", "paused", "interrupted") else "done")
        operation["status"] = state
        operation_counts[state] += 1
        if state == "undone":
            operation.update(can_undo=False, undo_reason="already_applied")
    ordered = sorted(operations.values(), key=lambda op: (op["date"], op["id"]), reverse=True)
    return ordered, operation_counts


@router.get("/api/logs")
def logs(req: Request):
    off, lim = table_paging(req, 1000)
    rows = _log_rows(req, include_event=False)
    counts = dict.fromkeys(sorted(EVENTS), 0)
    for row in rows:
        counts[row["event"]] = counts.get(row["event"], 0) + 1
    if not is_admin(req):
        counts = {code: count for code, count in counts.items() if count}
    selected = req.query.get("event")
    if selected:
        rows = [row for row in rows if row["event"] == selected]
    out = {"items": rows[off:None if lim is None else off + lim], "total": len(rows),
           "all_total": len(_log_rows(req, filtered=False)), "event_counts": counts}
    if is_admin(req):
        out["users"] = [{"id": user["id"], "username": user["username"]}
                        for user in common.app().vault.snapshot()["users"].values()]
        if req.query.get("owner") and req.query["owner"] != "__system__":
            visible_ids = {row["id"] for row in _log_rows(req, enforce_user_scope=True)}
            out["not_visible"] = sum(row["id"] not in visible_ids for row in rows)
    return JSONResponse(out)


def _log_rows(req: Request, include_event: bool = True, filtered: bool = True, export: bool = False,
              enforce_user_scope: bool = False) -> list[dict]:
    db = need_db()
    where, args = ["1=1"], []
    owner = owner_filter(req) if filtered else None if is_admin(req) else req.user["id"]
    if owner:
        if owner == "__system__":
            where.append("COALESCE(r.owner_id,j.owner_id,r.actor) IS NULL")
        else:
            where.append("COALESCE(r.owner_id,j.owner_id,r.actor)=?")
            args.append(owner)
    for k in ("job_id", "event", "level"):
        if not filtered:
            continue
        if k == "event" and not include_event:
            continue
        if req.query.get(k):
            where.append(f"r.{k}=?")
            if k == "job_id":
                try:
                    args.append(int(req.query[k]))
                except ValueError:
                    fail(400, "invalid_value", field=k)
            else:
                args.append(req.query[k])
    w = " AND ".join(where)
    rows = db.query(f"SELECT r.id,r.ts,r.level,r.event,r.message,r.params,r.job_id,r.owner_id,r.actor,"
                    f"j.owner_id AS job_owner,j.kind AS job_kind,j.params AS job_params "
                    f"FROM run_log r LEFT JOIN jobs j ON j.id=r.job_id WHERE {w} ORDER BY r.id DESC", args)
    subject = common.app().user(owner) if owner and owner != "__system__" else None
    if owner and (not is_admin(req) or enforce_user_scope):
        visible = []
        for r in rows:
            event_owner = r["owner_id"] or r["job_owner"] or r["actor"]
            if event_owner != (None if owner == "__system__" else owner):
                continue
            if owner == "__system__":
                visible.append(r)
                continue
            if not subject:
                continue
            if access.is_admin_role(subject):
                visible.append(r)
                continue
            if not r["event"].startswith(("JOB_", "ANALYSIS_", "FILE_", "DUP_", "MOVE_", "META_", "REVIEW_",
                                          "UNDO_", "VERIFY_", "RECONCILE_", "PREVIEW_", "SCAN_", "SYMLINK_")):
                continue
            p = json.loads(r["params"] or "{}")
            paths = [v for v in p.values() if isinstance(v, str) and v.startswith("/")]
            if r["job_id"]:
                if r["job_owner"] != owner:
                    continue
                job_params = json.loads(r["job_params"] or "{}")
                # Legacy scan never uses dest: old jobs may store the library root there.
                if r["job_kind"] == "scan":
                    paths += [job_params["root"]] if job_params.get("root") else []
                else:
                    paths += [v for v in job_params.values() if isinstance(v, str) and v.startswith("/")]
                    paths += [v for v in job_params.get("roots", []) if isinstance(v, str)]
            if p.get("file_id"):
                file = db.query_one("SELECT * FROM files WHERE id=? AND owner_id=?", (p["file_id"], owner))
                if not access.file_in_scope(common.app().settings.data_dir.as_posix(), subject, file):
                    continue
            if any(not access.path_in_scope(common.app().settings.data_dir.as_posix(), subject, path) for path in paths):
                continue
            visible.append(r)
        rows = visible
    for row in rows:
        user_id = row["owner_id"] or row["job_owner"] or row["actor"]
        row.pop("job_owner")
        row.pop("job_params")
        user = common.app().user(user_id) if user_id else None
        row["user"] = user["username"] if user else user_id or "system"
        params = json.loads(row["params"] or "{}")
        paths = [value for value in params.values() if isinstance(value, str) and value.startswith("/")]
        for value in sorted(paths, key=len, reverse=True):
            row["message"] = row["message"].replace(value, disp(req, value) or "[path outside library]")
        if export and is_admin(req):
            row["path_container"] = json.dumps(paths, ensure_ascii=False) if paths else ""
        row["params"] = None
    return rows


@router.get("/api/logs.csv")
def logs_csv(req: Request):
    scope = req.query.get("scope", "filtered")
    if scope not in ("filtered", "all"):
        fail(400, "invalid_value", field="scope")
    rows = _log_rows(req, filtered=scope == "filtered", export=True)
    library_zone = ZoneInfo(common.app().library_timezone)

    def factory():
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["time_utc", "time_local", "level", "event", "message", "job_id", "user"] +
                        (["path_container"] if is_admin(req) else []))
        for index, row in enumerate(rows):
            instant = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
            if instant.tzinfo is None:
                instant = instant.replace(tzinfo=timezone.utc)
            writer.writerow([instant.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                             instant.astimezone(library_zone).isoformat(sep=" ", timespec="seconds"),
                             row["level"], row["event"],
                             row["message"], row["job_id"] or "", row["user"]] +
                            ([row["path_container"]] if is_admin(req) else []))
            if index % 500 == 499:
                yield buf.getvalue().encode("utf-8")
                buf.seek(0)
                buf.truncate()
        yield buf.getvalue().encode("utf-8")

    username = None
    if scope == "filtered" and is_admin(req) and req.query.get("owner"):
        username = "system" if req.query["owner"] == "__system__" else (common.app().user(req.query["owner"]) or {}).get("username")
    return StreamResponse(factory, content_type="text/csv; charset=utf-8",
                          headers=csv_disposition("logs-" + scope, username, req.query.get("job_id") if scope == "filtered" else None))


@router.get("/api/manifest.csv")
def manifest_csv(req: Request):
    db = need_db()
    req.query.setdefault("scope", "all" if is_admin(req) else "user")
    _analysis_owner(req)

    def factory():
        def gen():
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(["id", "job_id", "file_id", "action", "original_path", "new_path", "sha256_before", "sha256_after",
                        "metadata_before", "metadata_after", "created_at", "undone_at", "user"] +
                       (["original_path_container", "new_path_container"] if is_admin(req) else []))
            yield buf.getvalue().encode("utf-8")
            buf.seek(0)
            buf.truncate()
            last = 0
            while rows := _manifest_rows(req, after=last):
                for m in rows:
                    last = m["id"]
                    user = common.app().user(m["owner_id"])
                    w.writerow([m["id"], m["job_id"], m["file_id"], m["action"], disp(req, m["orig_path"]), disp(req, m["new_path"]),
                                m["sha256_before"] or "", m["sha256_after"] or "", m["meta_before"] or "", m["meta_after"] or "",
                                m["created_at"], m["undone_at"] or "", user["username"] if user else m["owner_id"]] +
                               ([m["orig_path"], m["new_path"]] if is_admin(req) else []))
                yield buf.getvalue().encode("utf-8")
                buf.seek(0)
                buf.truncate()
            db.close_thread()
        return gen()
    return StreamResponse(factory, content_type="text/csv; charset=utf-8",
                          headers=csv_disposition("manifest"))


def _manifest_rows(req: Request, after: int | None = None) -> list[dict]:
    owner = _analysis_owner(req)
    if is_admin(req):
        where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    else:
        where, args = access.library_filter(common.app(), owner, "new_path", include_destinations=True)
    if after is not None:
        where, args = f"({where}) AND id>?", (*args, after)
    return need_db().query(f"SELECT * FROM manifest WHERE {where} ORDER BY id" +
                           (" LIMIT 1000" if after is not None else ""), args)
