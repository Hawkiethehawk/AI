'use strict';

// In-memory model ONLY. It cannot accept custom adapters and contains no
// scheduler, filesystem, process, service, network, or installation APIs.
const fixtures = new WeakSet();

function createFixture(options = {}) {
  const fixture = { options: { ...options }, trace: [], pending: false,
    snapshotRetained: false, failureEvidenceRetained: false, wasRunning: options.wasRunning !== false };
  fixtures.add(fixture);
  return fixture;
}

async function simulateFixture(fixture) {
  if (!fixtures.has(fixture)) throw Error('Only an in-memory test fixture can be executed');
  const o = fixture.options, trace = fixture.trace;
  const failures = new Set(Array.isArray(o.failAt) ? o.failAt : [o.failAt]);
  const step = name => { trace.push(name); return !failures.has(name); };
  let stopped = false, snapshot = false, installAttempted = false;
  trace.push('manual-record-start');
  if (!step('lock') || !step('preflight')) return { outcome: 'blocked', ...fixture };
  fixture.pending = true; trace.push('pending-created');
  // Merely registering a task is not enough: readback and a live independent
  // watchdog handshake must both be proven before stopping Desktop.
  if (!step('register-watchdog') || !step('verify-watchdog') || !step('watchdog-ready') ||
      !step('create-isolated-job') || !step('assign-worker-to-job') || !step('verify-job-membership')) {
    // A failed registration response can be ambiguous; keep the marker until
    // task identity and cleanup are independently verified.
    trace.push('retain-pending-after-watchdog-failure');
    fixture.failureEvidenceRetained = true; return { outcome: 'blocked', ...fixture };
  }
  if (fixture.wasRunning) {
    if (!step('stop-desktop')) { fixture.failureEvidenceRetained = true; return { outcome: 'manual', ...fixture }; }
    stopped = true;
  }
  if (!step('snapshot') || !step('verify-snapshot')) {
    fixture.failureEvidenceRetained = true;
    if (stopped && step('verify-original-baseline') && step('restore-original-desktop')) {
      trace.push('archive-pending-after-baseline'); fixture.pending = false;
    }
    return { outcome: fixture.pending ? 'manual' : 'failed-restored', ...fixture };
  }
  snapshot = true; fixture.snapshotRetained = true;
  // A newly opened or unreadable Desktop session must never be overwritten.
  if (o.newDesktopSession || o.desktopStateUnknown || !step('confirm-no-new-session')) {
    fixture.failureEvidenceRetained = true; return { outcome: 'manual', ...fixture };
  }
  installAttempted = true;
  if (!step('install-exact-package') || !step('verify-install')) {
    fixture.failureEvidenceRetained = true;
    if (o.installerStillActive || o.desktopStateUnknownAfterFailure || o.newDesktopSessionAfterFailure) {
      trace.push('retain-unresolved-evidence'); return { outcome: 'manual', ...fixture };
    }
    if (!snapshot || !step('restore-snapshot') || !step('verify-restored-baseline')) {
      trace.push('retain-unresolved-evidence'); return { outcome: 'manual', ...fixture };
    }
    if (stopped && !step('restore-original-desktop')) {
      trace.push('retain-unresolved-evidence'); return { outcome: 'manual', ...fixture };
    }
    trace.push('archive-pending-after-rollback'); fixture.pending = false;
    return { outcome: 'failed-restored', ...fixture };
  }
  if (stopped && (o.newDesktopSessionBeforeRestart || o.desktopStateUnknownBeforeRestart)) {
    trace.push('retain-unresolved-evidence'); fixture.failureEvidenceRetained = true;
    return { outcome: 'manual', ...fixture };
  }
  if (stopped && !step('restore-original-desktop')) {
    fixture.failureEvidenceRetained = true; return { outcome: 'manual', ...fixture };
  }
  if (!step('verify-final-state')) {
    fixture.failureEvidenceRetained = true; return { outcome: 'manual', ...fixture };
  }
  trace.push('manual-record-finish', 'archive-pending-after-success'); fixture.pending = false;
  return { outcome: installAttempted ? 'success' : 'blocked', ...fixture };
}

module.exports = { createFixture, simulateFixture };
