import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runWebUpdate, verifyReleaseLock } = require('./dsh-web-updater.cjs');
const semver = createRequire(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'))('semver');
const rootUrl = 'https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/';
const oldUrl = rootUrl + 'v1.6.86/dsh-purge-community-1.6.86.tgz';
const newUrl = rootUrl + 'v1.6.93/dsh-purge-community-1.6.93.tgz';
const integrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-int-'));
  t.after(() => { if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('dsh-release-int-')) throw Error('unsafe fixture'); fs.rmSync(root, { recursive: true }); });
  const profile = path.join(root, 'profile'), run = path.join(root, 'run'); fs.mkdirSync(profile); fs.mkdirSync(run);
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-purge-community': oldUrl } }));
  const candidate = { installedVersion: '1.6.86', version: '1.6.93', updateAvailable: true, assetUrl: newUrl,
    source: { repository: 'kingcharleslzy-ai/dsh-purge' } };
  const options = { profile, output: path.join(run, 'result.json'), deadline: Date.now() + 600000, checkOnly: true,
    pending: path.join(root, 'pending.json'), pendingRestart: path.join(root, 'restart.json') };
  let downloads = 0, installs = 0;
  const io = { semver, version: () => '1.6.86', discover: async () => ({ complete: true, profileDir: profile, registry: {}, items: [{ pkg: 'dsh-purge-community', source: 'unknown' }] }),
    discoverGithubRelease: async () => candidate,
    acquireLifecycle: async () => null,
    inactiveGuard: async () => ({ safe: false, reason: 'fixture only' }),
    availableBytes: () => 10 * 1024 ** 3,
    verifyPeerContract: () => ({ official: 'compatible', runtimeVersion: '0.2.2-rc.1', auxiliaryPeers: ['react'] }),
    preflightReleaseAsset: async opts => { downloads++; opts.verifyPeerContract({ name: 'dsh-purge-community', version: '1.6.93' }, profile, semver);
      return { status: 'preflight-passed', version: '1.6.93', assetUrl: newUrl, integrity, evidence: 'github-api-digest' }; },
    run: async () => { installs++; throw Error('must not install'); } };
  return { root, options, io, candidate, downloads: () => downloads, installs: () => installs };
}
test('official release candidate requires asset and host preflight before reporting update', async t => {
  const f = fixture(t), r = await runWebUpdate(f.options, f.io);
  assert.equal(r.plugins[0].status, 'update-available'); assert.equal(r.plugins[0].target, '1.6.93');
  assert.equal(r.plugins[0].selection.evidence, 'github-api-digest'); assert.equal(f.downloads(), 1); assert.equal(f.installs(), 0);
  assert.equal(r.peerWarnings[0].status, 'unverified');
});
test('unverified digest, incompatible host or missing official peer check defers', async t => {
  for (const mode of ['digest', 'peer', 'unchecked']) {
    const f = fixture(t);
    if (mode === 'peer') f.io.verifyPeerContract = () => { throw Error('host incompatible'); };
    if (mode === 'digest') f.io.preflightReleaseAsset = async () => ({ status: 'deferred' });
    if (mode === 'unchecked') f.io.preflightReleaseAsset = async () => ({ status: 'preflight-passed', version: '1.6.93', assetUrl: newUrl, integrity, evidence: 'github-api-digest' });
    const r = await runWebUpdate(f.options, f.io);
    assert.ok(['deferred', 'unverified'].includes(r.plugins[0].status)); assert.equal(f.installs(), 0);
  }
});
test('foreign repository and inconsistent candidate never reach asset preflight', async t => {
  const f = fixture(t); f.candidate.source.repository = 'other/repository';
  const r = await runWebUpdate(f.options, f.io);
  assert.equal(r.plugins[0].status, 'unverified'); assert.equal(f.downloads(), 0);
});
test('release lock readback requires exact URL, SRI, manifest and installed version', () => {
  const name = 'dsh-purge-community', target = { kind: 'github-release', version: '1.6.93', spec: newUrl, integrity };
  const manifest = { dependencies: { [name]: newUrl } };
  const lock = { importers: { '.': { dependencies: { [name]: { specifier: newUrl, version: newUrl } } } },
    packages: { [name + '@' + newUrl]: { resolution: { tarball: newUrl, integrity } } } };
  assert.equal(verifyReleaseLock(manifest, lock, name, target, '1.6.93'), true);
  for (const mutate of [
    x => { x.manifest.dependencies[name] = oldUrl; },
    x => { x.lock.importers['.'].dependencies[name].specifier = oldUrl; },
    x => { x.lock.importers['.'].dependencies[name].version = oldUrl; },
    x => { x.lock.packages[name + '@' + newUrl].resolution.tarball = oldUrl; },
    x => { x.lock.packages[name + '@' + newUrl].resolution.integrity = 'sha512-wrong'; },
    x => { x.actual = '1.6.86'; },
  ]) {
    const x = { manifest: structuredClone(manifest), lock: structuredClone(lock), actual: '1.6.93' }; mutate(x);
    assert.equal(verifyReleaseLock(x.manifest, x.lock, name, target, x.actual), false);
  }
});
test('official CLI URL is installed only within the protected batch and verified against SRI', async t => {
  for (const validIntegrity of [true, false]) {
    const f = fixture(t), { profile } = f.options; f.options.checkOnly = false;
    const name = 'dsh-purge-community', pkg = path.join(profile, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true }); fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.6.86' }));
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'old'); fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'old');
    f.io.version = () => JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version;
    f.io.availableBytes = () => 10 * 1024 ** 3; f.io.inactiveGuard = async () => ({ safe: true });
    f.io.acquireLifecycle = async () => ({ recoveryVerified: true, original: 'active', health: { ready: true, pluginHealth: 'unverified' },
      stop: async () => {}, restore: async () => {}, verifyRestored: async () => true });
    let installedSpec;
    const lock = { importers: { '.': { dependencies: { [name]: { specifier: newUrl, version: newUrl } } } },
      packages: { [name + '@' + newUrl]: { resolution: { tarball: newUrl, integrity: validIntegrity ? integrity : 'sha512-wrong' } } } };
    f.io.run = async (_, args) => {
      installedSpec = args.at(-1); fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.6.93' }));
      fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: newUrl } }));
      return { code: 0, timedOut: false, output: '' };
    };
    f.io.verifyInstalled = (_, n, target) => verifyReleaseLock(JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))), lock, n, target, f.io.version());
    const result = await runWebUpdate(f.options, f.io);
    assert.equal(installedSpec, newUrl);
    assert.equal(result.plugins[0].status, validIntegrity ? 'updated' : 'failed');
    assert.equal(result.plugins[0].current, validIntegrity ? '1.6.93' : '1.6.86');
    if (!validIntegrity) { assert.equal(result.plugins[0].rolledBack, true); assert.equal(fs.existsSync(f.options.pending), true); }
  }
});
function fileSourceFixture(t) {
  const f = fixture(t), fileSource = 'file:///home/ubuntu/.dsh/dsh-purge-community/pkgs/' + 'a'.repeat(64) + '/dsh-purge-community-1.6.86.tgz';
  fs.writeFileSync(path.join(f.options.profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-purge-community': fileSource } }));
  f.io.verifyPurgeFileSource = async () => ({ verified: true, version: '1.6.86', digest: 'a'.repeat(64), installedUrl: oldUrl, evidence: 'github-tag-asset-digest' });
  return { ...f, fileSource };
}
test('verified purge file source is discovered via its current official release', async t => {
  const f = fileSourceFixture(t); let source;
  const discover = f.io.discoverGithubRelease;
  f.io.discoverGithubRelease = async input => { source = input.installedUrl; return discover(input); };
  const r = await runWebUpdate(f.options, f.io);
  assert.equal(source, oldUrl); assert.equal(r.plugins[0].status, 'update-available');
  assert.equal(r.plugins[0].sourceEvidence.provider, 'github-tag-asset-digest');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.options.profile, 'package.json'))).dependencies['dsh-purge-community'], f.fileSource);
});
test('unverified purge file never triggers latest lookup, and unrelated local files stay protected', async t => {
  const f = fileSourceFixture(t); let latestCalls = 0;
  f.io.verifyPurgeFileSource = async () => ({ verified: false, reason: 'official-digest-unverified' });
  f.io.discoverGithubRelease = async () => { latestCalls++; throw Error('must not query'); };
  const r = await runWebUpdate(f.options, f.io);
  assert.equal(r.plugins[0].status, 'unverified'); assert.equal(latestCalls, 0);
  const g = fileSourceFixture(t);
  fs.writeFileSync(path.join(g.options.profile, 'package.json'), JSON.stringify({ dependencies: { 'other-local': g.fileSource } }));
  g.io.discover = async () => ({ complete: true, profileDir: g.options.profile, registry: {}, items: [{ pkg: 'other-local', source: 'local' }] });
  g.io.verifyPurgeFileSource = async () => { throw Error('must not query'); };
  const other = await runWebUpdate(g.options, g.io);
  assert.equal(other.plugins[0].status, 'local-kept');
});
test('verified current release keeps the file declaration unchanged', async t => {
  const f = fileSourceFixture(t);
  f.io.discoverGithubRelease = async () => ({ installedVersion: '1.6.86', version: '1.6.86', updateAvailable: false,
    assetUrl: oldUrl, source: { repository: 'kingcharleslzy-ai/dsh-purge' } });
  f.io.preflightReleaseAsset = async () => { throw Error('must not download'); };
  const r = await runWebUpdate(f.options, f.io);
  assert.equal(r.plugins[0].status, 'unchanged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.options.profile, 'package.json'))).dependencies['dsh-purge-community'], f.fileSource);
});
test('only verified purge file may migrate to the pinned official release inside a protected batch', async t => {
  for (const changeProof of [false, true]) {
    const f = fileSourceFixture(t), { profile } = f.options, name = 'dsh-purge-community'; f.options.checkOnly = false;
    const pkg = path.join(profile, 'node_modules', name); fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.6.86' }));
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'old'); fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'old');
    f.io.version = () => JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version;
    f.io.availableBytes = () => 10 * 1024 ** 3; f.io.inactiveGuard = async () => ({ safe: true });
    f.io.acquireLifecycle = async () => ({ recoveryVerified: true, original: 'active', health: { ready: true, pluginHealth: 'unverified' },
      stop: async () => {}, restore: async () => {}, verifyRestored: async () => true });
    let proofCalls = 0, installs = 0;
    const proof = f.io.verifyPurgeFileSource;
    f.io.verifyPurgeFileSource = async x => { const r = await proof(x); if (++proofCalls === 2 && changeProof) r.digest = 'b'.repeat(64); return r; };
    const lock = { importers: { '.': { dependencies: { [name]: { specifier: newUrl, version: newUrl } } } },
      packages: { [name + '@' + newUrl]: { resolution: { tarball: newUrl, integrity } } } };
    f.io.run = async (_, args) => {
      installs++; assert.equal(args.at(-1), newUrl);
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.6.93' }));
      fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: newUrl } }));
      return { code: 0, timedOut: false, output: '' };
    };
    f.io.verifyInstalled = (_, n, target) => verifyReleaseLock(JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))), lock, n, target, f.io.version());
    const r = await runWebUpdate(f.options, f.io);
    assert.equal(proofCalls, 2); assert.equal(installs, changeProof ? 0 : 1);
    assert.equal(r.plugins[0].status, changeProof ? 'unverified' : 'updated');
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))).dependencies[name], changeProof ? f.fileSource : newUrl);
  }
});
