"""Synthetic reset, retained-history previews and password-denial regressions."""
import csv
import fcntl
import io
import ipaddress
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

from helpers import STRONG, make_user
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, tree_hash, wait_job
from twincheck import events
from twincheck.services import maintenance


class Rc18Reset(unittest.TestCase):
    def test_denied_reset_releases_every_lock_and_the_next_request_is_served(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, _, _ = library(inst, admin, "pippo", 18200)
                    before = tree_hash(inst.data)
                    preview = admin.post("/api/admin/db/reset/preview", {"owner": uid}).json()
                    denied = admin.post("/api/admin/db/reset/confirm", {
                        **preview["options"], "fingerprint": preview["fingerprint"],
                        "confirm": "RESET", "password": "wrong",
                    })
                    self.assertEqual(denied.status, 403)
                    self.assertIsNone(inst.core.maintenance)
                    self.assertFalse(inst.core.jobs.blocked)

                    def next_request():
                        try:
                            for lock in (inst.core.lock, inst.core.jobs._lock, inst.core.vault._mutex):
                                self.assertTrue(lock.acquire(timeout=1), "Denied reset retained a lock")
                                lock.release()
                            with inst.core.vault.lock_path.open("rb") as handle:
                                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                fcntl.flock(handle, fcntl.LOCK_UN)
                            with inst.core.db.transaction(immediate=True):
                                inst.core.db.execute("UPDATE files SET present=present WHERE owner_id=?", (uid,))
                            self.assertEqual(admin.get("/healthz").status, 200)
                            result = admin.post("/api/admin/db/reset/preview", {"owner": uid})
                            self.assertEqual(result.status, 200, result.text)
                            self.assertEqual(result.json()["fingerprint"], preview["fingerprint"])
                        finally:
                            inst.core.db.close_thread()

                    with ThreadPoolExecutor(max_workers=1) as pool:
                        pool.submit(next_request).result(timeout=5)
                    self.assertEqual(tree_hash(inst.data), before)

    def test_legacy_reset_messages_and_password_events_never_lose_the_client_ip(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user = make_user(admin, "pippo", [])
                    with inst.core.vault.transaction() as data:
                        legacy = {"ts": "2026-11-30T12:00:00Z", "actor": "admin", "event": "ANALYSIS_RESET",
                                  "params": {"scope": uid, "counts": {"files": 94}, "options": {},
                                             "ip": "192.0.2.18"},
                                  "message": f"Reset {uid}: {{'files': 94}}"}
                        data["audit"].append(legacy)
                    for response in (admin.get("/api/admin/audit").json()["items"],
                                     list(csv.DictReader(io.StringIO(admin.get("/api/admin/audit.csv").text)))):
                        row = next(row for row in response if row["event"] == "ANALYSIS_RESET")
                        self.assertIn("Analysis data of pippo reset by admin: 94 files.", row["message"])
                        self.assertNotIn(uid, row["message"])
                        self.assertNotIn("{", row["message"])
                    denied = user.post("/api/me/password", {"current": "wrong"}, ip="192.0.2.19")
                    self.assertEqual(denied.status, 400)
                    activity = user.get("/api/me/security-activity").json()["items"][0]
                    self.assertEqual((activity["event"], activity["ip"]), ("PASSWORD_CHANGE_DENIED", "192.0.2.19"))
                    changed = user.post("/api/me/password", {"current": user.password, "password": STRONG + "new",
                                                            "password_confirm": STRONG + "new"}, ip="192.0.2.20")
                    self.assertEqual(changed.status, 200, changed.text)
                    self.assertEqual(user.get("/api/me/security-activity").json()["items"][0]["ip"], "192.0.2.20")

    def test_reset_names_target_and_actor_and_uses_trusted_client_ip(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, _, _ = library(inst, admin, "pippo", 18101)
                    inst.core.settings.trusted_proxies = (ipaddress.ip_network("10.0.0.5/32"),)
                    preview = admin.post("/api/admin/db/reset/preview", {"owner": uid}).json()
                    body = {**preview["options"], "fingerprint": preview["fingerprint"], "confirm": "RESET", "password": STRONG}
                    denied = admin.post("/api/admin/db/reset/confirm", {**body, "password": "wrong"}, ip="10.0.0.5",
                                        headers={"X-Forwarded-For": "192.0.2.18"})
                    self.assertEqual(denied.status, 403)
                    denial = inst.core.vault.snapshot()["audit"][-1]
                    self.assertEqual(denial["params"]["ip"], "192.0.2.18")
                    self.assertIn("pippo denied for admin from 192.0.2.18: wrong password", denial["message"])
                    response = admin.post("/api/admin/db/reset/confirm", body, ip="10.0.0.5",
                                          headers={"X-Forwarded-For": "192.0.2.18"})
                    self.assertEqual(response.status, 202, response.text)
                    jid = response.json()["job_id"]
                    self.assertEqual(wait_job(inst.core, jid)["status"], "completed")
                    job = admin.get(f"/api/jobs/{jid}").json()
                    self.assertEqual(job["params"]["target_username"], "pippo")
                    stored = json.loads(inst.core.db.scalar("SELECT params FROM jobs WHERE id=?", (jid,)))
                    self.assertNotIn("target_username", stored)
                    self.assertNotIn("pippo", json.dumps(stored))
                    event = next(row for row in admin.get("/api/admin/audit").json()["items"] if row["event"] == "ANALYSIS_RESET")
                    self.assertEqual(event["ip"], "192.0.2.18")
                    self.assertIn("Analysis data of pippo reset by admin: 2 files, 1 duplicate group", event["message"])
                    self.assertIn("History, Diagnostics and Security Log kept.", event["message"])
                    self.assertNotIn(uid, event["message"])
                    self.assertNotIn("{", event["message"])
                    exported = list(csv.DictReader(io.StringIO(admin.get("/api/admin/audit.csv").text)))
                    self.assertEqual(next(row for row in exported if row["event"] == "ANALYSIS_RESET")["source_ip"], "192.0.2.18")

    def test_every_password_confirmed_admin_action_denies_and_audits_without_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user = make_user(admin, "pippo", [])
                    group = admin.post("/api/admin/groups", {"name": "Synthetic"}).json()["id"]
                    cases = [
                        ("POST", "/api/admin/db/reset/confirm", "ANALYSIS_RESET_DENIED", {"owner": uid, "history": True}),
                        ("POST", "/api/admin/db/orphans/confirm", "ORPHAN_ANALYSIS_REMOVAL_DENIED", {}),
                        ("POST", "/api/admin/db/switch", "DB_SWITCH_DENIED", {}),
                        ("POST", "/api/admin/db/connection/save", "DB_CONNECTION_UPDATE_DENIED", {}),
                        ("POST", "/api/admin/db/migrate-schema", "DB_MIGRATION_DENIED", {}),
                        ("DELETE", f"/api/admin/users/{uid}", "USER_DELETE_DENIED", {}),
                        ("POST", f"/api/admin/users/{uid}/password", "PASSWORD_RESET_DENIED", {}),
                        ("DELETE", f"/api/admin/groups/{group}", "GROUP_DELETE_DENIED", {}),
                        ("POST", "/api/admin/owners/reassign", "OWNER_REASSIGN_DENIED", {}),
                        ("POST", "/api/admin/key/commit", "KEY_ROTATION_DENIED", {}),
                        ("POST", "/api/admin/transfer/start", "TRANSFER_START_DENIED", {}),
                        ("POST", "/api/admin/transfer/123/purge", "DESTINATION_PURGE_DENIED", {}),
                    ]
                    before = tree_hash(inst.data)
                    for method, path, code, payload in cases:
                        with self.subTest(path=path):
                            response = admin.request(method, path, {**payload, "confirm": "RESET", "password": "synthetic-wrong-password"},
                                                     ip="192.0.2.19", headers={"X-Forwarded-For": "198.51.100.1"})
                            self.assertEqual(response.status, 403, response.text)
                            event = inst.core.vault.snapshot()["audit"][-1]
                            self.assertEqual(event["event"], code)
                            self.assertEqual(event["params"]["reason"], "wrong password")
                            self.assertEqual(event["params"]["ip"], "192.0.2.19")
                            self.assertEqual(event["actor"], "admin")
                            self.assertNotIn("synthetic-wrong-password", json.dumps(event))
                            self.assertNotIn("usr_", event["message"])
                            if code == "ANALYSIS_RESET_DENIED":
                                self.assertIn("pippo", event["message"])
                    self.assertEqual(tree_hash(inst.data), before)
                    self.assertIsNotNone(inst.core.user(uid))
                    self.assertEqual(user.get("/api/admin/users/available?username=pippo").status, 403)
                    for password in (["not-a-password"], {"unexpected": "object"}):
                        response = admin.post("/api/admin/db/reset/confirm", {"owner": uid, "confirm": "RESET", "password": password})
                        self.assertEqual(response.status, 403, response.text)
                        self.assertEqual(inst.core.vault.snapshot()["audit"][-1]["event"], "ANALYSIS_RESET_DENIED")

    def test_reset_deletes_all_linked_previews_without_turning_history_into_orphans(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, _, _ = library(inst, admin, "pippo", 18102)
                    foreign, _, _ = library(inst, admin, "other", 18103)
                    db = inst.core.db
                    admin_id = inst.core.user_by_name("admin")["id"]
                    target_file = db.query_one("SELECT id,cur_path FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (uid,))
                    foreign_file = db.query_one("SELECT id,cur_path FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (foreign,))
                    job33 = db.insert("INSERT INTO jobs (id,kind,owner_id,status,params) VALUES (?,?,?,?,?)",
                                      (33, "organize_apply", uid, "completed", "{}"))
                    for n in range(35):
                        path = str(inst.data / "old-pippo" / f"moved-{n}.jpg")
                        db.execute("INSERT INTO manifest (owner_id,job_id,file_id,action,orig_path,new_path) VALUES (?,?,?,?,?,?)",
                                   (uid, job33, target_file["id"], "move", path, path + ".moved"))
                        db.execute("INSERT INTO move_journal (owner_id,job_id,file_id,op,src,dst,state) VALUES (?,?,?,?,?,?,?)",
                                   (uid, job33, target_file["id"], "move", path, path + ".moved", "done"))
                        # Historical undo previews already detached from the index.
                        db.execute("INSERT INTO plan_items (owner_id,plan_job_id,kind,src,payload,status) VALUES (?,?,?,?,?,?)",
                                   (uid, job33, "undo_move", path + ".moved", "{}", "planned"))
                    for owner, fid, plan_job in ((uid, target_file["id"], job33), (admin_id, target_file["id"], job33),
                                                  (foreign, target_file["id"], 0)):
                        db.execute("INSERT INTO plan_items (owner_id,file_id,plan_job_id,kind,status) VALUES (?,?,?,?,?)",
                                   (owner, fid, plan_job, "organize", "planned"))
                    for n in range(83):
                        db.execute("INSERT INTO plan_items (owner_id,kind,src,status) VALUES (?,?,?,?)",
                                   (foreign, "organize", str(inst.data / "old-other" / str(n)), "planned"))
                    kept_plan = db.insert("INSERT INTO plan_items (owner_id,file_id,kind,status) VALUES (?,?,?,?)",
                                         (foreign, foreign_file["id"], "organize", "planned"))
                    before = maintenance.orphan_preview(inst.core)
                    self.assertEqual(before["counts"]["plan_items"], 83)
                    self.assertEqual(before["kept_history_previews"], 35)
                    library_before = tree_hash(inst.data)
                    preview = admin.post("/api/admin/db/reset/preview", {"owner": uid}).json()
                    self.assertEqual(preview["history_moves"], 35)
                    response = admin.post("/api/admin/db/reset/confirm", {**preview["options"], "fingerprint": preview["fingerprint"],
                                                                         "confirm": "RESET", "password": STRONG})
                    self.assertEqual(response.status, 202, response.text)
                    self.assertEqual(wait_job(inst.core, response.json()["job_id"])["status"], "completed")
                    after = maintenance.orphan_preview(inst.core)
                    for category, count in before["counts"].items():
                        self.assertLessEqual(after["counts"][category], count, category)
                    self.assertEqual(after["counts"]["plan_items"], 83)
                    self.assertEqual(after["kept_history_previews"], 0)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM plan_items WHERE owner_id=?", (uid,)), 0)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM plan_items WHERE file_id=?", (target_file["id"],)), 0)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM manifest WHERE owner_id=?", (uid,)), 35)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM move_journal WHERE owner_id=?", (uid,)), 35)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM manifest WHERE owner_id=? AND file_id IS NOT NULL", (uid,)), 0)
                    self.assertEqual(db.scalar("SELECT id FROM plan_items WHERE id=?", (kept_plan,)), kept_plan)
                    self.assertEqual(tree_hash(inst.data), library_before)

    def test_orphan_removal_cleans_detached_analysis_but_keeps_history_previews_and_refreshes_inventory(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, _, _ = library(inst, admin, "pippo", 18104)
                    db = inst.core.db
                    fid = db.scalar("SELECT MIN(id) FROM files WHERE owner_id=?", (uid,))
                    path = db.scalar("SELECT cur_path FROM files WHERE id=?", (fid,))
                    db.execute("INSERT INTO manifest (owner_id,file_id,action,orig_path,new_path) VALUES (?,?,?,?,?)",
                               (uid, fid, "move", path, path))
                    history_preview = db.insert("INSERT INTO plan_items (owner_id,file_id,kind,src,status) VALUES (?,?,?,?,?)",
                                                (uid, fid, "undo_move", path, "planned"))
                    db.execute("INSERT INTO plan_items (owner_id,kind,status) VALUES (?,?,?)", (uid, "organize", "planned"))
                    with inst.core.vault.transaction() as data:
                        data["users"][uid]["sources"] = []
                    preview = admin.post("/api/admin/db/orphans/preview").json()
                    self.assertEqual(preview["counts"]["files"], 2)
                    self.assertEqual(preview["counts"]["plan_items"], 1)
                    self.assertEqual(preview["kept_history_previews"], 1)
                    response = admin.post("/api/admin/db/orphans/confirm", {"fingerprint": preview["fingerprint"],
                                                                         "confirm": True, "password": STRONG}, ip="192.0.2.20")
                    self.assertEqual(response.status, 202, response.text)
                    self.assertEqual(wait_job(inst.core, response.json()["job_id"])["status"], "completed")
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM files"), 0)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM plan_items"), 1)
                    self.assertIsNone(db.scalar("SELECT file_id FROM plan_items WHERE id=?", (history_preview,)))
                    self.assertEqual(admin.get("/api/admin/db").json()["info"]["inventory"]["files"]["total"], 0)
                    self.assertEqual(inst.core.vault.snapshot()["audit"][-1]["params"]["ip"], "192.0.2.20")

    def test_username_and_source_validation_are_admin_only_and_name_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 18105)
                    for username, reason in (("ADMIN", "reserved_admin_username"), ("ab", "invalid_username"),
                                             ("PIPPO", "username_taken")):
                        response = admin.get("/api/admin/users/available?username=" + username).json()
                        self.assertEqual(response, {"available": False, "reason": reason})
                    self.assertTrue(admin.get(f"/api/admin/users/available?username=pippo&exclude_user={uid}").json()["available"])
                    self.assertTrue(admin.get("/api/admin/users/available?username=available").json()["available"])
                    response = admin.post("/api/admin/sources/validate", {"sources": [{"path": "pippo"}]})
                    self.assertEqual(response.status, 400)
                    self.assertEqual(response.json()["params"], {"path": str(inst.data / "pippo"), "owner": "pippo"})
                    self.assertEqual(user.post("/api/admin/sources/validate", {"sources": []}).status, 403)
                    for sources in ("bad", False, [None], [{"path": 123}], [{"path": "pippo", "label": {}}]):
                        self.assertEqual(admin.post("/api/admin/sources/validate", {"sources": sources}).status, 400)
                    self.assertEqual(admin.post("/api/admin/sources/validate", {"owner_id": False, "sources": []}).status, 400)

    def test_readable_reset_summaries_handle_singular_and_optional_history(self):
        text = events.render("ANALYSIS_RESET", {"actor": "admin", "target_username": "pippo",
                            "counts": {"files": 94, "dup_groups": 5, "jobs": 33, "plan_items": 107, "review_items": 68}})
        self.assertEqual(text, "Analysis data of pippo reset by admin: 94 files, 5 duplicate groups, 33 jobs, "
                         "107 plan items, 68 review items. History, Diagnostics and Security Log kept.")
        cleared = events.render("ANALYSIS_RESET", {"actor": "admin", "target_username": "pippo",
                                "counts": {"files": 1}, "options": {"history": True}})
        self.assertIn("1 file. Diagnostics and Security Log kept.", cleared)
        self.assertNotIn("{", cleared)
