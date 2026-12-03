'use strict';

// Explicit, opt-in discovery candidate only. Not connected to the updater.
// Invoke in a Node permission sandbox with a separate writable cache. No CLI,
// installation, lifecycle, scheduler, or notification entry point is provided.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const adapter = require('./dsh-market.cjs');

const PACKAGES = Object.freeze({
  'dsh-m': { version: '0.12.19', tree: '6fc12b8f7ebfba7a6a1267d1332def5a43edd05dcd9d28c67e6a268a7733cf63' },
  semver: { version: '7.8.5', tree: 'a03095be59c91032f8ba0b441ad1b699c3adf1f0d4c9d85937720c4b1a7d4844' },
  yaml: { version: '2.9.1', tree: '746f0bde3d52f703c0fa19fb31489fc6cc7ee649f8b6f52f1479e69920e0660d' },
  undici: { version: '8.12.3', tree: '677cf20ebfd8f6b7dc5cae8740f8b397abc42f7cf5dbbc2aca0f17eb0e653dc2' }
});
const DSHM_INTEGRITY = 'sha512-CQavJ1m+qARrd1F3xu2ltc/6T/RN0kIdqJSUMzpbFCAhMmBRmOdr6mqDmwFicYwp0j/oP2XnAnf1ML/EoTtAgg==';

function treeDigest(root, io = fs) {
  const rows = [];
  function visit(dir, prefix = '') {
    for (const name of io.readdirSync(dir)) {
      const file = path.join(dir, name), rel = prefix ? `${prefix}/${name}` : name, st = io.lstatSync(file);
      if (st.isSymbolicLink()) throw Error('Provider contains an unsupported link');
      if (st.isDirectory()) visit(file, rel);
      else if (st.isFile()) {
        if (st.size > 16 * 1024 * 1024 || rows.length >= 10000) throw Error('Provider file limit exceeded');
        rows.push([rel, crypto.createHash('sha256').update(io.readFileSync(file)).digest('hex')]);
      } else throw Error('Provider contains an unsupported filesystem object');
    }
  }
  visit(root);
  rows.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
  const hash = crypto.createHash('sha256');
  for (const [name, digest] of rows) hash.update(name + '\0' + digest + '\n');
  return hash.digest('hex');
}

function verifyProvider(providerRoot, profileDir) {
  if (!path.isAbsolute(providerRoot) || !path.isAbsolute(profileDir)) throw Error('Provider and profile paths must be absolute');
  const root = path.resolve(providerRoot), profile = path.resolve(profileDir);
  const relative = path.relative(profile, root);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw Error('Isolated provider cannot be inside the DSH profile');
  }
  if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root).toLowerCase() !== root.toLowerCase()) {
    throw Error('Provider root is not a verified real directory');
  }
  const nodeModules = path.join(root, 'node_modules');
  if (fs.lstatSync(nodeModules).isSymbolicLink() ||
      JSON.stringify(fs.readdirSync(nodeModules).sort()) !== JSON.stringify(Object.keys(PACKAGES).sort())) {
    throw Error('Provider package set is not the pinned package set');
  }
  for (const [name, expected] of Object.entries(PACKAGES)) {
    const dir = path.join(nodeModules, name);
    if (fs.lstatSync(dir).isSymbolicLink() || treeDigest(dir) !== expected.tree) throw Error(`Provider package integrity mismatch: ${name}`);
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (metadata.name !== name || metadata.version !== expected.version) throw Error(`Provider package identity mismatch: ${name}`);
  }
  return { root, modules: nodeModules };
}

async function discoverWithProvider({ providerRoot, profileDir, deadlineMs = 60000 }) {
  // Do not read profile configuration containing secrets or write into profile.
  // The caller must provide exact package.json allowlists and separate caches.
  if (!process.permission || process.permission.has('fs.read', path.join(profileDir, 'cordis.patch.yml')) ||
      process.permission.has('fs.read', path.join(profileDir, 'cordis.yml')) ||
      process.permission.has('fs.write', path.join(profileDir, 'package.json')) ||
      process.permission.has('fs.write', path.join(profileDir, 'pnpm-lock.yaml')) ||
      process.permission.has('fs.write', path.join(profileDir, 'node_modules', 'dsh-m', 'package.json'))) {
    throw Error('Isolated read-only Node permission policy is required');
  }
  const cache = process.env.DSHM_CACHE_DIR;
  if (!cache || !path.isAbsolute(cache) || fs.lstatSync(cache).isSymbolicLink() ||
      fs.realpathSync(cache).toLowerCase() !== path.resolve(cache).toLowerCase()) {
    throw Error('An isolated real cache directory is required');
  }
  const cacheRelative = path.relative(path.resolve(profileDir), path.resolve(cache));
  if (!cacheRelative || (!cacheRelative.startsWith('..' + path.sep) && cacheRelative !== '..' && !path.isAbsolute(cacheRelative)) ||
      !process.permission.has('fs.write', path.join(cache, 'permission-probe'))) {
    throw Error('Provider cache is not safely isolated');
  }
  const verified = verifyProvider(providerRoot, profileDir);
  const load = name => import(pathToFileURL(path.join(verified.modules, 'dsh-m', 'lib', 'core', name)).href);
  const market = await load('market.js'), installedModule = await load('installed.js'), versions = await load('versions.js');
  const installed = { listInstalledPlugins: dir => installedModule.listInstalledPlugins(dir, { patchRows: false }) };
  const snapshot = await adapter.discover({ profileDir, deadlineMs }, { market, installed, versions, version: '0.12.19' });
  // Detect ordinary concurrent vendor changes before returning any candidates.
  // Installation must still be independently gated by the caller.
  verifyProvider(providerRoot, profileDir);
  const registry = snapshot.registry;
  if (!snapshot.complete || registry?.status !== 'ready' || registry.stale !== false ||
      registry.configuredAddress !== adapter.DSHM_GITHUB_REGISTRY || registry.activeAddress !== adapter.DSHM_GITHUB_REGISTRY) {
    throw Error('Official provider registry or inventory is not fully verified');
  }
  return { ...snapshot, provider: 'dsh-m', version: '0.12.19',
    providerSource: 'official-npm-verified-isolated', providerIntegrity: DSHM_INTEGRITY };
}

module.exports = { treeDigest, verifyProvider, discoverWithProvider, PACKAGES, DSHM_INTEGRITY };
