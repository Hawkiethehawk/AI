import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const adapter = require('./dsh-web-market.cjs');
const npmRequire = createRequire(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'));
const semver = npmRequire('semver');
const here = path.dirname(fileURLToPath(import.meta.url));
const profile = path.resolve(here, 'fixtures', 'web');
const cache = path.resolve(here, 'fixtures', 'run-cache');
const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40);
const npmItem = (pkg, spec = '1.0.0', latestVersion = '2.0.0') => ({
  pkg, name: pkg, spec, source: 'npm', version: '1.0.0', latestVersion, outdated: latestVersion !== '1.0.0'
});
const githubItem = () => ({ pkg: 'git-plugin', name: 'git-plugin', version: '1.0.0', source: 'github',
  spec: 'github:owner/plugin#' + oldSha, latestSha: newSha, latestTag: 'v2.0.0', outdated: true });
const registry = () => ({ status: 'ready', configuredAddress: adapter.DSHM_GITHUB_REGISTRY,
  activeAddress: adapter.DSHM_GITHUB_REGISTRY, stale: false });

async function fixture({ items, complete = true, registryState = registry(), drop = false, duplicate = false } = {}) {
  const originals = items || [npmItem('remote'), githubItem(),
    { ...npmItem('local'), spec: 'workspace:*' },
    { ...npmItem('unknown'), name: 'token=SECRET', spec: 'https://user:SECRET@example.org/a.tgz?token=SECRET' }];
  let calls = 0;
  const market = { listInstalledWithMeta: async (config, options, deps) => {
    calls++;
    assert.equal(config.registryUrl, adapter.DSHM_GITHUB_REGISTRY);
    assert.equal(config.communityCatalog, false);
    assert.equal(config.cacheTtlMin, 0);
    assert.equal(options.profile, 'web');
    assert.equal(options.namespace, 'cli');
    assert.equal(options.probeMode, 'only');
    assert.equal(options.force, true);
    assert.equal(process.env.DSHM_NPM_REGISTRY, adapter.OFFICIAL_NPM_REGISTRY);
    assert.equal(process.env.DSHM_MIRROR_SYNC, '0');
    assert.equal(process.env.DSHM_COMMUNITY_CATALOG, '0');
    const listed = await deps.listInstalledPlugins(profile);
    const selected = [...listed.items];
    if (drop) selected.pop();
    if (duplicate && selected.length) selected.push(selected[0]);
    return { items: selected, profileDir: profile, registryState, community: { status: 'disabled', enabled: false } };
  } };
  const installed = { listInstalledPlugins: async () => ({ items: originals, others: [], complete, profileDir: profile }) };
  const snapshot = await adapter.discover({ profileDir: profile, deadlineMs: 1000 }, { market, installed, semver, version: 'fixture' });
  return { snapshot, calls };
}

test('safe npm update pins exact version and rejects stale, prerelease, and downgrade evidence', () => {
  assert.deepEqual(adapter.selectTarget('remote', '1.0.0', '1.0.0', npmItem('remote'), semver),
    { kind: 'npm', version: '2.0.0', spec: 'remote@2.0.0', needsUpdate: true });
  for (const item of [
    { ...npmItem('remote'), latestErrorCode: 'timeout' },
    { ...npmItem('remote'), latestVersion: '2.0.0-rc.1' },
    { ...npmItem('remote'), latestVersion: '0.9.0', outdated: false },
    { ...npmItem('remote'), outdated: false },
    { ...npmItem('remote'), version: '1.0.1' },
    { ...npmItem('remote'), latestVersion: undefined },
  ]) assert.throws(() => adapter.selectTarget('remote', '1.0.0', '1.0.0', item, semver));
  assert.throws(() => adapter.selectTarget('../bad', '1.0.0', '1.0.0', npmItem('../bad'), semver));
  assert.deepEqual(adapter.selectTarget('local', 'workspace:*', '1.0.0', {}, semver), { local: true });
});

test('GitHub targets require same repository, pinned commit and stable tag without downgrade', () => {
  const item = githubItem();
  const target = adapter.selectTarget(item.pkg, item.spec, item.version, item, semver);
  assert.equal(target.spec, 'github:owner/plugin#' + newSha);
  assert.equal(target.version, '2.0.0');
  assert.equal(target.needsUpdate, true);
  for (const bad of [
    { ...item, latestSha: 'b'.repeat(7) },
    { ...item, latestTag: undefined },
    { ...item, latestTag: 'v2.0.0-beta.1' },
    { ...item, latestTag: 'v0.9.0' },
    { ...item, latestErrorCode: 'rate-limited' },
    { ...item, outdated: false },
  ]) assert.throws(() => adapter.selectTarget(item.pkg, item.spec, item.version, bad, semver));
  assert.equal(adapter.remoteSource('github:owner/plugin#main', semver), false);
  assert.equal(adapter.remoteSource('git+https://user:secret@github.com/owner/repo', semver), false);
  assert.equal(adapter.remoteSource('https://mirror.invalid/pkg.tgz', semver), false);
});

test('GitHub commit readback requires matching importer and official tarball', () => {
  const item = githubItem(), target = adapter.selectTarget(item.pkg, item.spec, item.version, item, semver);
  const url = 'https://codeload.github.com/owner/plugin/tar.gz/' + newSha;
  const lock = { importers: { '.': { dependencies: { 'git-plugin': { specifier: target.spec, version: url + '(peer@1.0.0)' } } } },
    packages: { ['git-plugin@' + url]: { version: '2.0.0', resolution: { tarball: url } } } };
  assert.equal(adapter.installedCommit(lock, item.pkg, target), newSha);
  const mismatched = { ...target, spec: 'github:owner/plugin#' + oldSha };
  lock.importers['.'].dependencies['git-plugin'].specifier = mismatched.spec;
  assert.equal(adapter.installedCommit(lock, item.pkg, mismatched), null);
  lock.importers['.'].dependencies['git-plugin'].specifier = target.spec;
  lock.packages['git-plugin@' + url].resolution.tarball = 'https://mirror.invalid/file.tgz';
  assert.equal(adapter.installedCommit(lock, item.pkg, target), null);
});

test('npm lock graph requires official tarballs, strong integrity and satisfied peers throughout', () => {
  const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
  const pkg = (name, version) => ({ resolution: { integrity,
    tarball: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz` } });
  const fixture = () => ({ lockfileVersion: '9.0', importers: { '.': { dependencies: {
    root: { specifier: '2.0.0', version: '2.0.0(peer@1.0.0)' } } } },
    packages: { 'root@2.0.0': { ...pkg('root', '2.0.0'), peerDependencies: { peer: '^1.0.0' } },
      'peer@1.0.0': pkg('peer', '1.0.0'), '@org/child@3.0.0': pkg('@org/child', '3.0.0') },
    snapshots: { 'root@2.0.0(peer@1.0.0)': { dependencies: { peer: '1.0.0', '@org/child': '3.0.0' } },
      'peer@1.0.0': {}, '@org/child@3.0.0': {} } });
  assert.deepEqual(adapter.validateNpmLock(fixture(), 'root', '2.0.0', semver), { complete: true, packages: 3 });
  for (const mutate of [
    l => { delete l.packages['peer@1.0.0'].resolution.tarball; },
    l => { l.packages['peer@1.0.0'].resolution.tarball = 'https://mirror.invalid/peer.tgz'; },
    l => { l.packages['peer@1.0.0'].resolution.tarball += '?token=x'; },
    l => { l.packages['peer@1.0.0'].resolution.integrity = 'sha512-short'; },
    l => { delete l.snapshots['peer@1.0.0']; },
    l => { delete l.snapshots['root@2.0.0(peer@1.0.0)'].dependencies.peer; },
    l => { l.packages['root@2.0.0'].peerDependencies.peer = '^2.0.0'; },
    l => { l.snapshots['root@2.0.0(peer@1.0.0)'].dependencies.peer = 'file:../peer'; },
    l => { l.snapshots['root@2.0.0(peer@1.0.0)'].optionalDependencies = { peer: '1.0.0' }; },
    l => { l.lockfileVersion = '6.0'; },
  ]) { const lock = fixture(); mutate(lock); assert.throws(() => adapter.validateNpmLock(lock, 'root', '2.0.0', semver)); }
});

test('Web discovery probes only supported remote sources and keeps other dependencies protected', async () => {
  const old = process.env.DSHM_CACHE_DIR;
  process.env.DSHM_CACHE_DIR = cache;
  try {
    const { snapshot, calls } = await fixture();
    assert.equal(calls, 1);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.items.length, 4);
    assert.equal(snapshot.items.find(x => x.pkg === 'local').source, 'local');
    assert.equal(snapshot.items.find(x => x.pkg === 'unknown').source, 'unknown');
    assert.equal(snapshot.items.find(x => x.pkg === 'unknown').protected, true);
    assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/);
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});

test('missing or profile-internal discovery cache is refused before loading dsh-m', async () => {
  const old = process.env.DSHM_CACHE_DIR;
  try {
    for (const value of ['', 'relative', path.join(profile, 'cache')]) {
      process.env.DSHM_CACHE_DIR = value;
      await assert.rejects(fixture(), /DSHM_CACHE_DIR/);
    }
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});

test('incomplete inventory, duplicate/missing entries, stale or unofficial registry fail closed', async () => {
  const old = process.env.DSHM_CACHE_DIR;
  process.env.DSHM_CACHE_DIR = cache;
  try {
    for (const scenario of [
      { complete: false }, { drop: true }, { duplicate: true },
      { registryState: { ...registry(), stale: true } },
      { registryState: { ...registry(), status: 'failed' } },
      { registryState: { ...registry(), activeAddress: 'https://mirror.invalid/index.json' } },
      { items: [npmItem('../bad')] },
    ]) await assert.rejects(fixture(scenario));
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});
test('registry failures expose only controlled status, staleness and category', async () => {
  const old = process.env.DSHM_CACHE_DIR; process.env.DSHM_CACHE_DIR = cache;
  try {
    for (const [registryState, category] of [
      [{ ...registry(), stale: true }, 'registry_stale'],
      [{ ...registry(), status: 'unavailable' }, 'registry_not_ready'],
      [{ ...registry(), activeAddress: 'https://user:secret@mirror.invalid/index.json' }, 'official_registry_mismatch'],
    ]) {
      await assert.rejects(fixture({ registryState }), error => {
        assert.equal(error.registryDiagnostic.category, category);
        assert.equal(JSON.stringify(error.registryDiagnostic).includes('secret'), false);
        assert.equal(JSON.stringify(error.registryDiagnostic).includes('http'), false);
        return true;
      });
    }
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});
