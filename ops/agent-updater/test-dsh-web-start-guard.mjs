import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { check, recover, workerQuiescent, lockedGate, LOCK_WAIT_SECONDS, LOCKED_GATE_TIMEOUT_MS, SERVICE_RESTORE_TIMEOUT_MS } = require('./dsh-web-start-guard.cjs');
const { createSnapshot } = require('./dsh-web-snapshot.cjs');

function fixture(t, phase = 'install-started', original = 'active') {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'codex-dsh-start-test-'));
  t.after(() => {
    const real = fs.realpathSync(root);
    if (path.dirname(real) !== temp || !path.basename(real).startsWith('codex-dsh-start-test-')) throw Error('Unsafe test cleanup');
    fs.rmSync(real, { recursive: true });
  });
  const profile = path.join(root, 'profile'), runDir = path.join(root, 'run'), file = path.join(root, 'journal.json');
  fs.mkdirSync(profile); fs.mkdirSync(runDir); fs.mkdirSync(path.join(profile, 'node_modules'));
  fs.writeFileSync(path.join(profile, 'node_modules', 'plugin.js'), 'before');
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) fs.writeFileSync(path.join(profile, name), 'before');
  const snap = createSnapshot({ profile, runDir, freeBytes: 1024 ** 3, updateBudgetBytes: 0, reserveBytes: 0 });
  fs.writeFileSync(path.join(profile, 'node_modules', 'plugin.js'), 'after');
  const expected = { profile, unit: 'codex-dsh-mock-test.service', worker: 'codex-dsh-worker-test.service' };
  fs.writeFileSync(file, JSON.stringify({ schema: 1, ...expected, original, phase, snapshotDir: snap.dir }));
  return { root, profile, file, expected };
}

test('normal startup without a journal does not need a worker check', async t => {
  const f = fixture(t); fs.unlinkSync(f.file);
  const r = await check({ ...f, quiescent: async () => { throw Error('unnecessary'); } });
  assert.equal(r.allowed, true);
});
test('active worker blocks startup even between verified installs', async t => {
  const f = fixture(t, 'install-verified');
  const r = await check({ ...f, quiescent: async () => false });
  assert.equal(r.allowed, false);
});
test('worker may restore an originally active service after final verification', async t => {
  const f = fixture(t, 'restoring-service');
  const r = await check({ ...f, quiescent: async () => false });
  assert.equal(r.allowed, true);
});
test('crashed worker rolls back before allowing startup', async t => {
  const f = fixture(t);
  const r = await check({ ...f, quiescent: async () => true });
  assert.equal(r.allowed, true); assert.equal(r.rolledBack, true);
  assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'plugin.js'), 'utf8'), 'before');
  assert.equal(JSON.parse(fs.readFileSync(f.file)).phase, 'rolled-back');
});
test('originally inactive service never starts from pending journal', async t => {
  const f = fixture(t, 'install-verified', 'inactive');
  const r = await check({ ...f, quiescent: async () => true });
  assert.equal(r.allowed, false);
});
test('invalid journal never reaches the service or restore handler', async t => {
  const f = fixture(t); fs.writeFileSync(f.file, JSON.stringify({ schema: 1, unit: 'wrong' }));
  let calls = 0;
  await assert.rejects(check({ ...f, quiescent: async () => true, innerGate: () => { calls++; } }), /identity/);
  assert.equal(calls, 0);
});
test('missing worker unit is not considered quiescent', () => {
  const adapter = { state: () => ({ LoadState: 'not-found', ActiveState: 'inactive', Job: '' }), groupEmpty: () => true };
  assert.equal(workerQuiescent('mock', adapter), false);
});
test('dangling journal link is not treated as an absent journal', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t); fs.unlinkSync(f.file); fs.symlinkSync(path.join(f.root, 'missing'), f.file);
  await assert.rejects(check({ ...f, quiescent: async () => true }), /Invalid/);
});
test('independent recovery fails closed for live worker and handles absent journal', async t => {
  const f = fixture(t); let calls = 0;
  const opts = { ...f, lock: path.join(f.root, 'lock'), invokeGate: () => { calls++; }, adapter: { recover: () => { calls++; } } };
  await assert.rejects(recover({ ...opts, quiescent: async () => false }), /not stopped/);
  assert.equal(calls, 0); fs.unlinkSync(f.file);
  assert.equal((await recover({ ...opts, quiescent: async () => false })).recovered, false);
  assert.equal(calls, 0);
});
test('unit drafts order boot preparation before gateway and enqueue recovery without blocking', () => {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
  const read = name => fs.readFileSync(path.join(here, name), 'utf8');
  assert.match(read('deepseek-harness-web-update-guard.conf'), /Requires=agent-updater-web-dsh-boot-recovery\.service/);
  assert.match(read('deepseek-harness-web-update-guard.conf'), /After=agent-updater-web-dsh-boot-recovery\.service/);
  assert.match(read('agent-updater-web-dsh-boot-recovery.service'), /Before=deepseek-harness\.service/);
  assert.match(read('agent-updater-web-dsh-recovery.conf'), /start --no-block agent-updater-web-dsh-recovery\.service/);
  assert.match(read('agent-updater-web-dsh-recovery.service'), /After=agent-updater\.service/);
  assert.match(read('agent-updater-web-dsh-recovery.service'), /TimeoutStartSec=8min/);
  assert.match(read('agent-updater-web-dsh-boot-recovery.service'), /TimeoutStartSec=5min/);
  assert.match(read('deepseek-harness-web-update-guard.conf'), /TimeoutStartSec=5min/);
  assert.ok(LOCKED_GATE_TIMEOUT_MS - LOCK_WAIT_SECONDS * 1000 >= 240000);
  assert.ok(LOCKED_GATE_TIMEOUT_MS < 300000);
  assert.ok(LOCKED_GATE_TIMEOUT_MS + SERVICE_RESTORE_TIMEOUT_MS < 480000);
});

test('guard passes a no-fork lock and bounded timeout to the child', () => {
  const expected = { profile: '/profile', unit: 'mock', worker: 'worker' };
  lockedGate('--guard-locked', '/journal', expected, '/lock', (program, args, opts) => {
    assert.equal(program, '/usr/bin/flock');
    assert.deepEqual(args.slice(0, 4), ['--no-fork', '--wait', String(LOCK_WAIT_SECONDS), '/lock']);
    assert.equal(opts.timeout, LOCKED_GATE_TIMEOUT_MS);
    assert.equal(opts.killSignal, 'SIGKILL');
  });
});

test('no-fork flock timeout kills a slow writer instead of leaving a child behind', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t), marker = path.join(f.root, 'delayed-write');
  assert.throws(() => execFileSync('/usr/bin/flock', ['--no-fork', '--wait', '1', path.join(f.root, 'lock'),
    process.execPath, '-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], "late"), 1200)', marker],
  { timeout: 250, killSignal: 'SIGKILL', stdio: 'ignore' }), error => error.code === 'ETIMEDOUT');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(marker), false);
  execFileSync('/usr/bin/flock', ['--nonblock', path.join(f.root, 'lock'), 'true']);
});
