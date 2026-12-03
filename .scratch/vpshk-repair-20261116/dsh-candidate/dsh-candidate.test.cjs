'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const peers = require('./dsh-web-peer-baseline.cjs');
const { verifyPeerContract, runWebUpdate, summarizeOutcome, outcomeExitCode } = require('./dsh-web-updater.cjs');
const fixtureRoot = path.join(__dirname, 'fixtures');
const actualAsset = fs.readFileSync(path.join(fixtureRoot, 'index-BgUyXZcc.js'));

function assetIo({ bytes = actualAsset, missing = false, symlink = false, moved = false } = {}) {
  return {
    lstatSync(file) {
      assert.equal(file, peers.ASSET);
      if (missing) throw Object.assign(Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true, isSymbolicLink: () => symlink, size: bytes.length };
    },
    realpathSync: () => moved ? peers.ASSET + '.other' : peers.ASSET,
    readFileSync: () => bytes
  };
}
function metadata(version = '0.31.1', extras = {}) {
  return { name: 'dsh-better-sidebar', version,
    dsh: { client: { platform: 'web' } }, exports: { './client': { default: './lib/client.js' } },
    peerDependencies: { react: '^18.2.0', 'react-dom': '^18.2.0' }, ...extras };
}
const official = {
  getDshRuntimeVersion: () => '0.2.2-rc.1',
  evaluatePluginCompatibility: manifest => manifest.version === '0.32.1' ? { required: '^0.2.2-rc.2' } : undefined
};
function verify(meta, profile, semverApi, context = {}, options = {}) {
  return verifyPeerContract(meta, profile, semverApi,
    { ...context, api: official, webPeerIo: assetIo(), ...options });
}

test('the positive fixture is the exact independently inspected deployed asset', () => {
  assert.equal(crypto.createHash('sha256').update(actualAsset).digest('hex'), peers.SHA256);
  const m = metadata();
  for (const name of ['react', 'react-dom']) {
    const proof = peers.webPeerVersion(m, name, { packageName: m.name, io: assetIo() });
    assert.equal(proof.version, '18.3.1');
    assert.equal(proof.sha256, peers.SHA256);
    assert(semver.satisfies(proof.version, m.peerDependencies[name]));
  }
});

test('missing, changed, moved or symbolic assets never satisfy browser peers', () => {
  for (const settings of [{ missing: true }, { bytes: Buffer.from('changed') }, { moved: true }, { symlink: true }]) {
    assert.equal(peers.webPeerVersion(metadata(), 'react', { packageName: 'dsh-better-sidebar', io: assetIo(settings) }), null);
    const result = verify(metadata(), '.', semver, { name: 'dsh-better-sidebar' }, { webPeerIo: assetIo(settings) });
    assert.deepEqual(result.auxiliaryPeers, ['react', 'react-dom']);
    assert.deepEqual(result.auxiliaryPeerEvidence, []);
  }
});

test('Web evidence is limited to inspected packages and explicit matching Web exports', () => {
  for (const m of [metadata('0.31.1', { name: 'other-plugin' }), metadata('999.0.0'), metadata('0.31.1', { dsh: {} }),
    metadata('0.31.1', { dsh: { client: { platform: 'desktop' } } }),
    metadata('0.31.1', { exports: { './client': './other.js' } })]) {
    assert.equal(peers.webPeerVersion(m, 'react', { packageName: m.name, io: assetIo() }), null);
  }
  assert.equal(peers.webPeerVersion(metadata(), 'react', { packageName: 'dsh-connect-workbuddy', io: assetIo() }), null);
  assert.equal(peers.webPeerVersion(metadata(), 'arbitrary-peer', { packageName: 'dsh-better-sidebar', io: assetIo() }), null);
});

test('the inspected dsh-m releases use the same verified Web React baseline; future releases remain unknown', () => {
  for (const version of ['0.12.19', '0.12.20']) {
    const m = metadata(version, { name: 'dsh-m', exports: { '.': './host.js', './client': './lib/client.js' },
      peerDependencies: { react: '^18.2.0 || ^19.0.0' } });
    const result = verify(m, '.', semver, { name: m.name });
    assert.deepEqual(result.auxiliaryPeers, []);
    assert.equal(result.auxiliaryPeerEvidence[0].version, '18.3.1');
    assert.equal(result.auxiliaryPeerEvidence[0].sha256, peers.SHA256);
  }
  const future = metadata('0.12.21', { name: 'dsh-m', exports: { './client': './lib/client.js' },
    peerDependencies: { react: '^18.2.0 || ^19.0.0' } });
  assert.deepEqual(verify(future, '.', semver, { name: future.name }).auxiliaryPeers, ['react']);
});

test('required peers still enforce ranges, while optional peers stay optional', () => {
  const m = metadata('0.31.1', { peerDependencies: { react: '^19.0.0', optional: '^1.0.0', required: '^2.0.0' },
    peerDependenciesMeta: { optional: { optional: true } } });
  const result = verify(m, '.', semver, { name: m.name }, { nodePackageVersion: () => '1.0.0' });
  assert.deepEqual(result.auxiliaryPeers, ['react', 'required']);
});

test('a Node-only React peer keeps its real Node-context resolution', () => {
  const m = metadata('0.31.1', { name: 'node-plugin', dsh: undefined, exports: undefined });
  const result = verify(m, '.', semver, { name: m.name }, { nodePackageVersion: () => '18.3.1' });
  assert.deepEqual(result.auxiliaryPeers, []);
  assert.deepEqual(result.auxiliaryPeerEvidence, []);
});

test('a declared Web React peer never falls back to a Node package when browser evidence is unknown', () => {
  for (const m of [metadata('0.31.1', { name: 'uninspected-web-plugin' }), metadata()]) {
    const result = verify(m, '.', semver, { name: m.name }, {
      webPeerIo: assetIo({ missing: true }), nodePackageVersion: () => '18.3.1'
    });
    assert.deepEqual(result.auxiliaryPeers, ['react', 'react-dom']);
    assert.deepEqual(result.auxiliaryPeerEvidence, []);
  }
});

test('only explicit official incompatibility has the retainable error code', () => {
  assert.throws(() => verify(metadata('0.32.1'), '.', semver, { name: 'dsh-better-sidebar' }),
    { code: 'DSH_OFFICIAL_INCOMPATIBLE' });
  assert.throws(() => verifyPeerContract(metadata(), '.', semver, { api: {} }),
    error => error.code !== 'DSH_OFFICIAL_INCOMPATIBLE');
});

function makeRun(t, { current = metadata(), candidate = metadata('0.32.1'), verifyContract = verify,
  packageError, afterMetadata } = {}) {
  const root = fs.mkdtempSync(path.join(fixtureRoot, 'case-'));
  t.after(() => {
    assert.equal(path.dirname(root), fixtureRoot);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  const packageDir = path.join(profile, 'node_modules', current.name);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { [current.name]: current.version } }));
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(current));
  let installationCalls = 0;
  return {
    root, profile,
    run: (checkOnly = true, extra = {}) => runWebUpdate({ profile, output: path.join(root, 'dsh-result.json'),
      pending: path.join(root, 'pending.json'), pendingRestart: path.join(root, 'pending-restart.json'),
      deadline: Date.now() + 900000, checkOnly }, {
      semver,
      discover: async () => ({ complete: true, profileDir: profile, registry: { status: 'ready' }, items: [{ pkg: current.name }] }),
      selectTarget: () => ({ kind: 'npm', version: candidate.version, spec: current.name + '@' + candidate.version, needsUpdate: true }),
      packageMetadata: async () => {
        if (afterMetadata) afterMetadata(path.join(packageDir, 'package.json'));
        if (packageError) throw packageError;
        return candidate;
      },
      verifyPeerContract: verifyContract,
      protectedInstall: async () => { installationCalls++; throw Error('must never install a blocked candidate'); },
      ...extra
    }),
    installationCalls: () => installationCalls
  };
}

test('officially blocked candidate retains a freshly verified compatible installed version without installing', async t => {
  const fixture = makeRun(t);
  const result = await fixture.run(false);
  assert.equal(result.outcome, 'success-with-warnings');
  const p = result.plugins[0];
  assert.equal(p.status, 'kept-compatible');
  assert.equal(p.current, '0.31.1');
  assert.deepEqual(p.blockedCandidate, { version: '0.32.1', reason: 'official-runtime-incompatible' });
  assert.equal(p.compatibility.auxiliaryPeerEvidence.length, 2);
  assert.equal(fixture.installationCalls(), 0);
});

test('missing installed peer evidence prevents kept-compatible', async t => {
  const fixture = makeRun(t, { verifyContract: (m,p,s,c) => verify(m,p,s,c, { webPeerIo: assetIo({ missing: true }) }) });
  const result = await fixture.run();
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(result.plugins[0].status, 'unverified');
  assert(result.plugins[0].blockedCandidate);
});

test('an incompatible installed version is not disguised as a successful hold', async t => {
  const fixture = makeRun(t, { verifyContract: (m,p,s,c) => verify(m,p,s,c, {
    api: { getDshRuntimeVersion: official.getDshRuntimeVersion, evaluatePluginCompatibility: () => ({ incompatible: true }) }
  }) });
  assert.equal((await fixture.run()).plugins[0].status, 'unverified');
});

test('source/metadata failures cannot trigger retained-version success', async t => {
  const fixture = makeRun(t, { packageError: Error('metadata unavailable') });
  const p = (await fixture.run()).plugins[0];
  assert.equal(p.status, 'unverified');
  assert.equal(p.blockedCandidate, undefined);
});

test('an installed version changed during discovery cannot be held', async t => {
  const fixture = makeRun(t, { afterMetadata: file => fs.writeFileSync(file, JSON.stringify(metadata('0.30.0'))) });
  assert.equal((await fixture.run()).plugins[0].status, 'unverified');
});

test('held compatibility is checked again at the final readback', async t => {
  let installedChecks = 0;
  const fixture = makeRun(t, { verifyContract: (m,p,s,c) => {
    if (m.version === '0.31.1' && ++installedChecks === 2) throw Error('peer disappeared');
    return verify(m,p,s,c);
  } });
  const p = (await fixture.run()).plugins[0];
  assert.equal(p.status, 'unverified');
  assert.match(p.reason, /Final retained-version/);
});

test('a batch installation failure is never turned into kept-compatible', async t => {
  const fixture = makeRun(t, { candidate: metadata('0.31.2') });
  const result = await fixture.run(false, { availableBytes: () => 10 * 1024 ** 3,
    protectedInstall: async () => ({ status: 'failed', serviceRestored: true, installStarted: false, reason: 'installation unavailable' }) });
  assert.equal(result.outcome, 'needs-attention');
  assert.notEqual(result.plugins[0].status, 'kept-compatible');
  assert.equal(result.plugins[0].blockedCandidate, undefined);
});

function healthyFixture() {
  return { plugins: [{ name: 'plugin', status: 'updated' }], peerWarnings: [], pendingRestart: false,
    serviceHealth: { ready: true, pluginHealth: 'unverified' } };
}

test('strict default keeps unverified manual health blocking, even when transport is ready', () => {
  const fixture = healthyFixture();
  const summary = summarizeOutcome(fixture);
  assert.equal(summary.outcome, 'needs-attention');
  assert.equal(summary.healthWarning.status, 'unverified');
  assert.deepEqual(summary.warnings, []);
  assert.equal(fixture.serviceHealth.pluginHealth, 'unverified');
  assert.equal(outcomeExitCode(summary.outcome), 1);
});

test('explicit warning mode preserves the manual gap and yields success-with-warnings only for ready healthy state', () => {
  const fixture = healthyFixture();
  const summary = summarizeOutcome(fixture, { manualHealthWarning: true });
  assert.equal(summary.outcome, 'success-with-warnings');
  assert.equal(summary.healthWarning, undefined);
  assert.deepEqual(summary.warnings, [{ name: 'dsh-web-plugin-health', status: 'manual-acceptance-pending',
    reason: 'Plugin interactive acceptance remains pending' }]);
  assert.equal(fixture.serviceHealth.pluginHealth, 'unverified');
  assert.equal(outcomeExitCode(summary.outcome), 0);
});

test('warning mode cannot hide readiness failures, unknown peers, plugin failures or pending restarts', () => {
  const mutations = [
    f => { f.serviceHealth.ready = false; },
    f => { f.peerWarnings.push({ name: 'plugin', status: 'unverified', reason: 'required peer unknown' }); },
    f => { f.plugins[0].status = 'failed'; },
    f => { f.plugins[0].status = 'unverified'; },
    f => { f.pendingRestart = true; },
    f => { f.serviceHealth.pluginHealth = 'failed'; }
  ];
  for (const mutate of mutations) {
    const fixture = healthyFixture(); mutate(fixture);
    const summary = summarizeOutcome(fixture, { manualHealthWarning: true });
    assert.equal(summary.outcome, 'needs-attention');
    assert.equal(summary.healthWarning.status, 'unverified');
    assert.equal(summary.warnings.some(w => w.status === 'manual-acceptance-pending'), false);
    assert.equal(outcomeExitCode(summary.outcome), 1);
  }
});

test('a verified retained version is reported as a hold warning, while unresolved peers remain blocking', () => {
  const fixture = { plugins: [{ name: 'sidebar', status: 'kept-compatible', reason: 'safe hold',
    blockedCandidate: { version: '0.32.1' } }], peerWarnings: [], pendingRestart: false };
  assert.equal(summarizeOutcome(fixture).outcome, 'success-with-warnings');
  assert.equal(summarizeOutcome(fixture).warnings[0].candidateVersion, '0.32.1');
  fixture.peerWarnings.push({ name: 'other', status: 'unverified' });
  assert.equal(summarizeOutcome(fixture, { manualHealthWarning: true }).outcome, 'needs-attention');
});
