"""rc.14 scoped dashboard, uniform populations and database-only maintenance."""
import copy
import hashlib
import json
import tempfile
import unittest
from unittest import mock

from helpers import STRONG, jpeg_bytes, make_user, wait_job as wait_state, write
from test_database import backends
from test_rc10 import instance
from twincheck.db import manager as dbm
from twincheck.services import maintenance
from twincheck.vault import audit


def wait_job(core, job_id):
    row = wait_state(core, job_id)
    worker = core.jobs.running.get(job_id)
    if worker:
        worker.join(timeout=2)
        if worker.is_alive():
            raise AssertionError("Finished job worker did not exit")
    return row


def library(inst, admin, name, seed):
    for n in range(2):
        write(inst.data / name / f"synthetic-{n}.jpg", jpeg_bytes(seed))
    uid, client = make_user(admin, name, [{"path": name}])
    sid = client.get("/api/sources").json()["sources"][0]["id"]
    jid = client.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
    assert wait_job(inst.core, jid)["status"] == "completed"
    return uid, client, sid


def tree_hash(root):
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in root.rglob("*") if path.is_file()}


class Rc14(unittest.TestCase):
    def test_dashboard_and_target_pages_have_identical_role_scopes(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    self.assertEqual(inst.client().get("/api/dashboard").status, 401)
                    uid, user, sid = library(inst, admin, "pippo", 2901)
                    other, foreign, _ = library(inst, admin, "other", 2902)
                    with mock.patch("twincheck.services.scan.iter_dirs", side_effect=AssertionError("dashboard scanned disk")):
                        for client, scope, total in ((admin, "all", 4), (user, "user", 2), (foreign, "user", 2)):
                            response = client.get("/api/dashboard")
                            self.assertEqual(response.status, 200, response.text)
                            data = response.json()
                            self.assertEqual(data["scope"], scope)
                            self.assertEqual(data["files"]["total"], total)
                            dup = client.get("/api/duplicates?scope=" + scope).json()
                            self.assertEqual(data["duplicates"], {"groups": dup["total"], "recoverable": dup["recoverable"]})
                            queue = client.get("/api/review?scope=" + scope).json()
                            self.assertEqual(data["metadata"]["pending"], queue["review_counts"]["pending"])
                            self.assertFalse(data["analysis_status"]["no_sources"])
                            self.assertEqual(data["analysis_status"]["own_no_sources"], client is admin)
                            if client is not admin:
                                self.assertIsNone(data["users"])
                                self.assertIsNone(data["system"])
                                self.assertEqual([row["owner"] for row in data["libraries"]], ["pippo" if client is user else "other"])
                                self.assertNotIn('\"owner\": \"' + ("other" if client is user else "pippo") + '\"', response.text)
                    self.assertEqual(admin.get("/api/duplicates?scope=all").json()["total"], 2)
                    analysis = inst.core.db.scalar("SELECT MAX(id) FROM jobs WHERE owner_id=? AND kind='analyze_library'", (other,))
                    file = inst.core.db.query_one("SELECT id,cur_path FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (other,))
                    payload = {"fills": {"make": {"value": "Synthetic", "tags": {"IFD0:Make": "Synthetic"},
                                                   "from": "XMP-tiff:Make", "source": "file"}}}
                    inst.core.db.execute("INSERT INTO plan_items (plan_job_id,owner_id,kind,file_id,src,payload,status) VALUES (?,?,?,?,?,?,?)",
                                         (analysis, other, "meta_fill", file["id"], file["cur_path"], json.dumps(payload), "planned"))
                    self.assertEqual(admin.get("/api/metadata/results?scope=all").json()["summary"]["fills"], 1)
                    self.assertEqual(foreign.get("/api/metadata/results").json()["summary"]["fills"], 1)
                    self.assertTrue(admin.get("/api/duplicates?scope=user").json()["analysis_status"]["no_sources"])
                    self.assertTrue(admin.get("/api/metadata/results?scope=user").json()["analysis_status"]["no_sources"])
                    _, empty = make_user(admin, "empty", [])
                    self.assertTrue(empty.get("/api/dashboard").json()["analysis_status"]["no_sources"])
                    self.assertFalse(admin.get("/api/dashboard").json()["analysis_status"]["no_sources"])
                    self.assertEqual(admin.get("/api/duplicates?scope=global").status, 400)
                    self.assertEqual(user.get("/api/duplicates?scope=all").status, 403)
                    self.assertEqual(user.get("/api/review?scope=all").status, 403)
                    inst.core.db.execute("UPDATE files SET chosen_date='2000-01-02 03:04:05',chosen_date_source='review' WHERE owner_id=?", (uid,))
                    jid = user.post("/api/organize/plan", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, jid)["status"], "completed")
                    preview = user.get("/api/dashboard").json()["preview"]
                    plan = user.get(f"/api/plans/{jid}?status=planned").json()
                    self.assertEqual(preview, {"id": jid, "count": sum(row["n"] for row in plan["summary"])})
                    self.assertGreater(preview["count"], 0)
                    response = admin.post(f"/api/plans/{jid}/confirm", {"confirm": True})
                    self.assertEqual(response.status, 403, response.text)
                    response = user.post(f"/api/plans/{jid}/confirm", {"confirm": True})
                    self.assertEqual(response.status, 202, response.text)
                    applied = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(applied["status"], "completed", applied["error"])
                    applied = inst.core.db.query_one("SELECT owner_id,result FROM jobs WHERE id=?", (response.json()["job_id"],))
                    self.assertEqual(applied["owner_id"], uid)
                    self.assertEqual(json.loads(applied["result"])["moved"], preview["count"])

    def test_metadata_subsets_share_current_population_after_partial_analysis(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, sid = library(inst, admin, "pippo", 2911)
                    # The historical single-folder total differs from the current index.
                    inst.core.db.execute("UPDATE jobs SET result=? WHERE owner_id=? AND kind='analyze_library'",
                                         (json.dumps({"metadata": {"analysed": 1}, "scan": {"unreadable": 99}}), uid))
                    for client, scope in ((user, "user"), (admin, "all")):
                        population = client.get("/api/metadata/results?scope=" + scope).json()["population"]
                        self.assertEqual(population, client.get("/api/review?scope=" + scope).json()["population"])
                        self.assertEqual(population["analysed"], 2)
                        for key in ("unreadable", "reliable", "review_files", "other"):
                            self.assertLessEqual(population[key], population["analysed"])
                        self.assertEqual(population["current"], population["reliable"] + population["review_files"] + population["other"])
                        self.assertEqual(population["total"], population["pending"] + population["decided"])

    def test_no_source_and_empty_duplicate_plan_are_not_result_claims(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    _, user = make_user(admin, "empty", [])
                    for client in (admin, user):
                        for url in ("/api/dashboard", "/api/duplicates", "/api/metadata/results"):
                            data = client.get(url).json()
                            self.assertTrue(data["analysis_status"]["no_sources"], url)
                            self.assertTrue(data["analysis_status"]["empty"], url)
                    self.assertEqual(admin.post("/api/duplicates/plan").status, 403)
                    inst.data.joinpath("empty-admin").mkdir()
                    aid = admin.get("/api/bootstrap").json()["user"]["id"]
                    self.assertEqual(admin.patch(f"/api/admin/users/{aid}", {"sources": [{"path": "empty-admin"}]}).status, 200)
                    jid = admin.post("/api/duplicates/plan").json()["job_id"]
                    self.assertEqual(wait_job(inst.core, jid)["status"], "completed")
                    plan = admin.get(f"/api/plans/{jid}").json()
                    self.assertEqual(plan["items"], [])
                    self.assertFalse(plan["can_confirm"])
                    self.assertEqual(admin.post(f"/api/plans/{jid}/confirm", {"confirm": True}).status, 409)

    def test_per_user_reset_preserves_other_users_settings_history_and_every_file_byte(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, sid = library(inst, admin, "pippo", 2921)
                    other, foreign, _ = library(inst, admin, "other", 2922)
                    self.assertEqual(admin.post("/api/admin/global-dedupe/analyze").status, 404)
                    aid = admin.get("/api/bootstrap").json()["user"]["id"]
                    global_job = inst.core.jobs.submit("global_dedupe_analyze", aid, {})
                    self.assertEqual(wait_job(inst.core, global_job)["status"], "completed")
                    db = inst.core.db
                    fid = db.scalar("SELECT MIN(id) FROM files WHERE owner_id=?", (uid,))
                    path = db.scalar("SELECT cur_path FROM files WHERE id=?", (fid,))
                    db.execute("INSERT INTO manifest (job_id,owner_id,file_id,action,orig_path,new_path,created_at) VALUES (?,?,?,?,?,?,?)",
                               (12, uid, fid, "move", path, path, "2026-11-28T18:00:00Z"))
                    with inst.core.vault.transaction() as data:
                        data["users"][uid]["lang"] = "it"
                        data["users"][uid]["theme"] = "dark"
                        data["settings"]["scan"]["exclude_descriptions"] = {"Thumbs.db": "Synthetic preference"}
                    kept = copy.deepcopy(inst.core.vault.snapshot())
                    before = tree_hash(inst.data)
                    foreign_before = {table: db.query(f"SELECT * FROM {table} WHERE owner_id=?", (other,))
                                      for table in ("files", "jobs", "review_items", "dup_groups", "plan_items")}
                    result = admin.post("/api/admin/db/reset/preview", {"owner": uid}).json()
                    self.assertEqual(result["counts"]["files"], 2)
                    self.assertEqual(result["counts"]["security"], 0)
                    response = admin.post("/api/admin/db/reset/confirm", {**result["options"], "fingerprint": result["fingerprint"],
                                                                        "confirm": "RESET", "password": STRONG})
                    self.assertEqual(response.status, 202, response.text)
                    job = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(job["status"], "completed", job["error"])
                    self.assertNotIn("actor", json.loads(inst.core.db.scalar("SELECT params FROM jobs WHERE id=?", (response.json()["job_id"],))))
                    self.assertEqual(tree_hash(inst.data), before)
                    for table, rows in foreign_before.items():
                        self.assertEqual(db.query(f"SELECT * FROM {table} WHERE owner_id=?", (other,)), rows)
                    for key in ("users", "groups", "settings", "security", "database", "previous_databases"):
                        self.assertEqual(inst.core.vault.snapshot()[key], kept[key])
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (uid,)), 0)
                    self.assertEqual(user.get("/api/report").json()["operations"][0]["count"], 1)
                    self.assertIsNone(db.scalar("SELECT file_id FROM manifest WHERE owner_id=?", (uid,)))
                    event = inst.core.vault.snapshot()["audit"][-1]
                    self.assertEqual((event["event"], event["params"]["scope"]), ("ANALYSIS_RESET", uid))
                    self.assertEqual(event["params"]["counts"], result["counts"])
                    self.assertTrue(user.get("/api/dashboard").json()["analysis_status"]["empty"])
                    self.assertEqual(admin.get("/api/duplicates?scope=global").status, 400)
                    self.assertTrue(json.loads(db.scalar("SELECT params FROM jobs WHERE id=?", (global_job,)))["invalidated_at"])
                    rebuilt = user.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, rebuilt)["status"], "completed")
                    self.assertEqual(user.get("/api/dashboard").json()["files"]["total"], 2)

    def test_reset_checks_admin_password_preview_freshness_and_running_or_queued_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, sid = library(inst, admin, "pippo", 2931)
                    for url in ("/api/admin/db/reset/preview", "/api/admin/db/reset/confirm"):
                        self.assertEqual(user.post(url, {}).status, 403)
                    for invalid_owner in (False, 0, [], {}):
                        self.assertEqual(admin.post("/api/admin/db/reset/preview", {"owner": invalid_owner}).status, 400)
                    result = admin.post("/api/admin/db/reset/preview", {}).json()
                    body = {**result["options"], "fingerprint": result["fingerprint"], "confirm": "RESET", "password": "wrong"}
                    self.assertEqual(admin.post("/api/admin/db/reset/confirm", body).status, 403)
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files"), 2)
                    body["password"] = STRONG
                    body["fingerprint"] = "stale"
                    self.assertEqual(admin.post("/api/admin/db/reset/confirm", body).status, 409)
                    self.assertIsNone(inst.core.maintenance)
                    for status in ("running", "queued"):
                        jid = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status,params) VALUES (?,?,?,?)",
                                                 ("test_inactive", uid, status, "{}"))
                        self.assertEqual(admin.post("/api/admin/db/reset/preview", {}).status, 409)
                        body["fingerprint"] = result["fingerprint"]
                        self.assertEqual(admin.post("/api/admin/db/reset/confirm", body).status, 409)
                        inst.core.db.execute("DELETE FROM jobs WHERE id=?", (jid,))
                    result = admin.post("/api/admin/db/reset/preview", {}).json()
                    before = tree_hash(inst.data)
                    with mock.patch.object(inst.core.vault, "transaction", side_effect=OSError("synthetic vault write failure")):
                        response = admin.post("/api/admin/db/reset/confirm", {**result["options"], "fingerprint": result["fingerprint"],
                                                                            "confirm": "RESET", "password": STRONG})
                        self.assertEqual(response.status, 202, response.text)
                        self.assertEqual(wait_job(inst.core, response.json()["job_id"])["status"], "failed")
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files"), 2)
                    self.assertEqual(tree_hash(inst.data), before)
                    self.assertIsNone(inst.core.maintenance)

    def test_optional_clears_are_scoped_and_reset_event_survives_security_clear(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, _ = library(inst, admin, "pippo", 2941)
                    other, foreign, _ = library(inst, admin, "other", 2942)
                    db = inst.core.db
                    for owner in (uid, other):
                        path = db.scalar("SELECT cur_path FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (owner,))
                        db.execute("INSERT INTO manifest (owner_id,action,new_path,orig_path) VALUES (?,?,?,?)", (owner, "move", path, path))
                        dbm.log(db, "REVIEW_SKIPPED", owner_id=owner, path=path)
                    before = tree_hash(inst.data)
                    result = admin.post("/api/admin/db/reset/preview", {"owner": uid, "history": True, "diagnostics": True, "security": True}).json()
                    response = admin.post("/api/admin/db/reset/confirm", {**result["options"], "fingerprint": result["fingerprint"],
                                                                        "confirm": "RESET", "password": STRONG})
                    self.assertEqual(response.status, 202, response.text)
                    job = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(job["status"], "completed", job["error"])
                    self.assertEqual(tree_hash(inst.data), before)

                    for table in ("files", "review_items", "dup_groups", "plan_items", "manifest", "run_log"):
                        self.assertEqual(db.scalar(f"SELECT COUNT(*) FROM {table} WHERE owner_id=?", (uid,)), 0, table)
                    self.assertGreater(db.scalar("SELECT COUNT(*) FROM manifest WHERE owner_id=?", (other,)), 0)
                    self.assertGreater(foreign.get("/api/me/security-activity").json()["total"], 0)
                    self.assertEqual(user.get("/api/me/security-activity").json()["total"], 0)
                    opts = {"history": True, "diagnostics": True, "security": True}
                    result = admin.post("/api/admin/db/reset/preview", opts).json()
                    response = admin.post("/api/admin/db/reset/confirm", {**opts, "fingerprint": result["fingerprint"], "confirm": "RESET", "password": STRONG})
                    self.assertEqual(response.status, 202, response.text)
                    job = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(job["status"], "completed", job["error"])
                    self.assertEqual([row["event"] for row in inst.core.vault.snapshot()["audit"]], ["ANALYSIS_RESET"])
                    self.assertEqual(tree_hash(inst.data), before)

    def test_each_optional_reset_clear_is_independent(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    for option in ("history", "diagnostics", "security"):
                        uid, user, _ = library(inst, admin, "synthetic-" + option, 2951)
                        db = inst.core.db
                        path = db.scalar("SELECT cur_path FROM files WHERE owner_id=? ORDER BY id LIMIT 1", (uid,))
                        db.execute("INSERT INTO manifest (owner_id,action,new_path,orig_path) VALUES (?,?,?,?)", (uid, "move", path, path))
                        before_logs = db.scalar("SELECT COUNT(*) FROM run_log WHERE owner_id=?", (uid,))
                        before_security = user.get("/api/me/security-activity").json()["total"]
                        result = admin.post("/api/admin/db/reset/preview", {"owner": uid, option: True}).json()
                        response = admin.post("/api/admin/db/reset/confirm", {**result["options"], "fingerprint": result["fingerprint"],
                                                                            "confirm": "RESET", "password": STRONG})
                        self.assertEqual(response.status, 202, response.text)
                        job = wait_job(inst.core, response.json()["job_id"])
                        self.assertEqual(job["status"], "completed", job["error"])
                        self.assertEqual(db.scalar("SELECT COUNT(*) FROM manifest WHERE owner_id=?", (uid,)), 0 if option == "history" else 1)
                        self.assertEqual(db.scalar("SELECT COUNT(*) FROM run_log WHERE owner_id=?", (uid,)), 0 if option == "diagnostics" else before_logs)
                        self.assertEqual(user.get("/api/me/security-activity").json()["total"], 0 if option == "security" else before_security)

    def test_hash_read_failures_remain_current_scoped_unreadable_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    write(inst.data / "unreadable/synthetic.jpg", jpeg_bytes(2961))
                    _, user = make_user(admin, "unreadable", [{"path": "unreadable"}])
                    sid = user.get("/api/sources").json()["sources"][0]["id"]
                    with mock.patch("twincheck.services.scan.sha256_file", side_effect=PermissionError("synthetic failure")):
                        jid = user.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
                        self.assertEqual(wait_job(inst.core, jid)["status"], "completed")
                    population = user.get("/api/metadata/results").json()["population"]
                    self.assertEqual((population["analysed"], population["unreadable"]), (1, 1))
