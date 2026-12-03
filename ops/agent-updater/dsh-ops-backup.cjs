const path = require('node:path');

function verifiedDirectory(fs, directory) {
  const expected = path.resolve(directory);
  const stat = fs.lstatSync(expected);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      path.resolve(fs.realpathSync(expected)).toLowerCase() !== expected.toLowerCase()) {
    throw new Error('Directory is a link or resolves outside its expected path: ' + expected);
  }
  return expected;
}

function prepareDshOpsBackup(fs, profile, outputFile, entry, installedVersion) {
  const profileDir = verifiedDirectory(fs, profile);
  const modules = verifiedDirectory(fs, path.join(profileDir, 'node_modules'));
  const source = verifiedDirectory(fs, path.join(modules, 'dsh-ops'));
  if (installedVersion !== entry.before) throw new Error('Installed dsh-ops version changed before backup');
  const root = path.join(profileDir, '.agent-updater-dsh-ops-backups');
  try { fs.mkdirSync(root); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  verifiedDirectory(fs, root);
  const directory = fs.mkdtempSync(path.join(root, 'run-'));
  verifiedDirectory(fs, directory);
  const backup = path.join(directory, 'dsh-ops');
  entry.backupPath = backup;
  const record = JSON.stringify({
    plugin: 'dsh-ops', source, backup, before: entry.before, target: entry.target,
    outputFile: path.resolve(outputFile), preparedAt: new Date().toISOString()
  }, null, 2) + '\n';
  // Both records precede the move, preserving recovery paths after interruption.
  fs.writeFileSync(path.join(directory, 'backup-info.json'), record, { flag: 'wx' });
  fs.writeFileSync(path.join(profileDir, '.agent-updater-dsh-ops-pending.json'), record, { flag: 'wx' });
  entry.backupMarkerOwned = true;
  return { source, backup };
}

module.exports = { prepareDshOpsBackup };
