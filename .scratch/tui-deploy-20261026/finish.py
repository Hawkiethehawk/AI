import hashlib
import json
import pathlib
import subprocess
import urllib.request

root = pathlib.Path('/home/ubuntu/.local/state/hawkie-deployments/tui-20261026-133004')
before = json.loads((root / 'before.json').read_text())
manifest = json.loads((root / 'manifest.json').read_text())

def run(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT, timeout=15).strip()

test = run('tmux', '-L', 'tui', 'display-message', '-p', '-t', '$1', '#{session_name}\t#{session_id}\t#{session_created}\t#{session_attached}')
assert test.split('\t') == ['t2', '$1', '1792992676', '0'], test
assert run('tmux', '-L', 'tui', 'list-panes', '-t', '$1', '-F', '#{pane_current_command}') == 'bash'
run('tmux', '-L', 'tui', 'kill-session', '-t', '$1')
sessions = [line.split('\t') for line in run('tmux', '-L', 'tui', 'list-sessions', '-F', '#{session_name}\t#{session_id}\t#{session_created}').splitlines()]
assert sessions == before['tmux']['sessions'], sessions
pid = run('tmux', '-L', 'tui', 'display-message', '-p', '#{pid}')
assert pid == before['tmux']['pid']
verified = []
for name, digest in manifest['files'].items():
    paths = [pathlib.Path('/srv/apps/hawkie-homepage/services/tui-gateway/gateway.js')] if name == 'gateway.js' else [pathlib.Path('/var/www/server-hub') / name, pathlib.Path('/srv/apps/hawkie-homepage/apps/server-hub-site/public') / name]
    for path in paths:
        assert hashlib.sha256(path.read_bytes()).hexdigest() == digest, str(path)
        verified.append(str(path))
assert run('systemctl', '--user', 'is-active', 'tui-gateway.service') == 'active'
assert run('systemctl', '--user', 'show', 'tui-gateway.service', '-p', 'KillMode', '--value') == before['kill_mode']
assert run('systemctl', '--user', 'show', 'tui-gateway.service', '-p', 'DropInPaths', '--value') == ''
with urllib.request.urlopen('http://127.0.0.1:18790/healthz', timeout=5) as response:
    assert response.status == 200 and response.read().strip() == b'ok'
run('sudo', '-n', 'nginx', '-t')
result = {'release': manifest['release'], 'status': 'verified', 'url': 'https://tui.hawkie.cloud/tui/', 'files_verified': len(verified),
          'tmux_pid': pid, 'sessions': sessions, 'test_session_cleaned': test.split('\t')[:3],
          'browser': {'direct_paste': ['Ctrl+V', 'Ctrl+Shift+V', 'virtual Ctrl+V', 'toolbar'], 'keys': ['Backspace', 'Delete', 'Enter', 'virtual Enter'],
                      'scroll': 'real tmux up/down', 'copy_readback': True, 'reload_reattach': True, 'viewports_no_horizontal_overflow': ['320x568', '390x844'], 'warn_error_logs': []},
          'remaining': ['physical phone Chrome/Edge', 'full RDP clipboard chain']}
(root / 'verification.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result))
