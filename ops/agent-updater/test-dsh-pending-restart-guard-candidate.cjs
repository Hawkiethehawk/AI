'use strict';
// Pure in-memory mocks: never access real markers, DSH, tasks, or packages.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { evaluatePendingRestart } = require('./dsh-pending-restart-guard-candidate.cjs');
const dir = path.resolve('fixture', 'state', 'dsh');
const marker = path.join(dir, 'pending-restart.json');
function fixture({ probes = ['absent', 'absent'], directory = 'real', lock = true } = {}) {
  let count = 0;
  const calls = { lstat: 0, read: 0, write: 0, unlink: 0 };
  const fileSystem = {
    lstatSync(p) {
      calls.lstat++;
      if (p === dir) {
        if (directory === 'denied') { const e = Error('denied'); e.code = 'EACCES'; throw e; }
        return { isDirectory: () => directory !== 'file', isSymbolicLink: () => directory === 'symlink' };
      }
      assert.equal(p, marker);
      const value = probes[Math.min(count++, probes.length - 1)];
      if (value === 'absent' || value === 'denied') { const e = Error(value); e.code = value === 'absent' ? 'ENOENT' : 'EACCES'; throw e; }
      return { isFile: () => true, isSymbolicLink: () => value === 'symlink' };
    },
    realpathSync: () => directory === 'redirected' ? path.join(dir, 'other') : dir,
    readFileSync: () => { calls.read++; throw Error('marker must not be read'); },
    writeFileSync: () => { calls.write++; throw Error('marker must not be written'); },
    unlinkSync: () => { calls.unlink++; throw Error('marker must not be deleted'); },
  };
  return { args: { markerPath: marker, verifySharedLock: () => lock, fileSystem }, calls };
}
test('allows only a verified shared lock and twice-absent marker', () => {
  const f = fixture(); const r = evaluatePendingRestart(f.args);
  assert.equal(r.allowed, true); assert.equal(r.pendingRestart, false); assert.equal(f.calls.lstat, 3);
  assert.equal(f.calls.read + f.calls.write + f.calls.unlink, 0);
});
test('all existing markers block without reading content or deleting them', () => {
  for (const value of ['present', 'symlink']) {
    const f = fixture({ probes: [value] }); const r = evaluatePendingRestart(f.args);
    assert.equal(r.allowed, false); assert.equal(r.pendingRestart, true); assert.equal(r.preserveMarker, true);
    assert.equal(r.reason, 'pending_restart_marker_present');
    assert.equal(f.calls.read + f.calls.write + f.calls.unlink, 0);
  }
});
test('permission errors and unverified state directory fail closed', () => {
  for (const options of [{ probes: ['denied'] }, { directory: 'denied' }, { directory: 'file' },
    { directory: 'symlink' }, { directory: 'redirected' }]) {
    const f = fixture(options); const r = evaluatePendingRestart(f.args);
    assert.equal(r.allowed, false); assert.equal(r.pendingRestart, true); assert.equal(r.preserveMarker, true);
    assert.equal(f.calls.read + f.calls.write + f.calls.unlink, 0);
  }
});
test('lock failure and unexpected marker appearance block without modifying evidence', () => {
  const unlocked = fixture({ lock: false }); assert.equal(evaluatePendingRestart(unlocked.args).reason, 'shared_lock_unverified');
  assert.equal(unlocked.calls.lstat, 0);
  const racing = fixture({ probes: ['absent', 'present'] }); assert.equal(evaluatePendingRestart(racing.args).allowed, false);
  assert.equal(racing.calls.read + racing.calls.write + racing.calls.unlink, 0);
  const exception = fixture(); exception.args.verifySharedLock = () => { throw Error('unknown'); };
  assert.equal(evaluatePendingRestart(exception.args).reason, 'shared_lock_unverified');
});
