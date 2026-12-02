"""rc.16 cache revalidation and first-load regressions."""
import hashlib
import re
import tempfile
import unittest
from pathlib import Path

from helpers import Instance, STRONG, write
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, tree_hash, wait_job
from twincheck import VERSION


class Rc16Assets(unittest.TestCase):
    def test_restart_first_sign_in_revalidates_shell_and_plain_named_assets(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        client = inst.admin()
        cached = {}
        for path in ("/", "/static/css/app.css", "/static/js/app.js"):
            response = client.get(path)
            self.assertEqual(response.status, 200, response.text)
            self.assertEqual(response.headers["cache-control"], "no-cache")
            self.assertEqual(response.headers["etag"], '"' + hashlib.sha256(response.body).hexdigest() + '"')
            cached[path] = response
        asset_version = hashlib.sha256(VERSION.encode("utf-8")).hexdigest()[:16]
        self.assertIn(f'/static/css/app.css?v={asset_version}"', cached["/"].text)
        self.assertIn(f'/static/js/app.js?v={asset_version}"', cached["/"].text)
        inst.stop()
        inst.start()
        client.app = inst.app
        self.assertEqual(client.login("admin", STRONG).status, 200)
        for path, previous in cached.items():
            response = client.get(path, headers={"If-None-Match": previous.headers["etag"]})
            self.assertEqual(response.status, 304, path)
            self.assertEqual(response.body, b"")
            self.assertEqual(response.headers["cache-control"], "no-cache")
            self.assertEqual(response.headers["etag"], previous.headers["etag"])
            self.assertNotIn("content-length", response.headers)
            mismatch = client.get(path, headers={"If-None-Match": '"old-release"'})
            self.assertEqual(mismatch.status, 200)
            self.assertEqual(mismatch.body, previous.body)
        shell = client.get("/").text
        self.assertLess(shell.index('rel="stylesheet"'), shell.index('<script type="module"'))
        self.assertNotRegex(shell, re.compile(r'app\.[0-9a-f]{8,}\.(css|js)'))

    def test_shell_etag_tracks_rendered_theme_and_head_has_no_body(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        client = inst.admin()
        light = client.get("/", headers={"Cookie": "tc_theme=light"})
        dark = client.get("/", headers={"Cookie": "tc_theme=dark", "If-None-Match": light.headers["etag"]})
        self.assertEqual(dark.status, 200)
        self.assertNotEqual(dark.headers["etag"], light.headers["etag"])
        self.assertEqual(dark.headers["vary"], "Cookie")
        head = client.request("HEAD", "/static/css/app.css")
        self.assertEqual(head.status, 200)
        self.assertEqual(head.body, b"")
        self.assertGreater(int(head.headers["content-length"]), 0)


class Rc16Scope(unittest.TestCase):
    def test_all_scope_review_writes_require_each_actual_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 3166)
                    other, other_user, _ = library(inst, admin, "other", 3167)
                    for owner, client in ((uid, user), (other, other_user)):
                        row = inst.core.db.query_one("SELECT id FROM review_items WHERE owner_id=? ORDER BY id LIMIT 1", (owner,))
                        result = admin.post("/api/review/" + str(row["id"]), {"action": "save", "fields": {"make": "Synthetic owner choice"}})
                        self.assertEqual(result.status, 403, result.text)
                        result = client.post("/api/review/" + str(row["id"]), {"action": "save", "fields": {"make": "Synthetic owner choice"}})
                        self.assertEqual(result.status, 200, result.text)
                    result = admin.post("/api/review/plan", {"scope": "all"})
                    self.assertEqual(result.status, 403, result.text)
                    for owner, client in ((uid, user), (other, other_user)):
                        planned = client.post("/api/review/plan", {})
                        self.assertEqual(planned.status, 202, planned.text)
                        plan_id = planned.json()["job_id"]
                        self.assertEqual(wait_job(inst.core, plan_id)["status"], "completed")
                        items = inst.core.db.query("SELECT owner_id FROM plan_items WHERE plan_job_id=?", (plan_id,))
                        self.assertEqual({row["owner_id"] for row in items}, {owner})
                        self.assertEqual(admin.post(f"/api/plans/{plan_id}/confirm", {"confirm": True}).status, 403)
                        confirmed = client.post(f"/api/plans/{plan_id}/confirm", {"confirm": True})
                        self.assertEqual(confirmed.status, 202, confirmed.text)
                        done = wait_job(inst.core, confirmed.json()["job_id"])
                        self.assertEqual(done["status"], "completed", done["error"])
                    self.assertEqual(user.post("/api/review/plan", {"scope": "all"}).status, 403)

    def test_orphan_copy_cleanup_preserves_current_duplicate_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 3165)
                    row = inst.core.db.query_one("SELECT * FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (uid,))
                    ghost = str(inst.data / "unassigned" / row["name"])
                    write(Path(ghost), Path(row["cur_path"]).read_bytes())
                    inst.core.db.execute("INSERT INTO files (owner_id,cur_path,size,sha256,media_kind,status,present,dup_group_id) VALUES (?,?,?,?,?,?,?,?)",
                                         (uid, ghost, row["size"], row["sha256"], "image", "duplicate", 1, row["dup_group_id"]))
                    before = user.get("/api/duplicates").json()
                    preview = admin.post("/api/admin/db/orphans/preview").json()
                    response = admin.post("/api/admin/db/orphans/confirm", {"confirm": True, "fingerprint": preview["fingerprint"]})
                    self.assertEqual(wait_job(inst.core, response.json()["job_id"])["status"], "completed")
                    after = user.get("/api/duplicates").json()
                    self.assertEqual((after["total"], after["recoverable"]), (before["total"], before["recoverable"]))
                    self.assertTrue(Path(ghost).exists())

    def test_current_assignments_exclude_orphans_destinations_and_duplicate_trees(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 3161)
                    other, foreign, _ = library(inst, admin, "old", 3162)
                    write(inst.data / "pippo" / "Duplicates" / "excluded.jpg", b"synthetic")
                    original = inst.core.db.query_one("SELECT * FROM files WHERE owner_id=? LIMIT 1", (uid,))
                    for relative in ("pippo/Duplicates/excluded.jpg", "destination/excluded.jpg", "No Ax/IMAGE_195.jpg"):
                        path = str(inst.data / relative)
                        inst.core.db.execute("INSERT INTO files (owner_id,source_id,cur_path,name,size,media_kind,present,status,phase_meta) "
                                             "VALUES (?,?,?,?,?,?,?,?,?)",
                                             (uid, original["source_id"], path, relative.rsplit("/", 1)[-1], 100, "image", 1, "indexed", "pending"))
                    with inst.core.vault.transaction() as data:
                        data["users"][other]["sources"] = []
                    home = admin.get("/api/dashboard").json()
                    self.assertEqual(home["files"]["total"], 2)
                    self.assertEqual(home["files"]["total"],
                                     user.get("/api/dashboard").json()["files"]["total"] +
                                     foreign.get("/api/dashboard").json()["files"]["total"])
                    self.assertEqual(home["duplicates"]["groups"], 1)
                    self.assertEqual(admin.get("/api/duplicates?scope=all").json()["total"], 1)
                    self.assertEqual(home["metadata"], admin.get("/api/metadata/results?scope=all").json()["population"])
                    self.assertEqual(home["metadata"], admin.get("/api/review?scope=all").json()["population"])
                    self.assertEqual(sum(row["n"] for row in admin.get("/api/report?scope=all").json()["files"]), 2)
                    for url in ("/api/dashboard", "/api/duplicates?scope=all", "/api/review?scope=all"):
                        self.assertNotIn("IMAGE_195", admin.get(url).text)
                    self.assertEqual(home["libraries"][0]["indexed_bytes"], sum(
                        row["size"] for row in inst.core.db.query("SELECT size FROM files WHERE owner_id=? AND status<>'indexed'", (uid,))))

    def test_orphan_cleanup_is_previewed_scoped_stale_checked_and_db_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 3163)
                    other, _, _ = library(inst, admin, "orphan", 3164)
                    with inst.core.vault.transaction() as data:
                        data["users"][other]["sources"] = []
                    before = tree_hash(inst.data)
                    preview = admin.post("/api/admin/db/orphans/preview").json()
                    self.assertEqual(preview["counts"]["files"], 2)
                    self.assertEqual(user.post("/api/admin/db/orphans/preview").status, 403)
                    self.assertEqual(user.post("/api/admin/db/orphans/confirm", {"confirm": True}).status, 403)
                    self.assertEqual(admin.post("/api/admin/db/orphans/confirm", {"confirm": True, "fingerprint": "stale"}).status, 409)
                    self.assertIsNone(inst.core.maintenance)
                    response = admin.post("/api/admin/db/orphans/confirm", {"confirm": True, "fingerprint": preview["fingerprint"]})
                    self.assertEqual(response.status, 202, response.text)
                    result = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(result["status"], "completed", result["error"])
                    self.assertEqual(tree_hash(inst.data), before)
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (uid,)), 2)
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (other,)), 0)
                    self.assertEqual(inst.core.vault.snapshot()["audit"][-1]["event"], "ORPHAN_ANALYSIS_REMOVED")
                    self.assertIsNone(inst.core.maintenance)


class Rc16Database(unittest.TestCase):
    def test_stale_database_namespace_cannot_submit_operations(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        namespace = admin.get("/api/bootstrap").json()["database_namespace"]
        with inst.core.vault.transaction() as data:
            data["database_epoch"] += 1
        response = admin.post("/api/duplicates/plan", {}, headers={"X-Database-Namespace": namespace})
        self.assertEqual(response.status, 409, response.text)
        self.assertEqual(response.json()["error"], "database_changed")
        self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM jobs"), 0)

    def test_inspection_does_not_change_sqlite_bytes_or_journal_mode(self):
        import sqlite3
        from twincheck.db import manager
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        path = inst.state / "read-only-inspection.sqlite3"
        with sqlite3.connect(path) as database:
            database.execute("CREATE TABLE unrelated (id INTEGER)")
            database.execute("INSERT INTO unrelated VALUES (1)")
        before = path.read_bytes()
        info = manager.inspect(inst.core.make_db({"type": "sqlite", "path": str(path)}))
        self.assertTrue(info["reachable"])
        self.assertEqual(path.read_bytes(), before)
        with sqlite3.connect(path) as database:
            self.assertEqual(database.execute("PRAGMA journal_mode").fetchone()[0], "delete")

    def test_missing_configured_sqlite_starts_admin_only_recovery_without_creating_a_database(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        inst.data.joinpath("pippo").mkdir()
        from helpers import make_user
        _, user = make_user(inst.admin(), "pippo", [{"path": "pippo"}])
        user_password = user.password
        params = dict(inst.core.vault.snapshot()["database"])
        identity = inst.core.vault.snapshot()["database_id"]
        inst.stop()
        path = Path(params["path"])
        moved = path.with_name("relocated.sqlite3")
        path.rename(moved)
        inst.start()
        self.assertFalse(path.exists(), "Startup silently created an empty replacement")
        self.assertTrue(inst.core.recovery_mode)
        self.assertEqual(inst.client().get("/health").json(), {"status": "ok"})
        self.assertEqual(inst.client().login("pippo", user_password).status, 503)
        admin = inst.admin()
        self.assertTrue(admin.get("/api/bootstrap").json()["recovery_mode"])
        self.assertEqual(admin.get("/api/dashboard").status, 503)
        self.assertEqual(admin.post("/api/admin/db/orphans/preview").status, 503)
        self.assertEqual(admin.get("/api/admin/db").json()["database_id"], identity)
        check = admin.post("/api/admin/db/current/check").json()
        self.assertEqual(len(check["checks"]), 5)
        self.assertFalse(check["checks"][0]["ok"])
        body = {"database": {"type": "sqlite", "path": str(moved)}}
        test = admin.post("/api/admin/db/connection/test", body)
        self.assertEqual(test.status, 200, test.text)
        self.assertTrue(test.json()["same_identity"])
        self.assertEqual(admin.post("/api/admin/db/connection/save", {**body, "confirm": True}).status, 409)
        save = admin.post("/api/admin/db/connection/save", {**body, "confirm": True, "test_token": test.json()["test_token"]})
        self.assertEqual(save.status, 200, save.text)
        self.assertFalse(inst.core.recovery_mode)
        self.assertEqual(inst.core.vault.snapshot()["database_id"], identity)
        self.assertFalse(path.exists())

    def test_unreachable_mariadb_uses_vault_credentials_for_admin_recovery(self):
        import socket
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        with socket.socket() as socket_:
            socket_.bind(("127.0.0.1", 0))
            port = socket_.getsockname()[1]
        with inst.core.vault.transaction() as data:
            data["database"] = {"type": "mariadb", "host": "127.0.0.1", "port": port,
                                "database": "synthetic_missing", "user": "synthetic", "password": ""}
        inst.stop()
        inst.start()
        self.assertTrue(inst.core.recovery_mode)
        self.assertEqual(inst.admin().get("/api/admin/db").status, 200)
        self.assertEqual(inst.client().get("/health").status, 200)

    def test_current_database_probe_rolls_back_and_same_identity_cannot_be_switched(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    identity = inst.core.vault.snapshot()["database_id"]
                    response = admin.post("/api/admin/db/current/check")
                    self.assertEqual(response.status, 200, response.text)
                    self.assertTrue(all(check["ok"] for check in response.json()["checks"]), response.text)
                    from twincheck.db.schema import get_meta
                    self.assertEqual(get_meta(inst.core.db, "db_id"), identity)
                    settings = dict(inst.core.vault.snapshot()["database"])
                    test = admin.post("/api/admin/db/test", {"database": settings}).json()
                    self.assertTrue(test["is_current"])
                    refused = admin.post("/api/admin/db/switch", {"database": settings, "confirm": True})
                    self.assertEqual(refused.status, 400)
                    self.assertEqual(refused.json()["error"], "same_database")

    def test_picker_validates_roots_purpose_traversal_and_symlink_escape(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        write(inst.data / "pippo" / "synthetic.jpg", b"synthetic")
        write(inst.data / "private" / "private.jpg", b"synthetic")
        from helpers import make_user
        _, user = make_user(admin, "pippo", [{"path": "pippo"}])
        inst.state.joinpath("escape").symlink_to(inst.data, target_is_directory=True)
        write(inst.state / "subdirectory" / "nested.db", b"synthetic")
        for name in ("allowed.db", "ignored.sqlite", "ignored.db-wal", "private.lock"):
            write(inst.state / name, b"synthetic")
        root = admin.get("/api/picker?purpose=database").json()
        self.assertEqual(root["root"], "/state")
        names = {row["name"] for row in root["entries"]}
        self.assertIn("allowed.db", names)
        self.assertTrue(all(not row["directory"] and row["selectable"] for row in root["entries"]))
        for excluded in ("escape", "subdirectory", "ignored.sqlite", "ignored.db-wal", "private.lock", "vault.enc"):
            self.assertNotIn(excluded, names)
        self.assertEqual(admin.get("/api/picker?purpose=database&path=escape").status, 400)
        self.assertEqual(admin.get("/api/picker?purpose=database&path=subdirectory").status, 400)
        self.assertEqual(admin.post("/api/picker/validate", {"purpose": "database", "path": "subdirectory/nested.db"}).status, 400)
        for path in ("../data", "/etc", "escape/pippo/synthetic.jpg"):
            self.assertEqual(admin.post("/api/picker/validate", {"purpose": "database", "path": path}).status, 400)
        self.assertEqual(user.get("/api/picker?purpose=database").status, 403)
        mine = user.get("/api/picker?purpose=folder").json()
        self.assertEqual([row["name"] for row in mine["entries"]], ["pippo"])
        self.assertEqual(user.get("/api/picker?path=private").status, 400)
        self.assertEqual(admin.post("/api/picker/validate", {"purpose": "database_new", "new_name": "../outside.db"}).status, 400)
        selected = admin.post("/api/picker/validate", {"purpose": "database_new", "new_name": "new.sqlite3"})
        self.assertEqual(selected.status, 200, selected.text)
        self.assertFalse(inst.state.joinpath("new.sqlite3").exists())
