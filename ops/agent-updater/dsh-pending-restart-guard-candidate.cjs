'use strict';

// Candidate gate only. It does not read, write, replace, clear, or unlink the
// marker and does not operate on Desktop, tasks, services, or packages.
const fs = require('node:fs');
const path = require('node:path');

const blocked = reason => ({ allowed: false, pendingRestart: true, preserveMarker: true, reason });
function evaluatePendingRestart({ markerPath, verifySharedLock, fileSystem = fs } = {}) {
  if (typeof markerPath !== 'string' || !path.isAbsolute(markerPath) ||
      path.basename(markerPath) !== 'pending-restart.json' || typeof verifySharedLock !== 'function' ||
      typeof fileSystem?.lstatSync !== 'function' || typeof fileSystem?.realpathSync !== 'function') {
    return blocked('gate_input_unverified');
  }
  try {
    // The callback must synchronously establish that the parent updater owns
    // the shared run.lock for this run, not merely that a lock file exists.
    if (verifySharedLock() !== true) return blocked('shared_lock_unverified');
  } catch { return blocked('shared_lock_unverified'); }

  const directory = path.dirname(path.resolve(markerPath));
  try {
    const st = fileSystem.lstatSync(directory);
    if (!st.isDirectory() || st.isSymbolicLink()) return blocked('state_directory_unverified');
    const real = path.resolve(fileSystem.realpathSync(directory));
    const canonical = process.platform === 'win32' ? real.toLowerCase() : real;
    const expected = process.platform === 'win32' ? directory.toLowerCase() : directory;
    if (canonical !== expected) return blocked('state_directory_unverified');
  } catch { return blocked('state_directory_unverified'); }

  function probe() {
    try { fileSystem.lstatSync(markerPath); return 'present'; }
    catch (error) { return error?.code === 'ENOENT' ? 'absent' : 'unverified'; }
  }
  // No marker content is needed: a false, malformed, unreadable or symlinked
  // existing marker all require review, with its exact bytes left untouched.
  const first = probe();
  if (first !== 'absent') return blocked(first === 'present' ? 'pending_restart_marker_present' : 'pending_restart_marker_unverified');
  const second = probe();
  if (second !== 'absent') return blocked(second === 'present' ? 'pending_restart_marker_present' : 'pending_restart_marker_unverified');
  return { allowed: true, pendingRestart: false, preserveMarker: true, reason: 'no_pending_restart_marker' };
}

module.exports = { evaluatePendingRestart };
