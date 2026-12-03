'use strict';

// Fixture-only Windows prototype: deliberately refuses the real DSH profile.
// It has no CLI, service/process operations, scheduled tasks or network access.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WORKSPACE = path.resolve('C:/Users/cy/Documents/Codex');
const FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
function rootOf(root) {
  const absolute = path.resolve(root);
  const rel = path.relative(WORKSPACE, absolute);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel) ||
      !path.basename(absolute).startsWith('.dsh-bootstrap-fixture-') ||
      fs.lstatSync(absolute).isSymbolicLink() || fs.realpathSync(absolute).toLowerCase() !== absolute.toLowerCase()) {
    throw Error('Only an isolated bootstrap fixture under the Codex workspace is allowed');
  }
  return absolute;
}
function hash(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function saveJournal(root, phase) {
  const journal = path.join(root, 'journal.json'), tmp = path.join(root, 'journal.tmp');
  const fd = fs.openSync(tmp, 'wx');
  try { fs.writeFileSync(fd, JSON.stringify({ phase }) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, journal);
}
function inventory(dir, relative = '', result = []) {
  for (const name of fs.readdirSync(path.join(dir, relative)).sort()) {
    const rel = path.join(relative, name), file = path.join(dir, rel), st = fs.lstatSync(file);
    if (st.isSymbolicLink()) result.push({ path: rel, type: 'junction', target: fs.readlinkSync(file) });
    else if (st.isDirectory()) { result.push({ path: rel, type: 'dir' }); inventory(dir, rel, result); }
    else if (st.isFile()) result.push({ path: rel, type: 'file', size: st.size, sha256: hash(file), mode: st.mode & 0o777 });
    else throw Error('Unsupported fixture filesystem object');
  }
  return result;
}
function copyTree(source, destination) {
  fs.mkdirSync(destination);
  for (const name of fs.readdirSync(source)) {
    const src = path.join(source, name), dst = path.join(destination, name), st = fs.lstatSync(src);
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst, 'junction');
    else if (st.isDirectory()) copyTree(src, dst);
    else if (st.isFile()) { fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); fs.chmodSync(dst, st.mode & 0o777); }
    else throw Error('Unsupported fixture filesystem object');
  }
}
function snapshotFixture(root) {
  root = rootOf(root);
  const profile = path.join(root, 'profile'), modules = path.join(profile, 'node_modules');
  const snap = path.join(root, 'snapshot');
  if (fs.lstatSync(profile).isSymbolicLink() || fs.lstatSync(modules).isSymbolicLink()) throw Error('Unsafe fixture profile');
  fs.mkdirSync(snap);
  const before = inventory(modules);
  copyTree(modules, path.join(snap, 'node_modules'));
  if (JSON.stringify(before) !== JSON.stringify(inventory(path.join(snap, 'node_modules')))) throw Error('Fixture snapshot mismatch');
  const metadata = {};
  for (const name of FILES) {
    const src = path.join(profile, name), st = fs.lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) throw Error('Invalid fixture metadata');
    fs.copyFileSync(src, path.join(snap, name), fs.constants.COPYFILE_EXCL);
    metadata[name] = hash(src);
    if (hash(path.join(snap, name)) !== metadata[name]) throw Error('Fixture metadata mismatch');
  }
  fs.writeFileSync(path.join(snap, 'snapshot.json'), JSON.stringify({ inventory: before, metadata }), { flag: 'wx' });
  saveJournal(root, 'snapshot-verified');
}
function restoreFixture(root, { interruptAfter } = {}) {
  root = rootOf(root);
  const profile = path.join(root, 'profile'), snap = path.join(root, 'snapshot'), failed = path.join(root, 'failed-state');
  const live = path.join(profile, 'node_modules'), saved = path.join(snap, 'node_modules'), isolated = path.join(failed, 'node_modules');
  const record = JSON.parse(fs.readFileSync(path.join(snap, 'snapshot.json'), 'utf8'));
  fs.mkdirSync(failed, { recursive: true });
  if (!fs.existsSync(isolated)) {
    if (!fs.existsSync(live) || !fs.existsSync(saved)) throw Error('Ambiguous fixture modules state');
    saveJournal(root, 'isolating-modules'); fs.renameSync(live, isolated); saveJournal(root, 'modules-isolated');
    if (interruptAfter === 'modules-isolated') throw Error('Simulated interruption');
  }
  if (fs.existsSync(saved)) {
    if (fs.existsSync(live)) throw Error('Ambiguous fixture modules destination');
    fs.renameSync(saved, live); saveJournal(root, 'modules-restored');
    if (interruptAfter === 'modules-restored') throw Error('Simulated interruption');
  }
  if (!fs.existsSync(live) || JSON.stringify(inventory(live)) !== JSON.stringify(record.inventory)) throw Error('Restored fixture inventory mismatch');
  for (const name of FILES) {
    const current = path.join(profile, name), old = path.join(failed, name), savedFile = path.join(snap, name);
    if (!fs.existsSync(old)) {
      if (!fs.existsSync(current)) throw Error('Ambiguous fixture metadata state');
      fs.renameSync(current, old); saveJournal(root, `metadata-isolated:${name}`);
      if (interruptAfter === `metadata-isolated:${name}`) throw Error('Simulated interruption');
    }
    if (!fs.existsSync(current)) fs.copyFileSync(savedFile, current, fs.constants.COPYFILE_EXCL);
    if (hash(current) !== record.metadata[name]) throw Error('Restored fixture metadata mismatch');
  }
  saveJournal(root, 'restored');
  return { restored: true };
}

module.exports = { snapshotFixture, restoreFixture };
