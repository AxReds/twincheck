"""Scoped live snapshots, canonical operations, progress and current-source verification."""
import hashlib
import json
import tempfile
import unittest
from unittest import mock

from helpers import jpeg_bytes, make_user, write
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, wait_job


class Rc18Progress(unittest.TestCase):
    def test_transfer_card_is_running_first_and_links_a_complete_owner_filtered_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user = make_user(admin, "transfer-user", [])
                    other, _ = make_user(admin, "other-transfer-user", [])
                    db = inst.core.db
                    active = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("import", uid, "running"))
                    db.execute("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("export", uid, "completed"))
                    db.execute("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("verify", uid, "running"))
                    foreign = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("migrate", other, "running"))
                    current = user.get("/api/jobs?kind=transfer&card=1&limit=1").json()
                    self.assertEqual(current["total"], 2)
                    self.assertEqual([row["id"] for row in current["items"]], [active])
                    history = user.get("/api/jobs?kind=transfer&limit=all").json()
                    self.assertEqual(len(history["items"]), 2)
                    self.assertNotIn(foreign, [row["id"] for row in history["items"]])
                    self.assertEqual(admin.get("/api/jobs?kind=transfer&limit=all").json()["total"], 3)

    def test_counters_are_current_scoped_db_only_and_distinct_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 181)
                    library(inst, admin, "other", 182)
                    db = inst.core.db
                    file_id = db.scalar("SELECT MIN(id) FROM files WHERE owner_id=?", (uid,))
                    db.execute("INSERT INTO review_items (owner_id,file_id,kind,status,proposals,details) VALUES (?,?,?,?,?,?)",
                               (uid, file_id, "verify_mismatch", "pending", "[]", "{}"))
                    self.assertEqual(inst.client().get("/api/counters").status, 401)
                    self.assertEqual(user.get("/api/counters?scope=all").status, 403)
                    with mock.patch("twincheck.services.scan.iter_dirs", side_effect=AssertionError("disk traversal")), \
                         mock.patch("twincheck.web.app.system_info_data", side_effect=AssertionError("metrics")), \
                         mock.patch("twincheck.fsutil.sha256_file", side_effect=AssertionError("media read")):
                        own = user.get("/api/counters").json()
                        all_sources = admin.get("/api/counters?scope=all").json()
                        empty = admin.get("/api/counters?scope=user").json()
                    self.assertEqual((own["duplicates"], own["metadata"], own["organize"]), (1, 2, False))
                    self.assertEqual((all_sources["duplicates"], all_sources["metadata"]), (2, 4))
                    self.assertFalse(empty["analysed"])
                    self.assertEqual((empty["duplicates"], empty["metadata"], empty["jobs"]), (0, 0, 0))
                    db.execute("UPDATE dup_groups SET status='done' WHERE owner_id=?", (uid,))
                    db.execute("UPDATE review_items SET status='decided',decision=? WHERE owner_id=?",
                               ('{"action":"keep"}', uid))
                    updated = user.get("/api/counters").json()
                    self.assertEqual((updated["duplicates"], updated["metadata"]), (0, 0))
                    running = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("analyze_library", uid, "running"))
                    snapshot = user.get("/api/counters").json()
                    self.assertTrue(snapshot["analyzing"])
                    self.assertEqual(snapshot["jobs"], 1)
                    db.execute("UPDATE jobs SET status='cancelled' WHERE id=?", (running,))

    def test_preview_counter_requires_valid_unapplied_nonempty_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    uid, user, sid = library(inst, inst.admin(), "pippo", 183)
                    inst.core.db.execute("UPDATE files SET chosen_date='2000-01-02 03:04:05',chosen_date_source='review' WHERE owner_id=?", (uid,))
                    plan = user.post("/api/organize/plan", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
                    self.assertTrue(user.get("/api/counters").json()["organize"])
                    inst.core.db.execute("UPDATE review_items SET status='decided',decision=? WHERE owner_id=?",
                                         ('{"action":"keep"}', uid))
                    self.assertFalse(user.get("/api/counters").json()["organize"])
                    plan = user.post("/api/organize/plan", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
                    self.assertTrue(user.get("/api/counters").json()["organize"])
                    self.assertEqual(user.post(f"/api/organize/preview/{plan}/discard").status, 200)
                    self.assertFalse(user.get("/api/counters").json()["organize"])

    def test_home_uses_current_sources_while_history_retains_outside_operations(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    own_id = admin.get("/api/bootstrap").json()["user"]["id"]
                    uid, _, _ = library(inst, admin, "pippo", 184)
                    db = inst.core.db
                    for owner, folder in ((own_id, "removed"), (uid, "pippo")):
                        job = db.insert("INSERT INTO jobs (kind,owner_id,status,created_at) VALUES (?,?,?,?)",
                                        ("dedupe_apply", owner, "completed", "2026-12-01T10:00:00Z"))
                        db.execute("INSERT INTO manifest (job_id,owner_id,action,orig_path,new_path,created_at) VALUES (?,?,?,?,?,?)",
                                   (job, owner, "dup_move", str(inst.data / folder / "a.jpg"),
                                    str(inst.data / folder / "Duplicates" / "a.jpg"), "2026-12-01T10:00:00Z"))
                    for scope, expected, historical in (("all", 2, 2), ("user", 0, 1)):
                        home = admin.get("/api/dashboard?scope=" + scope).json()
                        history = admin.get("/api/report?scope=" + scope).json()
                        self.assertEqual(len(home["operations"]), expected)
                        self.assertEqual(len(history["operations"]), historical)
                        for item, operation in zip(home["operations"], history["operations"]):
                            self.assertEqual((item["job_id"], item["n"], item["user"]),
                                             (operation["id"], operation["count"], operation["user"]))
                    self.assertEqual(admin.post("/api/me/preferences", {"key": "scope", "value": "user"}).status, 200)
                    self.assertEqual(admin.get("/api/dashboard").json()["scope"], "user")
                    self.assertEqual(len(admin.get("/api/report").json()["operations"]), 1)
                    (inst.data / "removed").mkdir()
                    self.assertEqual(admin.patch("/api/admin/users/" + own_id,
                                                 {"sources": [{"path": "removed"}]}).status, 200)
                    self.assertEqual(len(admin.get("/api/dashboard?scope=user").json()["operations"]), 1)
                    self.assertEqual(len(admin.get("/api/dashboard?scope=all").json()["operations"]), 2)

    def test_verify_breakdown_excludes_orphans_and_checks_current_manifest_destinations(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    for n in range(4):
                        write(inst.data / "pippo" / f"file-{n}.jpg", jpeg_bytes(185 + n))
                    uid, user = make_user(admin, "pippo", [{"path": "pippo", "dest": "organized"}])
                    sid = user.get("/api/sources").json()["sources"][0]["id"]
                    analysis = user.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, analysis)["status"], "completed")
                    db = inst.core.db
                    files = db.query("SELECT * FROM files WHERE owner_id=? ORDER BY cur_path", (uid,))
                    write(inst.data / "pippo" / "file-1.jpg", b"changed")
                    (inst.data / "pippo" / "file-2.jpg").unlink()
                    db.execute("UPDATE files SET present=0 WHERE id=?", (files[2]["id"],))
                    original = inst.data / "pippo" / "file-3.jpg"
                    moved = inst.data / "organized" / "file-3.jpg"
                    moved.parent.mkdir()
                    original.rename(moved)
                    digest = hashlib.sha256(moved.read_bytes()).hexdigest()
                    db.execute("UPDATE files SET cur_path=?,cur_path_hash=? WHERE id=?",
                               (str(moved), hashlib.sha256(str(moved).encode()).hexdigest(), files[3]["id"]))
                    db.execute("INSERT INTO manifest (owner_id,file_id,action,orig_path,new_path,sha256_after) VALUES (?,?,?,?,?,?)",
                               (uid, files[3]["id"], "move", str(original), str(moved), digest))
                    orphan = inst.data / "unassigned" / "orphan.jpg"
                    db.execute("INSERT INTO files (owner_id,source_id,cur_path,cur_path_hash,name,ext,media_kind,size,present) "
                               "VALUES (?,?,?,?,?,?,?,?,?)",
                               (uid, sid, str(orphan), hashlib.sha256(str(orphan).encode()).hexdigest(),
                                orphan.name, "jpg", "image", 5, 1))
                    before = {str(path): path.read_bytes() for path in inst.data.rglob("*") if path.is_file()}
                    for client, scope in ((user, "user"), (admin, "all")):
                        verify = client.post("/api/verify", {"scope": scope}).json()["job_id"]
                        job = wait_job(inst.core, verify)
                        self.assertEqual(job["status"], "completed", job.get("error"))
                        result = json.loads(db.scalar("SELECT result FROM jobs WHERE id=?", (verify,)))
                        self.assertEqual(result, {"checked": 4, "mismatches": 2, "ok": 1, "moved": 1, "missing": 1, "changed": 1,
                                                  "scope": scope, "owners": {uid: 4}})
                        public = client.get(f"/api/jobs/{verify}").json()["result"]
                        self.assertEqual(public["scope"], scope)
                        self.assertEqual(public["owner_counts"], [{"id": uid, "user": "pippo", "count": 4}])
                        self.assertEqual(client.get("/api/report?scope=" + scope).json()["last_verification"]["moved"], 1)
                        db.execute("UPDATE files SET cur_path=?,cur_path_hash=? WHERE id=?",
                                   (str(original), hashlib.sha256(str(original).encode()).hexdigest(), files[3]["id"]))
                    self.assertEqual(before, {str(path): path.read_bytes() for path in inst.data.rglob("*") if path.is_file()})

    def test_progress_channel_and_one_card_keep_global_history_and_ownership(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 190)
                    other, _, _ = library(inst, admin, "other", 191)
                    db = inst.core.db
                    cursor = user.get("/api/progress").json()["cursor"]
                    active = db.insert("INSERT INTO jobs (kind,owner_id,status,updated_at) VALUES (?,?,?,?)",
                                       ("verify", uid, "running", cursor))
                    newer = db.insert("INSERT INTO jobs (kind,owner_id,status,finished_at) VALUES (?,?,?,?)",
                                      ("verify", uid, "completed", cursor))
                    foreign = db.insert("INSERT INTO jobs (kind,owner_id,status,finished_at) VALUES (?,?,?,?)",
                                        ("verify", other, "completed", cursor))
                    card = user.get("/api/jobs?kind=verify&card=1").json()
                    self.assertEqual(([item["id"] for item in card["items"]], card["total"]), ([active], 2))
                    self.assertEqual(len(user.get("/api/jobs?kind=verify&limit=all").json()["items"]), 2)
                    progress = user.get("/api/progress?since=" + cursor).json()
                    self.assertEqual({row["id"] for row in progress["jobs"]}, {active, newer})
                    self.assertNotIn(foreign, {row["id"] for row in progress["jobs"]})
                    self.assertIn(foreign, {row["id"] for row in admin.get("/api/progress?since=" + cursor).json()["jobs"]})
                    self.assertGreater(foreign, newer)
                    self.assertEqual(user.get("/api/progress?since=invalid").status, 400)
                    reset = db.insert("INSERT INTO jobs (kind,owner_id,status,params) VALUES (?,?,?,?)",
                                      ("reset_analysis", uid, "completed", json.dumps({"options": {"owner": uid}})))
                    orphan = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)",
                                       ("remove_orphan_analysis", uid, "completed"))
                    maintenance_jobs = user.get("/api/jobs?kind=maintenance&limit=all").json()
                    self.assertEqual({row["id"] for row in maintenance_jobs["items"]}, {reset, orphan})
                    reset_public = user.get(f"/api/jobs/{reset}").json()
                    self.assertEqual(reset_public["params"]["target_username"], "pippo")
                    self.assertNotIn("pippo", db.scalar("SELECT params FROM jobs WHERE id=?", (reset,)))
                    db.execute("UPDATE jobs SET status='cancelled' WHERE id=?", (active,))
                    paused = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("verify", uid, "paused"))
                    self.assertEqual(user.get("/api/jobs?kind=verify&card=1").json()["items"][0]["id"], newer)
                    db.execute("UPDATE jobs SET status='cancelled' WHERE id=?", (paused,))
