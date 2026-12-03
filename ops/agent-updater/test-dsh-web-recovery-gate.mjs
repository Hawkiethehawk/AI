import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gate } = require('./dsh-web-recovery-gate.cjs');
const { createSnapshot } = require('./dsh-web-snapshot.cjs');
const { protectedInstall } = require('./dsh-web-protected-install.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dsh-gate-test-'));
  t.after(() => { if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('codex-dsh-gate-test-')) throw Error('unsafe fixture'); fs.rmSync(root, { recursive: true }); });
  const profile = path.join(root, 'profile'), runDir = path.join(root, 'run'), file = path.join(root, 'journal.json');
  fs.mkdirSync(profile); fs.mkdirSync(runDir); fs.mkdirSync(path.join(profile, 'node_modules'));
  fs.writeFileSync(path.join(profile, 'node_modules', 'module.js'), 'old');
  for (const n of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) fs.writeFileSync(path.join(profile, n), 'old');
  const snapshot = createSnapshot({ profile, runDir, freeBytes: 1024 ** 3, reserveBytes: 0, updateBudgetBytes: 0 });
  fs.writeFileSync(path.join(profile, 'node_modules', 'module.js'), 'bad');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, original: 'active', profile, snapshotDir: snapshot.dir, phase: 'install-started' }));
  return { root, file, profile, snapshot };
}
test('blocks active updater and restores snapshot only after updater has stopped', async t => {
  const f = fixture(t);
  const blocked = await gate({ file: f.file, workerQuiescent: async () => false });
  assert.equal(blocked.allowed, false); assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'module.js'), 'utf8'), 'bad');
  const done = await gate({ file: f.file, workerQuiescent: async () => true });
  assert.equal(done.allowed, true); assert.equal(done.rolledBack, true);
  assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'module.js'), 'utf8'), 'old');
  assert.equal(JSON.parse(fs.readFileSync(f.file)).phase, 'rolled-back');
  assert.equal((await gate({ file: f.file, workerQuiescent: async () => false })).allowed, true);
});
test('invalid journal fails closed', async t => {
  const f = fixture(t); fs.writeFileSync(f.file, '{}');
  await assert.rejects(gate({ file: f.file, workerQuiescent: async () => true }), /Invalid/);
});
test('each interrupted batch rollback stage resumes through the startup gate', async t => {
  for (const phase of ['isolating-node-modules', 'restoring-node-modules', 'isolating-file', 'restoring-file', 'restored']) {
    const f = fixture(t); let interrupted = false;
    const lease = { recoveryVerified: true, original: 'active', stop: async () => {}, restore: async () => {}, verifyRestored: async () => true };
    const outcome = await protectedInstall({ profile: f.profile, runDir: f.root, budgets: {}, acquire: async () => lease,
      createSnapshot: () => f.snapshot, apply: async () => { throw Error('simulated install failure'); }, verify: async () => false,
      journal: step => {
        fs.writeFileSync(f.file, JSON.stringify({ schema: 1, profile: f.profile, ...step }));
        if (!interrupted && step.phase === 'rollback-' + phase) { interrupted = true; throw Error('simulated process interruption'); }
      } });
    assert.equal(outcome.serviceRestored, false); assert.equal(interrupted, true);
    const result = await gate({ file: f.file, workerQuiescent: async () => true });
    assert.equal(result.allowed, true);
    assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'module.js'), 'utf8'), 'old');
  }
});
