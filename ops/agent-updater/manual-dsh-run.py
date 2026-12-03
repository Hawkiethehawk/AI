#!/usr/bin/env python3
"""Stage a DSH-only invocation in the real systemd worker. Requires root.

The scheduled run's latest files are untouched; no notification is configured.
The temporary drop-in removes itself from ExecStopPost after queuing recovery.
"""
import datetime
import hashlib
import json
import os
import pwd
import stat
import subprocess
import sys
import time
from pathlib import Path

BASE = Path('/home/ubuntu/.local/share/agent-updater')
STATE = Path('/home/ubuntu/.local/state/agent-updater')
RUN_SYSTEMD = Path('/run/systemd/system')
SERVICE = 'agent-updater.service'
ORIGINAL_HASH = '0f2d69ad5f3d50aae658b484225207be27c066a6265e966e316e7567903c56b5'


def ctl(*args, check=True):
    p = subprocess.run(['/usr/bin/systemctl', *args], capture_output=True, text=True, timeout=30)
    if check and p.returncode:
        raise RuntimeError('systemctl failed: ' + args[0])
    return p.stdout.strip()


def make_file(path, data, mode=0o644, uid=0, gid=0):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    try:
        os.fchmod(fd, mode); os.fchown(fd, uid, gid)
        with os.fdopen(fd, 'wb', closefd=False) as f:
            f.write(data); f.flush(); os.fsync(fd)
    finally:
        os.close(fd)


def make_updater(source):
    text = source.decode('utf-8')
    if text.count("'latest-apply.json'") != 3 or text.count("'latest-check.json'") != 2:
        raise RuntimeError('unexpected updater latest-file references')
    text = text.replace("'latest-apply.json'", "'latest-manual-dsh-apply.json'")
    text = text.replace("'latest-check.json'", "'latest-manual-dsh-check.json'")
    start = text.index('    // Retain 30 days; deletion stays under this updater\'s own runs directory.')
    end = text.index('\n  }\n} catch (e) {', start)
    text = text[:start] + '    // No retention cleanup in this manually requested run.' + text[end:]
    return text.encode('utf-8')


def cleanup_source(target, digest):
    return ('''#!/usr/bin/env python3
import hashlib,os,stat,subprocess,sys
from pathlib import Path
p=Path(%r)
expected=%r
try:
 st=p.lstat()
 if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode) or hashlib.sha256(p.read_bytes()).hexdigest()!=expected:
  raise RuntimeError('temporary drop-in identity mismatch')
 p.unlink()
 try: p.parent.rmdir()
 except OSError: pass
 r=subprocess.run(['/usr/bin/systemctl','daemon-reload'],timeout=30)
 if r.returncode: raise RuntimeError('daemon-reload failed')
 print('manual DSH drop-in removed')
except BaseException as e:
 print('manual DSH cleanup failed: '+str(e),file=sys.stderr); sys.exit(1)
''' % (str(target), digest)).encode()


def prepare():
    if os.geteuid() != 0: raise RuntimeError('run as root')
    account = pwd.getpwnam('ubuntu')
    for x in (BASE, STATE, RUN_SYSTEMD):
        if not x.is_dir() or x.resolve() != x: raise RuntimeError('unexpected linked or missing directory')
    worker = ctl('show', SERVICE, '-p', 'ActiveState', '-p', 'Job')
    if set(worker.splitlines()) not in ({'ActiveState=inactive', 'Job='}, {'ActiveState=failed', 'Job='}):
        raise RuntimeError('worker not inactive or failed')
    dsh = ctl('show', 'deepseek-harness.service', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'Job')
    if 'ActiveState=active' not in dsh or 'SubState=running' not in dsh or 'Job=' not in dsh or 'MainPID=0' in dsh:
        raise RuntimeError('DSH not active and stable')
    for marker in ('run.lock', 'web-dsh-pending.json', 'web-dsh-pending-restart.json'):
        if os.path.lexists(STATE / marker): raise RuntimeError('existing updater lock or pending state')
    next_run = ctl('show', 'agent-updater.timer', '-p', 'NextElapseUSecRealtime', '--value')
    stamp = subprocess.run(['/usr/bin/date', '-d', next_run, '+%s'], capture_output=True, text=True, timeout=5)
    if stamp.returncode or int(stamp.stdout.strip()) - time.time() < 2400:
        raise RuntimeError('next scheduled run is too close or not verified')
    update = (BASE / 'updater.mjs').read_bytes()
    if hashlib.sha256(update).hexdigest() != ORIGINAL_HASH: raise RuntimeError('production updater hash changed')
    config = json.loads((BASE / 'config.cloud.json').read_bytes())
    selected = [x for x in config['components'] if x.get('id') == 'dsh-web-plugins']
    if len(selected) != 1 or selected[0].get('command', {}).get('args') != [str(BASE / 'dsh-web-updater.cjs')]:
        raise RuntimeError('unexpected live DSH component')
    config['components'] = selected
    config.pop('notification', None)
    if config.get('stateDir') != str(STATE): raise RuntimeError('unexpected shared state directory')
    config['maxRunSeconds'] = 1100
    tag = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S') + '-' + str(os.getpid())
    stage = STATE / ('manual-dsh-' + tag)
    stage.mkdir(mode=0o755)
    os.chown(stage, 0, 0)
    make_file(stage / 'updater.mjs', make_updater(update))
    for name in ('notify.mjs', 'notification-state.mjs'):
        make_file(stage / name, (BASE / name).read_bytes())
    make_file(stage / 'config.json', (json.dumps(config, ensure_ascii=False) + '\n').encode(), 0o640, 0, account.pw_gid)

    parent = RUN_SYSTEMD / 'agent-updater.service.d'
    if not parent.exists(): parent.mkdir(mode=0o755)
    if parent.is_symlink() or parent.resolve() != parent: raise RuntimeError('unsafe systemd drop-in directory')
    target = parent / ('zz-manual-dsh-' + tag + '.conf')
    cleanup = stage / 'cleanup.py'
    dropin = ('[Service]\nExecStart=\nExecStart=/usr/bin/node ' + str(stage / 'updater.mjs') +
              ' --config ' + str(stage / 'config.json') + ' --force-run\nExecStopPost=+/usr/bin/python3 ' + str(cleanup) + '\n').encode()
    digest = hashlib.sha256(dropin).hexdigest()
    make_file(cleanup, cleanup_source(target, digest))
    try:
        make_file(target, dropin)
        ctl('daemon-reload')
        start = ctl('show', SERVICE, '-p', 'ExecStart', '--value')
        after = ctl('show', SERVICE, '-p', 'ExecStopPost', '--value')
        if str(stage / 'updater.mjs') not in start or str(cleanup) not in after or 'agent-updater-web-dsh-recovery.service' not in after:
            raise RuntimeError('worker override or recovery hook not loaded')
        if any(os.path.lexists(STATE / x) for x in ('run.lock', 'web-dsh-pending.json', 'web-dsh-pending-restart.json')):
            raise RuntimeError('updater lock or pending state appeared')
        print('READY stage=' + str(stage) + ' dropin=' + str(target), flush=True)
        ctl('start', '--no-block', SERVICE)
        print('START REQUESTED', flush=True)
    except BaseException:
        if target.is_file() and not target.is_symlink() and hashlib.sha256(target.read_bytes()).hexdigest() == digest:
            target.unlink()
            try: parent.rmdir()
            except OSError: pass
            ctl('daemon-reload', check=False)
        raise


if __name__ == '__main__':
    try: prepare()
    except BaseException as e:
        print('manual DSH preparation failed: ' + str(e), file=sys.stderr); sys.exit(1)
