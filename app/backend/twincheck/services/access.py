"""Roles, permissions and per-user source areas."""
from __future__ import annotations

import os
import secrets

from ..fsutil import DUPLICATES_FOLDER, PathError, clean_relative, confine, is_within, overlap, path_hash, move_disk_info

ROLES = ("admin", "administrator", "user")
ADMIN_ROLES = ("admin", "administrator")

# permission -> roles allowed (checked server-side on every request)
PERMISSIONS = {
    "use_tool": ROLES,
    "see_all_sources": ADMIN_ROLES,
    "manage_users": ADMIN_ROLES,          # base users and groups (administrator: base users only)
    "manage_administrators": ("admin",),
    "tool_settings": ADMIN_ROLES,
    "security_settings": ("admin",),
    "switch_database": ADMIN_ROLES,
    "transfer_database": ("admin",),
    "rotate_key": ("admin",),
    "view_audit": ADMIN_ROLES,
    "global_dedupe": ("admin",),
    "reassign_owner": ("admin",),
    "reset_analysis": ("admin",),
}


def can(user: dict | None, perm: str) -> bool:
    return bool(user) and user.get("role") in PERMISSIONS[perm]


def is_admin_role(user: dict | None) -> bool:
    return bool(user) and user.get("role") in ADMIN_ROLES


def is_builtin(user: dict | None) -> bool:
    return bool(user) and (user.get("built_in") is True or user.get("role") == "admin")


def can_change_file(data_dir: str, user: dict | None, row: dict | None) -> bool:
    if not user or not row or row.get("owner_id") != user["id"]:
        return False
    path = row.get("cur_path") or row.get("src") or row.get("root") or row.get("path")
    if not path:
        return False
    real = os.path.realpath(path)
    if not is_within(real, os.path.realpath(data_dir)):
        return False
    return any(is_within(real, os.path.realpath(area[key]))
               for area in areas(data_dir, user) for key in ("path", "dest"))


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


def areas(data_dir: str, user: dict) -> list[dict]:
    """Assigned sources of a user, with absolute source and destination paths."""
    out = []
    for s in user.get("sources", []):
        src = os.path.join(data_dir, s["path"]) if s["path"] else data_dir
        dst = os.path.join(data_dir, s["dest"]) if s.get("dest") else src
        out.append({"id": s["id"], "label": s.get("label") or s["path"], "path_rel": s["path"],
                    "dest_rel": s.get("dest") or s["path"], "path": os.path.normpath(src), "dest": os.path.normpath(dst)})
    return out


def library_filter(core, owner_id: str | None = None, path_column: str = "cur_path",
                   owner_column: str = "owner_id", include_destinations: bool = False) -> tuple[str, tuple]:
    """Current assigned source paths only, never destination/duplicate trees."""
    users = core.vault.snapshot().get("users", {})
    clauses, params = [], []
    folders = {DUPLICATES_FOLDER, "Duplicates", core.settings_section("organize").get("duplicates_folder", "Duplicates")}

    for uid, user in users.items():
        if owner_id is not None and uid != owner_id:
            continue
        assigned = areas(core.settings.data_dir.as_posix(), user)
        roots = {os.path.realpath(area[key]) for area in assigned
                 for key in (("path", "dest") if include_destinations else ("path",))}
        for root in sorted(roots):
            if not include_destinations and any(folder in root.split(os.sep) for folder in folders):
                continue
            prefix = root.rstrip("/") + "/"
            clause = f"({owner_column}=? AND ({path_column}=? OR SUBSTR({path_column},1,?)=?)"
            values = [uid, root, len(prefix), prefix]
            for dest in assigned if not include_destinations else []:
                target = os.path.realpath(dest["dest"])
                if target != os.path.realpath(dest["path"]):
                    dest_prefix = target.rstrip("/") + "/"
                    clause += f" AND NOT ({path_column}=? OR SUBSTR({path_column},1,?)=?)"
                    values.extend((target, len(dest_prefix), dest_prefix))
            if not include_destinations:
                for folder in sorted(folders):
                    clause += f" AND INSTR(SUBSTR({path_column},?),?)=0"
                    values.extend((len(root) + 1, "/" + folder + "/"))
            clause += ")"
            clauses.append(clause)
            params.extend(values)
    return "(" + (" OR ".join(clauses) or "0=1") + ")", tuple(params)


def library_inventory(core, owner_id: str | None = None) -> dict:
    """Partition every index row and group, including moved/missing history."""
    where, args = library_filter(core, owner_id)
    owner_where, owner_args = ("owner_id=?", (owner_id,)) if owner_id else ("1=1", ())
    total = int(core.db.scalar(f"SELECT COUNT(*) FROM files WHERE {owner_where}", owner_args) or 0)
    inside = int(core.db.scalar(f"SELECT COUNT(*) FROM files WHERE {where}", args) or 0)
    groups = core.db.query(f"SELECT id,keeper_file_id,size,sha256,owner_id,scope FROM dup_groups WHERE {owner_where}", owner_args)
    current_ids = {row["id"] for row in core.db.query(
        f"SELECT id FROM files WHERE {where} AND present=1 AND status<>'dup_moved'", args)}
    inside_groups, outside_ids = 0, []
    for group in groups:
        members = core.db.query("SELECT id FROM files WHERE size=? AND sha256=?" +
                                (" AND owner_id=?" if group["scope"] != "global" else ""),
                                (group["size"], group["sha256"], group["owner_id"])
                                if group["scope"] != "global" else (group["size"], group["sha256"]))
        if group["scope"] != "global" and group["keeper_file_id"] in current_ids and sum(
                row["id"] in current_ids for row in members) >= 2:
            inside_groups += 1
        else:
            outside_ids.append(group["id"])
    return {"files": {"total": total, "inside_sources": inside, "outside_sources": total - inside},
            "duplicate_groups": {"total": len(groups), "inside_sources": inside_groups,
                                 "outside_sources": len(groups) - inside_groups},
            "outside_group_ids": outside_ids}


def adhoc_source(data_dir: str, rel: str) -> dict:
    rel = clean_relative(rel)
    p = os.path.normpath(os.path.join(data_dir, rel)) if rel else os.path.normpath(data_dir)
    return {"id": "adhoc_" + path_hash(p)[:16], "label": "/" + rel, "path_rel": rel, "dest_rel": rel, "path": p, "dest": p}


def find_area(data_dir: str, user: dict, source_id: str, allow_adhoc_rel: str | None = None) -> dict:
    for a in areas(data_dir, user):
        if a["id"] == source_id:
            return a
    if allow_adhoc_rel is not None and is_admin_role(user):
        a = adhoc_source(data_dir, allow_adhoc_rel)
        if a["id"] == source_id or source_id in ("", None, "adhoc"):
            return a
    raise PathError("source_not_assigned")


def check_path_allowed(data_dir: str, user: dict, path: str, must_exist: bool = True) -> str:
    """Return the real path if ``user`` may access it (symlinks resolved)."""
    real = str(confine(data_dir, path, must_exist=must_exist))
    if is_admin_role(user):
        return real
    for a in areas(data_dir, user):
        if is_within(real, os.path.realpath(a["path"])) or is_within(real, os.path.realpath(a["dest"])):
            return real
    raise PathError("outside_source")


def path_in_scope(data_dir: str, user: dict, path: str | None) -> bool:
    """Whether a stored path is still inside the user's assigned areas."""
    if not path:
        return False
    if is_admin_role(user):
        return True
    try:
        real = os.path.realpath(path)
        data_real = os.path.realpath(data_dir)
        if not is_within(real, data_real):
            return False
        return any(is_within(real, os.path.realpath(a["path"])) or is_within(real, os.path.realpath(a["dest"]))
                   for a in areas(data_dir, user))
    except (OSError, TypeError):
        return False


def file_in_scope(data_dir: str, user: dict, row: dict | None) -> bool:
    if not row:
        return False
    if is_admin_role(user):
        return True
    return row.get("owner_id") == user.get("id") and path_in_scope(data_dir, user, row.get("cur_path") or row.get("src") or row.get("path"))


def source_for_path(data_dir: str, user: dict, path: str, source_id: str | None = None) -> tuple[dict, str]:
    """Resolve a selected folder inside an assigned source, not its destination."""
    assigned = [find_area(data_dir, user, source_id)] if source_id else areas(data_dir, user)
    real = check_path_allowed(data_dir, user, path)
    for area in assigned:
        if is_within(real, os.path.realpath(area["path"])):
            return area, real
    raise PathError("outside_source")


def display_path(data_dir: str, user: dict, path: str | None) -> str | None:
    """Every role sees library-relative paths, after the usual visibility check."""
    if path is None:
        return None
    if not is_within(path, data_dir) or not path_in_scope(data_dir, user, path):
        return None
    return os.path.relpath(path, data_dir)


def assignment_conflict(vault_data: dict, user_id: str, path: str, data_dir: str) -> dict | None:
    """Describe the first other-owner source/destination overlapping a confined path."""
    candidate = os.path.realpath(os.path.join(data_dir, path))
    for uid, other in vault_data.get("users", {}).items():
        if uid == user_id:
            continue
        for source in other.get("sources", []):
            for assigned in sorted({source["path"], source.get("dest") or source["path"]}):
                real = os.path.realpath(os.path.join(data_dir, assigned))
                relation = ("same" if candidate == real else "inside" if is_within(candidate, real) else
                            "contains" if is_within(real, candidate) else None)
                if relation:
                    return {"relation": relation, "path": os.path.relpath(real, os.path.realpath(data_dir)),
                            "owner": other["username"], "owner_id": uid}
    return None


def validate_sources(vault_data: dict, user_id: str, sources: list[dict], data_dir: str, *, require_disk_ack: bool = True) -> list[dict]:
    """Normalise and validate a user's source list.

    Rules: every path exists under /data; no path traversal or symlink escape;
    the areas (source + destination) of different users never overlap or
    nest; the areas of the same user do not nest into each other (a destination
    may equal its own source)."""
    clean = []
    for s in sources:
        rel = clean_relative(s.get("path", ""))
        if not rel:
            raise PathError("source_is_data_root")
        real = confine(data_dir, rel, must_exist=True)
        if not os.path.isdir(real):
            raise PathError("not_a_directory")
        dest_rel = clean_relative(s.get("dest") or "") or rel
        dreal = confine(data_dir, dest_rel, must_exist=False)
        if os.path.exists(dreal) and not os.path.isdir(dreal):
            raise PathError("not_a_directory")
        clean.append({"id": s.get("id") or new_id("src"), "path": os.path.relpath(real, os.path.realpath(data_dir)),
                      "dest": os.path.relpath(dreal, os.path.realpath(data_dir)), "label": (s.get("label") or "").strip()[:80]})
        acknowledged = s.get("different_disk_ack", False)
        if not isinstance(acknowledged, bool):
            raise PathError("invalid_value")
        if move_disk_info(real, dreal)["different_disk"]:
            if require_disk_ack and not acknowledged:
                raise PathError("different_disk_ack_required")
            clean[-1]["different_disk_ack"] = acknowledged
    mine = []
    for s in clean:
        for p in {s["path"], s["dest"]}:
            mine.append((s["id"], p))
    for i, (sid_a, a) in enumerate(mine):
        for sid_b, b in mine[i + 1:]:
            if sid_a != sid_b and overlap(a, b):
                raise PathError("source_nested_own")
    if any(assignment_conflict(vault_data, user_id, path, data_dir) for _, path in mine):
        raise PathError("source_overlap_other_user")
    return clean
