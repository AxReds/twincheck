"""System metrics read without special permissions: /proc, /sys/fs/cgroup and
statvfs() on mounted volumes.  Anything unavailable is returned as None and
shown as "n/a" by the UI - never an error."""
from __future__ import annotations

import os
import platform
import socket
import threading
import time

from . import VERSION
from .fsutil import disk_usage, mount_for, mounts, existing_parent, move_disk_info, PathError

_START = time.time()
_cpu_lock = threading.Lock()
_cpu_prev: dict = {}


def _read(path: str) -> str | None:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().strip()
    except OSError:
        return None


def os_name() -> str | None:
    txt = _read("/etc/os-release")
    if not txt:
        return None
    for line in txt.splitlines():
        if line.startswith("PRETTY_NAME="):
            return line.split("=", 1)[1].strip('"')
    return None


def cpu_count() -> int | None:
    n = None
    try:
        n = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        n = os.cpu_count()
    quota = _read("/sys/fs/cgroup/cpu.max")
    if quota and n:
        q, _, period = quota.partition(" ")
        if q != "max" and period:
            try:
                n = max(1, min(n, int(-(-int(q) // int(period)))))
            except ValueError:
                pass
    return n


def cpu_percent() -> float | None:
    """Container CPU usage from cgroup v2 (fallback: host /proc/stat)."""
    now = time.monotonic()
    usage = None
    stat = _read("/sys/fs/cgroup/cpu.stat")
    if stat:
        for line in stat.splitlines():
            if line.startswith("usage_usec "):
                usage = int(line.split()[1]) / 1e6
    with _cpu_lock:
        if usage is not None:
            prev = _cpu_prev.get("cg")
            _cpu_prev["cg"] = (now, usage)
            if prev and now > prev[0]:
                n = cpu_count() or 1
                return round(max(0.0, min(100.0, 100.0 * (usage - prev[1]) / (now - prev[0]) / n)), 1)
            return None
        line = (_read("/proc/stat") or "").splitlines()
        if not line or not line[0].startswith("cpu "):
            return None
        vals = [int(x) for x in line[0].split()[1:]]
        idle, total = vals[3] + (vals[4] if len(vals) > 4 else 0), sum(vals)
        prev = _cpu_prev.get("proc")
        _cpu_prev["proc"] = (idle, total)
        if prev and total > prev[1]:
            return round(100.0 * (1 - (idle - prev[0]) / (total - prev[1])), 1)
        return None


def _memory_counter(value: str | None) -> int | None:
    try:
        number = int(value)
        return number if number >= 0 else None
    except (TypeError, ValueError):
        return None


def _container_memory() -> dict:
    groups = {}
    for line in (_read("/proc/self/cgroup") or "").splitlines():
        parts = line.split(":", 2)
        if len(parts) == 3:
            for controller in parts[1].split(","):
                groups[controller] = parts[2]
    for version, root, controller, usage_file, limit_file in (
        (2, "/sys/fs/cgroup", "", "memory.current", "memory.max"),
        (1, "/sys/fs/cgroup/memory", "memory", "memory.usage_in_bytes", "memory.limit_in_bytes"),
    ):
        group = groups.get(controller, "").strip("/")
        nested = os.path.join(root, group)
        candidates = [nested, root] if group and ".." not in group.split("/") else [root]
        for directory in candidates:
            current = _memory_counter(_read(directory + "/" + usage_file))
            if current is None:
                continue
            raw_limit = _read(directory + "/" + limit_file)
            maximum = _memory_counter(raw_limit)
            unlimited = raw_limit == "max" or (version == 1 and maximum is not None and maximum >= 1 << 60)
            total = maximum if maximum and not unlimited else None
            return {
                "used": current, "total": total,
                "percent": round(100 * current / total, 1) if total else None,
                "limit_status": "unlimited" if unlimited else "limited" if total else "unavailable",
                "source": "cgroup_v" + str(version), "stat_path": directory + "/memory.stat",
            }
    for line in (_read("/proc/self/status") or "").splitlines():
        if line.startswith("VmRSS:"):
            fields = line.split()
            used = _memory_counter(fields[1]) if len(fields) > 1 else None
            if used is not None:
                return {"used": used * 1024, "total": None, "percent": None,
                        "limit_status": "unavailable", "source": "process"}
    return {"used": None, "total": None, "percent": None,
            "limit_status": "unavailable", "source": "unavailable"}


def memory() -> dict:
    total = used = None
    meminfo = _read("/proc/meminfo") or ""
    info = {}
    for line in meminfo.splitlines():
        k, _, v = line.partition(":")
        try:
            info[k] = int(v.split()[0]) * 1024
        except (ValueError, IndexError):
            pass
    if info:
        total = info.get("MemTotal")
        avail = info.get("MemAvailable")
        used = total - avail if total is not None and avail is not None else None
    host = {"total": total, "used": used,
            "percent": round(100 * used / total, 1) if total and used is not None else None}
    container = _container_memory()
    limited = container["limit_status"] == "limited"
    stat_path = container.pop("stat_path", None)
    # Preserve the legacy working-set counters; the System UI uses container's
    # raw cgroup usage, never the host counters or a host-derived limit.
    if limited and (total is None or container["total"] < total):
        total, used = container["total"], container["used"]
        stat = _read(stat_path) if stat_path else None
        for line in (stat or "").splitlines():
            fields = line.split()
            if len(fields) == 2 and fields[0] in ("inactive_file", "total_inactive_file"):
                inactive = _memory_counter(fields[1])
                if inactive is not None:
                    used = max(0, container["used"] - inactive)
    pct = round(100.0 * used / total, 1) if total and used is not None else None
    return {"total": total, "used": used, "percent": pct, "cgroup_limited": limited, "host": host,
            "container": container}


def process_cpu_percent() -> float | None:
    stat = _read("/proc/self/stat")
    if not stat:
        return None
    try:
        values = stat.rsplit(")", 1)[1].split()
        used = (int(values[11]) + int(values[12])) / os.sysconf("SC_CLK_TCK")
    except (IndexError, ValueError, OSError):
        return None
    now = time.monotonic()
    with _cpu_lock:
        previous = _cpu_prev.get("process")
        _cpu_prev["process"] = (now, used)
    if not previous or now <= previous[0]:
        return None
    return round(max(0, 100 * (used - previous[1]) / (now - previous[0])), 1)


def uptime_system() -> float | None:
    txt = _read("/proc/uptime")
    try:
        return float(txt.split()[0]) if txt else None
    except ValueError:
        return None


def uptime_container() -> float | None:
    """Age of PID 1 of the container (falls back to this process)."""
    up = uptime_system()
    stat = _read("/proc/1/stat")
    try:
        ticks = os.sysconf("SC_CLK_TCK")
    except (ValueError, OSError):
        ticks = 100
    if up is not None and stat:
        try:
            start = int(stat.rsplit(")", 1)[1].split()[19]) / ticks
            return max(0.0, up - start)
        except (IndexError, ValueError):
            pass
    return time.time() - _START


def level(free_pct: float | None, warn: float, crit: float) -> str:
    if free_pct is None:
        return "unknown"
    if free_pct < crit:
        return "critical"
    if free_pct < warn:
        return "warning"
    return "ok"


def volume(path: str, warn: float, crit: float, table=None) -> dict:
    du = disk_usage(path) if os.path.exists(path) else None
    m = mount_for(path, table) if os.path.exists(path) else None
    out = {"mount_point": m["mount_point"] if m else None, "fstype": m["fstype"] if m else None,
           "read_only": (("ro" in m["options"]) if m else None) if du is None else (du["read_only"] or ("ro" in (m or {}).get("options", [])))}
    if du:
        out.update(total=du["total"], used=du["used"], free=du["free"], reserved=max(0, du["total"] - du["used"] - du["free"]),
                   used_pct=du["used_pct"], free_pct=du["free_pct"])
    else:
        out.update(total=None, used=None, free=None, used_pct=None, free_pct=None)
    try:
        out["device"] = os.stat(path).st_dev
    except OSError:
        out["device"] = None
    out["level"] = level(out["free_pct"], warn, crit)
    return out


def system(settings, db_status: dict, running_jobs: int) -> dict:
    load = None
    try:
        load = [round(x, 2) for x in os.getloadavg()]
    except OSError:
        pass
    uname = platform.uname()
    table = mounts()
    return {
        "host": settings.host_label or socket.gethostname() or None,
        "os": os_name(), "kernel": uname.release or None, "arch": uname.machine or None,
        "cpu": {"cores": cpu_count(), "percent": cpu_percent(), "load": load},
        "memory": memory(),
        "volumes": {"data": volume(str(settings.data_dir), settings.disk_warn, settings.disk_crit, table),
                    "state": volume(str(settings.state_dir), settings.disk_warn, settings.disk_crit, table)},
        "uptime": {"system": uptime_system(), "container": uptime_container()},
        "version": VERSION, "database": db_status, "jobs_running": running_jobs,
        "thresholds": {"warn": settings.disk_warn, "crit": settings.disk_crit},
    }


def source_disks(settings, areas: list[dict], indexed_sizes: dict, display) -> list[dict]:
    table = mounts()
    out = []
    for a in areas:
        src = volume(a["path"], settings.disk_warn, settings.disk_crit, table)
        same, network = None, False
        try:
            destination = existing_parent(a["dest"])
            info = move_disk_info(a["path"], a["dest"], table)
            same, network = not info["different_disk"], info["network"]
        except PathError:
            destination = a["dest"]
        dst = volume(destination, settings.disk_warn, settings.disk_crit, table)
        out.append({"source_id": a["id"], "label": a["label"], "library_label": a.get("library_label", a["label"]),
                    "source_path": display(a["path"]), "dest_path": display(a["dest"]),
                    "source_path_container": os.path.normpath(a["path"]), "dest_path_container": os.path.normpath(a["dest"]),
                    "same_as_source": os.path.normpath(a["path"]) == os.path.normpath(a["dest"]),
                    "source": src, "dest": dst, "same_volume": same, "network": network,
                    "indexed_bytes": indexed_sizes.get((a.get("owner_id"), a["id"]), indexed_sizes.get(a["id"]))})
    return out
