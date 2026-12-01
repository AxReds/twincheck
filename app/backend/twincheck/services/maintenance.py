"""Previewed, exclusive operational-data reset. This module never opens library files."""
from __future__ import annotations

import hashlib
import json

from ..db.engine import DBError
from ..jobs import register
from ..vault import audit
from . import access


def orphan_preview(core, ignore_job: int | None = None) -> dict:
    db = core.db
    if db.scalar("SELECT COUNT(*) FROM jobs WHERE status IN ('running','queued') AND id<>?", (ignore_job or 0,)):
        raise DBError("reset_busy")
    where, args = access.library_filter(core)
    rows = db.query(f"SELECT * FROM files WHERE NOT {where} ORDER BY id", args)
    ids = [row["id"] for row in rows]
    digest = hashlib.sha256(json.dumps([rows, {uid: user.get("sources", []) for uid, user in core.vault.snapshot()["users"].items()},
                                      core.settings_section("organize")], sort_keys=True, default=str).encode())
    inventory = access.library_inventory(core)
    groups = db.query("SELECT * FROM dup_groups ORDER BY id")
    digest.update(json.dumps(groups, sort_keys=True, default=str).encode())
    counts = {"files": len(ids), "duplicate_groups": inventory["duplicate_groups"]["outside_sources"],
              "review_items": 0, "plan_items": 0}
    for start in range(0, len(ids), 200):
        batch = ids[start:start + 200]
        placeholders = ",".join("?" for _ in batch)
        for table in ("review_items", "plan_items"):
            related = db.query(f"SELECT * FROM {table} WHERE file_id IN ({placeholders}) ORDER BY id", batch)
            counts[table] += len(related)
            digest.update(json.dumps(related, sort_keys=True, default=str).encode())
    return {"counts": counts, "fingerprint": digest.hexdigest(), "file_ids": ids,
            "group_ids": inventory["outside_group_ids"], "inventory": inventory}


@register("remove_orphan_analysis")
def remove_orphan_analysis(ctx):
    core, db = ctx.app, ctx.db
    try:
        with core.lock, core.jobs._lock, db.transaction(immediate=True):
            actor = core.user(ctx.owner_id)
            if not actor or actor["role"] != "admin":
                raise DBError("forbidden")
            current = orphan_preview(core, ctx.id)
            if current["fingerprint"] != ctx.params["fingerprint"]:
                raise DBError("reset_stale")
            for start in range(0, len(current["file_ids"]), 200):
                ids = current["file_ids"][start:start + 200]
                placeholders = ",".join("?" for _ in ids)
                groups = db.query(f"SELECT * FROM dup_groups WHERE keeper_file_id IN ({placeholders}) OR EXISTS "
                                  f"(SELECT id FROM files WHERE id IN ({placeholders}) AND size=dup_groups.size AND sha256=dup_groups.sha256)",
                                  (*ids, *ids))
                for group in groups:
                    where, args = access.library_filter(core, None if group["scope"] == "global" else group["owner_id"])
                    members = db.query(f"SELECT id,owner_id FROM files WHERE {where} AND size=? AND sha256=? "
                                       "AND present=1 AND status<>'dup_moved'", (*args, group["size"], group["sha256"]))
                    if len(members) > 1 and any(row["id"] == group["keeper_file_id"] for row in members) and (
                            group["scope"] != "global" or len({row["owner_id"] for row in members}) > 1):
                        db.execute("UPDATE dup_groups SET members=? WHERE id=?", (len(members), group["id"]))
                        continue
                    db.execute("UPDATE files SET dup_group_id=NULL,dup_of=NULL,"
                               "status=CASE WHEN status='duplicate' THEN 'unique' ELSE status END WHERE dup_group_id=?", (group["id"],))
                    db.execute("DELETE FROM dup_groups WHERE id=?", (group["id"],))
                for table in ("manifest", "meta_changes", "move_journal"):
                    db.execute(f"UPDATE {table} SET file_id=NULL WHERE file_id IN ({placeholders})", ids)
                for column in ("dup_of", "primary_file_id"):
                    db.execute(f"UPDATE files SET {column}=NULL WHERE {column} IN ({placeholders})", ids)
                for table in ("review_items", "plan_items"):
                    db.execute(f"DELETE FROM {table} WHERE file_id IN ({placeholders})", ids)
                db.execute(f"DELETE FROM files WHERE id IN ({placeholders})", ids)
            for group_id in current["group_ids"]:
                db.execute("UPDATE files SET dup_group_id=NULL,dup_of=NULL WHERE dup_group_id=?", (group_id,))
                db.execute("DELETE FROM dup_groups WHERE id=?", (group_id,))
            with core.vault.transaction() as data:
                audit(data, actor["username"], "ORPHAN_ANALYSIS_REMOVED", counts=current["counts"])
        return {"counts": current["counts"]}
    finally:
        with core.lock:
            core.maintenance = None
            core.jobs.unblock()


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
    return {"options": opts, "counts": counts, "fingerprint": digest.hexdigest(),
            "inventory": access.library_inventory(core, opts["owner"])}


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
