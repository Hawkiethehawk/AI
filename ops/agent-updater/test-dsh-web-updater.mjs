import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runWebUpdate, durableJson } = require('./dsh-web-updater.cjs');
const { createSnapshot } = require('./dsh-web-snapshot.cjs');
const dshDeps = createRequire(process.platform === 'win32'
  ? 'C:/Users/cy/.dsh/profiles/desktop/node_modules/dsh-m/package.json'
  : '/home/ubuntu/.dsh/profiles/web/node_modules/dsh-m/package.json');

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-web-test-'));
  t.after(() => {
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('dsh-web-test-')) throw Error('unsafe fixture');
    fs.rmSync(root, { recursive: true });
  });
  const profile = path.join(root, 'profile'), runDir = path.join(root, 'run');
  fs.mkdirSync(profile); fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'test-plugin': '1.0.0' } }));
  let commands = 0;
  const state = {
    profile, output: path.join(runDir, 'result.json'), deadline: Date.now() + 600000,
    pending: path.join(root, 'pending.json'), pendingRestart: path.join(root, 'restart.json'), ...options,
  };
  const io = {
    semver: { valid: v => /^\d+\.\d+\.\d+$/.test(v), prerelease: () => null, lt: () => false },
    version: () => '1.0.0',
    discover: async () => ({ complete: true, profileDir: profile, registry: {}, items: [{ pkg: 'test-plugin' }] }),
    selectTarget: () => ({ kind: 'github', version: '2.0.0', spec: 'github:owner/repo#abc', needsUpdate: true }),
    packageMetadata: async () => ({ name: 'test-plugin', version: '2.0.0' }),
    verifyPeerContract: () => {},
    // Tests must never inspect or control the host systemd service, even when
    // production recovery units happen to be installed and enabled.
    acquireLifecycle: async () => null,
    inactiveGuard: async () => ({ safe: false, reason: 'fixture only' }),
    availableBytes: () => 10 * 1024 ** 3,
    run: async () => { commands++; throw Error('unexpected installation'); },
  };
  return { state, io, commands: () => commands, root };
}

test('default lifecycle gate defers changes even with a valid target', async t => {
  const f = await fixture(t);
  f.io.selectTarget = () => ({ kind: 'npm', version: '2.0.0', spec: 'test-plugin@2.0.0', needsUpdate: true });
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.plugins[0].status, 'deferred');
  assert.match(result.plugins[0].reason, /recovery/);
  assert.equal(f.commands(), 0);
  assert.equal(fs.existsSync(f.state.pending), false);
  assert.ok(result.finishedAt);
});
test('npm and github both defer when lifecycle protection is unavailable', async t => {
  for (const kind of ['npm', 'github']) {
    const f = await fixture(t);
    f.io.selectTarget = () => ({ kind, version: '2.0.0', spec: 'test-plugin@2.0.0', needsUpdate: true });
    const result = await runWebUpdate(f.state, f.io);
    assert.equal(result.plugins[0].status, 'deferred');
    assert.match(result.plugins[0].reason, /recovery/);
    assert.equal(f.commands(), 0);
  }
});
test('github metadata must match tag version before any install', async t => {
  const f = await fixture(t);
  f.io.packageMetadata = async () => ({ name: 'test-plugin', version: '1.9.0' });
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.plugins[0].status, 'unverified');
  assert.match(result.plugins[0].reason, /version mismatch/);
  assert.equal(f.commands(), 0);
});
test('incomplete inventory cannot lead to installation', async t => {
  const f = await fixture(t);
  f.io.discover = async () => ({ complete: false, profileDir: f.state.profile, items: [] });
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(f.commands(), 0);
});
test('existing pending journal and restart marker are preserved', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.state.pending, 'previous'); fs.writeFileSync(f.state.pendingRestart, 'previous');
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.pendingRestart, true);
  assert.equal(fs.readFileSync(f.state.pending, 'utf8'), 'previous');
  assert.equal(fs.readFileSync(f.state.pendingRestart, 'utf8'), 'previous');
  assert.equal(f.commands(), 0);
});
test('first interrupted journal write never exposes a partial pending file', async t => {
  const f = await fixture(t), original = fs.writeFileSync;
  try {
    fs.writeFileSync = (target, ...args) => { if (typeof target === 'number') throw Error('simulated write failure'); return original(target, ...args); };
    assert.throws(() => durableJson(f.state.pending, { phase: 'stopping' }, true), /simulated write failure/);
  } finally { fs.writeFileSync = original; }
  assert.equal(fs.existsSync(f.state.pending), false);
});
test('initial journal creation never overwrites an existing journal', async t => {
  const f = await fixture(t); fs.writeFileSync(f.state.pending, 'existing');
  assert.throws(() => durableJson(f.state.pending, { phase: 'stopping' }, true));
  assert.equal(fs.readFileSync(f.state.pending, 'utf8'), 'existing');
});
test('check-only reports target without installation', async t => {
  const f = await fixture(t, { checkOnly: true });
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.plugins[0].status, 'update-available');
  assert.equal(f.commands(), 0);
});
test('less than 240 seconds remaining defers before acquiring lifecycle', async t => {
  const f = await fixture(t, { deadline: Date.now() + 239000 });
  let acquired = false; f.io.acquireLifecycle = async () => { acquired = true; return null; };
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins[0].status, 'deferred'); assert.equal(acquired, false);
});
test('deadline reached during snapshot defers installation and restores service', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  const realNow = Date.now; t.after(() => { Date.now = realNow; });
  f.state.deadline = realNow() + 241000;
  let installs = 0, restores = 0;
  f.io.createSnapshot = opts => { const snap = createSnapshot(opts); Date.now = () => realNow() + 2000; return snap; };
  f.io.run = async () => { installs++; throw Error('must not install'); };
  f.io.acquireLifecycle = async () => ({ recoveryVerified: true, original: 'active', health: { ready: true, pluginHealth: 'unverified' },
    stop: async () => {}, restore: async () => { restores++; }, verifyRestored: async () => true });
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins[0].status, 'deferred'); assert.equal(installs, 0); assert.equal(restores, 1);
});
function enableMutationFixture(f, success) {
  const profile = f.state.profile, nm = path.join(profile, 'node_modules', 'test-plugin');
  fs.mkdirSync(nm, { recursive: true }); fs.writeFileSync(path.join(nm, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'old'); fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'old');
  f.io.version = () => JSON.parse(fs.readFileSync(path.join(nm, 'package.json'))).version;
  f.io.selectTarget = () => ({ kind: 'npm', version: '2.0.0', spec: 'test-plugin@2.0.0', needsUpdate: true });
  f.io.availableBytes = () => 10 * 1024 ** 3;
  f.io.acquireLifecycle = async () => ({ recoveryVerified: true, original: 'active', health: { ready: true, pluginHealth: 'unverified' }, stop: async () => {},
    restore: async () => {}, verifyRestored: async () => true });
  f.io.inactiveGuard = async () => ({ safe: true });
  f.io.verifyInstalled = () => f.io.version() === '2.0.0';
  f.io.run = async () => {
    fs.writeFileSync(path.join(nm, 'package.json'), JSON.stringify({ version: '2.0.0' }));
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'test-plugin': '2.0.0' } }));
    return { code: success ? 0 : 1, timedOut: false, output: '' };
  };
}
test('protected successful plugin update cleans only its snapshot with evidence and clears journal', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins[0].status, 'updated'); assert.equal(r.plugins[0].current, '2.0.0');
  assert.equal(fs.existsSync(r.plugins[0].backupDir), false);
  assert.equal(r.snapshotCleanup.status, 'completed');
  assert.equal(r.healthWarning.status, 'unverified');
  assert.equal(r.outcome, 'needs-attention');
  assert.equal(fs.existsSync(f.state.pending), false);
});
test('unverified frontend peer is reported separately without blocking host-compatible installation', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  f.io.verifyPeerContract = () => ({ official: 'compatible', runtimeVersion: '0.2.2-rc.1', auxiliaryPeers: ['react'] });
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins.find(p => p.name === 'test-plugin').status, 'updated');
  assert.match(r.peerWarnings.find(p => p.name === 'test-plugin').reason, /react/);
  assert.equal(r.outcome, 'needs-attention');
});
test('unattempted unknown plugin remains unverified but does not retain a successful batch snapshot', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  const profile = f.state.profile, unknown = path.join(profile, 'node_modules', 'unknown-plugin');
  fs.mkdirSync(unknown); fs.writeFileSync(path.join(unknown, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'test-plugin': '1.0.0', 'unknown-plugin': 'https://github.com/owner/repo/releases/download/v1/a.tgz' } }));
  f.io.version = (_, name) => JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', name, 'package.json'))).version;
  f.io.verifyInstalled = (_, name) => f.io.version(null, name) === '2.0.0';
  f.io.run = async () => {
    fs.writeFileSync(path.join(profile, 'node_modules', 'test-plugin', 'package.json'), JSON.stringify({ version: '2.0.0' }));
    const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))); manifest.dependencies['test-plugin'] = '2.0.0';
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(manifest));
    return { code: 0, timedOut: false, output: '' };
  };
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins.find(p => p.name === 'unknown-plugin').status, 'unverified');
  assert.equal(r.plugins.find(p => p.name === 'test-plugin').status, 'updated');
  assert.equal(r.outcome, 'needs-attention'); assert.equal(r.snapshotCleanup.status, 'completed');
});
test('snapshot cleanup refuses unexpected files and keeps review evidence', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  f.io.createSnapshot = opts => { const snap = createSnapshot(opts); fs.writeFileSync(path.join(snap.dir, 'unexpected'), 'keep'); return snap; };
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.snapshotCleanup.status, 'unverified'); assert.equal(r.outcome, 'needs-attention');
  assert.equal(fs.existsSync(path.join(r.plugins[0].backupDir, 'unexpected')), true);
  assert.equal(fs.existsSync(f.state.pending), true);
});
test('a failed second plugin rolls back the first and uses one service stop', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  const profile = f.state.profile, second = path.join(profile, 'node_modules', 'second-plugin');
  fs.mkdirSync(second); fs.writeFileSync(path.join(second, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'second-plugin': '1.0.0', 'test-plugin': '1.0.0' } }));
  f.io.discover = async () => ({ complete: true, profileDir: profile, registry: {}, items: [{ pkg: 'second-plugin' }, { pkg: 'test-plugin' }] });
  f.io.version = (_, name) => JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', name, 'package.json'))).version;
  f.io.selectTarget = name => ({ kind: 'npm', version: '2.0.0', spec: name + '@2.0.0', needsUpdate: true });
  f.io.verifyInstalled = (_, name) => f.io.version(null, name) === '2.0.0';
  let calls = 0, stops = 0;
  f.io.acquireLifecycle = async () => ({ recoveryVerified: true, original: 'active', stop: async () => { stops++; }, restore: async () => {}, verifyRestored: async () => true });
  f.io.run = async (_, args) => {
    const name = args.at(-1).split('@')[0], pkg = path.join(profile, 'node_modules', name, 'package.json');
    fs.writeFileSync(pkg, JSON.stringify({ version: '2.0.0' }));
    const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))); manifest.dependencies[name] = '2.0.0';
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(manifest));
    return { code: ++calls === 2 ? 1 : 0, timedOut: false, output: '' };
  };
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(stops, 1); assert.equal(r.plugins[0].status, 'rolled-back'); assert.equal(r.plugins[1].status, 'failed');
  assert.equal(r.plugins[0].current, '1.0.0'); assert.equal(r.plugins[1].current, '1.0.0');
  assert.equal(fs.existsSync(r.plugins[0].backupDir), true);
});
test('dsh-m is updated last in the same batch', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  const profile = f.state.profile, dshm = path.join(profile, 'node_modules', 'dsh-m');
  fs.mkdirSync(dshm); fs.writeFileSync(path.join(dshm, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-m': '1.0.0', 'test-plugin': '1.0.0' } }));
  f.io.discover = async () => ({ complete: true, profileDir: profile, registry: {}, items: [{ pkg: 'dsh-m' }, { pkg: 'test-plugin' }] });
  f.io.version = (_, name) => JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', name, 'package.json'))).version;
  f.io.selectTarget = name => ({ kind: 'npm', version: '2.0.0', spec: name + '@2.0.0', needsUpdate: true });
  f.io.verifyInstalled = (_, name) => f.io.version(null, name) === '2.0.0';
  const calls = [];
  f.io.run = async (_, args) => {
    const name = args.at(-1).split('@')[0]; calls.push(name);
    fs.writeFileSync(path.join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ version: '2.0.0' }));
    const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'))); manifest.dependencies[name] = '2.0.0';
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(manifest));
    return { code: 0, timedOut: false, output: '' };
  };
  await runWebUpdate(f.state, f.io);
  assert.deepEqual(calls, ['test-plugin', 'dsh-m']);
});
test('protected failed plugin update restores snapshot and preserves journal', async t => {
  const f = await fixture(t); enableMutationFixture(f, false);
  const r = await runWebUpdate(f.state, f.io);
  assert.equal(r.plugins[0].status, 'failed'); assert.equal(r.plugins[0].rolledBack, true);
  assert.equal(r.plugins[0].current, '1.0.0'); assert.equal(fs.existsSync(f.state.pending), true);
});
test('target exclusion extension is accepted per item and build approval remains unchanged', async t => {
  const f = await fixture(t); enableMutationFixture(f, true);
  f.io.yaml = dshDeps('yaml'); f.io.semver = dshDeps('semver');
  const workspace = path.join(f.state.profile, 'pnpm-workspace.yaml');
  fs.writeFileSync(workspace, "minimumReleaseAgeExclude:\n  - 'test-plugin@1.0.0'\nonlyBuiltDependencies:\n  - esbuild\n");
  const run = f.io.run;
  f.io.run = async (...args) => { const r = await run(...args); fs.writeFileSync(workspace, "minimumReleaseAgeExclude:\n  - 'test-plugin@1.0.0 || 2.0.0'\nonlyBuiltDependencies:\n  - esbuild\n"); return r; };
  const result = await runWebUpdate(f.state, f.io);
  assert.equal(result.plugins[0].status, 'updated'); assert.equal(result.plugins[0].workspaceChange, 'workspace_target_exclusion_added');
});
test('other workspace or build approval changes fail with persisted check codes and rollback', async t => {
  for (const mode of ['workspace', 'approval']) {
    const f = await fixture(t); enableMutationFixture(f, true);
    f.io.yaml = dshDeps('yaml'); f.io.semver = dshDeps('semver');
    const workspace = path.join(f.state.profile, 'pnpm-workspace.yaml');
    const initial = "minimumReleaseAgeExclude:\n  - 'test-plugin@1.0.0'\nonlyBuiltDependencies:\n  - esbuild\n";
    fs.writeFileSync(workspace, initial); const run = f.io.run;
    f.io.run = async (...args) => {
      const r = await run(...args);
      fs.writeFileSync(workspace, initial.replace('1.0.0\'', '1.0.0 || 2.0.0\'') + (mode === 'workspace' ? '# unexpected\n' : ''));
      return mode === 'approval' ? { ...r, output: 'ignored build scripts' } : r;
    };
    const result = await runWebUpdate(f.state, f.io), entry = result.plugins[0];
    const code = mode === 'workspace' ? 'workspace_other_change' : 'build_approval_required';
    assert.equal(entry.status, 'failed'); assert.ok(entry.failureChecks.includes(code));
    assert.equal(JSON.parse(fs.readFileSync(f.state.output)).plugins[0].failureChecks.includes(code), true);
    assert.equal(fs.readFileSync(workspace, 'utf8'), initial);
  }
});
