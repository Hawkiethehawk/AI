'use strict';

// Pure candidate only: no scheduler, process, filesystem, service or network
// calls. A future independent watchdog must obtain each observation securely.
const OPERATION = 'manual-dsh-bootstrap';
const PHASES = new Set(['prepared', 'stopping', 'snapshotting', 'snapshot-verified',
  'install-started', 'rollback-started', 'install-verified', 'rollback-verified',
  'service-restored', 'finished']);
const decision = (action, reason) => ({ action, reason });

function classifyWorker(expected, probe) {
  if (!probe || !['present', 'not-found', 'unknown'].includes(probe.status)) return 'unknown';
  if (probe.status !== 'present') return probe.status;
  if (probe.pid !== expected.pid || typeof probe.creationTime !== 'string' ||
      !/^\d{14,20}$/.test(probe.creationTime)) return 'unknown';
  return probe.creationTime === expected.creationTime ? 'same-running' : 'pid-reused';
}

// Call only after atomically acquiring the same run.lock as all writers.
// An unreadable marker is still present and must block scheduled changes.
function scheduledRunGate({ sharedLock, pendingMarker }) {
  if (sharedLock !== 'held-by-current-run') return decision('BLOCK', 'shared-lock-not-owned');
  if (pendingMarker === 'absent') return decision('ALLOW', 'no-bootstrap-recovery-pending');
  return decision('BLOCK', 'bootstrap-recovery-pending-or-unverified');
}

function recoveryDecision(journal, observed) {
  if (journal?.schema !== 1 || journal.operation !== OPERATION ||
      typeof journal.runId !== 'string' || !/^manual-dsh-bootstrap-\d{8}T\d{6}-[a-zA-Z0-9]{8,32}$/.test(journal.runId) ||
      !PHASES.has(journal.phase) || typeof journal.originalRunning !== 'boolean' ||
      !Number.isInteger(journal.worker?.pid) || journal.worker.pid <= 0 ||
      typeof journal.worker.creationTime !== 'string' || !/^\d{14,20}$/.test(journal.worker.creationTime)) {
    return decision('MANUAL', 'journal-identity-unverified');
  }
  if (!observed) return decision('MANUAL', 'worker-identity-unverified');
  const worker = classifyWorker(journal.worker, observed.workerProbe);
  if (worker === 'same-running') return decision('WAIT', 'original-worker-active');
  if (worker === 'unknown') return decision('MANUAL', 'worker-identity-unverified');
  if (observed.installerQuiescent === false) return decision('WAIT', 'installer-still-active');
  if (observed.installerQuiescent !== true) return decision('MANUAL', 'installer-quiescence-unverified');
  if (observed.recoveryLease !== 'held' || !['absent', 'matching-stale'].includes(observed.sharedLock)) {
    return decision('MANUAL', 'recovery-lock-unverified');
  }
  if (!['running', 'stopped'].includes(observed.desktop)) return decision('MANUAL', 'desktop-state-unverified');
  const baselinePhase = ['prepared', 'stopping', 'snapshotting', 'rollback-verified'].includes(journal.phase);
  const rollbackPhase = ['snapshot-verified', 'install-started', 'rollback-started'].includes(journal.phase);
  if (baselinePhase) {
    if (observed.baseline !== 'verified') return decision('MANUAL', 'baseline-unverified');
    if (observed.desktop === 'running') {
      return journal.originalRunning && observed.desktopHealth === 'ready' ? decision('COMPLETE_KEEP_RUNNING', 'baseline-and-service-ready') :
        decision('MANUAL', 'unexpected-desktop-session');
    }
    return journal.originalRunning ? decision('START_ORIGINAL_DESKTOP', 'baseline-verified') :
      decision('COMPLETE_KEEP_STOPPED', 'desktop-was-originally-stopped');
  }
  if (rollbackPhase) {
    if (observed.desktop !== 'stopped') return decision('MANUAL', 'desktop-may-be-in-use');
    return observed.snapshot === 'verified' ? decision('RESTORE_VERIFIED_SNAPSHOT', 'interrupted-install') :
      decision('MANUAL', 'snapshot-unverified');
  }
  if (journal.phase === 'install-verified') {
    if (observed.desktop !== 'stopped') return decision('MANUAL', 'desktop-may-be-in-use');
    if (observed.target === 'verified') return journal.originalRunning ?
      decision('START_ORIGINAL_DESKTOP', 'target-verified') : decision('COMPLETE_KEEP_STOPPED', 'target-verified');
    return observed.snapshot === 'verified' ? decision('RESTORE_VERIFIED_SNAPSHOT', 'target-unverified') :
      decision('MANUAL', 'target-and-snapshot-unverified');
  }
  if (observed.profile !== 'verified' ||
      (journal.originalRunning && (observed.desktop !== 'running' || observed.desktopHealth !== 'ready')) ||
      (!journal.originalRunning && observed.desktop !== 'stopped')) {
    return decision('MANUAL', 'final-state-unverified');
  }
  return journal.originalRunning ? decision('COMPLETE_KEEP_RUNNING', 'final-state-verified') :
    decision('COMPLETE_KEEP_STOPPED', 'final-state-verified');
}

module.exports = { recoveryDecision, classifyWorker, scheduledRunGate };
