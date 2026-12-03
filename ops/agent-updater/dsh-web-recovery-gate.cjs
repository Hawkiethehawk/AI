// ExecStartPre recovery gate. It never starts or stops a systemd unit.
const fs = require('node:fs');
const path = require('node:path');
const { restoreSnapshot } = require('./dsh-web-snapshot.cjs');
const systemd = require('./dsh-web-systemd-adapter.cjs');

function durable(file, record) {
  const temp = file + '.' + process.pid + '.gate';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  if (process.platform !== 'win32') { const fd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
}
async function gate({ file, workerQuiescent, restore = restoreSnapshot }) {
  if (!fs.existsSync(file)) return { allowed: true, reason: 'no pending operation' };
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Invalid pending journal');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.schema !== 1 || !['active', 'inactive'].includes(record.original) || !record.profile) throw Error('Invalid pending recovery identity');
  if (['install-verified', 'rolled-back', 'restoring-service', 'service-restored'].includes(record.phase)) {
    return { allowed: true, reason: 'package state ready for start' };
  }
  if (!await workerQuiescent()) return { allowed: false, reason: 'updater is still running' };
  if (['stopping', 'snapshotting'].includes(record.phase)) return { allowed: true, reason: 'installer had not started' };
  if (record.phase === 'install-started' || record.phase.startsWith('rollback-')) {
    if (!record.snapshotDir) throw Error('Interrupted install has no snapshot');
    restore({ profile: record.profile, snapshotDir: record.snapshotDir,
      resume: record.phase.startsWith('rollback-'), journal: step => {
        Object.assign(record, { phase: 'rollback-' + step.phase, rollbackStep: step, updatedAt: new Date().toISOString() }); durable(file, record);
      } });
    record.phase = 'rolled-back'; record.updatedAt = new Date().toISOString(); durable(file, record);
    return { allowed: true, reason: 'snapshot restored', rolledBack: true };
  }
  throw Error('Unknown recovery phase');
}
module.exports = { gate };

if (require.main === module) {
  (async () => {
    const file = process.argv[2];
    if (file !== '/home/ubuntu/.local/state/agent-updater/web-dsh-pending.json' &&
        !(file && path.basename(path.dirname(file)).startsWith('codex-dsh-lease-test-'))) throw Error('Invalid recovery journal path');
    const result = await gate({ file, workerQuiescent: async () => {
      const s = systemd.state('agent-updater.service');
      return !['active', 'activating', 'deactivating', 'reloading'].includes(s.ActiveState) &&
        (!s.Job || s.Job === '0') && systemd.groupEmpty(s.ControlGroup);
    } });
    console.log(result.reason); if (!result.allowed) process.exitCode = 1;
  })().catch(error => { console.error(String(error.message || error)); process.exitCode = 1; });
}
