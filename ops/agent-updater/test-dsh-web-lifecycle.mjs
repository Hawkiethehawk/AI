import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { withWebLifecycle, MIN_FREE_BYTES } = createRequire(import.meta.url)('./dsh-web-lifecycle.cjs');
const plan = [{ sourceVerified: true, compatibilityVerified: true, needsUpdate: true }];
function setup(initial = 'active', fault = '') {
  const calls = [];
  const method = name => async (...args) => { calls.push([name, ...args]); if (fault === name) throw Error(name + ' failed'); return true; };
  const lease = { exclusionVerified: true, recoveryVerified: true, originalState: initial,
    stop: method('stop'), verifyInactive: method('verifyInactive'), restore: method('restore'),
    verifyRestored: method('verifyRestored'), release: method('release') };
  const opts = { plan, freeBytes: MIN_FREE_BYTES, priorState: { journalClear: true, restartClear: true },
    acquire: async () => lease, install: async () => { await method('install')(); return { ok: true }; } };
  return { lease, opts, calls };
}
test('unverified plan, disk and absent provider never acquire or stop', async () => {
  const f = setup();
  for (const opts of [{ ...f.opts, plan: [{ ...plan[0], sourceVerified: false }] },
    { ...f.opts, freeBytes: MIN_FREE_BYTES - 1 }, { ...f.opts, acquire: undefined }]) {
    assert.equal((await withWebLifecycle(opts)).status, 'deferred');
  }
  assert.deepEqual(f.calls, []);
});
test('unverified independent recovery never stops service', async () => {
  const f = setup(); f.lease.recoveryVerified = false;
  assert.equal((await withWebLifecycle(f.opts)).status, 'deferred');
  assert.deepEqual(f.calls, []);
});
test('prior interrupted operation or pending restart blocks stopping', async () => {
  const f = setup(); f.opts.priorState.restartClear = false;
  assert.equal((await withWebLifecycle(f.opts)).status, 'deferred');
  assert.deepEqual(f.calls, []);
});
test('active state is stopped then restored and verified before release', async () => {
  const f = setup(); const r = await withWebLifecycle(f.opts);
  assert.equal(r.status, 'complete');
  assert.deepEqual(f.calls.map(x => x[0]), ['stop', 'verifyInactive', 'install', 'restore', 'verifyRestored', 'release']);
  assert.equal(f.calls[3][1], 'active');
});
test('inactive state remains inactive', async () => {
  const f = setup('inactive'); const r = await withWebLifecycle(f.opts);
  assert.equal(r.status, 'complete');
  assert.deepEqual(f.calls.map(x => x[0]), ['verifyInactive', 'install', 'restore', 'verifyRestored', 'release']);
  assert.equal(f.calls[2][1], 'inactive');
});
test('failed stop and failed install both attempt restoration', async () => {
  for (const failure of ['stop', 'install']) {
    const f = setup('active', failure); const r = await withWebLifecycle(f.opts);
    assert.equal(r.status, 'needs-attention'); assert.equal(r.restored, true); assert.equal(r.released, true);
    assert.ok(f.calls.some(c => c[0] === 'restore'));
    if (failure === 'stop') assert.ok(!f.calls.some(c => c[0] === 'install'));
  }
});
test('unverified inactive state or installation result attempts restoration', async () => {
  for (const failure of ['inactive', 'result']) {
    const f = setup();
    if (failure === 'inactive') f.lease.verifyInactive = async () => false;
    else f.opts.install = async () => ({ ok: false });
    const r = await withWebLifecycle(f.opts);
    assert.equal(r.status, 'needs-attention'); assert.equal(r.restored, true);
    assert.ok(f.calls.some(c => c[0] === 'restore'));
    if (failure === 'inactive') assert.ok(!f.calls.some(c => c[0] === 'install'));
  }
});
test('restore or health failure keeps lease for recovery', async () => {
  for (const failure of ['restore', 'verifyRestored']) {
    const f = setup('active', failure); const r = await withWebLifecycle(f.opts);
    assert.equal(r.status, 'needs-attention'); assert.equal(r.released, false);
    assert.ok(!f.calls.some(c => c[0] === 'release'));
  }
});
