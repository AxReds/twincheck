"""rc.17 container memory and optional host-label regressions."""
import os
import socket
import unittest
from types import SimpleNamespace
from unittest import mock

from helpers import APP_DIR
from twincheck import sysinfo
from twincheck.config import ENV_PARAMS, load_settings


class ContainerMemory(unittest.TestCase):
    def metrics(self, files):
        with mock.patch.object(sysinfo, "_read", side_effect=files.get):
            return sysinfo.memory()

    def test_v2_unlimited_keeps_real_usage_without_a_host_limit(self):
        memory = self.metrics({
            "/proc/meminfo": "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB",
            "/sys/fs/cgroup/memory.current": str(95 * 1024**2),
            "/sys/fs/cgroup/memory.max": "max",
        })
        self.assertEqual(memory["container"], {
            "used": 95 * 1024**2, "total": None, "percent": None,
            "source": "cgroup_v2", "limit_status": "unlimited",
        })
        self.assertEqual(memory["host"]["used"], 2000000 * 1024)
        self.assertNotEqual(memory["host"]["used"], memory["container"]["used"])

    def test_v2_reports_raw_usage_even_when_working_set_excludes_cache(self):
        memory = self.metrics({
            "/sys/fs/cgroup/memory.current": "100000000",
            "/sys/fs/cgroup/memory.max": "268435456",
            "/sys/fs/cgroup/memory.stat": "inactive_file 10000000",
        })
        self.assertEqual(memory["used"], 90000000)
        self.assertEqual(memory["container"]["used"], 100000000)
        self.assertEqual(memory["container"]["total"], 268435456)
        self.assertEqual(memory["container"]["limit_status"], "limited")

    def test_v1_real_and_unlimited_limits(self):
        for limit, expected in (("268435456", 268435456), ("9223372036854771712", None)):
            with self.subTest(limit=limit):
                memory = self.metrics({
                    "/proc/meminfo": "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB",
                    "/sys/fs/cgroup/memory/memory.usage_in_bytes": "99614720",
                    "/sys/fs/cgroup/memory/memory.limit_in_bytes": limit,
                })["container"]
                self.assertEqual(memory["used"], 99614720)
                self.assertEqual(memory["total"], expected)
                self.assertEqual(memory["source"], "cgroup_v1")
                self.assertEqual(memory["limit_status"], "limited" if expected else "unlimited")

    def test_process_cgroup_is_preferred_over_parent_totals(self):
        for membership, root, usage, limit in (
            ("0::/workload", "/sys/fs/cgroup", "memory.current", "memory.max"),
            ("4:memory:/workload", "/sys/fs/cgroup/memory", "memory.usage_in_bytes", "memory.limit_in_bytes"),
        ):
            with self.subTest(membership=membership):
                memory = self.metrics({
                    "/proc/self/cgroup": membership,
                    root + "/workload/" + usage: "123",
                    root + "/workload/" + limit: "1024",
                    root + "/" + usage: "999999",
                    root + "/" + limit: "9999999",
                })["container"]
                self.assertEqual((memory["used"], memory["total"]), (123, 1024))

    def test_finite_cgroup_limit_is_not_replaced_by_a_smaller_host_total(self):
        memory = self.metrics({
            "/proc/meminfo": "MemTotal: 1024 kB\nMemAvailable: 512 kB",
            "/sys/fs/cgroup/memory.current": "123",
            "/sys/fs/cgroup/memory.max": str(2 * 1024**2),
        })
        self.assertEqual(memory["container"]["total"], 2 * 1024**2)
        self.assertEqual(memory["host"]["total"], 1024**2)

    def test_missing_or_malformed_limit_is_unavailable_not_unlimited(self):
        for limit in (None, "invalid", "0", "-1"):
            with self.subTest(limit=limit):
                memory = self.metrics({
                    "/sys/fs/cgroup/memory.current": "123",
                    "/sys/fs/cgroup/memory.max": limit,
                })["container"]
                self.assertEqual(memory["used"], 123)
                self.assertIsNone(memory["total"])
                self.assertEqual(memory["limit_status"], "unavailable")

    def test_proc_fallback_is_process_rss_not_host_memory(self):
        for usage in (None, "not-a-number", "-1"):
            with self.subTest(usage=usage):
                memory = self.metrics({
                    "/proc/meminfo": "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB",
                    "/sys/fs/cgroup/memory.current": usage,
                    "/sys/fs/cgroup/memory.max": "max",
                    "/proc/self/status": "Name:\ttwincheck\nVmRSS:\t15360 kB",
                })
                self.assertEqual(memory["container"], {
                    "used": 15360 * 1024, "total": None, "percent": None,
                    "limit_status": "unavailable", "source": "process",
                })
                self.assertEqual(memory["host"]["total"], 8000000 * 1024)

    def test_unavailable_container_usage_stays_unavailable(self):
        memory = self.metrics({"/proc/meminfo": "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB"})
        self.assertIsNone(memory["container"]["used"])
        self.assertIsNone(memory["container"]["total"])
        self.assertEqual(memory["container"]["source"], "unavailable")
        self.assertIsNotNone(memory["host"]["used"])


class HostLabel(unittest.TestCase):
    def test_unset_and_empty_labels_use_the_container_hostname(self):
        for env in ({}, {"HOST_LABEL": ""}):
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=True):
                settings = load_settings()
                self.assertFalse(settings.host_label)
                with mock.patch.object(sysinfo, "volume", return_value={}), \
                        mock.patch.object(sysinfo, "_read", return_value=None), \
                        mock.patch.object(socket, "gethostname", return_value="container-fixture"):
                    self.assertEqual(sysinfo.system(settings, {}, 0)["host"], "container-fixture")

    def test_no_default_in_config_image_compose_or_example(self):
        root = APP_DIR.parent
        self.assertIsNone(ENV_PARAMS["HOST_LABEL"][0])
        image = (root / "docker/Dockerfile").read_text()
        self.assertNotRegex(image, r"\bHOST_LABEL\s*=")
        for filename in ("docker/docker-compose.yml", "docker/portainer-stack.yml"):
            text = (root / filename).read_text()
            self.assertRegex(text, r"HOST_LABEL:\s*\$\{HOST_LABEL:-\}\s")
        example = (root / ".env.example").read_text()
        self.assertNotRegex(example, r"(?m)^\s*HOST_LABEL=")
        self.assertRegex(example, r"(?m)^# HOST_LABEL=example-[^\s]+$")

    def test_fixture_hostname_never_leaks_into_runtime_files(self):
        root = APP_DIR.parent
        paths = [path for path in root.iterdir() if path.is_file() and (
            not path.name.startswith(".") or path.name in (".env.example", ".dockerignore", ".gitattributes", ".gitignore"))]
        for directory in ("app/backend", "app/frontend", "app/tools", "docker", ".github"):
            paths.extend((root / directory).rglob("*"))
        for path in paths:
            relative = path.relative_to(root)
            if not path.is_file() or path.is_symlink() or "tests" in relative.parts or path.suffix.lower() == ".md":
                continue
            self.assertNotIn(b"test-server", path.read_bytes(), str(relative))


class LibraryDetails(unittest.TestCase):
    def test_full_container_paths_and_same_destination_preserve_relative_fields(self):
        settings = SimpleNamespace(disk_warn=15, disk_crit=5)
        areas = [
            {"id": "same", "label": "Same", "path": "/data/pippo", "dest": "/data/pippo/"},
            {"id": "different", "label": "Different", "path": "/data/other", "dest": "/data/organized"},
        ]
        with mock.patch.object(sysinfo, "mounts", return_value=[]), \
                mock.patch.object(sysinfo, "volume", return_value={}), \
                mock.patch.object(sysinfo.os.path, "exists", return_value=True), \
                mock.patch.object(sysinfo.os, "stat", return_value=SimpleNamespace(st_dev=1)):
            same, different = sysinfo.source_disks(settings, areas, {}, lambda path: path.removeprefix("/data/"))
        self.assertEqual((same["source_path"], same["dest_path"]), ("pippo", "pippo/"))
        self.assertEqual((same["source_path_container"], same["dest_path_container"]), ("/data/pippo", "/data/pippo"))
        self.assertTrue(same["same_as_source"])
        self.assertEqual(different["dest_path_container"], "/data/organized")
        self.assertFalse(different["same_as_source"])
