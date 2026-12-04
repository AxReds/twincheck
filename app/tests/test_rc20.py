"""Focused release-candidate regressions against synthetic libraries."""
import tempfile
import unittest
import json

from helpers import make_user
from test_database import backends
from test_rc10 import instance
from test_rc14 import library
from twincheck.db import manager as dbm
from twincheck.services.dedupe import duplicates_folder_target


class Rc20Jobs(unittest.TestCase):
    def test_duplicates_target_the_source_even_with_a_separate_organize_destination(self):
        area = {"path": "/data/pippo", "dest": "/data/organized"}
        self.assertEqual(duplicates_folder_target(area, "/data/pippo/Christmas/copy.jpg", "Duplicates"),
                         "/data/pippo/Duplicates/Christmas/copy.jpg")

    def test_picker_distinguishes_empty_and_hidden_files_and_source_labels_are_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    (inst.data / "empty").mkdir()
                    (inst.data / "files-only").mkdir()
                    (inst.data / "files-only" / "one.jpg").write_bytes(b"synthetic")
                    empty = admin.get("/api/picker?purpose=folder&path=empty").json()
                    hidden = admin.get("/api/picker?purpose=folder&path=files-only").json()
                    self.assertEqual((empty["total"], empty["hidden_files"]), (0, 0))
                    self.assertEqual((hidden["total"], hidden["hidden_files"]), (0, 1))
                    shown = admin.get("/api/picker?purpose=folder&path=files-only&show_files=1").json()
                    self.assertEqual((shown["total"], shown["hidden_files"]), (1, 0))
                    self.assertFalse(shown["entries"][0]["selectable"])
                    _, user = make_user(admin, "pippo", [{"path": "files-only", "label": "Holiday Photos"}])
                    self.assertEqual(user.get("/api/sources").json()["sources"][0]["label"], "Holiday Photos")
                    self.assertEqual(user.get("/api/dashboard").json()["libraries"][0]["library_label"], "Holiday Photos")

    def test_job_status_counts_ignore_status_and_paging_but_respect_owner_and_kind(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user = make_user(admin, "pippo", [])
                    other, _ = make_user(admin, "other", [])
                    for owner, kind, status in (
                        (uid, "scan", "completed"), (uid, "scan", "completed"),
                        (uid, "scan", "failed"), (uid, "scan", "paused"),
                        (uid, "verify", "completed"), (other, "scan", "failed"),
                    ):
                        inst.core.db.execute("INSERT INTO jobs (owner_id,kind,status) VALUES (?,?,?)", (owner, kind, status))
                    result = user.get("/api/jobs?kind=scan&status=failed&limit=1").json()
                    self.assertEqual(result["total"], 1)
                    self.assertEqual(result["status_counts"], {"completed": 2, "failed": 1, "paused": 1, "all": 4, "open": 1})
                    self.assertEqual(user.get("/api/jobs?kind=scan&status=all").json()["total"], 4)
                    self.assertEqual(admin.get("/api/jobs?kind=scan").json()["status_counts"]["all"], 5)

    def test_unreadable_results_name_the_file_without_exposing_other_libraries(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    uid, user, _ = library(inst, inst.admin(), "pippo", 3920)
                    job = inst.core.db.scalar("SELECT MAX(id) FROM jobs WHERE owner_id=?", (uid,))
                    path = inst.core.db.scalar("SELECT MIN(cur_path) FROM files WHERE owner_id=?", (uid,))
                    inst.core.db.execute("UPDATE files SET phase_hash='error' WHERE cur_path=?", (path,))
                    inst.core.db.execute("UPDATE jobs SET result=? WHERE id=?", (json.dumps({"scan": {"unreadable": 1}}), job))
                    dbm.log(inst.core.db, "FILE_UNREADABLE", owner_id=uid, job_id=job, path=path, error="Permission denied")
                    population = user.get("/api/metadata/results").json()["population"]
                    self.assertEqual(population["unreadable"], 1)
                    self.assertTrue(population["unreadable_paths"][0].endswith("synthetic-0.jpg"))
                    self.assertEqual(population["analysis_job_id"], job)
                    self.assertEqual(user.get(f"/api/jobs/{job}").json()["unreadable_paths"], population["unreadable_paths"])
