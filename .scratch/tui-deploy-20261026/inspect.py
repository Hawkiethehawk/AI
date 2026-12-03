import hashlib
import json
import pathlib
import subprocess

result = subprocess.run(["sudo", "-n", "nginx", "-T"], capture_output=True, text=True, check=True)
print("NGINX_TUI")
for section in result.stdout.split("# configuration file "):
    if "server_name tui.hawkie.cloud" not in section:
        continue
    print("# " + section.splitlines()[0])
    for line in section.splitlines():
        if any(marker in line for marker in ["location ", "alias ", "root ", "proxy_pass ", "server_name ", "Cache-Control", "expires "]):
            print(line)

print("PATHS")
targets = ["/var/www/server-hub/tui", "/srv/apps/hawkie-homepage/apps/server-hub-site/public/tui", "/srv/apps/hawkie-homepage/services/tui-gateway/gateway.js"]
for target in targets:
    path = pathlib.Path(target)
    print(json.dumps({"path": target, "real": str(path.resolve()), "exists": path.exists()}))
gateway = pathlib.Path(targets[-1]).read_bytes().replace(b"\r\n", b"\n")
print("GATEWAY_SHA256", hashlib.sha256(gateway).hexdigest())
print("TMUX")
pid = subprocess.check_output(["tmux", "-L", "tui", "display-message", "-p", "#{pid}"], text=True).strip()
print("server_pid", pid)
print(pathlib.Path("/proc/" + pid + "/cgroup").read_text())
print(subprocess.check_output(["systemctl", "--user", "show", "tui-gateway.service", "-p", "ControlGroup"], text=True))
print("SESSION_IDS")
print(subprocess.check_output(["tmux", "-L", "tui", "list-sessions", "-F", "#{session_name} #{session_id} #{session_created}"], text=True))
