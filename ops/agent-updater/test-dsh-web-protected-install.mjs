import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { protectedInstall } = createRequire(import.meta.url)('./dsh-web-protected-install.cjs');
function setup() {
  const calls = [];
  const lease = { recoveryVerified: true, original: 'active', stop: async () => calls.push('stop'),
    restore: async () => calls.push('restore'), verifyRestored: async () => true };
  const args = { profile: '/mock', runDir: '/mock-run', budgets: {}, acquire: async () => lease,
    journal: v => calls.push(v.phase), createSnapshot: () => ({ dir: '/mock-snapshot' }),
    restoreSnapshot: () => calls.push('rollback'), apply: async () => { calls.push('apply'); return { code: 0 }; }, verify: async r => r.code === 0 };
  return { lease, args, calls };
}
test('unverified recovery never stops service', async () => {
  const f = setup(); f.lease.recoveryVerified = false;
  assert.equal((await protectedInstall(f.args)).status, 'deferred'); assert.deepEqual(f.calls, []);
});
test('success snapshots before apply and restores service', async () => {
  const f = setup(), r = await protectedInstall(f.args);
  assert.equal(r.status, 'updated'); assert.equal(r.serviceRestored, true);
  assert.deepEqual(f.calls, ['stopping', 'stop', 'snapshotting', 'install-started', 'apply', 'install-verified', 'restoring-service', 'restore', 'service-restored']);
});
test('failed install rolls back before service restore', async () => {
  const f = setup(); f.args.apply = async () => { throw Error('install failed'); };
  const r = await protectedInstall(f.args);
  assert.equal(r.status, 'failed'); assert.equal(r.rolledBack, true); assert.equal(r.serviceRestored, true);
  assert.ok(f.calls.indexOf('rollback') < f.calls.indexOf('restore'));
});
test('failed snapshot restores service without running install', async () => {
  const f = setup(); f.args.createSnapshot = () => { throw Error('disk full'); };
  const r = await protectedInstall(f.args);
  assert.equal(r.status, 'failed'); assert.equal(r.serviceRestored, true); assert.ok(!f.calls.includes('apply'));
});
test('rollback failure keeps service stopped with failure evidence', async () => {
  const f = setup(); f.args.apply = async () => { throw Error('install failed'); }; f.args.restoreSnapshot = () => { throw Error('rollback failed'); };
  const r = await protectedInstall(f.args);
  assert.equal(r.status, 'failed'); assert.equal(r.serviceRestored, false); assert.match(r.reason, /rollback failed/); assert.ok(!f.calls.includes('restore'));
});
