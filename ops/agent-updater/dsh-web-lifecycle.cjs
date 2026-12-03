// Lifecycle orchestration for a future independently supervised exclusive
// lease. There is intentionally no production lease provider yet.
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

async function withWebLifecycle({ plan, freeBytes, priorState, acquire, install }) {
  if (!Array.isArray(plan) || !plan.length || plan.some(p =>
    !p || p.sourceVerified !== true || p.compatibilityVerified !== true || p.needsUpdate !== true)) {
    return { status: 'deferred', reason: 'No fully verified update plan', changed: false };
  }
  if (!Number.isFinite(freeBytes) || freeBytes < MIN_FREE_BYTES) {
    return { status: 'deferred', reason: 'Insufficient verified disk space', changed: false };
  }
  if (priorState?.journalClear !== true || priorState?.restartClear !== true) {
    return { status: 'deferred', reason: 'Prior interrupted operation or pending restart is unresolved or unverified', changed: false };
  }
  if (typeof acquire !== 'function') {
    return { status: 'deferred', reason: 'Exclusive supervised lifecycle provider unavailable', changed: false };
  }
  let lease;
  try { lease = await acquire(); }
  catch { return { status: 'deferred', reason: 'Lifecycle lease acquisition failed', changed: false }; }
  if (!lease || lease.exclusionVerified !== true || lease.recoveryVerified !== true ||
      !['active', 'inactive'].includes(lease.originalState) ||
      typeof lease.stop !== 'function' || typeof lease.verifyInactive !== 'function' ||
      typeof lease.restore !== 'function' || typeof lease.verifyRestored !== 'function' ||
      typeof lease.release !== 'function') {
    // An invalid provider cannot be trusted to undo its effects. Providers
    // must perform no stop or other mutation before returning a valid lease.
    return { status: 'deferred', reason: 'Lifecycle exclusion or independent recovery is unverified', changed: false };
  }
  let changed = false, installResult, error, restored = false, released = false;
  try {
    if (lease.originalState === 'active') { changed = true; await lease.stop(); }
    if (!await lease.verifyInactive()) throw new Error('Exclusive inactive state could not be verified');
    installResult = await install();
    if (installResult?.ok !== true) throw new Error('Installation success was not verified');
  } catch (cause) { error = String(cause?.message || cause); }
  finally {
    try {
      // Restore even when stop throws: it might already have stopped service.
      await lease.restore(lease.originalState);
      restored = await lease.verifyRestored(lease.originalState) === true;
      if (!restored) throw new Error('Restored state or health could not be verified');
      await lease.release(); released = true;
    } catch (cause) { error = [error, String(cause?.message || cause)].filter(Boolean).join('; '); }
  }
  return { status: error ? 'needs-attention' : 'complete', changed, restored, released, installResult, reason: error };
}

module.exports = { withWebLifecycle, MIN_FREE_BYTES };
