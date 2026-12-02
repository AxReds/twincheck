"""Supervisor ownership, complete populations and historical undo regressions."""
import csv
import io
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from helpers import Instance, make_user, write
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, wait_job
from twincheck.jobs import register
from twincheck.services import access


class Rc17Ownership(unittest.TestCase):
    def test_removed_assignments_cannot_be_analyzed_by_queued_or_resumed_jobs(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        uid, user, sid = library(inst, inst.admin(), "pippo", 3323)
        inst.core.jobs.pause_all()
        params = {"source_id": sid, "roots": [str(inst.data / "pippo")],
                  "root": str(inst.data / "pippo"), "dest": str(inst.data / "pippo")}
        queued = inst.core.jobs.submit("analyze_library", uid, params, force=True)
        with inst.core.vault.transaction() as data:
            data["users"][uid]["sources"] = []
        inst.core.jobs.unblock()
        self.assertEqual(wait_job(inst.core, queued)["status"], "failed")
        self.assertEqual(user.post(f"/api/jobs/{queued}/resume").status, 403)
        self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (uid,)), 2)

    def test_supervisor_reads_exports_but_all_write_endpoints_require_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, sid = library(inst, admin, "pippo", 3317)
                    db = inst.core.db
                    review = db.query_one("SELECT id FROM review_items WHERE owner_id=? LIMIT 1", (uid,))["id"]
                    group = user.get("/api/duplicates").json()["groups"][0]["id"]
                    plan = user.post("/api/organize/plan", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
                    for endpoint in ("/api/duplicates?scope=all", "/api/review?scope=all",
                                     f"/api/review/{review}", f"/api/plans/{plan}", f"/api/jobs/{plan}",
                                     "/api/duplicates.csv?scope=all"):
                        self.assertEqual(admin.get(endpoint).status, 200, endpoint)
                    self.assertFalse(admin.get(f"/api/review/{review}").json()["can_write"])
                    self.assertFalse(admin.get(f"/api/plans/{plan}").json()["can_confirm"])
                    writes = [
                        ("/api/library/analyze", {"source_id": sid}),
                        ("/api/library/analyze", {"path": "pippo"}),
                        ("/api/scan", {"owner": uid, "source_id": sid}),
                        ("/api/organize/plan", {"owner": uid, "source_id": sid}),
                        ("/api/duplicates/analyze", {}),
                        ("/api/metadata/analyze", {}),
                        ("/api/duplicates/plan", {"scope": "all"}),
                        (f"/api/duplicates/{group}/keeper", {"file_id": 1}),
                        ("/api/review/plan", {"scope": "all"}),
                        (f"/api/review/{review}", {"action": "save", "fields": {"make": "Not allowed"}}),
                        (f"/api/review/{review}/reopen", {}),
                        (f"/api/plans/{plan}/confirm", {"confirm": True}),
                        (f"/api/organize/preview/{plan}/discard", {}),
                        (f"/api/jobs/{plan}/resume", {}),
                        ("/api/undo/moves/plan", {"job_id": plan}),
                        ("/api/undo/metadata/plan", {"job_id": plan}),
                    ]
                    before = db.scalar("SELECT COUNT(*) FROM jobs")
                    for endpoint, body in writes:
                        with self.subTest(endpoint=endpoint):
                            response = admin.post(endpoint, body)
                            self.assertEqual(response.status, 403, response.text)
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM jobs"), before)
                    self.assertTrue(user.get(f"/api/review/{review}").json()["can_write"])

    def test_sources_cannot_overlap_any_role_in_either_assignment_order(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        admin_id = admin.get("/api/bootstrap").json()["user"]["id"]
        write(inst.data / "shared" / "nested" / "sample.txt", b"synthetic")
        response = admin.patch(f"/api/admin/users/{admin_id}", {"sources": [{"path": "shared"}]})
        self.assertEqual(response.status, 200, response.text)
        for path in ("shared", "shared/nested"):
            result = admin.post("/api/admin/users", {"username": "other", "sources": [{"path": path}]})
            self.assertEqual((result.status, result.json()["error"]), (400, "source_overlap_other_user"))
        admin.patch(f"/api/admin/users/{admin_id}", {"sources": []})
        uid, _ = make_user(admin, "other", [{"path": "shared/nested"}])
        for path in ("shared", "shared/nested"):
            result = admin.patch(f"/api/admin/users/{admin_id}", {"sources": [{"path": path}]})
            self.assertEqual((result.status, result.json()["error"]), (400, "source_overlap_other_user"))
        self.assertNotEqual(uid, admin_id)

    def test_builtin_admin_is_fixed_reserved_and_legacy_name_is_preserved(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        user = admin.get("/api/bootstrap").json()["user"]
        self.assertEqual(user["username"], "admin")
        self.assertTrue(user["fixed"])
        self.assertTrue(inst.core.user(user["id"])["built_in"])
        for name in ("admin", "ADMIN", "AdMiN"):
            result = admin.post("/api/admin/users", {"username": name})
            self.assertEqual((result.status, result.json()["error"]), (400, "reserved_admin_username"))
        for changes in ({"username": "renamed"}, {"active": False}, {"role": "user"}):
            self.assertIn(admin.patch("/api/admin/users/" + user["id"], changes).status, (400, 403))
        self.assertEqual(admin.delete("/api/admin/users/" + user["id"]).status, 400)
        legacy = {"id": "legacy", "username": "existing-name", "role": "admin"}
        self.assertTrue(access.is_builtin(legacy))
        self.assertEqual(legacy["username"], "existing-name")

    def test_same_owner_file_writers_serialize_and_explain_waiting(self):
        entered, release = threading.Event(), threading.Event()

        @register("test_rc17_writer", writes_files=True)
        def writer(ctx):
            entered.set()
            if not release.wait(5):
                raise AssertionError("Synthetic writer was not released")
            return {}

        inst = Instance(env={"JOB_WORKERS": "1"}).start()
        self.addCleanup(inst.cleanup)
        self.addCleanup(release.set)
        inst.setup()
        owner = inst.admin().get("/api/bootstrap").json()["user"]["id"]
        first = inst.core.jobs.submit("test_rc17_writer", owner, {"order": 1})
        self.assertTrue(entered.wait(3))
        second = inst.core.jobs.submit("test_rc17_writer", owner, {"order": 2})
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            row = inst.core.db.query_one("SELECT status,message FROM jobs WHERE id=?", (second,))
            if row["message"] == "waiting_for_job":
                break
            time.sleep(0.01)
        self.assertEqual(row, {"status": "queued", "message": "waiting_for_job"})
        self.assertEqual(inst.core.jobs.running_count(), 1)
        release.set()
        for job in (first, second):
            self.assertEqual(wait_job(inst.core, job)["status"], "completed")


class Rc17Consistency(unittest.TestCase):
    def test_history_counts_write_operations_including_jobs_before_the_first_manifest_row(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        uid, user, _ = library(inst, inst.admin(), "pippo", 3322)
        db = inst.core.db
        inst.core.jobs.pause_all()
        for kind, status in (("organize_apply", "failed"), ("dedupe_apply", "queued"), ("metadata_apply", "completed")):
            db.execute("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", (kind, uid, status))
        report = user.get("/api/report").json()
        self.assertEqual(report["operation_counts"], {"done": 1, "undone": 0, "failed": 1, "in_progress": 1})
        self.assertEqual(len(report["operations"]), 3)
        self.assertTrue(all(not row["can_undo"] and row["count"] == 0 for row in report["operations"]))
        self.assertEqual(report["manifest_count"], 0)

    def test_metadata_field_counts_match_the_shared_write_planner(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        uid, user, _ = library(inst, inst.admin(), "pippo", 3321)
        review = inst.core.db.scalar("SELECT MIN(id) FROM review_items WHERE owner_id=?", (uid,))
        self.assertEqual(user.post(f"/api/review/{review}", {"action": "save", "date": "2020-01-02 03:04:05"}).status, 200)
        population = user.get("/api/metadata/results").json()
        self.assertEqual(population["review_writable_fields"], 0)
        self.assertTrue(population["can_write"])
        self.assertEqual(user.post(f"/api/review/{review}", {"action": "save", "fields": {"make": "Synthetic"}}).status, 200)
        population = user.get("/api/metadata/results").json()
        self.assertEqual(population["review_writable_fields"], 1)
        plan = user.post("/api/review/plan", {}).json()["job_id"]
        self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
        planned = inst.core.db.query("SELECT payload FROM plan_items WHERE plan_job_id=?", (plan,))
        self.assertEqual(sum(len(json.loads(row["payload"])["fills"]) for row in planned), population["review_writable_fields"])
        self.assertFalse(inst.admin().get("/api/metadata/results?scope=all").json()["can_write"])

    def test_analysis_unreadable_is_explained_separately_from_current_index(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        _, user, _ = library(inst, inst.admin(), "pippo", 3319)
        inst.core.db.execute("UPDATE jobs SET result=? WHERE kind='analyze_library'",
                             (json.dumps({"scan": {"unreadable": 1}, "metadata": {"analysed": 2}}),))
        population = user.get("/api/metadata/results").json()["population"]
        self.assertEqual((population["analysis_unreadable"], population["unreadable"]), (1, 0))
        self.assertEqual(population, user.get("/api/review").json()["population"])

    def test_later_metadata_blocks_older_move_undo_and_confirmation(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        uid, user, _ = library(inst, inst.admin(), "pippo", 3320)
        db = inst.core.db
        file = db.query_one("SELECT id,cur_path FROM files WHERE owner_id=? LIMIT 1", (uid,))
        first = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("organize_apply", uid, "completed"))
        second = db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("metadata_apply", uid, "completed"))
        for job, action in ((first, "move"), (second, "metadata")):
            db.execute("INSERT INTO manifest (job_id,owner_id,file_id,action,orig_path,new_path) VALUES (?,?,?,?,?,?)",
                       (job, uid, file["id"], action, file["cur_path"], file["cur_path"]))
        operation = next(row for row in user.get("/api/report").json()["operations"] if row["id"] == first)
        self.assertFalse(operation["can_undo"])
        self.assertEqual(operation["undo_reason"], "undo_dependency")
        planned = user.post("/api/undo/moves/plan", {"job_id": first}).json()["job_id"]
        self.assertEqual(wait_job(inst.core, planned)["status"], "completed")
        plan = user.get(f"/api/plans/{planned}").json()
        self.assertFalse(plan["can_confirm"])
        self.assertEqual(plan["items"][0]["note"], "undo_dependency")
        self.assertEqual(user.post(f"/api/plans/{planned}/confirm", {"confirm": True}).status, 409)

    def test_every_admin_api_rejects_base_users(self):
        import re
        from twincheck.web.app import router
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        _, user = make_user(inst.admin(), "pippo", [])
        checked = 0
        for route in router.routes:
            pattern = route.regex.pattern
            if not pattern.startswith("^/api/admin/"):
                continue
            path = re.sub(r"\(\?P<[^>]+>[^)]+\)", "1", pattern)[1:-1].replace("\\", "")
            response = user.request(route.method, path, {} if route.method != "GET" else None)
            self.assertEqual(response.status, 403, (route.method, path, response.text))
            checked += 1
        self.assertGreaterEqual(checked, 30)

    def test_168_index_rows_partition_into_59_current_and_109_outside_including_39_moved(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    inst.data.joinpath("pippo").mkdir()
                    uid, _ = make_user(inst.admin(), "pippo", [{"path": "pippo"}])
                    for i in range(168):
                        inside = i < 59
                        inst.core.db.execute(
                            "INSERT INTO files (owner_id,cur_path,size,sha256,media_kind,status,present) VALUES (?,?,?,?,?,?,?)",
                            (uid, str(inst.data / ("pippo" if inside else "old") / f"{i}.jpg"),
                             i // 2, f"{i // 2:064x}", "image", "dup_moved" if i >= 129 else "unique", 1))
                    files = inst.core.db.query("SELECT id,size,sha256 FROM files ORDER BY id")
                    for i in range(42):
                        keeper = files[i * 2 if i < 5 else 59 + (i - 5) * 2]
                        inst.core.db.execute(
                            "INSERT INTO dup_groups (owner_id,scope,keeper_file_id,size,sha256,status) VALUES (?,?,?,?,?,?)",
                            (uid, "user:" + uid, keeper["id"], keeper["size"], keeper["sha256"], "pending"))
                    inventory = access.library_inventory(inst.core)
                    self.assertEqual(inventory["files"], {"total": 168, "inside_sources": 59, "outside_sources": 109})
                    self.assertEqual(inventory["duplicate_groups"], {"total": 42, "inside_sources": 5, "outside_sources": 37})
                    for counts in (inventory["files"], inventory["duplicate_groups"]):
                        self.assertEqual(counts["total"], counts["inside_sources"] + counts["outside_sources"])
                    admin = inst.admin()
                    preview = admin.post("/api/admin/db/orphans/preview").json()
                    self.assertEqual(preview["counts"]["files"], 109)
                    self.assertEqual(preview["counts"]["duplicate_groups"], 37)
                    self.assertEqual(admin.get("/api/admin/db").json()["info"]["inventory"], inventory)

    def test_outside_manifest_is_visible_csv_matches_scope_and_admin_undo_is_journaled(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    owner = admin.get("/api/bootstrap").json()["user"]["id"]
                    source = inst.data / "test 2" / "No Ax" / "IMAGE_195.jpg"
                    moved = source.parent / "Duplicates" / source.name
                    write(moved, b"synthetic historical duplicate")
                    job = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)",
                                               ("dedupe_apply", owner, "completed"))
                    inst.core.db.execute(
                        "INSERT INTO manifest (job_id,owner_id,action,orig_path,new_path,created_at) VALUES (?,?,?,?,?,?)",
                        (job, owner, "dup_move", str(source), str(moved), "2026-11-21T00:00:00Z"))
                    report = admin.get("/api/report?scope=user").json()
                    self.assertEqual(report["manifest_count"], 1)
                    self.assertEqual(report["outside_sources"]["count"], 1)
                    self.assertTrue(report["operations"][0]["can_undo"])
                    self.assertEqual(report["operation_counts"], {"done": 1, "undone": 0, "failed": 0, "in_progress": 0})
                    rows = list(csv.DictReader(io.StringIO(admin.get("/api/manifest.csv?scope=user").text)))
                    self.assertEqual(len(rows), report["manifest_count"])
                    self.assertEqual(rows[0]["user"], "admin")
                    self.assertEqual(rows[0]["original_path_container"], str(source))
                    self.assertEqual(rows[0]["new_path_container"], str(moved))
                    refused = admin.post("/api/verify", {"scope": "user"})
                    self.assertEqual(refused.status, 400, refused.text)
                    self.assertEqual(refused.json()["error"], "source_not_assigned")
                    verification = admin.post("/api/verify", {"scope": "all"}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, verification)["status"], "completed")
                    verified = json.loads(inst.core.db.scalar("SELECT result FROM jobs WHERE id=?", (verification,)))
                    self.assertEqual(verified, {"checked": 0, "mismatches": 0, "ok": 0, "moved": 0, "missing": 0, "changed": 0,
                                                "scope": "all", "owners": {}})
                    self.assertEqual(admin.get("/api/report?scope=user").json()["last_verification"]["checked"], 0)
                    plan = admin.post("/api/undo/moves/plan", {"job_id": job, "outside_sources": True})
                    self.assertEqual(plan.status, 202, plan.text)
                    plan_id = plan.json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan_id)["status"], "completed")
                    response = admin.post(f"/api/plans/{plan_id}/confirm", {"confirm": True})
                    self.assertEqual(response.status, 202, response.text)
                    result = wait_job(inst.core, response.json()["job_id"])
                    self.assertEqual(result["status"], "completed", result)
                    self.assertEqual(json.loads(inst.core.db.scalar("SELECT result FROM jobs WHERE id=?",
                                                                   (response.json()["job_id"],)))["moved"], 1, result)
                    self.assertEqual(source.read_bytes(), b"synthetic historical duplicate")
                    self.assertFalse(moved.exists())
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM move_journal"), 1)

    def test_scope_and_global_endpoints_are_validated(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        for scope in ("global", "../", "<script>", "javascript:alert(1)"):
            for endpoint in ("/api/sources", "/api/duplicates", "/api/review", "/api/analysis/status"):
                self.assertEqual(admin.get(endpoint + "?scope=" + scope).status, 400)
        for endpoint in ("/api/admin/global-dedupe/analyze", "/api/admin/global-dedupe/plan"):
            self.assertEqual(admin.post(endpoint).status, 404)

    def test_workflow_ignores_scope_and_is_neutral_without_own_sources(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        admin = inst.admin()
        uid, user, _ = library(inst, admin, "pippo", 3318)
        file = inst.core.db.query_one("SELECT id,cur_path FROM files WHERE owner_id=? LIMIT 1", (uid,))
        for action in ("metadata", "move"):
            inst.core.db.execute(
                "INSERT INTO manifest (owner_id,file_id,action,orig_path,new_path,created_at) VALUES (?,?,?,?,?,?)",
                (uid, file["id"], action, file["cur_path"], file["cur_path"], "2026-12-01T00:00:00Z"))
        inst.core.db.execute("INSERT INTO jobs (kind,owner_id,status,finished_at) VALUES (?,?,?,?)",
                             ("verify", uid, "completed", "2026-12-01T00:00:01Z"))
        own = user.get("/api/library/workflow").json()
        self.assertEqual(own["completed_steps"], [1, 2, 3, 4])
        self.assertEqual(set(own["completed_dates"]), {"1", "2", "3", "4"})
        for query in ("", "?scope=user", "?scope=all"):
            self.assertEqual(admin.get("/api/library/workflow" + query).json(),
                             {"completed_steps": [], "completed_dates": {}})
            self.assertEqual(user.get("/api/library/workflow" + query).json(), own)
