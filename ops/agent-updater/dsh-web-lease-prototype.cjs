// Isolated mock-only prototype. Not connected to the production updater.
// Test callers inject an adapter; this module never calls systemctl itself.
const fs = require('node:fs');
const path = require('node:path');

function syncDir(dir) {
  if (process.platform === 'win32') return; // Mock tests only; production needs Linux directory fsync.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function durableWrite(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temp, file); syncDir(path.dirname(file));
}
function validate(root, unit, worker) {
  if (!/^codex-dsh-mock-[a-zA-Z0-9-]+\.service$/.test(unit) ||
      !/^codex-dsh-worker-[a-zA-Z0-9-]+\.service$/.test(worker)) throw Error('mock units required');
  const real = fs.realpathSync(root);
  if (real !== path.resolve(root) || !path.basename(real).startsWith('codex-dsh-lease-test-')) throw Error('isolated mock root required');
  return real;
}
function files(root) { return { journal: path.join(root, 'journal.json'), gate: path.join(root, 'gate'), lock: path.join(root, 'lease.lock') }; }
function begin(root, unit, worker, original) {
  root = validate(root, unit, worker);
  if (!['active', 'inactive'].includes(original)) throw Error('original state not verified');
  const f = files(root);
  fs.mkdirSync(f.lock, { mode: 0o700 }); syncDir(root);
  if (fs.existsSync(f.journal) || fs.existsSync(f.gate)) { fs.rmdirSync(f.lock); syncDir(root); throw Error('earlier transaction exists'); }
  const journal = { version: 1, unit, worker, original, phase: 'prepared', updatedAt: new Date().toISOString() };
  durableWrite(f.journal, journal);
  durableWrite(f.gate, { unit, worker });
  return journal;
}
function read(root, unit, worker) {
  root = validate(root, unit, worker);
  const journal = JSON.parse(fs.readFileSync(files(root).journal, 'utf8'));
  if (journal.version !== 1 || journal.unit !== unit || journal.worker !== worker ||
      !['active', 'inactive'].includes(journal.original)) throw Error('journal identity mismatch');
  return journal;
}
function transition(root, unit, worker, from, to) {
  const allowed = { prepared: 'stopped', stopped: 'install-started', 'install-started': 'install-verified' };
  const journal = read(root, unit, worker);
  if (journal.phase !== from || allowed[from] !== to || !fs.existsSync(files(root).gate)) throw Error('invalid phase or missing gate');
  journal.phase = to; journal.updatedAt = new Date().toISOString();
  durableWrite(files(root).journal, journal);
  return journal;
}
function guard(root, unit, worker) {
  validate(root, unit, worker);
  const f = files(root);
  if (fs.existsSync(f.gate)) return false;
  if (!fs.existsSync(f.journal)) return !fs.existsSync(f.lock);
  try { return read(root, unit, worker).phase === 'restoring'; } catch { return false; }
}
async function recover(root, unit, worker, io) {
  const journal = read(root, unit, worker), f = files(root);
  if (!await io.workerQuiescent(worker)) return { recovered: false, reason: 'worker or its cgroup is not quiescent' };
  if (journal.phase === 'install-started') return { recovered: false, reason: 'package state is uncertain; retain journal and gate' };
  if (!['prepared', 'stopped', 'install-verified', 'restoring'].includes(journal.phase)) return { recovered: false, reason: 'unknown journal phase' };
  // Record safe recovery before opening the gate; a later recovery can retry.
  if (journal.phase !== 'restoring') { journal.phase = 'restoring'; durableWrite(f.journal, journal); }
  if (fs.existsSync(f.gate)) { fs.unlinkSync(f.gate); syncDir(root); }
  try {
    await io.restore(unit, journal.original);
    if (!await io.verify(unit, journal.original)) throw Error('restored state or health unverified');
    fs.unlinkSync(f.journal); fs.rmdirSync(f.lock); syncDir(root);
    return { recovered: true };
  } catch (error) {
    if (!fs.existsSync(f.gate)) durableWrite(f.gate, { unit, worker });
    return { recovered: false, reason: String(error.message || error) };
  }
}
module.exports = { begin, transition, recover, guard, files };

// Minimal mock-only entry point for an isolated ExecStartPre integration test.
if (require.main === module) {
  try {
    const [action, root, unit, worker, state] = process.argv.slice(2);
    if (action === 'guard') process.exitCode = guard(root, unit, worker) ? 0 : 1;
    else if (action === 'begin') begin(root, unit, worker, state);
    else throw Error('unsupported mock action');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
