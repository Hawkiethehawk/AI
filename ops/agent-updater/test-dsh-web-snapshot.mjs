import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { createSnapshot, restoreSnapshot } = createRequire(import.meta.url)('./dsh-web-snapshot.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dsh-snapshot-test-'));
  t.after(() => { if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('codex-dsh-snapshot-test-')) throw Error('unsafe fixture'); fs.rmSync(root, { recursive: true }); });
  const profile = path.join(root, 'profile'), runDir = path.join(root, 'run'); fs.mkdirSync(profile); fs.mkdirSync(runDir);
  fs.mkdirSync(path.join(profile, 'node_modules')); fs.mkdirSync(path.join(profile, 'node_modules', 'pkg'));
  fs.writeFileSync(path.join(profile, 'node_modules', 'pkg', 'code.js'), 'old code');
  if (process.platform !== 'win32') fs.symlinkSync('pkg', path.join(profile, 'node_modules', 'linked'));
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) fs.writeFileSync(path.join(profile, file), 'old ' + file);
  return { profile, runDir, updateBudgetBytes: 1024, reserveBytes: 1024, freeBytes: 1024 * 1024 * 1024 };
}
test('space budget and same-filesystem destination are required', t => {
  const f = fixture(t); assert.throws(() => createSnapshot({ ...f, freeBytes: 1024 }), /Insufficient space/);
  assert.throws(() => createSnapshot({ ...f, runDir: f.profile }), /Unsafe snapshot/);
  assert.equal(fs.existsSync(path.join(f.runDir, 'web-dsh-snapshot')), false);
});
test('snapshot preserves contents and symlinks without overwriting', t => {
  const f = fixture(t), snapshot = createSnapshot(f);
  assert.equal(fs.readFileSync(path.join(snapshot.dir, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'old code');
  if (process.platform !== 'win32') assert.equal(fs.readlinkSync(path.join(snapshot.dir, 'node_modules', 'linked')), 'pkg');
  assert.throws(() => createSnapshot(f));
});
test('failure is isolated and verified snapshot restores old dependencies and declarations', t => {
  const f = fixture(t), snapshot = createSnapshot(f), journal = [];
  fs.writeFileSync(path.join(f.profile, 'node_modules', 'pkg', 'code.js'), 'failed new code');
  fs.writeFileSync(path.join(f.profile, 'package.json'), 'failed new manifest');
  const result = restoreSnapshot({ profile: f.profile, snapshotDir: snapshot.dir, journal: e => journal.push(e) });
  assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'old code');
  assert.equal(fs.readFileSync(path.join(f.profile, 'package.json'), 'utf8'), 'old package.json');
  assert.equal(fs.readFileSync(path.join(result.failedDir, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'failed new code');
  assert.equal(fs.readFileSync(path.join(result.failedDir, 'package.json'), 'utf8'), 'failed new manifest');
  assert.equal(journal.at(-1).phase, 'restored');
});
test('tampered snapshot is rejected before current state changes', t => {
  const f = fixture(t), snapshot = createSnapshot(f);
  fs.writeFileSync(path.join(snapshot.dir, 'node_modules', 'pkg', 'code.js'), 'tampered');
  assert.throws(() => restoreSnapshot({ profile: f.profile, snapshotDir: snapshot.dir, journal: () => {} }), /verification failed/);
  assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'old code');
});
test('interrupted restore resumes after isolating node_modules or a declaration', t => {
  for (const phase of ['restoring-node-modules', 'restoring-file']) {
    const f = fixture(t), snapshot = createSnapshot(f);
    fs.writeFileSync(path.join(f.profile, 'node_modules', 'pkg', 'code.js'), 'failed new code');
    let interrupted = false;
    assert.throws(() => restoreSnapshot({ profile: f.profile, snapshotDir: snapshot.dir, journal: e => {
      if (!interrupted && e.phase === phase) { interrupted = true; throw Error('simulated crash'); }
    } }), /simulated crash/);
    const result = restoreSnapshot({ profile: f.profile, snapshotDir: snapshot.dir, resume: true, journal: () => {} });
    assert.equal(fs.readFileSync(path.join(f.profile, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'old code');
    assert.equal(fs.readFileSync(path.join(f.profile, 'package.json'), 'utf8'), 'old package.json');
    assert.equal(fs.readFileSync(path.join(result.failedDir, 'node_modules', 'pkg', 'code.js'), 'utf8'), 'failed new code');
  }
});
