import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { change, recover, acquireLifecycle } = createRequire(import.meta.url)('./dsh-web-systemd-adapter.cjs');
const unit = 'codex-dsh-mock-123.service';
function fixture(t, phase = 'stopped') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dsh-lease-test-'));
  t.after(() => { if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('codex-dsh-lease-test-')) throw Error('unsafe fixture'); fs.rmSync(dir, { recursive: true }); });
  const file = path.join(dir, 'journal.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, unit, original: 'active', profile: '/mock', phase }));
  let calls = 0;
  const io = { command: () => { calls++; }, state: () => ({ ActiveState: 'active', SubState: 'running', MainPID: '123', Job: '' }), groupEmpty: () => true };
  return { file, io, calls: () => calls };
}
test('unit changes require explicit authorization', async () => {
  await assert.rejects(change(unit, 'inactive', Date.now() + 10));
  await assert.rejects(change('unrelated.service', 'inactive', Date.now() + 10, { execute: true }));
});
test('a timed-out systemctl client is followed by observed unit and job state', async () => {
  let reads = 0;
  const io = { command: () => { throw Error('timeout'); }, state: () => { reads++; return { ActiveState: 'inactive', Job: '', ControlGroup: '' }; }, groupEmpty: () => true };
  const s = await change(unit, 'inactive', Date.now() + 1000, { execute: true, io });
  assert.equal(s.ActiveState, 'inactive'); assert.equal(reads, 1);
});
test('job and populated cgroup prevent stop completion', async () => {
  const io = { command: () => {}, state: () => ({ ActiveState: 'inactive', Job: '55/stop', ControlGroup: '/system.slice/codex-dsh-mock-123.service' }), groupEmpty: () => false };
  await assert.rejects(change(unit, 'inactive', Date.now() + 25, { execute: true, io }), /did not reach/);
});
test('recovery requires quiescent worker and rejects uncertain package state', async t => {
  const f = fixture(t, 'install-started');
  await assert.rejects(recover(f.file, { execute: true, workerQuiescent: async () => true, io: f.io }), /snapshot/);
  assert.equal(f.calls(), 0);
  const g = fixture(t); await assert.rejects(recover(g.file, { execute: true, workerQuiescent: async () => false, io: g.io }), /worker/);
  assert.equal(g.calls(), 0);
});
test('recovery retains audit and does not claim plugin health', async t => {
  const f = fixture(t, 'install-verified');
  const r = await recover(f.file, { execute: true, workerQuiescent: async () => true, io: f.io });
  assert.equal(r.phase, 'service-restored'); assert.equal(r.health, 'unverified');
  assert.equal(JSON.parse(fs.readFileSync(f.file)).phase, 'service-restored'); assert.equal(f.calls(), 1);
});
test('lifecycle lease requires recovery unit and both systemd hooks', async () => {
  const io = { command: () => 'not-found' };
  assert.equal(await acquireLifecycle({ deadline: Date.now() + 1000 }, io), null);
});
test('verified lease stops and restarts original active unit and checks health', async () => {
  let pid = 42; const actions = [];
  const recovery = 'agent-updater-web-dsh-recovery.service', boot = 'agent-updater-web-dsh-boot-recovery.service';
  const guard = '/home/ubuntu/.local/share/agent-updater/dsh-web-start-guard.cjs';
  const showExec = args => '{ path=' + args[0] + ' ; argv[]=' + args.join(' ') + ' ; ignore_errors=no ; }';
  const io = {
    command: (_, args) => {
      if (args[0] === 'is-enabled') return 'enabled';
      const [, unit, , property] = args;
      if (property === 'LoadState') return 'loaded';
      if (unit === 'agent-updater.service' && property === 'ExecStopPost') return showExec(['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'start', '--no-block', recovery]);
      if (unit === 'deepseek-harness.service' && property === 'ExecStartPre') return showExec(['/usr/bin/node', guard, '--guard']);
      if (unit === recovery && property === 'ExecStart') return showExec(['/usr/bin/node', guard, '--recover']);
      if (unit === boot && property === 'ExecStart') return showExec(['/usr/bin/node', guard, '--prepare-boot']);
      if (unit === 'deepseek-harness.service' && ['Requires', 'After'].includes(property)) return boot;
      if (unit === recovery && property === 'After') return 'agent-updater.service';
      if (unit === boot && property === 'Before') return 'deepseek-harness.service';
      return '';
    },
    state: () => ({ ActiveState: 'active', SubState: 'running', MainPID: String(pid), Job: '' }), groupEmpty: () => true,
    change: async (_, target) => { actions.push(target); if (target === 'active') pid = 43; },
    health: async () => ({ ready: true, pluginHealth: 'unverified' }),
  };
  const lease = await acquireLifecycle({ deadline: Date.now() + 1000 }, io);
  assert.equal(lease.original, 'active'); await lease.stop(); await lease.restore();
  assert.equal(await lease.verifyRestored(), true); assert.deepEqual(actions, ['inactive', 'active']);
  assert.equal(lease.health.pluginHealth, 'unverified');
  const wrong = { ...io, command: (file, args) => args.includes('ExecStartPre')
    ? showExec(['/bin/echo', guard, '--guard']) : io.command(file, args) };
  assert.equal(await acquireLifecycle({ deadline: Date.now() + 1000 }, wrong), null);
});
