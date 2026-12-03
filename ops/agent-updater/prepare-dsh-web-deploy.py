#!/usr/bin/env python3
"""Review candidate for a future deployment. Never executed by preparation.

Runs only as root when explicitly invoked on vpshk. It does not start, stop,
or restart any service. An ordinary exception triggers guarded rollback;
SIGKILL/power loss may require manual reconciliation using the journal.
"""
import hashlib
import json
import os
import pwd
import re
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

STAGE = Path('/home/ubuntu/.local/state/agent-updater/codex-dsh-predeploy-20261112')
LIVE = Path('/home/ubuntu/.local/share/agent-updater')
STATE = Path('/home/ubuntu/.local/state/agent-updater')
SYSTEM = Path('/etc/systemd/system')
UPDATER_ORIGINAL_SHA256 = '2c739e72605777dd591e9e3f1d9fdbcb9a2c9876bfa7b2068f4cea84173b3b52'
HASHES = {
    'updater.mjs': '0f2d69ad5f3d50aae658b484225207be27c066a6265e966e316e7567903c56b5',
    'dsh-web-updater.cjs': '52d36be5c186a2470bf8247d9a589fb844db6fc64eb3510e0e30d8ae7108dfd2',
    'dsh-web-market.cjs': '618b3c335d35ce75993e3cd9de083c40fbbed7c7e6afd48171d4b2b1f7536fe8',
    'dsh-web-protected-install.cjs': '86561c9127177fdd89fd4c670c0bfc0ab4c8f9960e2e3349493d499d57f112cb',
    'dsh-web-snapshot.cjs': 'ffd17b7c775ae7d989fc3551624230c589cd9427c7d3a20724798d1819b35434',
    'dsh-web-systemd-adapter.cjs': '2b826e23d29ebfe8e0a45cb925fb23441e802f3b021c6631c7fb99355619ac7c',
    'dsh-web-health.cjs': '2ce6fccced92105d3c2b670b31c38707c1048edd1d6814b23922b0ce682f4bb4',
    'dsh-web-recovery-gate.cjs': '2e340cce05babf67b7d3b86d05825bfbeabc3e56344d1340bd7090eee609d782',
    'dsh-web-start-guard.cjs': '0bcc15f9eb6531c3e3a1e9551d8f087a12ad3651114ae475fb070601da8ad20a',
    'dsh-web-github-release.cjs': '20b78086ecda56a9bddbb3975d27370bacbbfe83d56dfd9308f18ba5339c72ca',
    'dsh-web-release-preflight.cjs': '2dda4e8423cf91b1b51730e3f2077447bc925e3c620853041b63843d159555f2',
    'agent-updater-web-dsh-recovery.service': '850b60b69be04121e806bca3a945ec9be0a8a0d2be593145cf01d1d21661b682',
    'agent-updater-web-dsh-boot-recovery.service': '4dcc810dfc52b757f6a489e8661215d488b4a866b3ad0825affd43821d6a5693',
    'deepseek-harness-web-update-guard.conf': 'bf6aac5c56b1afd0fa348d90ca4da397b97a35f006cdba0db14e858cc6966cb0',
    'agent-updater-web-dsh-recovery.conf': '9813e33756f5226dac911026ccb2ad6a7657a099002d318938f93a0b53986327',
}
MODULES = [name for name in HASHES if name.startswith('dsh-web-')]
UNITS = {
    'agent-updater-web-dsh-recovery.service': SYSTEM / 'agent-updater-web-dsh-recovery.service',
    'agent-updater-web-dsh-boot-recovery.service': SYSTEM / 'agent-updater-web-dsh-boot-recovery.service',
    'deepseek-harness-web-update-guard.conf': SYSTEM / 'deepseek-harness.service.d' / '92-agent-updater-web-guard.conf',
    'agent-updater-web-dsh-recovery.conf': SYSTEM / 'agent-updater.service.d' / '92-agent-updater-web-recovery.conf',
}
COMPONENT = {
    'id': 'dsh-web-plugins', 'kind': 'dsh',
    'command': {'file': '/usr/bin/node', 'args': ['/home/ubuntu/.local/share/agent-updater/dsh-web-updater.cjs']},
    'timeoutSeconds': 900,
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular_bytes(file):
    st = file.lstat()
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        raise RuntimeError('expected a regular non-symlink file')
    return file.read_bytes()


def exact_directory(directory):
    if not directory.is_dir() or directory.resolve(strict=True) != directory:
        raise RuntimeError('required directory is missing or linked')


def fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_temp(directory, data, mode, uid, gid, tag):
    temp = directory / ('.dsh-web-deploy-' + tag)
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
    try:
        os.fchmod(fd, mode)
        os.fchown(fd, uid, gid)
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    return temp


def append_component(raw):
    """Preserve original config bytes except a single object after omp."""
    text = raw.decode('utf-8')
    decoder = json.JSONDecoder()
    parsed = json.loads(text)
    components = parsed.get('components') if isinstance(parsed, dict) else None
    if not isinstance(components, list) or any(not isinstance(x, dict) for x in components):
        raise RuntimeError('invalid component list')
    ids = [x.get('id') for x in components]
    if ids.count('codex') != 1 or ids.count('omp') != 1 or ids.index('codex') >= ids.index('omp') or 'dsh-web-plugins' in ids:
        raise RuntimeError('component order or identity conflict')

    def space(i):
        while i < len(text) and text[i] in ' \t\r\n':
            i += 1
        return i

    i = space(0)
    if text[i:i+1] != '{':
        raise RuntimeError('invalid top-level JSON')
    i += 1
    found = None
    while True:
        i = space(i)
        if text[i:i+1] == '}':
            break
        key, i = decoder.raw_decode(text, i)
        i = space(i)
        if text[i:i+1] != ':':
            raise RuntimeError('invalid top-level JSON')
        i = space(i + 1)
        start = i
        _, i = decoder.raw_decode(text, i)
        if key == 'components':
            if found is not None:
                raise RuntimeError('duplicate component key')
            found = (start, i)
        i = space(i)
        if text[i:i+1] == ',':
            i += 1
        elif text[i:i+1] != '}':
            raise RuntimeError('invalid top-level JSON')
    if found is None or text[found[0]:found[0]+1] != '[':
        raise RuntimeError('component array not found')
    i = found[0] + 1
    insertion = None
    for item in components:
        i = space(i)
        decoded, end = decoder.raw_decode(text, i)
        if decoded != item:
            raise RuntimeError('component parse conflict')
        if item.get('id') == 'omp':
            insertion = end
        i = space(end)
        if text[i:i+1] == ',':
            i += 1
        elif text[i:i+1] != ']':
            raise RuntimeError('invalid component array')
    if insertion is None:
        raise RuntimeError('component insertion point missing')
    addition = ',\n    ' + json.dumps(COMPONENT, ensure_ascii=False, separators=(', ', ': '))
    updated = text[:insertion] + addition + text[insertion:]
    expected = dict(parsed)
    expected['components'] = list(components)
    expected['components'].insert(ids.index('omp') + 1, COMPONENT)
    if json.loads(updated) != expected:
        raise RuntimeError('component patch verification failed')
    return updated.encode('utf-8')


def systemctl(*args, ok=(0,)):
    result = subprocess.run(['/usr/bin/systemctl', *args], capture_output=True, text=True, timeout=30, check=False)
    if result.returncode not in ok:
        raise RuntimeError('systemd command failed')
    return result.stdout.strip()


def deploy():
    if os.geteuid() != 0:
        raise RuntimeError('root is required')
    for directory in (STAGE, LIVE, STATE, SYSTEM):
        exact_directory(directory)
    account = pwd.getpwnam('ubuntu')
    sources = {}
    for name, expected in HASHES.items():
        sources[name] = regular_bytes(STAGE / name)
        if digest(sources[name]) != expected:
            raise RuntimeError('staged file hash mismatch: ' + name)
    for name in MODULES:
        if os.path.lexists(LIVE / name):
            raise RuntimeError('runtime module destination already exists: ' + name)
    if digest(regular_bytes(LIVE / 'updater.mjs')) != UPDATER_ORIGINAL_SHA256:
        raise RuntimeError('live updater hash differs from reviewed baseline')
    for dest in UNITS.values():
        if dest.parent != SYSTEM / 'agent-updater.service.d' or os.path.lexists(dest.parent):
            exact_directory(dest.parent)
        if os.path.lexists(dest):
            raise RuntimeError('systemd destination already exists: ' + str(dest))
    boot = 'agent-updater-web-dsh-boot-recovery.service'
    enabled_link = SYSTEM / 'multi-user.target.wants' / boot
    if os.path.lexists(enabled_link):
        raise RuntimeError('boot recovery enablement already exists')
    for name in ('agent-updater-web-dsh-recovery.service', boot):
        if systemctl('show', name, '-p', 'LoadState', '--value', ok=(0, 1, 4)) not in ('', 'not-found'):
            raise RuntimeError('systemd unit already exists: ' + name)
    config_path = LIVE / 'config.cloud.json'
    original_config = regular_bytes(config_path)
    modified_config = append_component(original_config)
    config_stat = config_path.stat()
    updater_stat = (LIVE / 'updater.mjs').stat()
    lock_path = STATE / 'run.lock'
    for marker in ('web-dsh-pending.json', 'web-dsh-pending-restart.json'):
        if os.path.lexists(STATE / marker):
            raise RuntimeError('unfinished DSH state must be reviewed first')
    lock_fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    lock_stat = os.fstat(lock_fd)
    created, created_dirs, enable_attempted, replaced_updater, replaced_config = [], [], False, False, False
    journal = None
    tag = str(os.getpid()) + '-' + str(time.time_ns())
    service_before = None
    try:
        os.fchown(lock_fd, account.pw_uid, account.pw_gid)
        os.write(lock_fd, json.dumps({'pid': os.getpid(), 'runId': 'dsh-deploy-' + tag}).encode())
        os.fsync(lock_fd)
        fsync_dir(STATE)
        worker_state = systemctl('show', 'agent-updater.service', '-p', 'ActiveState', '-p', 'Job')
        if set(worker_state.splitlines()) != {'ActiveState=inactive', 'Job='}:
            raise RuntimeError('updater service is not inactive')
        for marker in ('web-dsh-pending.json', 'web-dsh-pending-restart.json'):
            if os.path.lexists(STATE / marker):
                raise RuntimeError('unfinished DSH state appeared after lock acquisition')
        service_before = systemctl('show', 'deepseek-harness.service', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'ActiveEnterTimestampMonotonic')
        backup_parent = LIVE / 'backups'
        if not os.path.lexists(backup_parent):
            backup_parent.mkdir(mode=0o700); os.chown(backup_parent, account.pw_uid, account.pw_gid); fsync_dir(LIVE)
        exact_directory(backup_parent)
        backup = backup_parent / ('dsh-web-deploy-' + tag)
        backup.mkdir(mode=0o700)
        os.chown(backup, account.pw_uid, account.pw_gid)
        old_updater = regular_bytes(LIVE / 'updater.mjs')
        if digest(old_updater) != UPDATER_ORIGINAL_SHA256 or regular_bytes(config_path) != original_config:
            raise RuntimeError('live files changed while acquiring lock')
        backup_file = backup / 'updater.mjs'
        temp = write_temp(backup, old_updater, 0o600, account.pw_uid, account.pw_gid, tag)
        os.link(temp, backup_file); os.unlink(temp); fsync_dir(backup)
        journal = backup / 'deployment-journal.json'
        def record(phase):
            data = json.dumps({'phase': phase, 'tag': tag, 'backup': str(backup_file), 'updatedAt': time.time()}).encode()
            temp_record = write_temp(backup, data, 0o600, account.pw_uid, account.pw_gid, tag + '-journal')
            os.replace(temp_record, journal); fsync_dir(backup)
        record('prepared')
        for name in MODULES:
            dest = LIVE / name
            temp = write_temp(LIVE, sources[name], 0o644, account.pw_uid, account.pw_gid, tag + '-' + name)
            os.link(temp, dest); created.append((dest, HASHES[name])); os.unlink(temp); fsync_dir(LIVE)
        record('modules-installed')
        temp = write_temp(LIVE, sources['updater.mjs'], stat.S_IMODE(updater_stat.st_mode), updater_stat.st_uid, updater_stat.st_gid, tag + '-updater')
        if digest(regular_bytes(LIVE / 'updater.mjs')) != UPDATER_ORIGINAL_SHA256:
            raise RuntimeError('live updater changed before replacement')
        os.replace(temp, LIVE / 'updater.mjs'); replaced_updater = True; fsync_dir(LIVE)
        record('updater-installed')
        agent_dropin = SYSTEM / 'agent-updater.service.d'
        if not os.path.lexists(agent_dropin):
            agent_dropin.mkdir(mode=0o755); created_dirs.append(agent_dropin); fsync_dir(SYSTEM)
        exact_directory(agent_dropin)
        for name, dest in UNITS.items():
            temp = write_temp(dest.parent, sources[name], 0o644, 0, 0, tag + '-' + name)
            os.link(temp, dest); created.append((dest, HASHES[name])); os.unlink(temp); fsync_dir(dest.parent)
        record('units-installed')
        systemctl('daemon-reload')
        enable_attempted = True
        systemctl('enable', boot)
        if systemctl('is-enabled', boot) != 'enabled':
            raise RuntimeError('boot recovery enablement unverified')
        def exact_exec(unit, prop, argv):
            value = systemctl('show', unit, '-p', prop, '--value')
            records = re.findall(r'\{\s*path=([^;]+);\s*argv\[\]=([^;]+);\s*ignore_errors=([^;]+);', value)
            return any(a.strip() == argv[0] and b.strip() == ' '.join(argv) and c.strip() == 'no' for a, b, c in records)
        guard = '/home/ubuntu/.local/share/agent-updater/dsh-web-start-guard.cjs'
        recovery_unit = 'agent-updater-web-dsh-recovery.service'
        if not all((
            exact_exec('agent-updater.service', 'ExecStopPost', ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'start', '--no-block', recovery_unit]),
            exact_exec('deepseek-harness.service', 'ExecStartPre', ['/usr/bin/node', guard, '--guard']),
            exact_exec(recovery_unit, 'ExecStart', ['/usr/bin/node', guard, '--recover']),
            exact_exec(boot, 'ExecStart', ['/usr/bin/node', guard, '--prepare-boot']),
            boot in systemctl('show', 'deepseek-harness.service', '-p', 'Requires', '--value').split(),
            boot in systemctl('show', 'deepseek-harness.service', '-p', 'After', '--value').split(),
            'agent-updater.service' in systemctl('show', recovery_unit, '-p', 'After', '--value').split(),
            'deepseek-harness.service' in systemctl('show', boot, '-p', 'Before', '--value').split(),
        )):
            raise RuntimeError('systemd hook or ordering verification failed')
        record('units-enabled')
        if regular_bytes(config_path) != original_config:
            raise RuntimeError('live config changed before patch')
        temp = write_temp(LIVE, modified_config, stat.S_IMODE(config_stat.st_mode), config_stat.st_uid, config_stat.st_gid, tag + '-config')
        os.replace(temp, config_path); replaced_config = True; fsync_dir(LIVE)
        record('config-installed')
        if systemctl('show', 'deepseek-harness.service', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'ActiveEnterTimestampMonotonic') != service_before:
            raise RuntimeError('DSH service changed during deployment')
        record('complete')
        print('deployment complete; no service was started or restarted')
    except BaseException:
        rollback_errors = []
        def undo(action):
            try: action()
            except BaseException: rollback_errors.append('manual reconciliation required')
        if replaced_config:
            def undo_config():
                if regular_bytes(config_path) != modified_config: raise RuntimeError('config changed after deployment')
                temp = write_temp(LIVE, original_config, stat.S_IMODE(config_stat.st_mode), config_stat.st_uid, config_stat.st_gid, tag + '-undo-config')
                os.replace(temp, config_path); fsync_dir(LIVE)
            undo(undo_config)
        if enable_attempted and os.path.lexists(enabled_link):
            def undo_enable():
                if not enabled_link.is_symlink() or enabled_link.resolve() != SYSTEM / boot:
                    raise RuntimeError('boot enablement changed')
                systemctl('disable', boot)
            undo(undo_enable)
        for dest, expected in reversed(created):
            def remove_exact(dest=dest, expected=expected):
                if digest(regular_bytes(dest)) != expected: raise RuntimeError('created file changed')
                dest.unlink(); fsync_dir(dest.parent)
            undo(remove_exact)
        for directory in reversed(created_dirs):
            undo(lambda directory=directory: (directory.rmdir(), fsync_dir(directory.parent)))
        if replaced_updater:
            def undo_updater():
                if digest(regular_bytes(LIVE / 'updater.mjs')) != HASHES['updater.mjs']: raise RuntimeError('updater changed after deployment')
                temp = write_temp(LIVE, old_updater, stat.S_IMODE(updater_stat.st_mode), updater_stat.st_uid, updater_stat.st_gid, tag + '-undo-updater')
                os.replace(temp, LIVE / 'updater.mjs'); fsync_dir(LIVE)
            undo(undo_updater)
        undo(lambda: systemctl('daemon-reload'))
        if journal is not None:
            try: record('rollback-incomplete' if rollback_errors else 'rolled-back')
            except BaseException: rollback_errors.append('manual reconciliation required')
        if rollback_errors:
            print('rollback incomplete; retain journal and reconcile manually', file=sys.stderr)
        else:
            print('deployment failed; guarded rollback completed', file=sys.stderr)
        raise
    finally:
        try:
            current = lock_path.lstat()
            if (current.st_dev, current.st_ino) == (lock_stat.st_dev, lock_stat.st_ino):
                lock_path.unlink(); fsync_dir(STATE)
        finally:
            os.close(lock_fd)


if __name__ == '__main__':
    def interrupted(signum, _frame):
        raise RuntimeError('deployment interrupted')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        deploy()
    except BaseException as error:
        print('deployment not completed: ' + str(error), file=sys.stderr)
        sys.exit(1)
