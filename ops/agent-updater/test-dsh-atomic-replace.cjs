'use strict';
// Pure in-memory fake filesystem; no process, scheduled task, DSH or disk IO.
const test = require('node:test');
const assert = require('node:assert/strict');
const { replaceFile } = require('./dsh-atomic-replace.cjs');

function fixture(failures = []) {
  const files = new Map([['pending.tmp', 'new evidence'], ['pending.json', 'old evidence']]);
  const calls = { rename: 0, wait: 0, unlink: 0, remove: 0 };
  const fs = {
    renameSync(from, to) {
      calls.rename++;
      const code = failures[calls.rename - 1];
      if (code) { const e = Error(code); e.code = code; throw e; }
      files.set(to, files.get(from)); files.delete(from);
    },
    unlinkSync() { calls.unlink++; throw Error('unlink must not be called'); },
    rmSync() { calls.remove++; throw Error('remove must not be called'); },
  };
  return { files, calls, fileSystem: fs, wait: () => { calls.wait++; } };
}
test('successful replacement changes destination and removes only the temp via rename', () => {
  const f = fixture(); replaceFile('pending.tmp', 'pending.json', f);
  assert.equal(f.files.get('pending.json'), 'new evidence'); assert.equal(f.files.has('pending.tmp'), false);
  assert.deepEqual(f.calls, { rename: 1, wait: 0, unlink: 0, remove: 0 });
});
test('transient lock is retried without deleting target', () => {
  const f = fixture(['EPERM', 'EBUSY']); const originalWait = f.wait;
  f.wait = () => { assert.equal(f.files.get('pending.json'), 'old evidence'); assert.equal(f.files.get('pending.tmp'), 'new evidence'); originalWait(); };
  replaceFile('pending.tmp', 'pending.json', f);
  assert.deepEqual(f.calls, { rename: 3, wait: 2, unlink: 0, remove: 0 });
  assert.equal(f.files.get('pending.json'), 'new evidence');
});
test('persistent access errors preserve prior target and temp on failure', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const f = fixture(Array(6).fill(code));
    assert.throws(() => replaceFile('pending.tmp', 'pending.json', f), error => error.code === code);
    assert.equal(f.files.get('pending.json'), 'old evidence'); assert.equal(f.files.get('pending.tmp'), 'new evidence');
    assert.deepEqual(f.calls, { rename: 6, wait: 5, unlink: 0, remove: 0 });
  }
});
test('interrupted wait and nontransient error keep both files intact', () => {
  const interrupted = fixture(['EBUSY']); interrupted.wait = () => { throw Error('interrupted'); };
  assert.throws(() => replaceFile('pending.tmp', 'pending.json', interrupted), /interrupted/);
  assert.equal(interrupted.files.get('pending.json'), 'old evidence'); assert.equal(interrupted.files.get('pending.tmp'), 'new evidence');
  assert.equal(interrupted.calls.unlink + interrupted.calls.remove, 0);
  const fatal = fixture(['ENOSPC']);
  assert.throws(() => replaceFile('pending.tmp', 'pending.json', fatal), error => error.code === 'ENOSPC');
  assert.equal(fatal.calls.rename, 1); assert.equal(fatal.calls.wait, 0);
  assert.equal(fatal.files.get('pending.json'), 'old evidence'); assert.equal(fatal.files.get('pending.tmp'), 'new evidence');
});
