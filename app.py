#!/usr/bin/env python3
"""SysOrbit v7"""
import collections
import datetime
import json
import logging
import mimetypes
import os
import platform
import pwd
import re
import shutil
import socket
import subprocess
import tarfile
import tempfile
import threading
import time
import zipfile
from functools import wraps
from logging.handlers import RotatingFileHandler

import pam
import psutil
from flask import (
    Flask,
    Response,
    abort,
    after_this_request,
    jsonify,
    redirect,
    render_template,
    request,
    send_file,
    session,
    url_for,
)

app = Flask(__name__)
app.secret_key = os.environ.get("SYSORBIT_SECRET_KEY", os.urandom(32))
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
)

BASE_DIR = os.path.dirname(__file__)
LOG_FILE = os.path.join(BASE_DIR, "sysorbit.log")
SAFE_FILE_ROOTS = ["/root", "/home", "/etc", "/var/log", "/tmp"]
TRASH_ROOT = "/root/.sysorbit_trash"
TTYD_PORT = 7681
ROOT_LOGIN_USER = "root"
ALERT_THRESHOLDS = {"cpu": 85, "memory": 90, "swap": 60, "disk": 90}
HL = 60

os.makedirs(TRASH_ROOT, exist_ok=True)

log_handler = RotatingFileHandler(LOG_FILE, maxBytes=2 * 1024 * 1024, backupCount=3)
log_handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
logging.basicConfig(level=logging.INFO, handlers=[log_handler, logging.StreamHandler()])
log = logging.getLogger("sysorbit")

_log_ring = collections.deque(maxlen=800)
_log_subs = []
_log_lock = threading.Lock()
_audit_ring = collections.deque(maxlen=300)
_alerts_ring = collections.deque(maxlen=120)
_alerts_active = {}
_alerts_lock = threading.Lock()
_h = {
    k: collections.deque(maxlen=HL)
    for k in [
        "ts",
        "cpu",
        "mem",
        "swap",
        "net_tx",
        "net_rx",
        "disk_r",
        "disk_w",
        "mem_used_bytes",
        "swap_used_bytes",
    ]
}
_pn = psutil.net_io_counters()
_pd = psutil.disk_io_counters()
_hl = threading.Lock()


class RingHandler(logging.Handler):
    def emit(self, record):
        line = self.format(record)
        with _log_lock:
            _log_ring.append(line)
            for q in list(_log_subs):
                try:
                    q.append(line)
                except Exception:
                    pass


_rh = RingHandler()
_rh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
logging.getLogger().addHandler(_rh)


def bhr(n):
    n = float(n or 0)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return f"{n:.1f} {u}"
        n /= 1024
    return f"{n:.1f} PB"


def uptime_str():
    d = int(time.time() - psutil.boot_time())
    days, rem = divmod(d, 86400)
    h, rem = divmod(rem, 3600)
    m, s = divmod(rem, 60)
    parts = []
    if days:
        parts.append(f"{days}d")
    parts += [f"{h}h", f"{m}m", f"{s}s"]
    return " ".join(parts)


def audit(action, target="", status="ok", detail=""):
    item = {
        "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "user": session.get("user") if request else "system",
        "action": action,
        "target": target,
        "status": status,
        "detail": detail[:240],
    }
    _audit_ring.appendleft(item)
    log.info("audit action=%s target=%s status=%s detail=%s", action, target, status, detail[:120])


def raise_alert(key, level, summary, value, source):
    now = time.time()
    active = _alerts_active.get(key)
    if active and now - active["epoch"] < 60:
        active["value"] = value
        active["ts"] = datetime.datetime.now().strftime("%H:%M:%S")
        return
    item = {
        "id": key,
        "level": level,
        "summary": summary,
        "value": value,
        "source": source,
        "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "epoch": now,
    }
    with _alerts_lock:
        _alerts_active[key] = item
        _alerts_ring.appendleft(item)
    log.warning("alert %s %s %s", source, summary, value)


def clear_alert(key):
    with _alerts_lock:
        _alerts_active.pop(key, None)


def is_safe_root(path):
    rp = os.path.realpath(path)
    return any(rp == root or rp.startswith(root + os.sep) for root in SAFE_FILE_ROOTS)


def safe_json_path(path, require_exists=False):
    if not path:
        return None, (jsonify({"error": "path required"}), 400)
    rp = os.path.realpath(path)
    if require_exists and not os.path.exists(rp):
        return None, (jsonify({"error": "not found"}), 404)
    if not is_safe_root(rp):
        return None, (jsonify({"error": "path outside allowed roots"}), 403)
    return rp, None


def allowed_roots():
    return [{"path": root, "label": root} for root in SAFE_FILE_ROOTS]


def start_ttyd():
    try:
        subprocess.Popen(
            [
                "ttyd",
                "--port",
                str(TTYD_PORT),
                "--interface",
                "0.0.0.0",
                "--writable",
                "-t",
                "disableLeaveAlert=true",
                "-t",
                "fontSize=14",
                "bash",
            ],
            cwd="/root",
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        log.info("ttyd on :%s", TTYD_PORT)
    except Exception:
        log.warning("ttyd not found")


def collect_metrics():
    global _pn, _pd
    psutil.cpu_percent()
    while True:
        ts = datetime.datetime.now().strftime("%H:%M:%S")
        cpu = psutil.cpu_percent(interval=None)
        vm = psutil.virtual_memory()
        sw = psutil.swap_memory()
        n = psutil.net_io_counters()
        tx = max(0, n.bytes_sent - _pn.bytes_sent)
        rx = max(0, n.bytes_recv - _pn.bytes_recv)
        _pn = n
        d = psutil.disk_io_counters()
        dr = dw = 0
        if d and _pd:
            dr = max(0, d.read_bytes - _pd.read_bytes)
            dw = max(0, d.write_bytes - _pd.write_bytes)
        _pd = d
        with _hl:
            for k, v in [
                ("ts", ts),
                ("cpu", cpu),
                ("mem", vm.percent),
                ("swap", sw.percent),
                ("net_tx", tx),
                ("net_rx", rx),
                ("disk_r", dr),
                ("disk_w", dw),
                ("mem_used_bytes", vm.used),
                ("swap_used_bytes", sw.used),
            ]:
                _h[k].append(v)
        if cpu >= ALERT_THRESHOLDS["cpu"]:
            raise_alert("cpu", "critical" if cpu >= 95 else "warn", "CPU usage is high", f"{cpu:.1f}%", "cpu")
        else:
            clear_alert("cpu")
        if vm.percent >= ALERT_THRESHOLDS["memory"]:
            raise_alert("memory", "critical" if vm.percent >= 96 else "warn", "Memory pressure is high", f"{vm.percent:.1f}%", "memory")
        else:
            clear_alert("memory")
        if sw.percent >= ALERT_THRESHOLDS["swap"]:
            raise_alert("swap", "warn", "Swap usage is elevated", f"{sw.percent:.1f}%", "swap")
        else:
            clear_alert("swap")
        for part in psutil.disk_partitions(all=False):
            try:
                usage = psutil.disk_usage(part.mountpoint)
                key = f"disk:{part.mountpoint}"
                if usage.percent >= ALERT_THRESHOLDS["disk"]:
                    raise_alert(
                        key,
                        "critical" if usage.percent >= 96 else "warn",
                        f"Disk almost full on {part.mountpoint}",
                        f"{usage.percent:.1f}%",
                        "storage",
                    )
                else:
                    clear_alert(key)
            except Exception:
                pass
        time.sleep(1)


threading.Thread(target=start_ttyd, daemon=True).start()
threading.Thread(target=collect_metrics, daemon=True).start()


def auth(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if session.get("user") != ROOT_LOGIN_USER:
            return abort(401) if request.path.startswith("/api/") else redirect(url_for("login"))
        return f(*args, **kwargs)

    return wrapper


def get_service_logs(unit):
    safe = re.sub(r"[^a-zA-Z0-9_@.\-]", "", unit) + ".service"
    try:
        out = subprocess.run(
            ["journalctl", "-u", safe, "-n", "20", "--no-pager", "--output=short-iso"],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        return out.splitlines()[-20:]
    except Exception:
        return []


@app.route("/login", methods=["GET", "POST"])
def login():
    error = None
    if request.method == "POST":
        password = request.form.get("password", "")
        if password and pam.pam().authenticate(ROOT_LOGIN_USER, password):
            session["user"] = ROOT_LOGIN_USER
            audit("login", ROOT_LOGIN_USER, "ok", "root session established")
            return redirect(url_for("index"))
        error = "Authentication failed"
        log.warning("Failed login for root")
    return render_template("login.html", error=error)


@app.route("/logout")
def logout():
    user = session.pop("user", None)
    if user:
        _audit_ring.appendleft(
            {
                "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "user": user,
                "action": "logout",
                "target": user,
                "status": "ok",
                "detail": "session ended",
            }
        )
        log.info("Logout: %s", user)
    return redirect(url_for("login"))


@app.route("/")
@auth
def index():
    return render_template(
        "index.html",
        user=session["user"],
        ttyd_port=TTYD_PORT,
        hostname=socket.gethostname(),
        file_roots=allowed_roots(),
    )


@app.route("/api/overview")
@auth
def api_overview():
    la = os.getloadavg()
    vm = psutil.virtual_memory()
    sw = psutil.swap_memory()
    nio = psutil.net_io_counters()
    with _hl:
        hist = {k: list(v) for k, v in _h.items()}
    return jsonify(
        {
            "uptime": uptime_str(),
            "load": [round(x, 2) for x in la],
            "cpu": psutil.cpu_percent(),
            "mem": vm.percent,
            "swap": sw.percent,
            "mem_used": bhr(vm.used),
            "mem_total": bhr(vm.total),
            "swap_used": bhr(sw.used),
            "swap_total": bhr(sw.total),
            "net_rx": bhr(hist["net_rx"][-1]) + "/s" if hist["net_rx"] else "0 B/s",
            "net_tx": bhr(hist["net_tx"][-1]) + "/s" if hist["net_tx"] else "0 B/s",
            "net_total_rx": bhr(nio.bytes_recv),
            "net_total_tx": bhr(nio.bytes_sent),
            "disk_r": bhr(hist["disk_r"][-1]) + "/s" if hist["disk_r"] else "0 B/s",
            "disk_w": bhr(hist["disk_w"][-1]) + "/s" if hist["disk_w"] else "0 B/s",
            "history": hist,
        }
    )


@app.route("/api/alerts")
@auth
def api_alerts():
    with _alerts_lock:
        active = sorted(_alerts_active.values(), key=lambda x: (-x["epoch"], x["summary"]))
        recent = list(_alerts_ring)[:20]
    return jsonify({"active": active, "recent": recent})


@app.route("/api/audit")
@auth
def api_audit():
    return jsonify(list(_audit_ring)[:120])


@app.route("/api/cpu")
@auth
def api_cpu():
    f = psutil.cpu_freq()
    ct = psutil.cpu_times_percent(interval=0)
    temps = {}
    try:
        for k, entries in psutil.sensors_temperatures().items():
            temps[k] = [
                {"label": e.label or k, "cur": e.current, "high": e.high, "crit": e.critical}
                for e in entries
            ]
    except Exception:
        pass
    return jsonify(
        {
            "per_core": psutil.cpu_percent(percpu=True),
            "total": psutil.cpu_percent(),
            "freq": f"{f.current:.0f}" if f else "?",
            "freq_max": f"{f.max:.0f}" if f else "?",
            "phys": psutil.cpu_count(logical=False),
            "logical": psutil.cpu_count(logical=True),
            "times": {
                "user": round(ct.user, 1),
                "system": round(ct.system, 1),
                "idle": round(ct.idle, 1),
                "iowait": round(getattr(ct, "iowait", 0), 1),
            },
            "temps": temps,
            "ctx_switches": psutil.cpu_stats().ctx_switches,
            "interrupts": psutil.cpu_stats().interrupts,
        }
    )


@app.route("/api/memory")
@auth
def api_memory():
    m = psutil.virtual_memory()
    s = psutil.swap_memory()
    return jsonify(
        {
            "total": bhr(m.total),
            "used": bhr(m.used),
            "avail": bhr(m.available),
            "pct": m.percent,
            "cached": bhr(getattr(m, "cached", 0)),
            "buffers": bhr(getattr(m, "buffers", 0)),
            "active": bhr(getattr(m, "active", 0)),
            "inactive": bhr(getattr(m, "inactive", 0)),
            "shared": bhr(getattr(m, "shared", 0)),
            "slab": bhr(getattr(m, "slab", 0)),
            "total_bytes": m.total,
            "raw_used": m.used,
            "raw_cached": getattr(m, "cached", 0),
            "raw_buffers": getattr(m, "buffers", 0),
            "raw_free": m.available,
            "raw_active": getattr(m, "active", 0),
            "raw_inactive": getattr(m, "inactive", 0),
            "swap_total": bhr(s.total),
            "swap_total_bytes": s.total,
            "swap_used": bhr(s.used),
            "swap_free": bhr(s.free),
            "swap_pct": s.percent,
            "swap_sin": bhr(getattr(s, "sin", 0)),
            "swap_sout": bhr(getattr(s, "sout", 0)),
        }
    )


@app.route("/api/storage")
@auth
def api_storage():
    disks = []
    for p in psutil.disk_partitions(all=False):
        try:
            u = psutil.disk_usage(p.mountpoint)
            disks.append(
                {
                    "dev": p.device,
                    "mount": p.mountpoint,
                    "fs": p.fstype,
                    "total": bhr(u.total),
                    "used": bhr(u.used),
                    "free": bhr(u.free),
                    "pct": u.percent,
                    "opts": getattr(p, "opts", ""),
                }
            )
        except Exception:
            pass
    return jsonify(disks)


@app.route("/api/lsblk")
@auth
def api_lsblk():
    try:
        out = subprocess.run(
            ["lsblk", "-o", "NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,RO,RM,MODEL", "--json"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return jsonify(json.loads(out.stdout))
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/storage/umount", methods=["POST"])
@auth
def api_umount():
    mp = request.get_json(force=True).get("mountpoint", "").strip()
    if not mp:
        return jsonify({"error": "mountpoint required"}), 400
    r = subprocess.run(["umount", mp], capture_output=True, text=True, timeout=10)
    audit("storage.umount", mp, "ok" if r.returncode == 0 else "error", (r.stdout + r.stderr).strip())
    return jsonify({"ok": r.returncode == 0, "out": r.stdout + r.stderr})


@app.route("/api/network")
@auth
def api_network():
    addrs = psutil.net_if_addrs()
    stats = psutil.net_if_stats()
    io = psutil.net_io_counters(pernic=True)
    results = []
    for iface in addrs:
        st = stats.get(iface)
        nic = io.get(iface)
        ip4 = next((a.address for a in addrs[iface] if a.family == socket.AF_INET), "—")
        ip6 = next((a.address for a in addrs[iface] if a.family == socket.AF_INET6), "—")
        mac = next((a.address for a in addrs[iface] if a.family == psutil.AF_LINK), "—")
        if st and not st.isup and iface not in ("lo", "lo0"):
            raise_alert(f"net:{iface}", "warn", f"Interface {iface} is down", "DOWN", "network")
        else:
            clear_alert(f"net:{iface}")
        results.append(
            {
                "name": iface,
                "ip4": ip4,
                "ip6": ip6,
                "mac": mac,
                "up": st.isup if st else False,
                "speed": f"{st.speed}" if st and st.speed else "—",
                "mtu": st.mtu if st else "—",
                "rx": bhr(nic.bytes_recv) if nic else "0",
                "tx": bhr(nic.bytes_sent) if nic else "0",
                "pkt_rx": nic.packets_recv if nic else 0,
                "pkt_tx": nic.packets_sent if nic else 0,
                "err_in": nic.errin if nic else 0,
                "err_out": nic.errout if nic else 0,
                "drop_in": nic.dropin if nic else 0,
                "drop_out": nic.dropout if nic else 0,
            }
        )
    return jsonify(results)


@app.route("/api/iface/<name>/<action>", methods=["POST"])
@auth
def api_iface_action(name, action):
    if action not in ("up", "down"):
        return jsonify({"error": "bad"}), 400
    safe = re.sub(r"[^a-zA-Z0-9_\-]", "", name)
    r = subprocess.run(["ip", "link", "set", safe, action], capture_output=True, text=True, timeout=5)
    audit(f"iface.{action}", safe, "ok" if r.returncode == 0 else "error", (r.stdout + r.stderr).strip())
    return jsonify({"ok": r.returncode == 0, "out": r.stdout + r.stderr})


@app.route("/api/processes")
@auth
def api_processes():
    procs = []
    for p in psutil.process_iter(
        ["pid", "name", "cpu_percent", "memory_percent", "status", "username", "cmdline", "num_threads", "create_time"]
    ):
        try:
            info = p.info
            cmd = " ".join(info.get("cmdline") or [])[:120] or (info["name"] or "")
            procs.append(
                {
                    "pid": info["pid"],
                    "name": (info["name"] or "")[:40],
                    "cmd": cmd,
                    "cpu": round(info.get("cpu_percent") or 0, 1),
                    "mem": round(info.get("memory_percent") or 0, 2),
                    "st": info.get("status", ""),
                    "user": (info.get("username") or "")[:20],
                    "thr": info.get("num_threads", 0),
                    "started": datetime.datetime.fromtimestamp(info.get("create_time") or time.time()).strftime("%H:%M:%S"),
                }
            )
        except Exception:
            pass
    procs.sort(key=lambda x: (x["cpu"], x["mem"]), reverse=True)
    return jsonify(procs[:150])


@app.route("/api/processes/<int:pid>")
@auth
def api_process_detail(pid):
    try:
        p = psutil.Process(pid)
        with p.oneshot():
            parent = p.parent()
            children = [{"pid": c.pid, "name": c.name()} for c in p.children()]
            files = []
            try:
                files = [f.path for f in p.open_files()[:12]]
            except Exception:
                pass
            conns = []
            try:
                conns = [
                    f"{c.laddr.ip}:{c.laddr.port} -> {c.raddr.ip}:{c.raddr.port}" if c.raddr else f"{c.laddr.ip}:{c.laddr.port}"
                    for c in p.net_connections()[:8]
                    if c.laddr
                ]
            except Exception:
                pass
            return jsonify(
                {
                    "pid": p.pid,
                    "name": p.name(),
                    "cmdline": " ".join(p.cmdline()) or p.name(),
                    "cwd": p.cwd(),
                    "exe": p.exe() if p.exe() else "—",
                    "status": p.status(),
                    "username": p.username(),
                    "cpu": round(p.cpu_percent(interval=0.05), 1),
                    "mem_pct": round(p.memory_percent(), 2),
                    "threads": p.num_threads(),
                    "rss": bhr(p.memory_info().rss),
                    "started": datetime.datetime.fromtimestamp(p.create_time()).strftime("%Y-%m-%d %H:%M:%S"),
                    "parent": {"pid": parent.pid, "name": parent.name()} if parent else None,
                    "children": children,
                    "open_files": files,
                    "connections": conns,
                }
            )
    except Exception as e:
        return jsonify({"error": str(e)}), 404


@app.route("/api/kill", methods=["POST"])
@auth
def api_kill():
    pids = request.get_json(force=True).get("pids", [])
    sig = request.get_json(force=True).get("signal", 15)
    results = {}
    for pid in pids:
        try:
            os.kill(int(pid), int(sig))
            results[str(pid)] = "ok"
            _audit_ring.appendleft(
                {
                    "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                    "user": session.get("user"),
                    "action": f"process.signal.{sig}",
                    "target": str(pid),
                    "status": "ok",
                    "detail": "signal sent",
                }
            )
        except ProcessLookupError:
            results[str(pid)] = "not found"
        except PermissionError:
            results[str(pid)] = "denied"
        except Exception as e:
            results[str(pid)] = str(e)
    return jsonify(results)


@app.route("/api/services")
@auth
def api_services():
    try:
        out = subprocess.run(
            ["systemctl", "list-units", "--type=service", "--all", "--no-pager", "--plain", "--no-legend"],
            capture_output=True,
            text=True,
            timeout=8,
        ).stdout
        enabled_out = subprocess.run(
            ["systemctl", "list-unit-files", "--type=service", "--all", "--no-pager", "--plain", "--no-legend"],
            capture_output=True,
            text=True,
            timeout=8,
        ).stdout
        enabled_map = {}
        for line in enabled_out.strip().splitlines():
            parts = line.split(None, 1)
            if parts:
                unit_name = parts[0].removesuffix(".service")
                enabled_map[unit_name] = parts[1].strip() if len(parts) > 1 else "unknown"
        items = []
        for line in out.strip().splitlines():
            parts = line.split(None, 4)
            if len(parts) >= 4:
                unit = parts[0].removesuffix(".service")
                active = parts[2]
                sub = parts[3]
                if active != "active":
                    raise_alert(f"svc:{unit}", "warn", f"Service {unit} is {active}", sub, "services")
                else:
                    clear_alert(f"svc:{unit}")
                items.append(
                    {
                        "unit": unit,
                        "load": parts[1],
                        "active": active,
                        "sub": sub,
                        "enabled": enabled_map.get(unit, "unknown"),
                        "desc": parts[4].strip() if len(parts) > 4 else "",
                    }
                )
        return jsonify(items)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/services/<unit>/detail")
@auth
def api_service_detail(unit):
    safe = re.sub(r"[^a-zA-Z0-9_@.\-]", "", unit) + ".service"
    try:
        show = subprocess.run(
            [
                "systemctl",
                "show",
                safe,
                "--property=Description,ActiveState,SubState,UnitFileState,ExecMainPID,MainPID,FragmentPath,TasksCurrent,MemoryCurrent,CPUUsageNSec,RestartCount,ActiveEnterTimestamp,Type,LoadState",
            ],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout
        data = {}
        for line in show.strip().splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                data[k] = v
        return jsonify({"unit": unit, "details": data, "logs": get_service_logs(unit)})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/services/<action>/<unit>", methods=["POST"])
@auth
def svc_action(action, unit):
    if action not in ("start", "stop", "restart", "enable", "disable"):
        return jsonify({"error": "bad action"}), 400
    safe = re.sub(r"[^a-zA-Z0-9_@.\-]", "", unit) + ".service"
    r = subprocess.run(["systemctl", action, safe], capture_output=True, text=True, timeout=10)
    audit(f"service.{action}", safe, "ok" if r.returncode == 0 else "error", (r.stdout + r.stderr).strip())
    return jsonify({"ok": r.returncode == 0, "out": r.stdout + r.stderr})


@app.route("/api/sysinfo")
@auth
def api_sysinfo():
    u = platform.uname()
    f = psutil.cpu_freq()
    bat = None
    try:
        b = psutil.sensors_battery()
        if b:
            bat = {"pct": round(b.percent, 1), "plug": b.power_plugged}
    except Exception:
        pass
    logged = [
        {
            "name": u2.name,
            "terminal": u2.terminal or "—",
            "host": u2.host or "local",
            "started": datetime.datetime.fromtimestamp(u2.started).strftime("%Y-%m-%d %H:%M"),
        }
        for u2 in psutil.users()
    ]
    try:
        dmesg_errs = int(
            subprocess.run(["dmesg", "--level=err", "-T"], capture_output=True, text=True, timeout=3).stdout.count("\n")
        )
    except Exception:
        dmesg_errs = 0
    try:
        pkg_count = subprocess.run(["dpkg", "--list"], capture_output=True, text=True, timeout=5).stdout.count("\nii")
    except Exception:
        pkg_count = "—"
    try:
        kern_mods = len(subprocess.run(["lsmod"], capture_output=True, text=True, timeout=3).stdout.strip().splitlines()) - 1
    except Exception:
        kern_mods = "—"
    try:
        open_ports = subprocess.run(["ss", "-tuln"], capture_output=True, text=True, timeout=3).stdout.count("\n") - 1
    except Exception:
        open_ports = "—"
    try:
        fw_status = subprocess.run(["iptables", "-L", "-n", "--line-numbers"], capture_output=True, text=True, timeout=3).stdout.count("\n")
    except Exception:
        fw_status = "—"
    return jsonify(
        {
            "hostname": socket.gethostname(),
            "os": f"{u.system} {u.release}",
            "kernel": u.version[:80],
            "arch": u.machine,
            "proc": u.processor or platform.processor() or "—",
            "phys": psutil.cpu_count(logical=False),
            "logical": psutil.cpu_count(logical=True),
            "freq_max": f"{f.max:.0f} MHz" if f else "—",
            "ram": bhr(psutil.virtual_memory().total),
            "swap": bhr(psutil.swap_memory().total),
            "py": platform.python_version(),
            "uptime": uptime_str(),
            "boot": datetime.datetime.fromtimestamp(psutil.boot_time()).strftime("%Y-%m-%d %H:%M:%S"),
            "battery": bat,
            "logged_users": logged,
            "web_user": session.get("user", "—"),
            "pid_count": len(psutil.pids()),
            "dmesg_errs": dmesg_errs,
            "pkg_count": pkg_count,
            "kern_mods": kern_mods,
            "open_ports": open_ports,
            "fw_rules": fw_status,
            "fds": psutil.Process(os.getpid()).num_fds(),
        }
    )


@app.route("/api/files/list")
@auth
def files_list():
    path = request.args.get("path", "/root")
    rp, err = safe_json_path(path, require_exists=True)
    if err:
        return err
    if not os.path.isdir(rp):
        return jsonify({"error": "not a directory"}), 400
    items = []
    try:
        for name in sorted(os.listdir(rp)):
            fp = os.path.join(rp, name)
            try:
                st = os.lstat(fp)
                is_dir = os.path.isdir(fp)
                is_link = os.path.islink(fp)
                items.append(
                    {
                        "name": name,
                        "path": fp,
                        "is_dir": is_dir,
                        "is_link": is_link,
                        "size": st.st_size if not is_dir else 0,
                        "modified": datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M"),
                        "perms": oct(st.st_mode)[-3:],
                        "owner": pwd.getpwuid(st.st_uid).pw_name if st.st_uid < 65534 else str(st.st_uid),
                    }
                )
            except Exception:
                items.append({"name": name, "path": fp, "is_dir": False, "is_link": False, "size": 0, "modified": "—", "perms": "—", "owner": "—"})
    except PermissionError:
        return jsonify({"error": "permission denied"}), 403
    return jsonify({"path": rp, "parent": os.path.dirname(rp), "items": items, "roots": allowed_roots()})


@app.route("/api/files/read")
@auth
def files_read():
    path = request.args.get("path", "")
    rp, err = safe_json_path(path, require_exists=True)
    if err:
        return err
    if not os.path.isfile(rp):
        return jsonify({"error": "not a file"}), 400
    try:
        size = os.path.getsize(rp)
        if size > 2 * 1024 * 1024:
            return jsonify({"error": "file too large (>2MB)", "size": size}), 400
        mime = mimetypes.guess_type(rp)[0] or "text/plain"
        if not (mime.startswith("text") or rp.endswith((".conf", ".service", ".log", ".env", ".ini", ".json", ".yaml", ".yml", ".py", ".sh"))):
            return jsonify({"error": "binary file", "mime": mime, "size": size}), 400
        with open(rp, "r", errors="replace") as f:
            content = f.read()
        return jsonify({"content": content, "size": size, "mime": mime, "path": rp})
    except PermissionError:
        return jsonify({"error": "permission denied"}), 403


@app.route("/api/files/write", methods=["POST"])
@auth
def files_write():
    data = request.get_json(force=True)
    rp, err = safe_json_path(data.get("path", ""))
    if err:
        return err
    content = data.get("content", "")
    try:
        with open(rp, "w") as f:
            f.write(content)
        audit("file.write", rp, "ok", f"{len(content)} bytes")
        return jsonify({"ok": True})
    except Exception as e:
        audit("file.write", rp, "error", str(e))
        return jsonify({"error": str(e)}), 500


@app.route("/api/files/search")
@auth
def files_search():
    root = request.args.get("root", "/root")
    query = request.args.get("q", "").strip().lower()
    rp, err = safe_json_path(root, require_exists=True)
    if err:
        return err
    if not query:
        return jsonify([])
    matches = []
    for base, dirs, files in os.walk(rp):
        dirs[:] = [d for d in dirs if not d.startswith(".cache")]
        for name in dirs + files:
            if query in name.lower():
                full = os.path.join(base, name)
                if is_safe_root(full):
                    matches.append(
                        {
                            "name": name,
                            "path": full,
                            "is_dir": os.path.isdir(full),
                        }
                    )
            if len(matches) >= 60:
                return jsonify(matches)
    return jsonify(matches)


@app.route("/api/files/delete", methods=["POST"])
@auth
def files_delete():
    paths = request.get_json(force=True).get("paths", [])
    results = {}
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    for p in paths:
        rp, err = safe_json_path(p, require_exists=True)
        if err:
            results[p] = err[0].get_json().get("error", "path error")
            continue
        try:
            dest = os.path.join(TRASH_ROOT, f"{stamp}-{os.path.basename(rp)}")
            shutil.move(rp, dest)
            results[p] = "moved to trash"
            _audit_ring.appendleft(
                {
                    "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                    "user": session.get("user"),
                    "action": "file.trash",
                    "target": rp,
                    "status": "ok",
                    "detail": dest,
                }
            )
        except Exception as e:
            results[p] = str(e)
    return jsonify(results)


@app.route("/api/files/rename", methods=["POST"])
@auth
def files_rename():
    d = request.get_json(force=True)
    src, err = safe_json_path(d.get("src", ""), require_exists=True)
    if err:
        return err
    dst, err = safe_json_path(d.get("dst", ""))
    if err:
        return err
    try:
        os.rename(src, dst)
        audit("file.rename", src, "ok", f"to {dst}")
        return jsonify({"ok": True})
    except Exception as e:
        audit("file.rename", src, "error", str(e))
        return jsonify({"error": str(e)}), 500


@app.route("/api/files/mkdir", methods=["POST"])
@auth
def files_mkdir():
    path = request.get_json(force=True).get("path", "")
    rp, err = safe_json_path(path)
    if err:
        return err
    try:
        os.makedirs(rp, exist_ok=True)
        audit("file.mkdir", rp, "ok", "created")
        return jsonify({"ok": True})
    except Exception as e:
        audit("file.mkdir", rp, "error", str(e))
        return jsonify({"error": str(e)}), 500


@app.route("/api/files/compress", methods=["POST"])
@auth
def files_compress():
    d = request.get_json(force=True)
    paths = d.get("paths", [])
    fmt = d.get("format", "tar.gz")
    out, err = safe_json_path(d.get("output", ""))
    if err:
        return err
    if not paths or not out:
        return jsonify({"error": "paths and output required"}), 400
    safe_paths = []
    for p in paths:
        rp, err = safe_json_path(p, require_exists=True)
        if err:
            return err
        safe_paths.append(rp)
    try:
        if fmt == "zip":
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
                for p in safe_paths:
                    if os.path.isdir(p):
                        for root, _, files in os.walk(p):
                            for f in files:
                                fp = os.path.join(root, f)
                                zf.write(fp, os.path.relpath(fp, os.path.dirname(p)))
                    else:
                        zf.write(p, os.path.basename(p))
        else:
            with tarfile.open(out, "w:gz") as tf:
                for p in safe_paths:
                    tf.add(p, arcname=os.path.basename(p))
        audit("file.compress", out, "ok", f"{len(safe_paths)} item(s)")
        return jsonify({"ok": True, "output": out})
    except Exception as e:
        audit("file.compress", out, "error", str(e))
        return jsonify({"error": str(e)}), 500


@app.route("/api/files/download")
@auth
def files_download():
    path = request.args.get("path", "")
    rp, err = safe_json_path(path, require_exists=True)
    if err:
        return err
    if os.path.isdir(rp):
        try:
            fd, tmp_path = tempfile.mkstemp(suffix=".tar.gz")
            os.close(fd)
            with tarfile.open(tmp_path, "w:gz") as tf:
                tf.add(rp, arcname=os.path.basename(rp))

            @after_this_request
            def cleanup(response):
                try:
                    os.remove(tmp_path)
                except Exception:
                    pass
                return response

            return send_file(
                tmp_path,
                as_attachment=True,
                download_name=os.path.basename(rp) + ".tar.gz",
                mimetype="application/gzip",
            )
        except Exception as e:
            return jsonify({"error": str(e)}), 500
    if os.path.isfile(rp):
        try:
            return send_file(rp, as_attachment=True, download_name=os.path.basename(rp))
        except Exception as e:
            return jsonify({"error": str(e)}), 500
    return jsonify({"error": "not found"}), 404


@app.route("/api/files/upload", methods=["POST"])
@auth
def files_upload():
    dest, err = safe_json_path(request.form.get("dest", ""), require_exists=True)
    if err:
        return err
    if not os.path.isdir(dest):
        return jsonify({"error": "invalid dest"}), 400
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "no file"}), 400
    relative_path = request.form.get("relative_path", f.filename).lstrip("/").replace("..", "")
    full_path = os.path.realpath(os.path.join(dest, relative_path))
    if not is_safe_root(full_path):
        return jsonify({"error": "upload path outside allowed roots"}), 403
    os.makedirs(os.path.dirname(full_path), exist_ok=True)
    f.save(full_path)
    audit("file.upload", full_path, "ok", "uploaded")
    return jsonify({"ok": True, "path": full_path})


@app.route("/api/logs/stream")
@auth
def log_stream():
    q = collections.deque()
    with _log_lock:
        _log_subs.append(q)
        backlog = list(_log_ring)

    def gen():
        try:
            for line in backlog:
                yield f"data: {json.dumps({'line': line, 'src': 'app'})}\n\n"
            while True:
                if q:
                    yield f"data: {json.dumps({'line': q.popleft(), 'src': 'app'})}\n\n"
                else:
                    time.sleep(0.3)
                    yield ": ka\n\n"
        finally:
            with _log_lock:
                if q in _log_subs:
                    _log_subs.remove(q)

    return Response(gen(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/logs/journal/stream")
@app.route("/api/logs/kernel/stream")
@auth
def kernel_stream():
    def gen():
        proc = None
        try:
            backlog = subprocess.run(
                ["dmesg", "-T"],
                capture_output=True,
                text=True,
                timeout=3,
            )
            if backlog.stdout:
                for line in backlog.stdout.strip().splitlines()[-100:]:
                    yield f"data: {json.dumps({'line': line, 'src': 'kernel'})}\n\n"
            proc = subprocess.Popen(
                ["dmesg", "-T", "-w"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
            for line in proc.stdout:
                line = line.rstrip()
                if line:
                    yield f"data: {json.dumps({'line': line, 'src': 'kernel'})}\n\n"
        except Exception:
            if proc is not None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            try:
                proc = subprocess.Popen(
                    ["journalctl", "-k", "-f", "-n", "100", "--output=short-iso"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                for line in proc.stdout:
                    line = line.rstrip()
                    if line:
                        yield f"data: {json.dumps({'line': line, 'src': 'kernel'})}\n\n"
            except Exception:
                yield f"data: {json.dumps({'line': 'Kernel log stream unavailable', 'src': 'kernel'})}\n\n"
        finally:
            if proc is not None:
                try:
                    proc.terminate()
                except Exception:
                    pass

    return Response(gen(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/logs/clear", methods=["POST"])
@auth
def clear_logs():
    deleted = []
    errors = []
    with _log_lock:
        _log_ring.clear()
    try:
        if os.path.exists(LOG_FILE):
            with open(LOG_FILE, "w"):
                pass
            deleted.append(LOG_FILE)
    except Exception as ex:
        errors.append(str(ex))
    for i in range(1, 4):
        path = f"{LOG_FILE}.{i}"
        if os.path.exists(path):
            try:
                os.remove(path)
                deleted.append(path)
            except Exception as ex:
                errors.append(str(ex))
    if errors:
        return jsonify({"ok": False, "deleted": deleted, "errors": errors}), 500
    return jsonify({"ok": True, "deleted": deleted})


@app.route("/api/connections")
@auth
def api_connections():
    conns = []
    proc_names = {}
    try:
        for p in psutil.process_iter(['pid', 'name']):
            try:
                proc_names[p.info['pid']] = p.info['name']
            except Exception:
                pass
    except Exception:
        pass

    try:
        for c in psutil.net_connections(kind='all'):
            try:
                laddr = f"{c.laddr.ip}:{c.laddr.port}" if c.laddr else "—"
                raddr = f"{c.raddr.ip}:{c.raddr.port}" if c.raddr else "—"
                pname = proc_names.get(c.pid, "—") if c.pid else "—"
                conns.append({
                    "fd": c.fd,
                    "family": c.family.name if hasattr(c.family, 'name') else str(c.family),
                    "type": c.type.name if hasattr(c.type, 'name') else str(c.type),
                    "laddr": laddr,
                    "raddr": raddr,
                    "status": c.status,
                    "pid": c.pid or "—",
                    "pname": pname
                })
            except Exception:
                pass
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    return jsonify(conns)


@app.route("/api/packages")
@auth
def api_packages():
    try:
        out = subprocess.run(
            ["dpkg-query", "-W", "-f=${binary:Package}\\t${Version}\\t${Architecture}\\n"],
            capture_output=True, text=True, timeout=5
        )
        installed = []
        for line in out.stdout.strip().splitlines():
            parts = line.split("\\t")
            if len(parts) == 3:
                installed.append({
                    "name": parts[0],
                    "version": parts[1],
                    "arch": parts[2]
                })
        
        upgradable_out = subprocess.run(
            ["apt", "list", "--upgradable"],
            capture_output=True, text=True, timeout=10
        )
        upgradable = []
        for line in upgradable_out.stdout.strip().splitlines():
            if line.endswith("]"):
                parts = line.split(" ", 2)
                if len(parts) >= 2:
                    name = parts[0].split("/")[0]
                    version = parts[1]
                    upgradable.append({
                        "name": name,
                        "new_version": version,
                        "raw": line
                    })

        return jsonify({
            "installed": installed,
            "upgradable": upgradable
        })
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/quick")
def api_quick():
    return jsonify({"cpu": psutil.cpu_percent(), "mem": psutil.virtual_memory().percent, "up": uptime_str()})


if __name__ == "__main__":
    log.info("=" * 60)
    log.info("SysOrbit v7 → http://0.0.0.0:80")
    log.info("=" * 60)
    app.run(host="0.0.0.0", port=80, debug=False, threaded=True)
