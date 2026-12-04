"""Focused release-candidate regressions against synthetic libraries."""
import tempfile
import unittest
import json
import os
from pathlib import Path
from unittest import mock
from types import SimpleNamespace

from helpers import make_user
from test_database import backends
from test_rc10 import instance
from test_rc14 import library, wait_job, tree_hash
from twincheck.db import manager as dbm
from twincheck.services.dedupe import duplicates_folder_target
from twincheck.fsutil import move_disk_info, mounts, network_filesystem
from twincheck.services.moves import preview_disks
from helpers import write, jpeg_bytes


class Rc20Jobs(unittest.TestCase):
    def test_group_name_uniqueness_is_case_insensitive_on_create_and_rename(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    first = admin.post("/api/admin/groups", {"name": "Photos"}).json()["id"]
                    second = admin.post("/api/admin/groups", {"name": "Videos"}).json()["id"]
                    for response in (admin.post("/api/admin/groups", {"name": "PHOTOS"}),
                                     admin.patch(f"/api/admin/groups/{second}", {"name": "PHOTOS"})):
                        self.assertEqual(response.status, 409, response.text)
                        self.assertEqual(response.json()["error"], "name_taken")
                    self.assertEqual(admin.patch(f"/api/admin/groups/{first}", {"name": "PHOTOS"}).status, 200)
                    self.assertEqual(inst.core.vault.snapshot()["groups"][second]["name"], "Videos")

    def test_organize_is_independent_keeps_undated_and_reserved_files_and_empty_folders(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    uid, user, sid = library(inst, inst.admin(), "pippo", 4120)
                    source = inst.data / "pippo"
                    write(source / "undated.jpg", jpeg_bytes(4121))
                    write(source / "_Duplicates_" / "protected.jpg", b"protected reserved copy")
                    write(source / "Duplicates" / "legacy.jpg", b"protected legacy copy")
                    scan = user.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, scan)["status"], "completed")
                    db = inst.core.db
                    db.execute("UPDATE files SET chosen_date='2019-02-03 04:05:06',chosen_date_source='exif',date_flags='' WHERE owner_id=?", (uid,))
                    db.execute("UPDATE files SET chosen_date=NULL WHERE name='undated.jpg' AND owner_id=?", (uid,))
                    self.assertEqual(db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=? AND status='duplicate'", (uid,)), 1)
                    plan = user.post("/api/organize/plan", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
                    items = user.get(f"/api/plans/{plan}").json()["items"]
                    planned = [item for item in items if item["status"] == "planned"]
                    self.assertEqual(len(planned), 2, "Organize must not require running Duplicates first")
                    self.assertTrue(all("/2019/02/03/" in item["dst"] for item in planned))
                    undated = next(item for item in items if item["src"].endswith("undated.jpg"))
                    self.assertEqual((undated["status"], undated["dst"], undated["note"]), ("skipped", None, "no_reliable_date"))
                    old = tree_hash(source / "_Duplicates_"), tree_hash(source / "Duplicates")
                    job = user.post(f"/api/plans/{plan}/confirm", {"confirm": True}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, job)["status"], "completed")
                    self.assertEqual((tree_hash(source / "_Duplicates_"), tree_hash(source / "Duplicates")), old)
                    self.assertTrue((source / "undated.jpg").is_file())
                    self.assertTrue(source.is_dir())
                    self.assertFalse((source / "No_date").exists())
    def test_move_estimate_uses_file_count_and_bytes_for_cross_disk_network_moves(self):
        core = SimpleNamespace(db=mock.Mock())
        core.db.query.return_value = [{"id": 1, "size": 20 * 1024 ** 2}, {"id": 2, "size": 40 * 1024 ** 2}]
        items = [{"plan_job_id": 9, "file_id": n, "kind": "organize", "src": "/data/source/a",
                  "dst": "/data/destination/a"} for n in (1, 2)]
        with mock.patch("twincheck.services.moves.move_disk_info", return_value={"different_disk": True, "network": True}):
            estimate = preview_disks(core, items)
        self.assertEqual(estimate, {"different_disk": True, "network": True, "files": 2,
                                    "bytes": 60 * 1024 ** 2, "estimate_seconds": 7})
        self.assertIsNone(preview_disks(core, [{**items[0], "kind": "meta_fill"}]))
    def test_mountinfo_network_types_longest_mount_and_different_devices(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, destination = root / "source", root / "destination"
            source.mkdir()
            destination.mkdir()
            table_file = root / "mountinfo"
            table_file.write_text(f"1 0 0:1 / / rw - ext4 /dev/test rw\n"
                                  f"2 1 0:2 / {source} rw - nfs4 server:/synthetic rw\n"
                                  f"3 1 0:3 / {destination} rw - cifs //server/synthetic rw\n")
            table = mounts(str(table_file))
            info = move_disk_info(str(source), str(destination / "new" / "nested"), table)
            self.assertEqual(info, {"different_disk": False, "network": True,
                                    "source_type": "nfs4", "destination_type": "cifs"})
            real_stat = os.stat

            def other_device(path, *args, **kwargs):
                result = real_stat(path, *args, **kwargs)
                if str(path).startswith(str(destination)):
                    fields = list(result)
                    fields[2] += 1
                    return os.stat_result(fields)
                return result

            with mock.patch("twincheck.fsutil.os.stat", side_effect=other_device):
                self.assertTrue(move_disk_info(str(source), str(destination), table)["different_disk"])
            for kind in ("nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "sshfs", "9p", "ceph"):
                self.assertTrue(network_filesystem(kind), kind)
            for kind in ("ext4", "xfs", "btrfs", "tmpfs", None):
                self.assertFalse(network_filesystem(kind), kind)

    def test_different_disk_assignment_requires_explicit_boolean_acknowledgment(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    (inst.data / "source").mkdir()
                    (inst.data / "destination").mkdir()
                    uid, _ = make_user(admin, "pippo", [])
                    source = {"path": "source", "dest": "destination"}
                    disk = {"different_disk": True, "network": True, "source_type": "nfs4", "destination_type": "cifs"}
                    with mock.patch("twincheck.services.access.move_disk_info", return_value=disk), \
                            mock.patch("twincheck.fsutil.move_disk_info", return_value=disk):
                        preview = admin.post("/api/admin/sources/validate", {"owner_id": uid, "sources": [source]})
                        self.assertEqual(preview.status, 200, preview.text)
                        self.assertEqual(preview.json()["disks"], [disk])
                        response = admin.patch(f"/api/admin/users/{uid}", {"sources": [source]})
                        self.assertEqual(response.status, 400, response.text)
                        self.assertEqual(response.json()["error"], "different_disk_ack_required")
                        self.assertEqual(inst.core.user(uid)["sources"], [])
                        response = admin.patch(f"/api/admin/users/{uid}", {"sources": [{**source, "different_disk_ack": "true"}]})
                        self.assertEqual(response.status, 400)
                        response = admin.patch(f"/api/admin/users/{uid}", {"sources": [{**source, "different_disk_ack": True}]})
                        self.assertEqual(response.status, 200, response.text)
                        self.assertTrue(inst.core.user(uid)["sources"][0]["different_disk_ack"])

    def test_duplicates_target_the_source_even_with_a_separate_organize_destination(self):
        area = {"path": "/data/pippo", "dest": "/data/organized"}
        self.assertEqual(duplicates_folder_target(area, "/data/pippo/Christmas/copy.jpg", "_Duplicates_"),
                         "/data/pippo/_Duplicates_/Christmas/copy.jpg")

    def test_reserved_duplicates_mirror_source_suffix_without_overwrite_and_undo(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    uid, user, sid = library(inst, admin, "pippo", 4020)
                    source = inst.data / "pippo"
                    destination = inst.data / "organized"
                    destination.mkdir()
                    legacy = source / "Duplicates"
                    legacy.mkdir()
                    (legacy / "legacy.jpg").write_bytes(b"untouched legacy extra copy")
                    reserved = source / "_Duplicates_"
                    reserved.mkdir()
                    duplicate = inst.core.db.query_one("SELECT * FROM files WHERE owner_id=? AND status='duplicate'", (uid,))
                    self.assertIsNotNone(duplicate)
                    for name in (duplicate["name"], duplicate["name"].replace(".jpg", " (2).jpg")):
                        (reserved / name).write_bytes(b"never overwrite")
                    protected = tree_hash(reserved)
                    with inst.core.vault.transaction() as data:
                        data["settings"]["organize"]["duplicates_folder"] = "LegacyCustom"
                    self.assertEqual(admin.patch(f"/api/admin/users/{uid}", {"sources": [
                        {"id": sid, "path": "pippo", "dest": "organized"}]}).status, 200)
                    scan = user.post("/api/library/analyze", {"source_id": sid}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, scan)["status"], "completed")
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (uid,)), 2)
                    nested = user.post("/api/library/analyze", {"source_id": sid, "path": "pippo/_Duplicates_"}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, nested)["status"], "completed")
                    self.assertEqual(inst.core.db.scalar("SELECT COUNT(*) FROM files WHERE owner_id=?", (uid,)), 2)
                    plan = user.post("/api/duplicates/plan").json()["job_id"]
                    self.assertEqual(wait_job(inst.core, plan)["status"], "completed")
                    item = user.get(f"/api/plans/{plan}").json()["items"][0]
                    preview_disk = user.get(f"/api/plans/{plan}").json()["disk"]
                    self.assertEqual(preview_disk["files"], 1)
                    self.assertGreater(preview_disk["bytes"], 0)
                    self.assertGreaterEqual(preview_disk["estimate_seconds"], 1)
                    self.assertTrue(item["dst"].endswith("pippo/_Duplicates_/" + duplicate["name"].replace(".jpg", " (3).jpg")), item)
                    stored = inst.core.db.query_one("SELECT id,dst FROM plan_items WHERE plan_job_id=?", (plan,))
                    before_denial = tree_hash(source)
                    inst.core.db.execute("UPDATE plan_items SET dst=? WHERE id=?", (str(legacy / duplicate["name"]), stored["id"]))
                    stale = user.post(f"/api/plans/{plan}/confirm", {"confirm": True})
                    self.assertEqual(stale.status, 409, stale.text)
                    self.assertEqual(stale.json()["error"], "preview_stale")
                    self.assertEqual(tree_hash(source), before_denial)
                    inst.core.db.execute("UPDATE plan_items SET dst=? WHERE id=?", (stored["dst"], stored["id"]))
                    job = user.post(f"/api/plans/{plan}/confirm", {"confirm": True}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, job)["status"], "completed")
                    self.assertEqual(tree_hash(destination), {})
                    for name, digest in protected.items():
                        self.assertEqual(tree_hash(reserved)[name], digest)
                    self.assertEqual((legacy / "legacy.jpg").read_bytes(), b"untouched legacy extra copy")
                    verify = user.post("/api/verify").json()["job_id"]
                    self.assertEqual(wait_job(inst.core, verify)["status"], "completed")
                    self.assertEqual(user.get(f"/api/jobs/{verify}").json()["result"]["moved"], 1)
                    undo = user.post("/api/undo/moves/plan").json()["job_id"]
                    self.assertEqual(wait_job(inst.core, undo)["status"], "completed")
                    job = user.post(f"/api/plans/{undo}/confirm", {"confirm": True}).json()["job_id"]
                    self.assertEqual(wait_job(inst.core, job)["status"], "completed")
                    self.assertEqual(tree_hash(reserved), protected)
                    self.assertEqual((legacy / "legacy.jpg").read_bytes(), b"untouched legacy extra copy")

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
