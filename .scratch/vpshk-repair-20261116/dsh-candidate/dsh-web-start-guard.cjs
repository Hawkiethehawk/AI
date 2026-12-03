'use strict';

// ExecStartPre guard and separate recovery entry point. This file is inert
// until explicitly installed into the corresponding systemd unit drop-ins.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const systemd = require('./dsh-web-systemd-adapter.cjs');
const { gate } = require('./dsh-web-recovery-gate.cjs');

const JOURNAL = '/home/ubuntu/.local/state/agent-updater/web-dsh-pending.json';
const LOCK = '/home/ubuntu/.local/state/agent-updater/web-dsh-recovery.lock';
const PROFILE = '/home/ubuntu/.dsh/profiles/web';
const UNIT = 'deepseek-harness.service';
const WORKER = 'agent-updater.service';
const LOCK_WAIT_SECONDS = 10;
const LOCKED_GATE_TIMEOUT_MS = 250000;
const SERVICE_RESTORE_TIMEOUT_MS = 180000;

function readIdentity(file, expected) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Invalid recovery journal file');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (j.schema !== 1 || j.unit !== expected.unit || j.worker !== expected.worker ||
      j.profile !== expected.profile || !['active', 'inactive'].includes(j.original) ||
      typeof j.phase !== 'string') throw Error('Recovery journal identity is invalid');
  return j;
}

function journalExists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function workerQuiescent(worker, adapter = systemd) {
  const s = adapter.state(worker);
  return s.LoadState === 'loaded' && ['inactive', 'failed'].includes(s.ActiveState) &&
    (!s.Job || s.Job === '0') && adapter.groupEmpty(s.ControlGroup);
}

// May restore a verified snapshot if an installer died. Callers serialize
// the gate with flock; no service start occurs while that lock is held.
async function check({ file, expected, quiescent, purpose = 'start', innerGate = gate }) {
  if (!journalExists(file)) return { allowed: true, reason: 'no pending operation' };
  const j = readIdentity(file, expected);
  const idle = await quiescent();
  if (!idle && !['restoring-service', 'service-restored'].includes(j.phase)) {
    return { allowed: false, reason: 'update worker is active' };
  }
  if (purpose === 'start' && j.original !== 'active') {
    return { allowed: false, reason: 'original service state was inactive' };
  }
  return innerGate({ file, workerQuiescent: async () => idle });
}

// --no-fork replaces flock with the Node worker while preserving its lock.
// On timeout execFileSync therefore kills the process doing the file writes,
// not an intermediate flock process that could leave its child running.
// Do not hold the lock while starting the service.
function lockedGate(action, file, expected, lock, execute = execFileSync) {
  execute('/usr/bin/flock', ['--no-fork', '--wait', String(LOCK_WAIT_SECONDS), lock, process.execPath, __filename,
    action, file, expected.profile, expected.unit, expected.worker],
  { timeout: LOCKED_GATE_TIMEOUT_MS, killSignal: 'SIGKILL', stdio: 'inherit' });
}

async function recover({ file, expected, quiescent, lock, adapter = systemd, invokeGate = lockedGate }) {
  if (!journalExists(file)) return { recovered: false, reason: 'no pending operation' };
  readIdentity(file, expected);
  if (!await quiescent()) throw Error('Update worker has not stopped');
  invokeGate('--recovery-locked', file, expected, lock);
  // systemd.start invokes ExecStartPre and must not contend with our lock.
  return adapter.recover(file, { execute: true, workerQuiescent: quiescent,
    deadline: Date.now() + SERVICE_RESTORE_TIMEOUT_MS });
}

function validateArgs(file, profile, unit, worker) {
  if (file === JOURNAL && profile === PROFILE && unit === UNIT && worker === WORKER)
    return { file, expected: { profile, unit, worker }, lock: LOCK };
  // Integration tests may act only on purpose-named transient mock units and
  // a directory whose real, non-symlink path is an isolated test directory.
  const root = path.dirname(file || '');
  if (!path.isAbsolute(file || '') || !/^codex-dsh-lease-test-[A-Za-z0-9-]+$/.test(path.basename(root)) ||
      !/^codex-dsh-mock-[A-Za-z0-9-]+\.service$/.test(unit || '') ||
      !/^codex-dsh-worker-[A-Za-z0-9-]+\.service$/.test(worker || '') ||
      profile !== path.join(root, 'profile') || fs.realpathSync(root) !== path.resolve(root)) {
    throw Error('Only production identity or isolated mock identities are accepted');
  }
  return { file, expected: { profile, unit, worker }, lock: path.join(root, 'recovery.lock') };
}

async function main(argv) {
  const [action, ...rest] = argv;
  const selected = rest.length ? validateArgs(...rest) : validateArgs(JOURNAL, PROFILE, UNIT, WORKER);
  const quiescent = async () => workerQuiescent(selected.expected.worker);
  if (action === '--guard' || action === '--recover' || action === '--prepare-boot') {
    if (!journalExists(selected.file)) return;
    if (action === '--guard') lockedGate('--guard-locked', selected.file, selected.expected, selected.lock);
    else if (action === '--prepare-boot') lockedGate('--recovery-locked', selected.file, selected.expected, selected.lock);
    else await recover({ ...selected, quiescent });
    return;
  }
  if (action === '--guard-locked' || action === '--recovery-locked') {
    const result = await check({ ...selected, quiescent, purpose: action === '--guard-locked' ? 'start' : 'recovery' });
    if (!result.allowed) throw Error(result.reason);
    return;
  }
  throw Error('Expected --guard or --recover');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(String(error.message || error)); process.exitCode = 1;
});
module.exports = { check, readIdentity, recover, validateArgs, workerQuiescent, journalExists,
  lockedGate, LOCK_WAIT_SECONDS, LOCKED_GATE_TIMEOUT_MS, SERVICE_RESTORE_TIMEOUT_MS };
