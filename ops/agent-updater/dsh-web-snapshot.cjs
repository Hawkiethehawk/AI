// Independent, same-filesystem plugin snapshot; no other profiles are read.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
function sha(p) {
  const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024), fd = fs.openSync(p, 'r');
  try { for (;;) { const n = fs.readSync(fd, buffer, 0, buffer.length, null); if (!n) break; hash.update(buffer.subarray(0, n)); } }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function syncPath(p) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(p, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function syncTree(root) {
  for (const name of fs.readdirSync(root)) {
    const p = path.join(root, name), st = fs.lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) syncTree(p);
    else if (st.isFile()) syncPath(p);
  }
  syncPath(root);
}
function tree(root, relative = '', out = []) {
  const dir = path.join(root, relative);
  for (const name of fs.readdirSync(dir).sort()) {
    const rel = path.join(relative, name), p = path.join(root, rel), stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) out.push({ path: rel, type: 'link', target: fs.readlinkSync(p) });
    else if (stat.isDirectory()) { out.push({ path: rel, type: 'dir' }); tree(root, rel, out); }
    else if (stat.isFile()) out.push({ path: rel, type: 'file', size: stat.size, sha256: sha(p) });
    else throw Error('Unsupported filesystem entry: ' + rel);
  }
  return out;
}
function regular(file) { const s = fs.lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) throw Error('Expected regular file: ' + path.basename(file)); }
function validate(profile, runDir) {
  const p = fs.realpathSync(profile), r = fs.realpathSync(runDir);
  if (p !== path.resolve(profile) || r !== path.resolve(runDir) || p === r || r.startsWith(p + path.sep)) throw Error('Unsafe snapshot paths');
  if (fs.statSync(p).dev !== fs.statSync(r).dev) throw Error('Snapshot must be on the same filesystem');
  const nm = path.join(p, 'node_modules'), st = fs.lstatSync(nm);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('node_modules is not a real directory');
  for (const name of FILES) regular(path.join(p, name));
  return { p, r };
}
function createSnapshot({ profile, runDir, updateBudgetBytes, reserveBytes, freeBytes }) {
  const { p, r } = validate(profile, runDir);
  if (![updateBudgetBytes, reserveBytes, freeBytes].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Explicit disk budgets are required');
  const nm = path.join(p, 'node_modules'), inventory = tree(nm);
  const metadata = Object.fromEntries(FILES.map(name => [name, { size: fs.statSync(path.join(p, name)).size, sha256: sha(path.join(p, name)) }]));
  const copyBytes = inventory.filter(e => e.type === 'file').reduce((n, e) => n + e.size, 0) + Object.values(metadata).reduce((n, e) => n + e.size, 0);
  // Ten percent and 64 MiB cover directory entries and copy overhead; caller
  // explicitly chooses update and post-operation free-space budgets.
  const copyBudget = Math.ceil(copyBytes * 1.1) + 64 * 1024 * 1024;
  if (!Number.isSafeInteger(copyBudget) || freeBytes < copyBudget + updateBudgetBytes + reserveBytes) throw Error('Insufficient space for snapshot, update and reserve budgets');
  const dest = path.join(r, 'web-dsh-snapshot');
  fs.mkdirSync(dest, { mode: 0o700 }); // exclusive: never overwrite an earlier snapshot
  fs.cpSync(nm, path.join(dest, 'node_modules'), { recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true });
  for (const name of FILES) fs.copyFileSync(path.join(p, name), path.join(dest, name), fs.constants.COPYFILE_EXCL);
  if (JSON.stringify(tree(path.join(dest, 'node_modules'))) !== JSON.stringify(inventory)) throw Error('Snapshot node_modules verification failed');
  for (const name of FILES) if (sha(path.join(dest, name)) !== metadata[name].sha256) throw Error('Snapshot file verification failed: ' + name);
  const record = { version: 1, profile: p, inventory, metadata, copyBytes, copyBudget, updateBudgetBytes, reserveBytes };
  fs.writeFileSync(path.join(dest, 'snapshot.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  // A completed marker must not precede the durable snapshot after power loss.
  syncTree(dest); syncPath(r);
  return { dir: dest, copyBytes, copyBudget, updateBudgetBytes, reserveBytes };
}
function restoreSnapshot({ profile, snapshotDir, journal, resume = false }) {
  if (typeof journal !== 'function') throw Error('A persistent restore journal is required');
  const p = fs.realpathSync(profile), snapshot = fs.realpathSync(snapshotDir);
  if (p !== path.resolve(profile) || snapshot !== path.resolve(snapshotDir) || path.basename(snapshot) !== 'web-dsh-snapshot' ||
      fs.statSync(p).dev !== fs.statSync(snapshot).dev) throw Error('Unsafe restore paths');
  const record = JSON.parse(fs.readFileSync(path.join(snapshot, 'snapshot.json'), 'utf8'));
  if (record.version !== 1 || record.profile !== p) throw Error('Snapshot profile identity mismatch');
  const nm = path.join(p, 'node_modules'), savedModules = path.join(snapshot, 'node_modules');
  const treeToVerify = fs.existsSync(savedModules) ? savedModules : resume ? nm : savedModules;
  if (JSON.stringify(tree(treeToVerify)) !== JSON.stringify(record.inventory)) throw Error('Snapshot verification failed');
  for (const name of FILES) { regular(path.join(snapshot, name)); if (sha(path.join(snapshot, name)) !== record.metadata[name]?.sha256) throw Error('Snapshot file verification failed'); }
  const failed = path.join(snapshot, 'failed-state');
  if (fs.existsSync(failed)) { if (!resume || !fs.lstatSync(failed).isDirectory() || fs.lstatSync(failed).isSymbolicLink()) throw Error('Unexpected failed-state directory'); }
  else fs.mkdirSync(failed, { mode: 0o700 });
  const failedModules = path.join(failed, 'node_modules');
  if (!fs.existsSync(failedModules)) {
    const st = fs.lstatSync(nm);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Current node_modules cannot be isolated safely');
    journal({ phase: 'isolating-node-modules', failed });
    fs.renameSync(nm, failedModules);
    syncPath(p); syncPath(failed);
  }
  if (fs.existsSync(savedModules)) {
    if (fs.existsSync(nm)) throw Error('Ambiguous node_modules recovery state');
    journal({ phase: 'restoring-node-modules', failed });
    fs.renameSync(savedModules, nm);
    syncPath(snapshot); syncPath(p);
  } else if (!fs.existsSync(nm)) throw Error('Missing restored node_modules');
  for (const name of FILES) {
    const current = path.join(p, name), old = path.join(failed, name);
    if (!fs.existsSync(old)) {
      regular(current); journal({ phase: 'isolating-file', file: name, failed });
      fs.renameSync(current, old);
      syncPath(p); syncPath(failed);
    }
    if (!fs.existsSync(current)) {
      journal({ phase: 'restoring-file', file: name, failed });
      fs.copyFileSync(path.join(snapshot, name), current, fs.constants.COPYFILE_EXCL);
      syncPath(current); syncPath(p);
    } else { regular(current); if (sha(current) !== record.metadata[name].sha256) throw Error('Ambiguous restored file state'); }
  }
  journal({ phase: 'restored', failed });
  return { failedDir: failed };
}
module.exports = { createSnapshot, restoreSnapshot, tree };
