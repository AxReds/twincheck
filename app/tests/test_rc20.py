"""Focused release-candidate regressions against synthetic libraries."""
import tempfile
import unittest

from helpers import make_user
from test_database import backends
from test_rc10 import instance


class Rc20Jobs(unittest.TestCase):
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
