// systemd adapter and journal recovery entry point, not wired into production.
// Mutating commands require an explicit `execute: true`; tests use mock units.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function isAllowedUnit(unit) {
  return unit === 'deepseek-harness.service' || /^codex-dsh-mock-[A-Za-z0-9-]+\.service$/.test(unit);
}
function command(file, args, timeout = 15000) {
  return execFileSync(file, args, { timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function isAllowedWorker(unit) { return unit === 'agent-updater.service' || /^codex-dsh-worker-[A-Za-z0-9-]+\.service$/.test(unit); }
function state(unit) {
  if (!isAllowedUnit(unit) && !isAllowedWorker(unit)) throw Error('unit not allowed');
  const result = command('/usr/bin/systemctl', ['show', unit, '-p', 'LoadState', '-p', 'ActiveState',
    '-p', 'SubState', '-p', 'MainPID', '-p', 'ControlGroup', '-p', 'Job']);
  return Object.fromEntries(result.trim().split('\n').map(line => { const n = line.indexOf('='); return [line.slice(0, n), line.slice(n + 1)]; }));
}
function groupEmpty(group) {
  if (!group) return true;
  if (!/^\/system\.slice\/[A-Za-z0-9_.@:-]+\.service$/.test(group)) throw Error('unexpected cgroup path');
  try { return fs.readFileSync('/sys/fs/cgroup' + group + '/cgroup.procs', 'utf8').trim() === ''; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function hasExactExec(text, argv) {
  const expected = argv.join(' ');
  return [...String(text).matchAll(/\{\s*path=([^;]+);\s*argv\[\]=([^;]+);\s*ignore_errors=([^;]+);/g)]
    .some(m => m[1].trim() === argv[0] && m[2].trim() === expected && m[3].trim() === 'no');
}
async function waitFor(unit, expected, deadline, io) {
  while (Date.now() < deadline) {
    const s = io.state(unit);
    const noJob = !s.Job || s.Job === '0';
    if (expected === 'inactive' && noJob && s.ActiveState === 'inactive' && io.groupEmpty(s.ControlGroup)) return s;
    if (expected === 'active' && noJob && s.ActiveState === 'active' && s.SubState === 'running' && Number(s.MainPID) > 0) return s;
    await pause(200);
  }
  throw Error('unit state, job or cgroup did not reach ' + expected);
}
async function change(unit, target, deadline, options = {}) {
  if (!isAllowedUnit(unit) || !['active', 'inactive'].includes(target) || options.execute !== true) throw Error('explicit authorized unit action required');
  const io = { state, groupEmpty, command, ...options.io };
  // A systemctl client timeout does not cancel a PID 1 job. Always query the
  // manager afterwards; do not infer the unit state from the exit code.
  try { io.command('/usr/bin/sudo', ['-n', '/usr/bin/systemctl', target === 'active' ? 'start' : 'stop', unit], 15000); }
  catch { /* await observed state and job, rather than treating timeout as cancellation */ }
  return waitFor(unit, target, deadline, io);
}
async function acquireLifecycle({ deadline }, injected = {}) {
  const io = { state, groupEmpty, command, change, ...injected };
  try {
    // Fail closed unless the independent recovery unit and both entry points
    // are installed. Deployment is a separate step and is not performed here.
    const recovery = io.command('/usr/bin/systemctl', ['show', 'agent-updater-web-dsh-recovery.service', '-p', 'LoadState', '--value']).trim();
    const enabled = io.command('/usr/bin/systemctl', ['is-enabled', 'agent-updater-web-dsh-boot-recovery.service']).trim();
    const prop = (unit, key) => io.command('/usr/bin/systemctl', ['show', unit, '-p', key, '--value']);
    const unit = 'agent-updater-web-dsh-recovery.service', boot = 'agent-updater-web-dsh-boot-recovery.service';
    const guard = '/home/ubuntu/.local/share/agent-updater/dsh-web-start-guard.cjs';
    if (recovery !== 'loaded' || enabled !== 'enabled' ||
        !hasExactExec(prop('agent-updater.service', 'ExecStopPost'), ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'start', '--no-block', unit]) ||
        !hasExactExec(prop('deepseek-harness.service', 'ExecStartPre'), ['/usr/bin/node', guard, '--guard']) ||
        !hasExactExec(prop(unit, 'ExecStart'), ['/usr/bin/node', guard, '--recover']) ||
        !hasExactExec(prop(boot, 'ExecStart'), ['/usr/bin/node', guard, '--prepare-boot']) ||
        !prop('deepseek-harness.service', 'Requires').split(/\s+/).includes(boot) ||
        !prop('deepseek-harness.service', 'After').split(/\s+/).includes(boot) ||
        !prop(unit, 'After').split(/\s+/).includes('agent-updater.service') ||
        !prop(boot, 'Before').split(/\s+/).includes('deepseek-harness.service')) return null;
    const initial = io.state('deepseek-harness.service');
    let original;
    if (initial.ActiveState === 'active' && initial.SubState === 'running' && Number(initial.MainPID) > 0 && !initial.Job) original = 'active';
    else if (initial.ActiveState === 'inactive' && !initial.Job && io.groupEmpty(initial.ControlGroup)) original = 'inactive';
    else return null;
    const lease = { recoveryVerified: true, original, originalPid: Number(initial.MainPID), health: null,
      stop: async () => { if (original === 'active') await io.change('deepseek-harness.service', 'inactive', deadline, { execute: true }); },
      restore: async () => { if (original === 'active') await io.change('deepseek-harness.service', 'active', deadline, { execute: true }); },
      verifyRestored: async () => {
        if (original === 'inactive') { const s = io.state('deepseek-harness.service'); return s.ActiveState === 'inactive' && !s.Job && io.groupEmpty(s.ControlGroup); }
        const check = io.health || require('./dsh-web-health.cjs').checkWebHealth;
        const healthDeadline = Math.min(deadline, Date.now() + 90000);
        while (Date.now() < healthDeadline) {
          const current = io.state('deepseek-harness.service');
          if (current.ActiveState === 'active' && current.SubState === 'running' && Number(current.MainPID) > 0 &&
              Number(current.MainPID) !== lease.originalPid && !current.Job) {
            lease.health = await check({ deadline: healthDeadline });
            if (lease.health?.ready === true) return true;
          }
          await pause(1000);
        }
        return false;
      } };
    return lease;
  } catch { return null; }
}
function writeJournal(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  if (process.platform !== 'win32') { const dir = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } }
}
async function recover(file, options = {}) {
  if (options.execute !== true) throw Error('explicit authorized recovery required');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('journal is not a regular file');
  let journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (journal.schema !== 1 || !isAllowedUnit(journal.unit) || !['active', 'inactive'].includes(journal.original) || !journal.profile) {
    throw Error('journal state is unsafe or unverified; retain recovery evidence');
  }
  if (!options.workerQuiescent || !await options.workerQuiescent()) throw Error('update worker cgroup is not verified stopped');
  const { gate } = require('./dsh-web-recovery-gate.cjs');
  const ready = await gate({ file, workerQuiescent: options.workerQuiescent });
  if (!ready.allowed) throw Error('Recovery gate refused start: ' + ready.reason);
  journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  journal.phase = 'restoring-service'; journal.recoveryStartedAt = new Date().toISOString(); writeJournal(file, journal);
  const observed = await change(journal.unit, journal.original, options.deadline || Date.now() + 90000, options);
  journal.phase = 'service-restored'; journal.recoveredAt = new Date().toISOString();
  journal.observed = { activeState: observed.ActiveState, subState: observed.SubState, mainPid: observed.MainPID };
  // Service state alone does not prove DSH/plugin health. Preserve the journal
  // and require a separate health/readback check before clearing any marker.
  journal.health = 'unverified'; writeJournal(file, journal);
  return journal;
}
module.exports = { state, groupEmpty, waitFor, change, recover, acquireLifecycle, hasExactExec };

// Intended for a separate recovery unit after the update worker has stopped.
// Never install or invoke this entry point against the real unit from tests.
if (require.main === module) {
  (async () => {
    const [action, file] = process.argv.slice(2);
    if (action !== '--recover' || !file || !path.isAbsolute(file)) throw Error('absolute recovery journal required');
    const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isAllowedWorker(journal.worker)) throw Error('invalid recovery worker');
    if (journal.unit === 'deepseek-harness.service') {
      if (path.resolve(file) !== '/home/ubuntu/.local/state/agent-updater/web-dsh-pending.json') throw Error('unexpected production journal path');
    } else if (!path.basename(path.dirname(file)).startsWith('codex-dsh-lease-test-')) throw Error('isolated mock journal required');
    const result = await recover(file, { execute: true, workerQuiescent: async () => {
      const s = state(journal.worker);
      return !['active', 'activating', 'deactivating', 'reloading'].includes(s.ActiveState) &&
        (!s.Job || s.Job === '0') && groupEmpty(s.ControlGroup);
    } });
    console.log(JSON.stringify({ phase: result.phase, health: result.health }));
  })().catch(error => { console.error(String(error.message || error)); process.exitCode = 1; });
}
