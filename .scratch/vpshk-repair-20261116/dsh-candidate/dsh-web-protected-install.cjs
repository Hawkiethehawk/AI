const snapshot = require('./dsh-web-snapshot.cjs');

// A provider must durably record the original service state and arrange an
// independent recovery unit before returning an acquired lease.
async function protectedInstall({ profile, runDir, budgets, acquire, apply, verify, journal,
  createSnapshot = snapshot.createSnapshot, restoreSnapshot = snapshot.restoreSnapshot }) {
  if (typeof acquire !== 'function' || typeof journal !== 'function') return { status: 'deferred', reason: 'Lifecycle recovery is unavailable' };
  const persist = value => { const result = journal(value); if (result && typeof result.then === 'function') throw Error('Journal must be synchronous and durable'); };
  const lease = await acquire();
  if (!lease || lease.recoveryVerified !== true || !['active', 'inactive'].includes(lease.original) ||
      !['stop', 'restore', 'verifyRestored'].every(k => typeof lease[k] === 'function')) {
    return { status: 'deferred', reason: 'Independent recovery or original service state is unverified' };
  }
  let saved, started = false, rollbackOk = true, result, reason, serviceRestored = false;
  try {
    persist({ phase: 'stopping', original: lease.original });
    await lease.stop();
    persist({ phase: 'snapshotting', original: lease.original });
    saved = createSnapshot({ profile, runDir, ...budgets });
    persist({ phase: 'install-started', original: lease.original, snapshotDir: saved.dir });
    started = true;
    result = await apply();
    if (!await verify(result)) throw Error('Install or final readback failed');
    persist({ phase: 'install-verified', original: lease.original, snapshotDir: saved.dir });
  } catch (error) {
    reason = String(error.message || error);
    if (started) {
      try {
        // Snapshot restoration needs a synchronous durable journal callback.
        restoreSnapshot({ profile, snapshotDir: saved.dir, journal: step => persist({ phase: 'rollback-' + step.phase,
          rollbackStep: step, original: lease.original, snapshotDir: saved.dir }) });
        persist({ phase: 'rolled-back', original: lease.original, snapshotDir: saved.dir });
      } catch (rollbackError) { rollbackOk = false; reason += '; rollback failed: ' + String(rollbackError.message || rollbackError); }
    }
  } finally {
    if (rollbackOk) {
      try {
        persist({ phase: 'restoring-service', original: lease.original, snapshotDir: saved?.dir });
        await lease.restore();
        if (!await lease.verifyRestored()) throw Error('Service state or health is unverified');
        serviceRestored = true;
        persist({ phase: 'service-restored', original: lease.original, snapshotDir: saved?.dir });
      } catch (error) { reason = [reason, String(error.message || error)].filter(Boolean).join('; '); }
    }
  }
  return { status: reason ? 'failed' : 'updated', reason, result, snapshotDir: saved?.dir, installStarted: started,
    rolledBack: !!reason && started && rollbackOk, serviceRestored, serviceHealth: lease.health || undefined };
}
module.exports = { protectedInstall };
