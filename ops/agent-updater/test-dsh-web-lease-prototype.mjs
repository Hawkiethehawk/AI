import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const lease = createRequire(import.meta.url)('./dsh-web-lease-prototype.cjs');
function fixture(t, original = 'active') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dsh-lease-test-'));
  t.after(() => { if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('codex-dsh-lease-test-')) throw Error('unsafe fixture'); fs.rmSync(root, { recursive: true }); });
  const unit = 'codex-dsh-mock-123.service', worker = 'codex-dsh-worker-123.service';
  const calls = [];
  const io = { workerQuiescent: async () => true, restore: async (...a) => calls.push(a), verify: async () => true };
  return { root, unit, worker, original, io, calls };
}
test('only mock names and isolated root accepted', t => {
  const f = fixture(t);
  assert.throws(() => lease.begin(f.root, 'deepseek-harness.service', f.worker, 'active'));
  assert.equal(lease.guard(f.root, f.unit, f.worker), true);
});
test('durable transaction blocks starts and concurrent acquire', t => {
  const f = fixture(t); lease.begin(f.root, f.unit, f.worker, 'active');
  assert.equal(lease.guard(f.root, f.unit, f.worker), false);
  assert.throws(() => lease.begin(f.root, f.unit, f.worker, 'active'));
  assert.throws(() => lease.transition(f.root, f.unit, f.worker, 'prepared', 'install-started'));
});
test('uncertain installation preserves journal and gate', async t => {
  const f = fixture(t); lease.begin(f.root, f.unit, f.worker, 'active');
  lease.transition(f.root, f.unit, f.worker, 'prepared', 'stopped');
  lease.transition(f.root, f.unit, f.worker, 'stopped', 'install-started');
  const r = await lease.recover(f.root, f.unit, f.worker, f.io);
  assert.equal(r.recovered, false); assert.equal(lease.guard(f.root, f.unit, f.worker), false); assert.equal(f.calls.length, 0);
});
test('running worker prevents restore', async t => {
  const f = fixture(t); lease.begin(f.root, f.unit, f.worker, 'active'); f.io.workerQuiescent = async () => false;
  assert.equal((await lease.recover(f.root, f.unit, f.worker, f.io)).recovered, false); assert.equal(f.calls.length, 0);
});
test('verified installation restores exact original state and clears gate', async t => {
  for (const original of ['active', 'inactive']) {
    const f = fixture(t, original); lease.begin(f.root, f.unit, f.worker, original);
    lease.transition(f.root, f.unit, f.worker, 'prepared', 'stopped'); lease.transition(f.root, f.unit, f.worker, 'stopped', 'install-started'); lease.transition(f.root, f.unit, f.worker, 'install-started', 'install-verified');
    const r = await lease.recover(f.root, f.unit, f.worker, f.io);
    assert.equal(r.recovered, true); assert.deepEqual(f.calls[0], [f.unit, original]); assert.equal(lease.guard(f.root, f.unit, f.worker), true);
  }
});
test('failed health re-closes gate and recovery can retry', async t => {
  const f = fixture(t); lease.begin(f.root, f.unit, f.worker, 'active'); f.io.verify = async () => false;
  assert.equal((await lease.recover(f.root, f.unit, f.worker, f.io)).recovered, false);
  assert.equal(lease.guard(f.root, f.unit, f.worker), false);
  f.io.verify = async () => true;
  assert.equal((await lease.recover(f.root, f.unit, f.worker, f.io)).recovered, true);
});
