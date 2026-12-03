// Pure fixture tests. All lifecycle and installer operations are injected fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const bootstrap = require('./dsh-m-bootstrap.cjs');

const goodIntegrity = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const badIntegrity = 'sha512-' + Buffer.alloc(64, 8).toString('base64');
const metadata = () => ({ name: 'dsh-m', version: '0.12.19', dist: {
  tarball: bootstrap.EXPECTED_TARBALL, integrity: goodIntegrity,
} });
const semver = {
  valid: x => /^\d+\.\d+\.\d+$/.test(x) ? x : null,
  validRange: x => /^\d+\.\d+\.\d+$/.test(x) ? x : null,
  prerelease: () => null,
  lt: (a, b) => compare(a, b) < 0,
  gt: (a, b) => compare(a, b) > 0,
};
function compare(a, b) { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; }
function fixture(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bootstrap-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), run = path.join(root, 'runs', 'test');
  fs.mkdirSync(path.join(profile, 'node_modules', 'dsh-m'), { recursive: true }); fs.mkdirSync(run, { recursive: true });
  const manifest = path.join(profile, 'package.json'), installed = path.join(profile, 'node_modules', 'dsh-m', 'package.json'), lock = path.join(profile, 'pnpm-lock.yaml');
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const original = { dependencies: { 'dsh-m': '0.12.16', 'other': '1.0.0' } };
  write(manifest, original); write(installed, { name: 'dsh-m', version: '0.12.16' });
  write(lock, { importers: { '.': { dependencies: {} } }, packages: {} });
  fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages: []\n');
  const counts = { acquire: 0, stop: 0, installer: 0, restore: 0, snapshot: 0 };
  const intermediate = [];
  const fakeSnapshot = () => { counts.snapshot++; return { dir: path.join(root, 'fake-snapshot') }; };
  const fakeRollback = ({ journal }) => { counts.restore++; write(manifest, original); write(installed, { name: 'dsh-m', version: '0.12.16' }); journal({ phase: 'restored' }); };
  const fakeAcquire = async () => { counts.acquire++; return { recoveryVerified: true, original: 'active',
    stop: async () => { counts.stop++; }, restore: async () => {}, verifyRestored: async () => true }; };
  const fakeInstaller = async (_file, args) => {
    counts.installer++;
    assert.deepEqual(args, ['plugin', '--profile', 'web', 'add', '--save-exact', 'dsh-m@0.12.19']);
    intermediate.push(JSON.parse(fs.readFileSync(path.join(run, 'result.json'))));
    write(manifest, { dependencies: { 'dsh-m': '0.12.19', 'other': '1.0.0' } });
    write(installed, { name: 'dsh-m', version: '0.12.19' });
    write(lock, { importers: { '.': { dependencies: { 'dsh-m': { specifier: '0.12.19', version: '0.12.19' } } } },
      packages: { 'dsh-m@0.12.19': { resolution: { integrity: opts.invalidIntegrity ? badIntegrity : goodIntegrity } } } });
    return { code: 0, timedOut: false, output: '' };
  };
  const injected = { fetchMetadata: async () => metadata(), fetchArchive: async () => ({ verified: !opts.badArchive }),
    yaml: { parse: JSON.parse }, updaterOverrides: { semver, yaml: { parse: JSON.parse }, availableBytes: () => 3 * 1024 ** 3,
      inactiveGuard: async () => ({ safe: true }), version: (p, n) => n === 'other' ? '1.0.0' : JSON.parse(fs.readFileSync(installed)).version,
      verifyPeerContract: () => ({ official: 'compatible', runtimeVersion: '0.2.2-rc.1' }),
      acquireLifecycle: fakeAcquire, createSnapshot: fakeSnapshot, restoreSnapshot: fakeRollback, run: fakeInstaller } };
  return { root, profile, output: path.join(run, 'result.json'), counts, intermediate, injected, manifest, installed };
}

test('metadata rejects nonofficial source, version and malformed integrity', () => {
  for (const change of [m => { m.name = 'other'; }, m => { m.version = '0.12.20'; },
    m => { m.dist.tarball = 'https://example.invalid/package.tgz'; }, m => { m.dist.integrity = 'sha512-no'; }]) {
    const m = metadata(); change(m); assert.throws(() => bootstrap.metadataFields(m));
  }
});
test('single target install uses fake lifecycle and verifies lock integrity', async t => {
  const f = fixture(t); const r = await bootstrap.bootstrap({ profile: f.profile, output: f.output, deadline: Date.now() + 900000 }, f.injected);
  assert.equal(r.plugins.find(x => x.name === 'dsh-m').status, 'updated');
  assert.equal(r.plugins.find(x => x.name === 'other').status, 'unverified');
  assert.equal(r.discovery.provider, 'official-npm-bootstrap');
  assert.equal(f.intermediate.length, 1);
  assert.equal(f.intermediate[0].discovery.provider, 'official-npm-bootstrap');
  assert.equal(f.intermediate[0].plugins.find(x => x.name === 'dsh-m').selection.provider, 'official-npm-bootstrap');
  assert.deepEqual(f.intermediate[0].plugins.filter(x => ['planned', 'installing', 'updated'].includes(x.status)).map(x => x.name), ['dsh-m']);
  assert.deepEqual(f.counts, { acquire: 1, stop: 1, installer: 1, restore: 0, snapshot: 1 });
});
test('failed official archive verification never acquires service or installs', async t => {
  const f = fixture(t, { badArchive: true });
  await assert.rejects(bootstrap.bootstrap({ profile: f.profile, output: f.output, deadline: Date.now() + 900000 }, f.injected));
  assert.deepEqual(f.counts, { acquire: 0, stop: 0, installer: 0, restore: 0, snapshot: 0 });
});
test('post-install integrity mismatch rolls back via fake snapshot', async t => {
  const f = fixture(t, { invalidIntegrity: true }); const r = await bootstrap.bootstrap({ profile: f.profile, output: f.output, deadline: Date.now() + 900000 }, f.injected);
  const item = r.plugins.find(x => x.name === 'dsh-m'); assert.equal(item.status, 'failed');
  assert.ok(item.failureChecks.includes('installed_state_mismatch')); assert.equal(item.rolledBack, true);
  assert.equal(JSON.parse(fs.readFileSync(f.installed)).version, '0.12.16'); assert.equal(f.counts.restore, 1);
});
