"""rc.19 ownership-aware picker and generated account credentials."""
import tempfile
import unittest
import hashlib
import io
from collections import Counter
from pathlib import Path
import subprocess

from helpers import make_user, write
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, wait_job
from twincheck.passwords import check_strength, generate_password
from twincheck.exif import ExifTool
from twincheck.fsutil import PathError
from twincheck.tools.make_test_library import generate_library


class Rc19(unittest.TestCase):
    def test_test_library_50_real_jpegs_dates_models_duplicates_and_seed_reproducibility(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            output = io.StringIO()
            one = root / "first"
            summary = generate_library(one, 50, seed=1, data_root=root, output=output)
            self.assertEqual((summary["files"], summary["originals"], summary["duplicates"]), (50, 45, 5))
            files = sorted(one.rglob("*.jpg"))
            self.assertEqual(len(files), 50)
            hashes = {path.relative_to(one): hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
            self.assertEqual(50 - len(set(hashes.values())), 5)
            self.assertNotEqual(hashes[Path("part-0000/same-name.jpg")], hashes[Path("same-name/same-name.jpg")])
            self.assertTrue(all(1500 <= path.stat().st_size <= 16000 for path in files))
            decoded = subprocess.run(
                ["ffmpeg", "-v", "error", "-threads", "1", "-filter_threads", "1",
                 "-pattern_type", "glob", "-i", str(one / "*" / "*.jpg"), "-f", "null", "-"],
                capture_output=True, timeout=60)
            self.assertEqual(decoded.returncode, 0, decoded.stderr.decode())
            metadata = ExifTool().read([str(path) for path in files])
            self.assertEqual(len(metadata), 50)
            self.assertGreater(len({row["ExifIFD:DateTimeOriginal"] for row in metadata.values()}), 1)
            self.assertGreater(len({row["IFD0:Model"] for row in metadata.values()}), 1)
            two = root / "second"
            generate_library(two, 50, seed=1, data_root=root, output=output)
            self.assertEqual(hashes, {path.relative_to(two): hashlib.sha256(path.read_bytes()).hexdigest()
                                      for path in two.rglob("*.jpg")})
            with self.assertRaisesRegex(ValueError, "not empty"):
                generate_library(one, 50, seed=2, data_root=root, output=output)
            self.assertEqual(hashes, {path.relative_to(one): hashlib.sha256(path.read_bytes()).hexdigest()
                                      for path in one.rglob("*.jpg")})
            self.assertIn("Originals: 45/45", output.getvalue())
            self.assertIn("50 JPEGs, 45 unique originals, 5 exact duplicates", output.getvalue())

    def test_test_library_refuses_root_outside_symlinks_nonempty_and_invalid_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "data"
            root.mkdir()
            outside = Path(tmp) / "outside"
            outside.mkdir()
            (root / "link").symlink_to(outside, target_is_directory=True)
            nonempty = root / "nonempty"
            nonempty.mkdir()
            (nonempty / ".sentinel").write_bytes(b"must remain unchanged")
            for path in (root, outside / "new", root / "link" / "new", nonempty):
                with self.subTest(path=path), self.assertRaises((ValueError, PathError)):
                    generate_library(path, 50, data_root=root, output=io.StringIO())
            for count, duplicates in ((0, 10), (50, -1), (50, 101)):
                with self.subTest(count=count, duplicates=duplicates), self.assertRaises(ValueError):
                    generate_library(root / "invalid", count, duplicates, data_root=root, output=io.StringIO())
            self.assertFalse((root / "invalid").exists())
            self.assertEqual((nonempty / ".sentinel").read_bytes(), b"must remain unchanged")
            self.assertEqual(list(outside.iterdir()), [])

    def test_test_library_never_exceeds_500_files_per_subfolder(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            summary = generate_library(root / "large", 1001, duplicates=99, data_root=root, output=io.StringIO())
            files = list((root / "large").rglob("*.jpg"))
            self.assertEqual(len(files), 1001)
            self.assertLessEqual(max(Counter(path.parent for path in files).values()), 500)
            self.assertEqual(1001 - len({hashlib.sha256(path.read_bytes()).digest() for path in files}), summary["duplicates"])

    def test_verification_declares_exact_scope_and_owner_counts_without_storing_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    pippo, user, _ = library(inst, admin, "pippo", 4519)
                    other, _, _ = library(inst, admin, "other", 4619)
                    before = inst.core.db.scalar("SELECT COUNT(*) FROM jobs")
                    denied = admin.post("/api/verify", {"scope": "user"})
                    self.assertEqual(denied.status, 400)
                    self.assertEqual(denied.json()["error"], "source_not_assigned")
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM jobs"), before)
                    self.assertEqual(user.post("/api/verify", {"scope": "all"}).status, 403)
                    for client, scope, expected in ((admin, "all", {"pippo": 2, "other": 2}),
                                                     (user, "user", {"pippo": 2})):
                        job_id = client.post("/api/verify", {"scope": scope}).json()["job_id"]
                        self.assertEqual(wait_job(inst.core, job_id)["status"], "completed")
                        job = client.get(f"/api/jobs/{job_id}").json()
                        self.assertEqual(job["result"]["scope"], scope)
                        self.assertEqual({row["user"]: row["count"] for row in job["result"]["owner_counts"]}, expected)
                        self.assertEqual(sum(row["count"] for row in job["result"]["owner_counts"]), job["result"]["checked"])
                        self.assertEqual(job["result"]["checked"], job["result"]["ok"] + job["result"]["moved"] +
                                         job["result"]["missing"] + job["result"]["changed"])
                        self.assertEqual(client.get("/api/report?scope=" + scope).json()["last_verification"]["scope"], scope)
                        stored = inst.core.db.scalar("SELECT result FROM jobs WHERE id=?", (job_id,))
                        self.assertNotIn('"pippo"', stored)
                        self.assertNotIn('"other"', stored)
                        self.assertTrue(job["can_write"])

    def test_picker_reports_and_enforces_all_three_ownership_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    write(inst.data / "pippo" / "child" / "image.jpg", b"synthetic")
                    write(inst.data / "container" / "assigned" / "image.jpg", b"synthetic")
                    (inst.data / "empty").mkdir()
                    write(inst.data / "file.jpg", b"synthetic")
                    uid, user = make_user(admin, "pippo", [{"path": "pippo"}, {"path": "container/assigned"}])
                    def listing(path=""):
                        response = admin.get("/api/picker?purpose=folder&owner_id=&path=" + path)
                        self.assertEqual(response.status, 200, response.text)
                        return response.json()
                    root = listing()
                    self.assertFalse(root["current_selectable"])
                    self.assertNotIn("file.jpg", {row["name"] for row in root["entries"]})
                    cases = [
                        ("pippo", "same", "/data/pippo", root),
                        ("pippo/child", "inside", "/data/pippo", listing("pippo")),
                        ("container", "contains", "/data/container/assigned", root),
                    ]
                    for path, relation, assigned, parent in cases:
                        with self.subTest(relation=relation):
                            row = next(row for row in parent["entries"] if row["path"] == path)
                            expected = {"relation": relation, "path": assigned, "owner": "pippo", "owner_id": uid}
                            self.assertEqual(row["overlap"], expected)
                            self.assertFalse(row["selectable"])
                            current = listing(path)
                            self.assertEqual(current["current_overlap"], expected)
                            self.assertFalse(current["current_selectable"])
                            response = admin.post("/api/picker/validate", {"purpose": "folder", "owner_id": "", "path": path})
                            self.assertEqual(response.status, 400, response.text)
                            self.assertEqual(response.json(), {"error": "source_overlap_other_user", "params": expected})
                            response = admin.post("/api/admin/sources/validate",
                                                  {"owner_id": "", "sources": [{"path": path}]})
                            self.assertEqual(response.status, 400)
                            self.assertEqual(response.json()["error"], "source_overlap_other_user")
                    shown = admin.get("/api/picker?purpose=folder&show_files=1").json()
                    self.assertFalse(next(row for row in shown["entries"] if row["name"] == "file.jpg")["selectable"])
                    self.assertTrue(listing("empty")["current_selectable"])
                    chosen = admin.post("/api/picker/validate", {"purpose": "folder", "path": "empty"})
                    self.assertEqual(chosen.status, 200, chosen.text)
                    self.assertEqual(chosen.json()["path"], "empty")
                    self.assertEqual(admin.post("/api/picker/validate", {"purpose": "folder", "path": ""}).json()["error"],
                                     "source_is_data_root")
                    self.assertEqual(user.get("/api/picker?purpose=folder&owner_id=").status, 403)
                    self.assertEqual(user.post("/api/picker/validate",
                                               {"purpose": "folder", "path": "pippo", "owner_id": ""}).status, 403)
                    own = user.post("/api/picker/validate", {"purpose": "folder", "path": "pippo"})
                    self.assertEqual(own.status, 200, own.text)
                    edit = admin.post("/api/picker/validate", {"purpose": "folder", "path": "pippo", "owner_id": uid})
                    self.assertEqual(edit.status, 200, edit.text)

    def test_generated_credentials_are_strong_readable_and_used_for_create_and_reset(self):
        for _ in range(50):
            password = generate_password()
            self.assertFalse(set(password) & set("0O1lI"))
            self.assertEqual(check_strength(password), [])
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    response = admin.post("/api/admin/users", {"username": "generated-user", "role": "user"})
                    self.assertEqual(response.status, 201, response.text)
                    created = response.json()
                    self.assertFalse(set(created["generated_password"]) & set("0O1lI"))
                    self.assertEqual(inst.client().login("generated-user", created["generated_password"]).status, 200)
                    response = admin.post(f"/api/admin/users/{created['id']}/password")
                    self.assertEqual(response.status, 200, response.text)
                    password = response.json()["generated_password"]
                    self.assertFalse(set(password) & set("0O1lI"))
                    self.assertEqual(inst.client().login("generated-user", password).status, 200)

    def test_username_spaces_length_and_invalid_characters_are_rejected_without_trimming(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    for username in ("pi ppo!", "ab", "a" * 41, " pippo", "pippo ", "pippo\n", ["invalid"]):
                        with self.subTest(username=username):
                            response = admin.post("/api/admin/users", {"username": username, "role": "user"})
                            self.assertEqual(response.status, 400, response.text)
                            self.assertEqual(response.json()["error"], "invalid_username")
