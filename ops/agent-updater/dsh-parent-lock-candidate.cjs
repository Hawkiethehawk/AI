'use strict';

// Read-only identity checks for the existing parent updater lock. This is not
// a PID-creation-time or kernel-mutex guarantee: the current lock lacks both.
const fs = require('node:fs');
const path = require('node:path');

function samePath(a, b) {
  const x = path.resolve(a), y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
function verifyParentLock({ outputFile, stateDir, runDirEnv, parentPid, fileSystem = fs, isProcessAlive } = {}) {
  try {
    if (![outputFile, stateDir, runDirEnv].every(x => typeof x === 'string' && path.isAbsolute(x)) ||
        path.basename(outputFile) !== 'dsh-result.json' || !Number.isInteger(parentPid) || parentPid <= 0 ||
        typeof isProcessAlive !== 'function') return false;
    const runDir = path.dirname(path.resolve(outputFile));
    const runsDir = path.dirname(runDir);
    if (!samePath(runDir, runDirEnv) || !samePath(runsDir, path.join(stateDir, 'runs')) ||
        !samePath(fileSystem.realpathSync(runDir), runDir) ||
        !samePath(fileSystem.realpathSync(stateDir), stateDir)) return false;
    const state = fileSystem.lstatSync(stateDir), run = fileSystem.lstatSync(runDir);
    if (!state.isDirectory() || state.isSymbolicLink() || !run.isDirectory() || run.isSymbolicLink()) return false;
    const lockPath = path.join(stateDir, 'run.lock'), lockStat = fileSystem.lstatSync(lockPath);
    if (!lockStat.isFile() || lockStat.isSymbolicLink() || !Number.isSafeInteger(lockStat.size) ||
        lockStat.size < 1 || lockStat.size > 4096) return false;
    const lock = JSON.parse(fileSystem.readFileSync(lockPath, 'utf8'));
    if (lock.pid !== parentPid || lock.runId !== path.basename(runDir)) return false;
    return isProcessAlive(parentPid) === true;
  } catch { return false; }
}
module.exports = { verifyParentLock };
