"""Previewed, exclusive operational-data reset. This module never opens library files."""
from __future__ import annotations

import hashlib
import json

from ..db.engine import DBError
from ..jobs import register
from ..vault import audit


def options(core, body: dict) -> dict:
    owner = body.get("owner")
    if owner == "":
        owner = None
    if owner is not None and not isinstance(owner, str):
        raise DBError("invalid_value", field="owner")
    if owner is not None and owner not in core.vault.snapshot()["users"]:
        raise DBError("not_found")
    out = {"owner": owner}
    for name in ("history", "diagnostics", "security"):
        value = body.get(name, False)
        if not isinstance(value, bool):
            raise DBError("invalid_value", field=name)
        out[name] = value
    return out


def audit_matches(row: dict, owner: str | None, users: dict) -> bool:
    if not owner:
        return True
    params = row.get("params") or {}
    return params.get("user_id") == owner or (
        params.get("username") == users[owner]["username"] and "user_id" not in params)


def selectors(opts: dict) -> dict:
    owner = opts["owner"]
    where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    out = {"dup_groups": (("owner_id=? OR (scope='global' AND EXISTS "
                           "(SELECT id FROM files WHERE owner_id=? AND size=dup_groups.size AND sha256=dup_groups.sha256))",
                           (owner, owner)) if owner else (where, args))}
    out.update({table: (where, args) for table in ("files", "review_items", "plan_items", "jobs")})
    if opts["history"]:
        out.update({table: (where, args) for table in ("manifest", "meta_changes", "move_journal")})
    if opts["diagnostics"]:
        out["run_log"] = (("owner_id=? OR job_id IN (SELECT id FROM jobs WHERE owner_id=?) OR actor=?", (owner, owner, owner))
                          if owner else (where, args))
    return out


def preview(core, opts: dict) -> dict:
    if core.jobs.running_count() or core.db.scalar("SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued')"):
        raise DBError("reset_busy")
    counts = {table: int(core.db.scalar(f"SELECT COUNT(*) FROM {table} WHERE {where}", args) or 0)
              for table, (where, args) in selectors(opts).items()}
    data = core.vault.snapshot()
    counts["security"] = sum(audit_matches(row, opts["owner"], data["users"]) for row in data.get("audit", [])) if opts["security"] else 0
    # Detect edits between preview and confirmation, not only changes in row counts.
    digest = hashlib.sha256()
    for table, (where, args) in selectors(opts).items():
        last = 0
        while True:
            rows = core.db.query(f"SELECT * FROM {table} WHERE ({where}) AND id>? ORDER BY id LIMIT 500", (*args, last))
            if not rows:
                break
            for row in rows:
                digest.update(json.dumps(row, sort_keys=True, default=str).encode())
            last = rows[-1]["id"]
    digest.update(json.dumps(opts, sort_keys=True).encode())
    if opts["security"]:
        digest.update(json.dumps([row for row in data.get("audit", []) if audit_matches(row, opts["owner"], data["users"])],
                                 sort_keys=True).encode())
    return {"options": opts, "counts": counts, "fingerprint": digest.hexdigest()}


@register("reset_analysis")
def reset_analysis(ctx):
    core, db, opts = ctx.app, ctx.db, ctx.params["options"]
    owner = opts["owner"]
    where, args = ("owner_id=?", (owner,)) if owner else ("1=1", ())
    selected = selectors(opts)
    claimed = False
    try:
        with core.lock, core.jobs._lock:
            if core.maintenance not in (None, "reset_analysis"):
                raise DBError("maintenance")
            claimed = core.maintenance == "reset_analysis"
            actor = core.user(ctx.owner_id)
            if not actor or actor["role"] != "admin":
                raise DBError("forbidden")
            if any(job_id != ctx.id for job_id in core.jobs.running) or db.scalar(
                    "SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued') AND id<>?", (ctx.id,)):
                raise DBError("reset_busy")
            core.maintenance = "reset_analysis"
            core.jobs.blocked = True
            claimed = True
        ctx.progress(done=0, total=len(selected), phase="reset", force=True)
        with db.transaction(immediate=True):
            if db.scalar("SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued') AND id<>?", (ctx.id,)):
                raise DBError("reset_busy")
            # Retained undo records are path-based; remove obsolete index references.
            for table in ("manifest", "meta_changes", "move_journal"):
                if table not in selected:
                    db.execute(f"UPDATE {table} SET file_id=NULL WHERE {where}", args)
            db.execute("UPDATE files SET dup_group_id=NULL,dup_of=NULL WHERE dup_group_id IN "
                       "(SELECT id FROM dup_groups WHERE " + selected["dup_groups"][0] + ")", selected["dup_groups"][1])
            if ctx.params["counts"]["files"]:
                from ..db.schema import utcnow
                for job in db.query("SELECT id,params FROM jobs WHERE kind='global_dedupe_analyze'"):
                    params = json.loads(job["params"] or "{}")
                    params["invalidated_at"] = utcnow()
                    db.execute("UPDATE jobs SET params=? WHERE id=?", (json.dumps(params), job["id"]))
            for n, (table, (condition, params)) in enumerate(selected.items(), 1):
                if table == "jobs":
                    condition = f"({condition}) AND id<>?"
                    params = (*params, ctx.id)
                    db.execute("UPDATE run_log SET owner_id=COALESCE(owner_id,(SELECT owner_id FROM jobs WHERE id=run_log.job_id)) WHERE job_id IN "
                               f"(SELECT id FROM jobs WHERE {condition})", params)
                    db.execute("UPDATE run_log SET job_id=NULL WHERE job_id IN "
                               f"(SELECT id FROM jobs WHERE {condition})", params)
                    db.execute("UPDATE jobs SET parent_job_id=NULL WHERE parent_job_id IN "
                               f"(SELECT id FROM jobs WHERE {condition})", params)
                if table == "run_log":
                    condition = f"({condition}) AND (job_id IS NULL OR job_id<>?)"
                    params = (*params, ctx.id)
                db.execute(f"DELETE FROM {table} WHERE {condition}", params)
                ctx.progress(done=n, force=True)
            ctx.save_checkpoint(deleted=True)
            with core.vault.transaction() as data:
                if opts["security"]:
                    data["audit"] = [row for row in data.get("audit", [])
                                     if not audit_matches(row, owner, data["users"])]
                audit(data, actor["username"], "ANALYSIS_RESET", scope=owner or "all",
                      options=opts, counts=ctx.params["counts"])
        return {"counts": ctx.params["counts"]}
    finally:
        if claimed:
            with core.lock:
                core.maintenance = None
                core.jobs.unblock()
