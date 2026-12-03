'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { verifyParentLock } = require('./dsh-parent-lock-candidate.cjs');
const stateDir = path.resolve('fixture', 'state', 'dsh');
const runId = '2026-11-16T01-00-00-000Z-1234';
const runDirEnv = path.join(stateDir, 'runs', runId);
const outputFile = path.join(runDirEnv, 'dsh-result.json');
function fixture() {
  const lock = { pid: 1234, runId }, calls = { reads: 0, mutations: 0 };
  const fileSystem = {
    realpathSync: p => p,
    lstatSync: p => p === path.join(stateDir, 'run.lock') ?
      { isFile: () => true, isSymbolicLink: () => false, size: 80 } :
      { isDirectory: () => true, isSymbolicLink: () => false },
    readFileSync: () => { calls.reads++; return JSON.stringify(lock); },
    unlinkSync: () => { calls.mutations++; throw Error('not allowed'); },
    writeFileSync: () => { calls.mutations++; throw Error('not allowed'); },
  };
  return { args: { outputFile, stateDir, runDirEnv, parentPid: 1234, fileSystem, isProcessAlive: () => true }, lock, calls };
}
test('matches output run, parent pid, run ID and live parent', () => {
  const f = fixture(); assert.equal(verifyParentLock(f.args), true); assert.equal(f.calls.mutations, 0);
});
test('rejects mismatched lock identity or parent liveness', () => {
  for (const mode of ['pid', 'run', 'dead', 'unknown', 'env']) {
    const f = fixture();
    if (mode === 'pid') f.lock.pid = 9876;
    if (mode === 'run') f.lock.runId = 'other-run';
    if (mode === 'dead') f.args.isProcessAlive = () => false;
    if (mode === 'unknown') f.args.isProcessAlive = () => { throw Error('denied'); };
    if (mode === 'env') f.args.runDirEnv = path.join(stateDir, 'runs', 'other');
    assert.equal(verifyParentLock(f.args), false); assert.equal(f.calls.mutations, 0);
  }
});
test('rejects symlinks, changed realpaths, malformed or unreadable lock', () => {
  for (const mode of ['link', 'realpath', 'malformed', 'denied']) {
    const f = fixture();
    if (mode === 'link') { const prior = f.args.fileSystem.lstatSync; f.args.fileSystem.lstatSync = p => p.endsWith('run.lock') ? { isFile: () => true, isSymbolicLink: () => true, size: 5 } : prior(p); }
    if (mode === 'realpath') f.args.fileSystem.realpathSync = p => path.join(p, 'other');
    if (mode === 'malformed') f.args.fileSystem.readFileSync = () => 'bad';
    if (mode === 'denied') f.args.fileSystem.readFileSync = () => { throw Error('EACCES'); };
    assert.equal(verifyParentLock(f.args), false); assert.equal(f.calls.mutations, 0);
  }
});
