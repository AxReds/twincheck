"""ASGI application: middleware chain, static files, setup wizard, login,
locales, personal settings and the header metrics endpoint."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import secrets
import time
import traceback
from pathlib import Path
from datetime import datetime, timezone

from .. import VERSION, events, i18n, sysinfo
from ..db import manager as dbm
from ..db.engine import DBError
from ..passwords import check_strength, hash_password, verify_password
from ..services import access
from ..fsutil import PathError, confine
from ..vault import default_vault, utcnow
from . import common
from .common import fail, need_db, require
from .framework import POOL, HTTPError, JSONResponse, Request, Response, Router, file_response, read_body
from .security import (LANG_COOKIE, THEME_COOKIE, SECURITY_HEADERS, SESSION_COOKIE, network_allowed, real_client_ip,
                       secure_transport)

router = Router()

# routes that stay usable during maintenance or before a password change
OPEN_PATHS = {"/api/login", "/api/logout", "/api/bootstrap", "/api/me", "/api/me/password", "/api/me/lang",
              "/api/me/theme", "/api/me/preferences", "/healthz"}
RECOVERY_PATHS = OPEN_PATHS | {"/api/admin/db", "/api/admin/db/test", "/api/admin/db/switch",
                              "/api/admin/db/migrate-schema", "/api/admin/db/current/check",
                              "/api/admin/db/connection/test", "/api/admin/db/connection/save",
                              "/api/picker", "/api/picker/validate"}


def asset_version() -> str:
    return hashlib.sha256(VERSION.encode("utf-8")).hexdigest()[:16]


def version_assets(text: str) -> str:
    version = asset_version()
    text = re.sub(
        r"""(["'])((?:(?:\.\.?/|/static/)[^"'?#\s<>]+\.(?:js|css|svg)|/favicon\.svg))\1""",
        lambda match: f"{match[1]}{match[2]}?v={version}{match[1]}", text,
    )
    return re.sub(
        r"""url\(((?:\.\.?/|/static/)[^()"'?#\s]+\.(?:css|svg))\)""",
        lambda match: f"url({match[1]}?v={version})", text,
    )


def asset_response(body: bytes | str, req: Request, content_type: str, versioned: bool = False) -> Response:
    body = body.encode("utf-8") if isinstance(body, str) else body
    etag = '"' + hashlib.sha256(body).hexdigest() + '"'
    matches = [value.strip().removeprefix("W/") for value in req.headers.get("if-none-match", "").split(",")]
    return Response(body, 304 if etag in matches or "*" in matches else 200, content_type,
                    {"cache-control": "public, max-age=31536000, immutable" if versioned else "no-cache", "etag": etag})


class ASGIApp:
    def __init__(self, core):
        self.core = core
        self.active_requests = 0

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            while True:
                msg = await receive()
                if msg["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif msg["type"] == "lifespan.shutdown":
                    await asyncio.get_running_loop().run_in_executor(POOL, self.core.shutdown)
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if scope["type"] != "http":
            return
        bounded = scope["path"] not in ("/health", "/healthz")
        if bounded and self.active_requests >= 32:
            resp = JSONResponse({"error": "server_busy", "params": {}}, 503, headers={"retry-after": "1"})
            resp.headers.update(SECURITY_HEADERS)
            if secure_transport(Request(scope), self.core.settings.trusted_proxies):
                resp.headers["cross-origin-opener-policy"] = "same-origin"
            events.console("JOB_FAILED", level=30, job_id=0, kind="http", error="Request concurrency limit reached")
            await resp.send(send, head_only=scope["method"] == "HEAD")
            return
        if bounded:
            self.active_requests += 1
        try:
            await self.respond(scope, receive, send)
        finally:
            if bounded:
                self.active_requests -= 1

    async def respond(self, scope, receive, send):
        try:
            resp = await self.dispatch(scope, receive)
        except HTTPError as exc:
            resp = JSONResponse({"error": exc.code, "params": exc.params}, exc.status)
            if exc.status == 429 and "retry_after" in exc.params:
                resp.headers["retry-after"] = str(exc.params["retry_after"])
        except Exception:
            events.console("JOB_FAILED", level=40, job_id=0, kind="http", error=traceback.format_exc(limit=2).replace("\n", " | ")[:500])
            resp = JSONResponse({"error": "internal_error", "params": {}}, 500)
        for k, v in SECURITY_HEADERS.items():
            resp.headers.setdefault(k, v)
        if secure_transport(Request(scope), self.core.settings.trusted_proxies):
            resp.headers["cross-origin-opener-policy"] = "same-origin"
        if scope.get("twincheck_authenticated") and scope["path"].startswith("/api/"):
            resp.headers["x-database-namespace"] = self.core.database_namespace or ""
        resp.headers.setdefault("cache-control", "no-store")
        await resp.send(send, head_only=scope["method"] == "HEAD")

    async def dispatch(self, scope, receive) -> Response:
        core = self.core
        s = core.settings
        req = Request(scope)
        # 1. network allow-list (every request, wizard and login included)
        if not network_allowed(req.peer_ip, s.allowed_networks):
            events.console("ACCESS_DENIED_NETWORK", level=30, ip=req.peer_ip)
            return Response("Forbidden", 403)
        req.client_ip = real_client_ip(req.peer_ip, req.headers.get("x-forwarded-for"), s.trusted_proxies)
        if req.path in ("/health", "/healthz") and req.method in ("GET", "HEAD"):
            return healthz(req)
        # 2. routing
        if not req.path.startswith("/api/") and req.path != "/healthz":
            return await self.static(req)
        route, params, other = router.resolve(req.method, req.path)
        if route is None:
            fail(405 if other else 404, "method_not_allowed" if other else "not_found")
        req.path_params = params
        # 3. body (bounded) unless the route streams it
        if not route.opts.get("raw"):
            req.body = await read_body(receive, s.max_request_bytes)
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(POOL, self.authenticate, req, route)
        if route.opts.get("raw"):
            return await route.handler(req, receive)
        return await loop.run_in_executor(POOL, self.call_handler, req, route)

    def check_namespace(self, req: Request) -> None:
        namespace = req.headers.get("x-database-namespace")
        if req.path not in OPEN_PATHS and namespace and namespace != self.core.database_namespace:
            fail(409, "database_changed")

    def call_handler(self, req: Request, route) -> Response:
        if route.opts.get("public"):
            return route.handler(req)
        if req.method not in ("GET", "HEAD") and req.headers.get("x-database-namespace") and req.path not in OPEN_PATHS:
            with self.core.lock:
                self.check_namespace(req)
                if self.core.maintenance and not route.opts.get("maintenance_ok"):
                    fail(503, "maintenance", reason=self.core.maintenance)
                return route.handler(req)
        self.check_namespace(req)
        return route.handler(req)

    def authenticate(self, req: Request, route) -> None:
        core = self.core
        if core.vault.data is not None:
            core.vault.refresh_if_changed()
        token = req.cookies.get(SESSION_COOKIE)
        sec = (core.vault.data or {}).get("security") or {}
        if core.setup_complete and token:
            sess = core.sessions.get(token, sec.get("session_hours", 8) * 3600, sec.get("idle_minutes", 30) * 60)
            if sess:
                user = core.user(sess["user_id"])
                groups = (core.vault.data or {}).get("groups", {})
                group_off = any(not groups.get(g, {}).get("active", True) for g in (user or {}).get("groups", []))
                if user and user.get("active", True) and not group_off and user.get("session_epoch", 0) == sess["epoch"] \
                        and (not core.recovery_mode or user["role"] == "admin"):
                    req.user, req.session = user, sess
                else:
                    core.sessions.drop(token)
        req.lang = (req.user or {}).get("lang") or req.cookies.get(LANG_COOKIE) or \
            ((core.vault.data or {}).get("settings") or {}).get("default_lang") or "en"
        req.scope["twincheck_authenticated"] = bool(req.user)
        # CSRF: state-changing requests must be same-origin and carry the token
        if req.method not in ("GET", "HEAD"):
            origin = req.headers.get("origin")
            host = req.headers.get("host", "")
            if origin and origin.split("://", 1)[-1] != host:
                fail(403, "csrf_origin")
            # Login replaces any current session, so it is protected like an anonymous
            # request (custom header, which a cross-site form cannot set) instead of
            # failing when the browser still holds a valid cookie but lost the token.
            if req.session and req.path != "/api/login":
                if not secrets.compare_digest(req.headers.get("x-csrf-token", ""), req.session["csrf"]):
                    fail(403, "csrf_token")
            elif req.headers.get("x-requested-with") != "twincheck":
                fail(403, "csrf_token")
        if route.opts.get("public"):
            return
        if not req.user:
            fail(401, "not_authenticated")
        if core.recovery_mode and req.path not in RECOVERY_PATHS:
            fail(503, "db_recovery")
        self.check_namespace(req)
        if req.user.get("must_change_password") and req.path not in OPEN_PATHS:
            fail(403, "password_change_required")
        if core.maintenance and req.method not in ("GET", "HEAD") and not route.opts.get("maintenance_ok") \
                and req.path not in OPEN_PATHS:
            fail(503, "maintenance", reason=core.maintenance)

    async def static(self, req: Request) -> Response:
        if req.method not in ("GET", "HEAD"):
            fail(405, "method_not_allowed")
        root = os.path.realpath(str(self.core.settings.frontend_dir / "static"))
        path = req.path
        if path in ("/", "/index.html"):
            target = os.path.join(root, "index.html")
        elif path == "/favicon.ico" or path == "/favicon.svg":
            target = os.path.join(root, "img", "favicon.svg")
        elif path.startswith("/static/"):
            target = os.path.realpath(os.path.join(root, path[len("/static/"):]))
            if not target.startswith(root + "/"):
                fail(404, "not_found")
        else:
            fail(404, "not_found")
        if not os.path.isfile(target):          # never a directory listing
            fail(404, "not_found")
        if target == os.path.join(root, "index.html"):
            loop = asyncio.get_running_loop()
            public_route = router.resolve("GET", "/api/bootstrap")[0]
            await loop.run_in_executor(POOL, self.authenticate, req, public_route)
            theme = (req.user or {}).get("theme") or req.cookies.get(THEME_COOKIE, "auto")
            if theme not in ("auto", "light", "dark"):
                theme = "auto"
            html = await loop.run_in_executor(POOL, Path(target).read_text)
            html = html.replace('data-theme="auto"', f'data-theme="{theme}"', 1)
            html = version_assets(html)
            resp = asset_response(html, req, "text/html; charset=utf-8")
            resp.headers["vary"] = "Cookie"
            resp.set_cookie(THEME_COOKIE, theme, max_age=31536000, http_only=False)
            return resp
        ctype = {"js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "svg": "image/svg+xml",
                 "html": "text/html; charset=utf-8", "json": "application/json"}.get(target.rsplit(".", 1)[-1])
        if ctype and target.endswith((".html", ".css", ".js", ".svg")):
            body = await asyncio.get_running_loop().run_in_executor(POOL, Path(target).read_text)
            return asset_response(version_assets(body), req, ctype, versioned=req.query.get("v") == asset_version())
        resp = file_response(target, req, ctype)
        resp.headers["cache-control"] = "no-cache"
        return resp


# ---------------------------------------------------------------------------------------
# health, bootstrap, locales
# ---------------------------------------------------------------------------------------
@router.get("/healthz", public=True)
def healthz(req: Request):
    return JSONResponse({"status": "ok"})


@router.get("/api/bootstrap", public=True)
def bootstrap(req: Request):
    core = common.app()
    data = core.vault.data or {}
    out = {"setup_required": not core.setup_complete, "authenticated": bool(req.user),
           "default_lang": ((data.get("settings") or {}).get("default_lang")) or core.settings.app_lang}
    if data.get("settings", {}).get("show_version_on_login", True):
        out["login_version"] = VERSION
    if req.user:
        from .. import BUILD_DATE
        out.update(user=common.user_public(req.user), csrf=req.session["csrf"], version=VERSION, build_date=BUILD_DATE,
                   database_namespace=core.database_namespace,
                   security_banner=req.session.get("security_banner"),
                   maintenance=core.maintenance, db=core.db_status(), recovery_mode=core.recovery_mode,
                   permissions={p: access.can(req.user, p) for p in access.PERMISSIONS})
    return JSONResponse(out)


@router.get("/api/locales", public=True)
def locales(req: Request):
    s = common.app().settings
    return JSONResponse(i18n.listing(s.locales_dir, s.state_locales_dir))


@router.get("/api/locales/{code}", public=True)
def locale(req: Request):
    s = common.app().settings
    data = i18n.messages(req.path_params["code"], s.locales_dir, s.state_locales_dir)
    if not data:
        fail(404, "not_found")
    return JSONResponse(data, headers={"cache-control": "no-cache"})


# ---------------------------------------------------------------------------------------
# setup wizard (only until setup is complete, then permanently 410)
# ---------------------------------------------------------------------------------------
def _setup_guard(req: Request) -> dict:
    core = common.app()
    if core.setup_complete:
        fail(410, "setup_locked")
    body = req.json()
    wait = core.limiter.retry_after([f"ip:{req.client_ip}"])
    if wait:
        fail(429, "too_many_attempts", retry_after=wait)
    token = body.get("token") or ""
    if not core.setup_token or not secrets.compare_digest(str(token), core.setup_token):
        core.limiter.failure([f"ip:{req.client_ip}"], 3)
        fail(403, "bad_setup_token")
    return body


def db_params_from(body: dict, core) -> dict:
    p = body.get("database") or {}
    t = p.get("type", "sqlite")
    if t == "sqlite":
        if p.get("path"):
            try:
                path = confine(core.settings.state_dir, p["path"], must_exist=False)
            except PathError as exc:
                fail(400, exc.code)
            if path.suffix.lower() not in (".sqlite", ".sqlite3", ".db") or path.is_dir():
                fail(400, "bad_sqlite_name")
            return {"type": "sqlite", "path": str(path)}
        name = (p.get("filename") or "twincheck.sqlite3").strip()
        if "/" in name or name.startswith(".") or not name.endswith((".sqlite3", ".sqlite", ".db")):
            fail(400, "bad_sqlite_name")
        return {"type": "sqlite", "path": str(core.settings.state_dir / name)}
    if t == "mariadb":
        try:
            port = int(p.get("port") or 3306)
        except ValueError:
            fail(400, "bad_port")
        out = {"type": "mariadb", "host": (p.get("host") or "").strip(), "port": port,
               "database": (p.get("database") or "").strip(), "user": (p.get("user") or "").strip(), "password": p.get("password") or ""}
        if not out["host"] or not out["database"] or not out["user"]:
            fail(400, "db_params_missing")
        if not out["database"].replace("_", "").replace("-", "").isalnum():
            fail(400, "bad_db_name")
        return out
    fail(400, "bad_db_type")


def inspect_params(core, params: dict) -> dict:
    db = core.make_db(params)
    try:
        info = dbm.inspect(db)
    except DBError as exc:
        return {"reachable": False, "error": exc.code, "type": params["type"]}
    except Exception as exc:
        return {"reachable": False, "error": "unreachable", "detail": type(exc).__name__, "type": params["type"]}
    finally:
        db.close()
    return info


@router.post("/api/setup/check-token", public=True)
def setup_check(req: Request):
    _setup_guard(req)
    return JSONResponse({"ok": True})


@router.post("/api/setup/test-db", public=True)
def setup_test_db(req: Request):
    body = _setup_guard(req)
    core = common.app()
    return JSONResponse(inspect_params(core, db_params_from(body, core)))


@router.post("/api/setup/complete", public=True)
def setup_complete(req: Request):
    body = _setup_guard(req)
    core = common.app()
    with core.lock:
        if core.setup_complete or core.vault.exists():
            fail(410, "setup_locked")
        pw, pw2 = body.get("password") or "", body.get("password_confirm") or ""
        if pw != pw2:
            fail(400, "password_mismatch")
        errs = check_strength(pw, "admin", 12)
        if errs:
            fail(400, "weak_password", reasons=errs)
        params = db_params_from(body, core)
        lang = body.get("lang") or core.settings.app_lang
        db = core.make_db(params)
        try:
            dbm.prepare(db, allow_migrate=bool(body.get("confirm_migration")))
        except DBError as exc:
            db.close()
            fail(409 if exc.code == "needs_migration" else 400, exc.code, **exc.params)
        except Exception:
            db.close()
            fail(400, "unreachable")
        data = default_vault(lang)
        uid = access.new_id("usr")
        data["users"][uid] = {"id": uid, "username": "admin", "role": "admin", "built_in": True, "password_hash": hash_password(pw),
                              "active": True, "lang": lang, "groups": [], "sources": [], "session_epoch": 0,
                              "must_change_password": False, "created_at": utcnow()}
        data["database"] = params
        data["database_id"] = dbm.get_meta(db, "db_id")
        data["database_epoch"] = 0
        data["setup_complete"] = True
        data["settings"]["default_lang"] = lang
        from ..vault import audit
        audit(data, "admin", "SETUP_COMPLETED", db_type=params["type"], ip=req.client_ip)
        core.vault.create(data)            # written encrypted from the start
        core.setup_token = None
        try:
            core.attach(db)
        except DBError as exc:
            core.db_error = {"code": exc.code}
        events.console("SETUP_COMPLETED", db_type=params["type"])
        core.jobs.start()
    return JSONResponse({"ok": True})


# ---------------------------------------------------------------------------------------
# login / logout / personal settings
# ---------------------------------------------------------------------------------------
@router.post("/api/login", public=True)
def login(req: Request):
    core = common.app()
    if not core.setup_complete:
        fail(409, "setup_required")
    body = req.json()
    username = str(body.get("username") or "")[:100]
    password = str(body.get("password") or "")[:1024]
    sec = core.vault.data.get("security", {})
    core.limiter.sync_epoch(core.vault.data.get("auth_epoch", 0))
    keys = [f"ip:{req.client_ip}", f"user:{username.lower()}"]
    wait = core.limiter.retry_after(keys)
    user = core.user_by_name(username)
    if wait:
        core.security_audit(user, "LOGIN_THROTTLED", **({"username": username} if not user else {}), ip=req.client_ip)
        events.console("LOGIN_THROTTLED", level=30, username=username, ip=req.client_ip)
        fail(429, "too_many_attempts", retry_after=wait)
    ok = verify_password(password, (user or {}).get("password_hash"))
    groups = core.vault.data.get("groups", {})
    if ok and user and (not user.get("active", True) or any(not groups.get(g, {}).get("active", True) for g in user.get("groups", []))):
        ok = False
    if not ok:
        core.security_audit(user, "LOGIN_FAILED", **({"username": username} if not user else {}), ip=req.client_ip)
        core.limiter.failure(keys, int(sec.get("login_attempts_before_delay", 3)))
        events.console("LOGIN_FAILED", level=30, username=username, ip=req.client_ip)
        time.sleep(0.3)
        fail(401, "bad_credentials")
    if core.recovery_mode and user["role"] != "admin":
        core.security_audit(user, "LOGIN_FAILED", ip=req.client_ip)
        fail(503, "db_recovery_admin_only")
    if "theme" in body:
        theme = body["theme"]
        if theme not in ("auto", "light", "dark"):
            fail(400, "invalid_theme")
        with core.vault.transaction() as data:
            data["users"][user["id"]]["theme"] = theme
        user = core.user(user["id"])
    core.limiter.success([f"user:{username.lower()}"])
    core.sessions.drop(req.cookies.get(SESSION_COOKIE))
    token, sess = core.sessions.create(user, req.client_ip)
    history = _security_rows(req, user=user)
    previous = next((row for row in history if row["event"] == "LOGIN_OK"), None)
    failures = [row for row in history[:history.index(previous)] if row["event"] == "LOGIN_FAILED"] if previous else [
        row for row in history if row["event"] == "LOGIN_FAILED"]
    sess["security_banner"] = {"last": previous, "failed": len(failures),
                               "since": previous["ts"] if previous else None, "until": utcnow()}
    core.security_audit(user, "LOGIN_OK", ip=req.client_ip)
    events.console("LOGIN_OK", username=user["username"], ip=req.client_ip)
    resp = JSONResponse({"ok": True, "csrf": sess["csrf"], "user": common.user_public(user)})
    resp.set_cookie(SESSION_COOKIE, token, max_age=int(sec.get("session_hours", 8) * 3600))
    resp.set_cookie(THEME_COOKIE, user.get("theme", "auto"), max_age=31536000, http_only=False)
    return resp


@router.post("/api/logout", public=True)
def logout(req: Request):
    core = common.app()
    core.sessions.drop(req.cookies.get(SESSION_COOKIE))
    if req.user:
        core.security_audit(req.user, "LOGOUT", ip=req.client_ip)
        events.console("LOGOUT", username=req.user["username"])
    resp = JSONResponse({"ok": True})
    resp.set_cookie(SESSION_COOKIE, "", max_age=0)
    if req.user:
        resp.set_cookie(THEME_COOKIE, req.user.get("theme", "auto"), max_age=31536000, http_only=False)
    return resp


@router.get("/api/me")
def me(req: Request):
    return JSONResponse(common.user_public(req.user))


@router.post("/api/me/password")
def change_password(req: Request):
    core = common.app()
    body = req.json()
    if not verify_password(body.get("current") or "", req.user.get("password_hash")):
        core.security_audit(req.user, "PASSWORD_CHANGE_DENIED", reason="wrong password", ip=req.client_ip)
        fail(400, "bad_current_password")
    new, new2 = body.get("password") or "", body.get("password_confirm") or ""
    if new != new2:
        fail(400, "password_mismatch")
    minlen = int(core.vault.data["security"].get("password_min_length", 12))
    errs = check_strength(new, req.user["username"], minlen)
    if errs:
        fail(400, "weak_password", reasons=errs, min_length=minlen)
    password_hash = hash_password(new)
    with core.vault.transaction() as data:
        u = data["users"][req.user["id"]]
        u["password_hash"] = password_hash
        u["must_change_password"] = False
        from ..vault import audit
        audit(data, u["username"], "PASSWORD_CHANGED", user_id=u["id"], username=u["username"], ip=req.client_ip)
    events.console("PASSWORD_CHANGED", username=req.user["username"])
    return JSONResponse({"ok": True})


SECURITY_EVENTS = {"LOGIN_OK", "LOGIN_FAILED", "LOGIN_THROTTLED", "LOGOUT", "SESSION_EXPIRED",
                   "PASSWORD_CHANGED", "PASSWORD_CHANGE_DENIED", "PASSWORD_RESET", "PASSWORD_RESET_CLI",
                   "USER_ROLE_CHANGED", "USER_GROUPS_CHANGED"}


def _security_rows(req: Request, user: dict | None = None, admin: bool = False, filtered: bool = True) -> list[dict]:
    core = common.app()
    subject = user or req.user
    snapshot = core.vault.snapshot()
    rows = list(reversed(snapshot.get("audit", [])))
    if not admin:
        rows = [row for row in rows if row["event"] in SECURITY_EVENTS and (
            row.get("params", {}).get("user_id") == subject["id"] or
            "user_id" not in row.get("params", {}) and
            row.get("params", {}).get("username", "").lower() == subject["username"].lower())]
    if filtered:
        bounds = {}
        for key in ("since", "until"):
            if req.query.get(key):
                try:
                    bound = datetime.fromisoformat(req.query[key].replace("Z", "+00:00"))
                except ValueError:
                    fail(400, "invalid_value", field=key)
                bounds[key] = bound if bound.tzinfo else bound.replace(tzinfo=timezone.utc)
        rows = [row for row in rows if (not req.query.get("event") or row["event"] == req.query["event"]) and
                (not req.query.get("user") or not admin or row.get("params", {}).get("username") == req.query["user"]) and
                ("since" not in bounds or datetime.fromisoformat(row["ts"].replace("Z", "+00:00")) >= bounds["since"]) and
                ("until" not in bounds or datetime.fromisoformat(row["ts"].replace("Z", "+00:00")) <= bounds["until"])]
    for row in rows:
        if row["event"] in ("ANALYSIS_RESET", "ORPHAN_ANALYSIS_REMOVED"):
            params = row.get("params", {})
            target = snapshot.get("users", {}).get(params.get("scope"), {})
            row["message"] = events.render(row["event"], {
                **params, "actor": row["actor"],
                "target_username": params.get("target_username") or target.get("username") or
                ("all users" if params.get("scope") in (None, "all") else "selected user"),
            })
    return [{**row, "user": row.get("params", {}).get("username") or row["actor"] or "system",
             "ip": row.get("params", {}).get("ip", "")} for row in rows]


def security_activity_response(req: Request, admin: bool = False):
    if admin:
        require(req, "view_audit")
    from .common import table_paging
    off, lim = table_paging(req)
    rows = _security_rows(req, admin=admin)
    accessible = _security_rows(req, admin=admin, filtered=False)
    counts = {}
    for row in accessible:
        counts[row["event"]] = counts.get(row["event"], 0) + 1
    return JSONResponse({"items": rows[off:None if lim is None else off + lim], "total": len(rows),
                         "all_total": len(accessible), "event_counts": counts,
                         "users": sorted({row["user"] for row in accessible}) if admin else []})


@router.get("/api/me/security-activity", maintenance_ok=True)
def security_activity(req: Request):
    return security_activity_response(req)


@router.post("/api/me/security-banner/dismiss", maintenance_ok=True)
def dismiss_security_banner(req: Request):
    banner = req.session.get("security_banner")
    if banner:
        banner["dismissed"] = True
    return JSONResponse({"ok": True})


def security_csv_response(req: Request, admin: bool = False):
    if admin:
        require(req, "view_audit")
    import csv
    import io
    from .common import csv_disposition
    scope = req.query.get("scope", "filtered")
    if scope not in ("filtered", "all"):
        fail(400, "invalid_value", field="scope")
    rows = _security_rows(req, admin=admin, filtered=scope == "filtered")
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["time_utc", "time_local", "event", "user", "source_ip", "actor", "message"])
    from zoneinfo import ZoneInfo
    for row in rows:
        instant = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=timezone.utc)
        writer.writerow([row["ts"], instant.astimezone(ZoneInfo(common.app().library_timezone)).isoformat(sep=" ", timespec="seconds"),
                         row["event"], row["user"], row["ip"], row["actor"], row["message"]])
    return Response(buf.getvalue(), content_type="text/csv; charset=utf-8",
                    headers=csv_disposition(("audit-" if admin else "security-activity-") + scope))


@router.get("/api/me/security-activity.csv", maintenance_ok=True)
def security_activity_csv(req: Request):
    return security_csv_response(req)


@router.post("/api/me/lang")
def set_lang(req: Request):
    core = common.app()
    code = (req.json().get("lang") or "").strip()
    if not i18n.CODE_RE.match(code) or not i18n.messages(code, core.settings.locales_dir, core.settings.state_locales_dir):
        fail(400, "unknown_language")
    with core.vault.transaction() as data:
        data["users"][req.user["id"]]["lang"] = code
    return JSONResponse({"ok": True, "lang": code})


@router.post("/api/me/theme")
def set_theme(req: Request):
    theme = req.json().get("theme")
    if theme not in ("auto", "light", "dark"):
        fail(400, "invalid_theme")
    with common.app().vault.transaction() as data:
        data["users"][req.user["id"]]["theme"] = theme
    resp = JSONResponse({"ok": True, "theme": theme})
    resp.set_cookie(THEME_COOKIE, theme, max_age=31536000, http_only=False)
    return resp


@router.get("/api/me/preferences")
def preferences(req: Request):
    return JSONResponse({"preferences": req.user.get("preferences", {})})


@router.post("/api/me/preferences")
def save_preference(req: Request):
    body = req.json()
    key, value = body.get("key"), body.get("value")
    valid = False
    if isinstance(key, str):
        if key == "scope":
            valid = value == "user" or value == "all" and access.can(req.user, "see_all_sources")
        elif re.fullmatch(r"rows:[a-z_]{1,40}", key):
            valid = isinstance(value, str) and value in ("10", "50", "100", "all")
        elif re.fullmatch(r"filters:[a-z_]{1,40}", key):
            valid = isinstance(value, dict) and len(value) <= 30 and all(
                isinstance(k, str) and len(k) <= 50 and isinstance(v, (str, bool, int))
                and len(str(v)) <= 1000 for k, v in value.items()
            )
        elif re.fullmatch(r"hint:[a-zA-Z0-9_.-]{1,80}", key):
            valid = isinstance(value, bool)
    if not valid:
        fail(400, "invalid_value", field="preference")
    with common.app().vault.transaction() as data:
        saved = data["users"][req.user["id"]].setdefault("preferences", {})
        if key not in saved and len(saved) >= 100:
            fail(400, "invalid_value", field="preference")
        saved[key] = value
    return JSONResponse({"ok": True, "key": key, "value": value})


# ---------------------------------------------------------------------------------------
# header metrics (authenticated; every role)
# ---------------------------------------------------------------------------------------
@router.get("/api/sysinfo")
def system_info(req: Request):
    data = system_info_data(req)
    if not access.is_admin_role(req.user):
        data = {key: data[key] for key in ("database", "version", "jobs_running", "jobs_active", "jobs_progress", "disks")}
    return JSONResponse(data)


@router.get("/api/admin/system")
def admin_system(req: Request):
    return JSONResponse(admin_system_data(req))


def admin_system_data(req: Request, metrics: dict | None = None) -> dict:
    require(req, "see_all_sources")
    core = common.app()
    from .. import BUILD_DATE
    data = dict(metrics or system_info_data(req))
    data["cpu"] = {**data["cpu"], "process": sysinfo.process_cpu_percent()}
    data["uptime"] = {**data["uptime"], "app": max(0, time.monotonic() - core.started_at)}
    data["server_time"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    data["build_date"] = BUILD_DATE
    data["health"] = json.loads(healthz(req).body)
    info = dbm.inspect(core.db) if core.db_ready else None
    data["database"] = {**data["database"], "size": info.get("size") if info else None}
    return data


def system_info_data(req: Request) -> dict:
    core = common.app()
    info = sysinfo.system(core.settings, core.db_status(), core.jobs.running_count())
    data_dir = core.settings.data_dir.as_posix()
    if access.is_admin_role(req.user):
        areas = []
        for u in core.vault.data["users"].values():
            for a in access.areas(data_dir, u):
                a = dict(a)
                a["owner_id"] = u["id"]
                a["library_label"] = a["label"]
                a["label"] = f"{u['username']}: {a['label']}"
                areas.append(a)
    else:
        areas = [{**area, "owner_id": req.user["id"], "library_label": area["label"]}
                 for area in access.areas(data_dir, req.user)]
    sizes = {}
    if core.db_ready:
        try:
            for area in areas:
                where, args = access.library_filter(core, area["owner_id"])
                root = os.path.realpath(area["path"])
                prefix = root.rstrip("/") + "/"
                total = core.db.scalar(f"SELECT SUM(size) FROM files WHERE present=1 AND {where} "
                                       "AND (cur_path=? OR SUBSTR(cur_path,1,?)=?)", (*args, root, len(prefix), prefix))
                if total is not None:
                    sizes[(area["owner_id"], area["id"])] = int(total)
        except DBError as exc:
            fail(503, "db_unavailable", reason=exc.code)
    info["disks"] = sysinfo.source_disks(core.settings, areas, sizes, lambda p: common.disp(req, p))
    if not access.is_admin_role(req.user):
        for disk in info["disks"]:
            disk.pop("source_path_container", None)
            disk.pop("dest_path_container", None)
    info["jobs_active"], info["jobs_progress"] = 0, None
    if core.db_ready:
        owner = None if access.is_admin_role(req.user) else req.user["id"]
        rows = core.db.query("SELECT progress_done,progress_total FROM jobs WHERE status IN ('running','queued','paused')" +
                             (" AND owner_id=?" if owner else ""), (owner,) if owner else ())
        info["jobs_active"] = len(rows)
        measured = [min(100, 100 * row["progress_done"] / row["progress_total"]) for row in rows if row["progress_total"]]
        if measured:
            info["jobs_progress"] = round(sum(measured) / len(measured), 1)
    if core.db_ready and not access.is_admin_role(req.user):
        info["jobs_running"] = int(core.db.scalar("SELECT COUNT(*) FROM jobs WHERE owner_id=? AND status='running'",
                                                 (req.user["id"],)) or 0)
    return info


def create_app(core):
    common.APP = core
    from . import routes_admin, routes_tool  # noqa: F401  (register routes)
    return ASGIApp(core)


__all__ = ["create_app", "router", "need_db", "require", "dbm"]
