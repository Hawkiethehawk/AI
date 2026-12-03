import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { recoveryDecision, classifyWorker, scheduledRunGate } = require('./dsh-desktop-recovery-decision.cjs');
const worker = { pid: 1234, creationTime: '134023456789012345' };
const journal = (phase, originalRunning = true) => ({ schema: 1, operation: 'manual-dsh-bootstrap',
  runId: 'manual-dsh-bootstrap-20261116T100000-a1b2c3d4', phase, originalRunning, worker });
const observed = () => ({ workerProbe: { status: 'not-found' }, recoveryLease: 'held',
  sharedLock: 'matching-stale', installerQuiescent: true, desktop: 'stopped', baseline: 'verified', snapshot: 'verified',
  target: 'verified', profile: 'verified', desktopHealth: 'ready' });

test('worker PID reuse is distinguished using process creation time', () => {
  assert.equal(classifyWorker(worker, { status: 'present', pid: 1234, creationTime: worker.creationTime }), 'same-running');
  assert.equal(classifyWorker(worker, { status: 'present', pid: 1234, creationTime: '134023456789012346' }), 'pid-reused');
  assert.equal(classifyWorker(worker, { status: 'present', pid: 1234, creationTime: '' }), 'unknown');
  assert.equal(classifyWorker(worker, { status: 'present', pid: 9999, creationTime: worker.creationTime }), 'unknown');
  assert.equal(classifyWorker(worker, { status: 'unknown' }), 'unknown');
});

test('a live or unidentifiable worker is never interrupted', () => {
  const x = observed(); x.workerProbe = { status: 'present', pid: 1234, creationTime: worker.creationTime };
  assert.equal(recoveryDecision(journal('install-started'), x).action, 'WAIT');
  x.workerProbe = { status: 'unknown' };
  assert.equal(recoveryDecision(journal('install-started'), x).action, 'MANUAL');
  x.workerProbe = { status: 'not-found' }; x.installerQuiescent = false;
  assert.equal(recoveryDecision(journal('install-started'), x).action, 'WAIT');
  x.installerQuiescent = undefined;
  assert.equal(recoveryDecision(journal('install-started'), x).action, 'MANUAL');
});

test('invalid journals, lock conflicts and unknown desktop state fail closed', () => {
  const x = observed();
  assert.equal(recoveryDecision({ ...journal('prepared'), runId: '../other' }, x).action, 'MANUAL');
  assert.equal(recoveryDecision({ ...journal('prepared'), worker: { pid: 0, creationTime: worker.creationTime } }, x).action, 'MANUAL');
  for (const mutate of [v => { v.recoveryLease = 'unknown'; }, v => { v.sharedLock = 'other-run'; },
    v => { v.sharedLock = 'unreadable'; }, v => { v.desktop = 'unknown'; }]) {
    const y = observed(); mutate(y); assert.equal(recoveryDecision(journal('install-started'), y).action, 'MANUAL');
  }
});

test('pre-install interruption restores only the originally running Desktop with a verified baseline', () => {
  for (const phase of ['prepared', 'stopping', 'snapshotting', 'rollback-verified']) {
    assert.equal(recoveryDecision(journal(phase), observed()).action, 'START_ORIGINAL_DESKTOP');
    assert.equal(recoveryDecision(journal(phase, false), observed()).action, 'COMPLETE_KEEP_STOPPED');
    const bad = observed(); bad.baseline = 'unknown';
    assert.equal(recoveryDecision(journal(phase), bad).action, 'MANUAL');
  }
});

test('an interrupted install requires a verified snapshot and no active Desktop session', () => {
  for (const phase of ['snapshot-verified', 'install-started', 'rollback-started']) {
    assert.equal(recoveryDecision(journal(phase), observed()).action, 'RESTORE_VERIFIED_SNAPSHOT');
    const bad = observed(); bad.snapshot = 'unknown';
    assert.equal(recoveryDecision(journal(phase), bad).action, 'MANUAL');
    const active = observed(); active.desktop = 'running';
    assert.equal(recoveryDecision(journal(phase), active).action, 'MANUAL');
  }
});

test('verified installation can resume; unverified installation needs a verified snapshot', () => {
  assert.equal(recoveryDecision(journal('install-verified'), observed()).action, 'START_ORIGINAL_DESKTOP');
  assert.equal(recoveryDecision(journal('install-verified', false), observed()).action, 'COMPLETE_KEEP_STOPPED');
  const bad = observed(); bad.target = 'unknown';
  assert.equal(recoveryDecision(journal('install-verified'), bad).action, 'RESTORE_VERIFIED_SNAPSHOT');
  bad.snapshot = 'unknown';
  assert.equal(recoveryDecision(journal('install-verified'), bad).action, 'MANUAL');
});

test('completion requires verified profile and original service state', () => {
  const x = observed(); x.desktop = 'running';
  assert.equal(recoveryDecision(journal('finished'), x).action, 'COMPLETE_KEEP_RUNNING');
  x.desktopHealth = 'unknown';
  assert.equal(recoveryDecision(journal('finished'), x).action, 'MANUAL');
  assert.equal(recoveryDecision(journal('finished', false), observed()).action, 'COMPLETE_KEEP_STOPPED');
});

test('normal scheduled run is blocked while a recovery marker exists or cannot be read', () => {
  assert.equal(scheduledRunGate({ sharedLock: 'held-by-current-run', pendingMarker: 'absent' }).action, 'ALLOW');
  for (const marker of ['present', 'unreadable', undefined]) {
    assert.equal(scheduledRunGate({ sharedLock: 'held-by-current-run', pendingMarker: marker }).action, 'BLOCK');
  }
  assert.equal(scheduledRunGate({ sharedLock: 'absent', pendingMarker: 'absent' }).action, 'BLOCK');
});
