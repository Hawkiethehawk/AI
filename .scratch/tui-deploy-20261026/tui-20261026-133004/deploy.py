import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
MANIFEST = json.loads((ROOT / "manifest.json").read_text())
RELEASE = MANIFEST["release"]
assert ROOT.name == RELEASE and ROOT.parent == pathlib.Path.home() / ".local/state/hawkie-deployments"
LIVE = pathlib.Path("/var/www/server-hub/tui")
SOURCE = pathlib.Path("/srv/apps/hawkie-homepage/apps/server-hub-site/public/tui")
GATEWAY = pathlib.Path("/srv/apps/hawkie-homepage/services/tui-gateway/gateway.js")
BACKUP = ROOT / "backup"
PAYLOAD = ROOT / "payload"
OVERRIDE = pathlib.Path("/run/user/1000/systemd/user/tui-gateway.service.d") / ("zz-" + RELEASE + ".conf")
UNIT = "tui-gateway.service"
STATIC = sorted(name.removeprefix("tui/") for name in MANIFEST["files"] if name.startswith("tui/"))
assert len(STATIC) == 10 and set(MANIFEST["files"]) == {"gateway.js", *("tui/" + name for name in STATIC)}

def run(*args, timeout=30):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT, timeout=timeout).strip()

def sha(path, normalized=False):
    data = pathlib.Path(path).read_bytes()
    return hashlib.sha256(data.replace(b"\r\n", b"\n") if normalized else data).hexdigest()

def service(key):
    return run("systemctl", "--user", "show", UNIT, "-p", key, "--value")

def tmux_state():
    pid = run("tmux", "-L", "tui", "display-message", "-p", "#{pid}")
    rows = run("tmux", "-L", "tui", "list-sessions", "-F", "#{session_name}\t#{session_id}\t#{session_created}")
    return {"pid": pid, "sessions": [row.split("\t") for row in rows.splitlines()]}

def check_tmux(expected):
    actual = tmux_state()
    assert actual["pid"] == expected["pid"], ("tmux PID changed", actual)
    for session in expected["sessions"]:
        assert session in actual["sessions"], ("existing tmux session changed", session, actual)
    return actual

def health():
    for attempt in range(10):
        try:
            with urllib.request.urlopen("http://127.0.0.1:18790/healthz", timeout=2) as response:
                assert response.status == 200 and response.read().strip() == b"ok"
            assert service("ActiveState") == "active"
            return
        except Exception:
            if attempt == 9:
                raise
            time.sleep(0.5)

def preserve_tmux():
    OVERRIDE.parent.mkdir(parents=True, exist_ok=True)
    OVERRIDE.write_text("[Service]\nKillMode=process\n", encoding="utf-8")
    run("systemctl", "--user", "daemon-reload")
    assert service("KillMode") == "process", "tmux protection was not applied"

def restore_service_config(previous):
    if OVERRIDE.exists():
        OVERRIDE.unlink()
        run("systemctl", "--user", "daemon-reload")
    assert service("KillMode") == previous

def atomic_copy(src, dst, mode=None, uid=None, gid=None):
    assert not dst.is_symlink(), str(dst)
    stat = dst.stat() if dst.exists() else dst.parent.stat()
    temp = dst.with_name(dst.name + "." + RELEASE + ".tmp")
    assert not temp.exists()
    run("sudo", "-n", "install", "-o", str(stat.st_uid if uid is None else uid), "-g", str(stat.st_gid if gid is None else gid),
        "-m", format((stat.st_mode & 0o777) if mode is None else mode, "o"), "--", str(src), str(temp))
    run("sudo", "-n", "mv", "-T", "--", str(temp), str(dst))

def targets():
    ordered = sorted(STATIC, key=lambda name: name == "index.html")
    for kind, target in [("source-tui", SOURCE), ("live-tui", LIVE)]:
        for name in ordered:
            yield kind, name, target / name
    yield "gateway", "gateway.js", GATEWAY

def restore_files(record):
    for kind, name, dst in targets():
        old = record["files"][kind + "/" + name]
        if old["exists"]:
            src = BACKUP / kind / name if kind != "gateway" else BACKUP / "gateway.js"
            atomic_copy(src, dst, old["mode"], old["uid"], old["gid"])
            assert sha(dst) == old["sha256"]
        elif dst.exists():
            run("sudo", "-n", "rm", "--", str(dst))

def restart(expected):
    assert service("KillMode") == "process", "unsafe service restart refused"
    run("systemctl", "--user", "restart", UNIT, timeout=30)
    health()
    return check_tmux(expected)

def rollback(record):
    preserve_tmux()
    restore_files(record)
    current = restart(record["tmux"])
    restore_service_config(record["kill_mode"])
    (ROOT / "rollback-result.json").write_text(json.dumps({"status": "rolled-back", "tmux": current}, indent=2) + "\n")
    print(json.dumps({"status": "rolled-back", "backup": str(BACKUP), "tmux": current}), flush=True)

def deploy():
    assert not BACKUP.exists() and not PAYLOAD.exists(), "release already prepared"
    assert sha(GATEWAY, True) == MANIFEST["baseline_gateway_sha256"], "remote gateway changed"
    assert service("ActiveState") == "active" and service("KillMode") == "control-group"
    assert service("ExecStop") == "" and service("ExecStopPost") == ""
    assert not OVERRIDE.exists()
    run("sudo", "-n", "nginx", "-t")
    health()
    expected_tmux = tmux_state()
    PAYLOAD.mkdir(mode=0o700)
    with tarfile.open(ROOT / "payload.tar.gz", "r:gz") as archive:
        assert set(archive.getnames()) == set(MANIFEST["files"])
        assert all(item.isfile() for item in archive.getmembers())
        archive.extractall(PAYLOAD, filter="data")
    for name, digest in MANIFEST["files"].items():
        assert sha(PAYLOAD / name) == digest, name
    for name in ["gateway.js", "tui/app.js", "tui/core.js", "tui/desktop-client.js"]:
        run("node", "--check", str(PAYLOAD / name))
    BACKUP.mkdir(mode=0o700)
    run("sudo", "-n", "cp", "-a", "--", str(LIVE), str(BACKUP / "live-tui"))
    run("sudo", "-n", "cp", "-a", "--", str(SOURCE), str(BACKUP / "source-tui"))
    run("cp", "-a", "--", str(GATEWAY), str(BACKUP / "gateway.js"))
    record = {"release": RELEASE, "tmux": expected_tmux, "main_pid": service("MainPID"), "kill_mode": service("KillMode"), "files": {}}
    for kind, name, dst in targets():
        old = {"exists": dst.exists()}
        if dst.exists():
            stat = dst.stat()
            old.update(mode=stat.st_mode & 0o777, uid=stat.st_uid, gid=stat.st_gid, sha256=sha(dst))
        record["files"][kind + "/" + name] = old
    (ROOT / "before.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": "backed-up", "backup": str(BACKUP), "tmux": expected_tmux}), flush=True)
    changed = False
    try:
        preserve_tmux()
        check_tmux(expected_tmux)
        assert sha(GATEWAY, True) == MANIFEST["baseline_gateway_sha256"]
        for kind, name, dst in targets():
            changed = True
            src = PAYLOAD / ("gateway.js" if kind == "gateway" else "tui/" + name)
            atomic_copy(src, dst, mode=(GATEWAY.stat().st_mode & 0o777) if kind == "gateway" else 0o644)
        current = restart(expected_tmux)
        for kind, name, dst in targets():
            digest = MANIFEST["files"]["gateway.js" if kind == "gateway" else "tui/" + name]
            assert sha(dst) == digest, str(dst)
        run("sudo", "-n", "nginx", "-t")
        restore_service_config(record["kill_mode"])
        result = {"status": "deployed", "release": RELEASE, "backup": str(BACKUP), "main_pid": service("MainPID"),
                  "tmux": current, "kill_mode": service("KillMode"), "verified_files": len(record["files"])}
        (ROOT / "result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result), flush=True)
    except BaseException:
        if changed:
            rollback(record)
        else:
            restore_service_config(record["kill_mode"])
        raise

if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["--rollback"]:
        rollback(json.loads((ROOT / "before.json").read_text()))
    else:
        assert len(sys.argv) == 1
        deploy()
