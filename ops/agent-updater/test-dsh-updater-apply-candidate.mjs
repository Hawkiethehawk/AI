import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const adapter = require('./dsh-market.cjs');
const { prepareDshOpsBackup } = require('./dsh-ops-backup.cjs');
const { loadHostCompatibility } = require('./dsh-host-compat.cjs');
const fixtureSemver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const here = path.dirname(fileURLToPath(import.meta.url));
const profile = 'C:/Users/cy/.dsh/profiles/desktop';
const oldSha = 'a'.repeat(40), newSha = 'b'.repeat(40);
const actionOf = command => command.args.includes('-Action') ? command.args[command.args.indexOf('-Action') + 1] : null;
const lifecycleActions = commands => commands.map(actionOf).filter(Boolean);
const npmItem = (pkg, spec = '1.0.0', latestVersion = '2.0.0') => ({
  pkg, name: pkg, spec, source: 'npm', version: '1.0.0', latestVersion, outdated: latestVersion !== '1.0.0'
});
const githubItem = () => ({ pkg: 'git-plugin', name: 'git-plugin', version: '1.0.0',
  source: 'github', spec: 'github:owner/plugin#' + oldSha,
  latestSha: newSha, latestTag: 'v1.0.0', outdated: true });

test('local declarations and unsupported sources cannot become npm updates', () => {
  for (const spec of ['workspace:*', 'file:../plugin', 'link:E:/plugin']) {
    assert.equal(adapter.remoteSource(spec), false);
    assert.deepEqual(adapter.selectTarget('local-plugin', spec, '1.0.0'), { local: true });
  }
  for (const spec of ['E:/custom/plugin', '../plugin', 'git+ssh://example/plugin', 'npm:some-other-package@1.0.0']) {
    assert.throws(() => adapter.selectTarget('custom', spec, '1.0.0'), /Unsupported/);
  }
});

test('npm targets require exact fresh evidence and preserve stable release policy', () => {
  assert.equal(adapter.selectTarget('plugin', '1.0.0', '1.0.0', npmItem('plugin')).spec, 'plugin@2.0.0');
  assert.equal(adapter.selectTarget('plugin', '1.0.0', '1.0.0', npmItem('plugin', '1.0.0', '1.0.0')).needsUpdate, false);
  assert.throws(() => adapter.selectTarget('plugin', '1.0.0', '1.0.0', { ...npmItem('plugin'), latestErrorCode: 'timeout' }), /unverified/);
  assert.throws(() => adapter.selectTarget('plugin', '1.0.0', '1.0.0', { ...npmItem('plugin'), latestVersion: undefined, outdated: false }), /stable exact/);
  assert.throws(() => adapter.selectTarget('plugin', '1.0.0', '1.0.0', { ...npmItem('plugin'), latestVersion: '2.0.0-beta.1' }), /stable exact/);
  assert.throws(() => adapter.selectTarget('plugin', '1.0.0', '1.1.0', npmItem('plugin')), /changed after/);
  assert.throws(() => adapter.selectTarget('plugin', '1.0.0', '1.0.0', { ...npmItem('plugin'), outdated: false }), /flag/);
});

test('GitHub uses dsh-m full commit, including same-version upstream changes', () => {
  const item = githubItem();
  assert.equal(adapter.selectTarget(item.pkg, item.spec, item.version, item).spec, 'github:owner/plugin#' + newSha);
  assert.throws(() => adapter.selectTarget(item.pkg, item.spec, item.version, { ...item, latestSha: newSha.slice(0, 8) }), /full upstream/);
  assert.throws(() => adapter.selectTarget(item.pkg, item.spec, item.version, { ...item, outdated: false }), /flag/);
});

test('flat Desktop install requires consistent importer and package commit evidence', () => {
  const item = githubItem(), target = { ...adapter.selectTarget(item.pkg, item.spec, item.version, item), version: '1.0.0' };
  const url = 'https://codeload.github.com/owner/plugin/tar.gz/' + newSha;
  const lock = { importers: { '.': { dependencies: { 'git-plugin': { specifier: target.spec, version: url + '(peer@1.0.0)' } } } },
    packages: { ['git-plugin@' + url]: { version: '1.0.0', resolution: { tarball: url } } } };
  assert.equal(adapter.installedCommit(lock, item.pkg, target), newSha);
  lock.importers['.'].dependencies['git-plugin'].version = url.replace(newSha, oldSha);
  assert.equal(adapter.installedCommit(lock, item.pkg, target), null);
  assert.equal(adapter.installedCommit({}, item.pkg, target), null);
});

test('discovery excludes protected and unknown sources before upstream probes', async () => {
  const originals = [npmItem('remote'), { ...npmItem('local'), spec: 'workspace:*' },
    { ...npmItem('custom'), spec: '../custom' }];
  const snapshot = await adapter.discover({ profileDir: profile }, {
    version: 'fixture', installed: { listInstalledPlugins: async () => ({ items: originals, complete: true, profileDir: profile }) },
    market: { listInstalledWithMeta: async (_cfg, opts, deps) => {
      assert.equal(_cfg.registryUrl, adapter.DSHM_GITHUB_REGISTRY);
      assert.equal(_cfg.communityCatalog, false);
      assert.equal(process.env.DSHM_NPM_REGISTRY, adapter.OFFICIAL_NPM_REGISTRY);
      assert.equal(process.env.DSHM_MIRROR_SYNC, '0');
      assert.equal(opts.profile, 'desktop');
      assert.equal(opts.probeMode, 'only');
      const listed = await deps.listInstalledPlugins(profile);
      assert.deepEqual(listed.items.map(x => x.pkg), ['remote']);
      return { ...listed, registryState: { status: 'ready' }, community: { status: 'ready' } };
    } }
  });
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.items.length, 3);
  assert.equal(snapshot.items.find(x => x.pkg === 'local').spec, 'workspace:*');
});

async function scenario({ checkOnly = false, failedDiscovery = false, failedInstall = false,
  missingShaReadback = false, unverifiedLookup = false, changedVersion = false,
  changedLocalDeclaration = false, incompleteDiscovery = false, incompatible = false, metadataFailed = false,
  collateralRepair = false, desktopRunning = true, priorPendingRestart = false, allCurrent = false,
  dshOps = false, stageBackupFails = false, unsafeDshOpsLink = false, badDshOpsLock = false,
  priorDshOpsMarker = false, needsDshOpsBuild = false, badDshOpsFinal = false, restartFails = false,
  restartExitFailed = false, hostLayout = 'asar', brokenHost = false, registryUnavailable = false,
  unreadableProcessStatus = false, inconsistentProcessStatus = false, orphanedHost = false,
  missingCompatibilityApi = false, runtimeMismatch = false, engineIncompatible = false,
  optionalPeerIncompatible = false, engineOverridesPeer = false, identityMismatch = false,
  pendingBootstrap = false, unreadableBootstrap = false, fallbackSuccess = false,
  newSessionBeforeInstall = false, newSessionAfterInstall = false, statusFailsAfterInstall = false,
  changedBeforeStop = false, stopSeesNewSession = false, sessionAtStart = false, enforceProductionGate = false } = {}) {
  const normalize = file => String(file).replace(/\\/g, '/');
  const files = new Map(), commands = [], dirs = new Set();
  let currentDesktop = desktopRunning, installCount = 0, statusCount = 0;
  const put = (file, value) => files.set(normalize(file), typeof value === 'string' ? value : JSON.stringify(value));
  const get = file => { const value = files.get(normalize(file)); if (value === undefined) throw new Error('ENOENT ' + file); return value; };
  const bootstrapMarker = normalize(path.resolve(path.dirname('fixture-result.json'), '../..', 'pending-desktop-bootstrap.json'));
  if (pendingBootstrap) put(bootstrapMarker, { phase: 'install-started' });
  const app = 'E:/dsh/resources/' + (hostLayout === 'expanded' ? 'app' : 'app.asar');
  const hostModules = app + '/dsh/node_modules/@deepseek-ai';
  put(app, 'fixture application');
  put(hostModules + '/dsh-app-boot/package.json', { name: '@deepseek-ai/dsh-app-boot', version: '0.2.1' });
  put(hostModules + '/dsh-app-boot/lib/index.js', 'fixture boot entry');
  put(hostModules + '/dsh-desktop-host/package.json', { name: '@deepseek-ai/dsh-desktop-host', version: '0.2.1' });
  if (!brokenHost) put(hostModules + '/dsh-desktop-host/lib/cli.js', 'fixture cli');
  const items = [npmItem('plugin'), githubItem(), npmItem('dsh-m')];
  if (dshOps) items.push(npmItem('dsh-ops'));
  if (allCurrent) {
    for (const item of items) {
      item.outdated = false;
      if (item.source === 'npm') item.latestVersion = '1.0.0';
      else item.latestSha = oldSha;
    }
  }
  if (unverifiedLookup) items[0] = { ...items[0], latestErrorCode: 'network-error', latestError: 'fixture network failure' };
  const manifest = { dependencies: { plugin: '1.0.0', 'git-plugin': items[1].spec, 'local-plugin': 'workspace:*', 'dsh-m': '1.0.0' },
    dsh: { profile: { bundles: ['plugin', 'git-plugin', 'local-plugin', 'dsh-m'] } } };
  if (dshOps) manifest.dependencies['dsh-ops'] = '1.0.0';
  if (collateralRepair) { manifest.dependencies.plugin = '2.0.0'; items[0].spec = '2.0.0'; }
  put(profile + '/package.json', manifest);
  if (priorPendingRestart) {
    put(path.resolve(path.dirname('fixture-result.json'), '../..', 'pending-restart.json'), { pendingRestart: true });
  }
  if (priorDshOpsMarker) put(profile + '/.agent-updater-dsh-ops-pending.json', { backup: 'unfinished' });
  for (const name of Object.keys(manifest.dependencies)) put(profile + '/node_modules/' + name + '/package.json', { name, version: '1.0.0' });
  for (const dir of [profile, profile + '/node_modules', profile + '/node_modules/dsh-ops']) dirs.add(normalize(path.resolve(dir)));
  if (dshOps) put(profile + '/node_modules/dsh-ops/runtime/readonly.exe', 'preserved-runtime');
  if (changedVersion) put(profile + '/node_modules/plugin/package.json', { name: 'plugin', version: '1.1.0' });
  put(profile + '/node_modules/@deepseek-ai/dsh/package.json', { version: '0.2.1' });
  const fakeFs = {
    readFileSync: get,
    writeFileSync(file, value, options) {
      if (options?.flag === 'wx' && files.has(normalize(file))) {
        const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error;
      }
      put(file, value);
    },
    mkdirSync(file, options) {
      const key = normalize(path.resolve(file));
      if (dirs.has(key) && !options?.recursive) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error; }
      dirs.add(key);
    },
    mkdtempSync(prefix) { const dir = normalize(path.resolve(prefix + 'fixture')); dirs.add(dir); return dir; },
    lstatSync(file) {
      const key = normalize(path.resolve(file));
      if (key === bootstrapMarker && unreadableBootstrap) { const error = new Error('EACCES fixture'); error.code = 'EACCES'; throw error; }
      if (files.has(key)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
      if (!dirs.has(key)) { const error = new Error('ENOENT ' + key); error.code = 'ENOENT'; throw error; }
      return { isDirectory: () => true, isSymbolicLink: () => unsafeDshOpsLink && key.endsWith('/node_modules/dsh-ops') };
    },
    existsSync: file => files.has(normalize(file)) || dirs.has(normalize(path.resolve(file))),
    renameSync(from, to) {
      const old = normalize(path.resolve(from)), dest = normalize(path.resolve(to));
      if (dirs.has(old)) {
        if (stageBackupFails) throw new Error('EPERM fixture');
        dirs.delete(old); dirs.add(dest);
        for (const [key, value] of [...files]) {
          if (key.startsWith(old + '/')) { files.delete(key); files.set(dest + key.slice(old.length), value); }
        }
      } else { put(to, get(from)); files.delete(normalize(from)); }
    },
    unlinkSync(file) { files.delete(normalize(file)); },
    copyFileSync(from, to) { put(to, get(from)); },
    realpathSync: file => path.resolve(file)
  };
  function spawn(file, args, options) {
    commands.push({ file, args, env: options.env, windowsHide: options.windowsHide,
      pendingMarkerPresent: files.has(profile + '/.agent-updater-dsh-ops-pending.json') });
    const child = new EventEmitter();
    child.pid = 999999; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdout.destroy = child.stderr.destroy = () => {};
    queueMicrotask(() => {
      let value = {}, code = 0;
      if (args.includes('--provider-root')) {
        if (!fallbackSuccess) { code = 1; value = 'fixture external provider unavailable'; }
        else value = { provider: 'dsh-m', version: '0.12.19', providerSource: 'official-npm-verified-isolated',
          providerIntegrity: 'sha512-CQavJ1m+qARrd1F3xu2ltc/6T/RN0kIdqJSUMzpbFCAhMmBRmOdr6mqDmwFicYwp0j/oP2XnAnf1ML/EoTtAgg==',
          profileDir: profile, complete: true, items, registry: { status: 'ready', stale: false,
            configuredAddress: adapter.DSHM_GITHUB_REGISTRY, activeAddress: adapter.DSHM_GITHUB_REGISTRY } };
      } else if (args.includes('--profile-dir')) {
        if (failedDiscovery) { code = 1; value = 'fixture discovery failure'; }
        else value = { provider: 'dsh-m', version: 'fixture', profileDir: profile, complete: !incompleteDiscovery, items,
          registry: { status: registryUnavailable ? 'unavailable' : 'ready', stale: false,
            configuredAddress: adapter.DSHM_GITHUB_REGISTRY,
            activeAddress: registryUnavailable ? null : adapter.DSHM_GITHUB_REGISTRY } };
      } else if (args.includes('-Action')) {
        const action = args[args.indexOf('-Action') + 1];
        if (action === 'Status') statusCount++;
        if (action === 'Status' && !currentDesktop &&
            ((newSessionBeforeInstall && installCount === 0) || (newSessionAfterInstall && installCount > 0))) currentDesktop = true;
        value = action === 'Status' ? { running: currentDesktop,
          pids: inconsistentProcessStatus ? [] : currentDesktop ? [changedBeforeStop && statusCount === 2 ? 9999 : 1234] : [],
          hostPids: currentDesktop || orphanedHost ? [1235] : [] } :
          action === 'Stop' ? { stopped: true } : { ready: !restartFails, hidden: true };
        if (action === 'Status' && unreadableProcessStatus) code = 1;
        if (action === 'Status' && statusFailsAfterInstall && installCount > 0) code = 1;
        if (action === 'Stop' && stopSeesNewSession) { code = 1; value = { stopped: false }; }
        if (action === 'Start' && sessionAtStart) { code = 1; value = { ready: false, sessionAppeared: true, preserved: true }; }
        if (action === 'Stop' && code === 0) currentDesktop = false;
        if (action === 'Start' && code === 0) currentDesktop = true;
        if (action === 'Start' && restartExitFailed) code = 1;
      } else if (args.includes('view')) {
        const selected = args[args.indexOf('view') + 1];
        assert.ok(!selected.endsWith('@latest'));
        value = { name: identityMismatch ? 'unexpected-package' : selected.slice(0, selected.lastIndexOf('@')),
          version: selected.endsWith('@2.0.0') ? '2.0.0' : '1.0.0' };
        if (metadataFailed) { code = 1; value = 'fixture registry unavailable'; }
        if (incompatible) value.peerDependencies = { '@deepseek-ai/dsh': '^9.0.0' };
        if (engineIncompatible) value.engines = { dsh: '^9.0.0' };
        if (optionalPeerIncompatible) {
          value.peerDependencies = { '@deepseek-ai/dsh-tools': '^9.0.0' };
          value.peerDependenciesMeta = { '@deepseek-ai/dsh-tools': { optional: true } };
        }
        if (engineOverridesPeer) {
          value.engines = { dsh: '^0.2.1' };
          value.peerDependencies = { '@deepseek-ai/dsh-tools': '^9.0.0' };
        }
      } else if (file.endsWith('curl.exe')) {
        value = { name: 'git-plugin', version: '1.0.0' };
      } else if (args.includes('plugin')) {
        installCount++;
        if (failedInstall) code = 1;
        else {
          const spec = args.at(-1), github = spec.startsWith('github:');
          const name = github ? 'git-plugin' : spec.slice(0, spec.lastIndexOf('@'));
          manifest.dependencies[name] = github ? spec : '2.0.0';
          if (changedLocalDeclaration) manifest.dependencies['local-plugin'] = '2.0.0';
          put(profile + '/package.json', manifest);
          put(profile + '/node_modules/' + name + '/package.json', { name, version: github ? '1.0.0' : '2.0.0' });
          if (name === 'dsh-ops') put(profile + '/pnpm-lock.yaml', { importers: { '.': { dependencies: {
            'dsh-ops': { specifier: badDshOpsLock ? '1.0.0' : '2.0.0', version: '2.0.0' } } } } });
          if (name === 'dsh-ops' && needsDshOpsBuild) value = 'ignored build scripts';
          if (github && !missingShaReadback) {
            const url = 'https://codeload.github.com/owner/plugin/tar.gz/' + newSha;
            if (collateralRepair) put(profile + '/node_modules/plugin/package.json', { name: 'plugin', version: '2.0.0' });
            put(profile + '/pnpm-lock.yaml', { importers: { '.': { dependencies: {
              ...(collateralRepair ? { plugin: { specifier: '2.0.0', version: '2.0.0' } } : {}),
              ...(dshOps ? { 'dsh-ops': { specifier: badDshOpsFinal ? '1.0.0' : '2.0.0', version: '2.0.0' } } : {}),
              'git-plugin': { specifier: spec, version: url } } } },
              packages: { ['git-plugin@' + url]: { version: '1.0.0', resolution: { tarball: url } } } });
          }
        }
      } else throw new Error('Unexpected fixture command ' + file);
      child.stdout.emit('data', Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
      child.emit('close', code);
    });
    return child;
  }
  const mockProcess = { argv: ['mock-electron', 'dsh-updater.cjs', '--output', 'fixture-result.json', ...(checkOnly ? ['--check-only'] : [])],
    execPath: 'E:/dsh/DeepSeek Harness.exe', platform: 'win32', env: {}, exitCode: undefined };
  // Pure stand-in for the already-inspected official host contract. No real
  // host module, Desktop lifecycle, child process, or network is invoked.
  const fakeApi = {
    getDshRuntimeVersion: () => runtimeMismatch ? '0.2.2' : '0.2.1',
    ...(!missingCompatibilityApi && { evaluatePluginCompatibility: (manifest, exemptions, runtime) => {
      assert.deepEqual(exemptions, {});
      const requirements = {};
      if (Object.hasOwn(manifest.engines || {}, 'dsh')) {
        if (!fixtureSemver.satisfies(runtime, manifest.engines.dsh, { includePrerelease: true })) requirements['engines.dsh'] = manifest.engines.dsh;
      } else {
        for (const [name, range] of Object.entries(manifest.peerDependencies || {})) {
          if ((name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) &&
              !fixtureSemver.satisfies(runtime, range, { includePrerelease: true })) requirements[name] = range;
        }
      }
      return Object.keys(requirements).length ? { name: manifest.name, version: manifest.version, runtimeVersion: runtime, requirements } : undefined;
    } })
  };
  const originalCode = fs.readFileSync(path.join(here, 'dsh-updater-apply-candidate.cjs'), 'utf8');
  // Bypass only inside this VM with fake filesystem and fake child processes.
  const code = enforceProductionGate ? originalCode : originalCode.replace('const RECOVERY_VERIFIED = false;', 'const RECOVERY_VERIFIED = true;');
  await vm.runInNewContext(code, {
    require: name => name === 'node:fs' ? fakeFs : name === 'node:child_process' ? { spawn } :
      name === './dsh-host-compat.cjs' ? { loadHostCompatibility: ({ layout }) => loadHostCompatibility({ layout, importModule: async () => fakeApi }) } :
      name === 'node:module' ? { createRequire: () => name => { assert.equal(name, 'yaml'); return { parse: JSON.parse }; } } : require(name),
    process: mockProcess, __dirname: here, console: { log() {}, error() {} }, setTimeout, clearTimeout
  });
  return { result: JSON.parse(get('fixture-result.json')), commands, files, manifest, exitCode: mockProcess.exitCode };
}

test('Desktop check-only uses dsh-m and never installs, stops, or restarts DSH', async () => {
  const { result, commands } = await scenario({ checkOnly: true });
  assert.equal(result.mode, 'check-only');
  assert.equal(result.outcome, 'success');
  assert.equal(result.discovery.provider, 'dsh-m');
  assert.equal(result.plugins.find(x => x.name === 'local-plugin').status, 'local-kept');
  assert.equal(result.plugins.filter(x => x.status === 'update-available').length, 3);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  assert.deepEqual(lifecycleActions(commands), ['Status']);
});

test('expanded Desktop layout uses the CLI and runtime from the same host', async () => {
  const { result, commands } = await scenario({ hostLayout: 'expanded' });
  assert.equal(result.outcome, 'success');
  assert.deepEqual({ ...result.hostRuntime }, { layout: 'app', version: '0.2.1' });
  for (const command of commands.filter(x => x.args.includes('plugin'))) {
    assert.match(command.args[1].replace(/\\/g, '/'), /\/resources\/app\/dsh\/node_modules\/.*dsh-desktop-host\/lib\/cli\.js$/);
  }
});

test('missing host CLI fails before Desktop lifecycle commands', async () => {
  const { result, commands } = await scenario({ brokenHost: true });
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /Desktop CLI is invalid/);
  assert.deepEqual(commands, []);
});

test('missing official compatibility API or mismatched host version fails before lifecycle operations', async () => {
  for (const opts of [{ missingCompatibilityApi: true }, { runtimeMismatch: true }]) {
    const { result, commands } = await scenario(opts);
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /official compatibility API is unavailable|runtime version does not match/);
    assert.deepEqual(commands, []);
  }
});

test('pending or unreadable bootstrap recovery marker blocks all lifecycle operations', async () => {
  for (const opts of [{ pendingBootstrap: true }, { unreadableBootstrap: true }]) {
    const { result, commands } = await scenario(opts);
    assert.notEqual(result.outcome, 'success');
    assert.match(result.reason || result.error, /bootstrap recovery marker/i);
    assert.deepEqual(commands, []);
  }
});

test('engines.dsh and optional DSH peers follow the official host decision', async () => {
  for (const opts of [{ engineIncompatible: true }, { optionalPeerIncompatible: true }]) {
    const { result, commands } = await scenario({ ...opts, checkOnly: true });
    const entry = result.plugins.find(x => x.name === 'plugin');
    assert.equal(entry.status, 'blocked');
    assert.match(entry.reason, /Peer compatibility/);
    const npmView = commands.find(x => x.args.includes('view'));
    assert.ok(npmView.args.includes('name') && npmView.args.includes('engines'));
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  }
  const accepted = await scenario({ engineOverridesPeer: true, checkOnly: true });
  assert.equal(accepted.result.plugins.find(x => x.name === 'plugin').status, 'update-available');
});

test('npm metadata identity mismatch is unverified', async () => {
  const { result } = await scenario({ identityMismatch: true, checkOnly: true });
  const entry = result.plugins.find(x => x.name === 'plugin');
  assert.equal(entry.status, 'unverified');
  assert.match(entry.reason, /identity or version could not be verified/);
});

test('unreadable or inconsistent Desktop process identity prevents update and stop', async () => {
  for (const opts of [{ unreadableProcessStatus: true }, { inconsistentProcessStatus: true },
    { desktopRunning: false, orphanedHost: true }]) {
    const { result, commands } = await scenario(opts);
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /Cannot (safely inspect|verify) DSH Desktop/);
    assert.deepEqual(lifecycleActions(commands), ['Status']);
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  }
});

test('unavailable official registry does not stop Desktop or install plugins', async () => {
  const { result, commands } = await scenario({ registryUnavailable: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(result.discovery.status, 'unverified');
  assert.match(result.reason, /Official discovery failed/);
  assert.deepEqual(lifecycleActions(commands), ['Status']);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  assert.equal(result.plugins.find(x => x.name === 'plugin').status, 'unverified');
});

test('sharing violation preserves the existing report and replacement file', () => {
  const source = fs.readFileSync(path.join(here, 'dsh-updater-apply-candidate.cjs'), 'utf8');
  const body = source.slice(source.indexOf('function replaceFile('), source.indexOf('function save()'));
  const disk = new Map([['old', 'previous evidence'], ['temp', 'new evidence']]);
  const fake = { renameSync() { const e = new Error('sharing violation'); e.code = 'EPERM'; throw e; },
    rmSync(name) { disk.delete(name); } };
  const replace = vm.runInNewContext(body + '; replaceFile', { fs: fake, Atomics: { wait() {} }, Int32Array, SharedArrayBuffer });
  assert.throws(() => replace('temp', 'old'), /sharing violation/);
  assert.equal(disk.get('old'), 'previous evidence');
  assert.equal(disk.get('temp'), 'new evidence');
});
test('unverified recovery blocks apply before lifecycle or installation', async () => {
  for (const checkOnly of [false, true]) {
    const { result, commands } = await scenario({ enforceProductionGate: true, checkOnly });
    assert.equal(result.outcome, 'needs-attention');
    assert.match(result.reason, /independent interruption recovery/);
    assert.equal(commands.length, 0);
  }
});
test('verified fallback is permission-restricted and check-only never touches Desktop lifecycle', async () => {
  const { result, commands } = await scenario({ registryUnavailable: true, fallbackSuccess: true, checkOnly: true });
  assert.equal(result.outcome, 'success', JSON.stringify(result));
  assert.equal(result.discovery.providerSource, 'official-npm-verified-isolated');
  assert.equal(result.discovery.version, '0.12.19');
  const fallback = commands.find(x => x.args.includes('--provider-root'));
  assert.ok(fallback && fallback.args.includes('--permission'));
  assert.equal(fallback.env.NODE_OPTIONS, '');
  assert.deepEqual(lifecycleActions(commands), ['Status']);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
});

test('all official metadata and compatibility preflight precedes Desktop stop', async () => {
  const { commands } = await scenario({ registryUnavailable: true, fallbackSuccess: true });
  const stop = commands.findIndex(x => actionOf(x) === 'Stop');
  assert.ok(stop > 0);
  const metadata = commands.map((x, i) => (x.args.includes('view') || x.file.endsWith('curl.exe')) ? i : -1).filter(i => i >= 0);
  assert.ok(metadata.length > 0 && metadata.every(i => i < stop));
  const expectedStop = commands[stop].args;
  assert.ok(expectedStop.includes('-ExpectedPidsCsv'));
});

test('a different Desktop session before Stop is never stopped', async () => {
  const { result, commands } = await scenario({ changedBeforeStop: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(lifecycleActions(commands).includes('Stop'), false);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
});

test('a new session or unverifiable status before/after an install stops further actions', async () => {
  for (const options of [{ newSessionBeforeInstall: true }, { newSessionAfterInstall: true }, { statusFailsAfterInstall: true }]) {
    const { result, commands, files } = await scenario(options);
    assert.equal(result.outcome, 'needs-attention');
    assert.equal(result.pendingRestart, true);
    assert.equal(lifecycleActions(commands).includes('Start'), false);
    assert.ok([...files.keys()].some(name => name.endsWith('pending-restart.json')));
    assert.ok(commands.filter(x => x.args.includes('plugin')).length <= (options.newSessionBeforeInstall ? 0 : 1));
  }
});

test('new session detected by the candidate Start is preserved and reported', async () => {
  const { result, commands } = await scenario({ sessionAtStart: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(result.pendingRestart, true);
  assert.equal(result.lifecycle.restart.sessionAppeared, true);
  assert.equal(result.lifecycle.restart.preserved, true);
  assert.equal(lifecycleActions(commands).filter(x => x === 'Start').length, 1);
});

test('apply delegates to official Desktop manager, pins GitHub commit, upgrades dsh-m last', async () => {
  const { result, commands, files } = await scenario();
  assert.equal(result.outcome, 'success');
  const installs = commands.filter(x => x.args.includes('plugin'));
  assert.equal(installs.length, 3);
  assert.match(installs[0].args[1], /dsh-desktop-host/);
  assert.equal(installs.at(-1).args.at(-1), 'dsh-m@2.0.0');
  assert.equal(result.plugins.find(x => x.name === 'git-plugin').afterSha, newSha);
  assert.equal(result.pendingRestart, false);
  assert.ok([...files.keys()].some(key => key.endsWith('dsh-backup/installed-versions.json')));
  assert.deepEqual(lifecycleActions(commands).filter(x => x !== 'Status'), ['Stop', 'Start']);
});

test('all DSH subprocesses pin the official registry and hide their windows', async () => {
  const { result, commands } = await scenario();
  assert.equal(result.sources.npm, adapter.OFFICIAL_NPM_REGISTRY);
  assert.equal(result.sources.mirrorFallback, false);
  for (const command of commands) {
    assert.equal(command.env.npm_config_registry, adapter.OFFICIAL_NPM_REGISTRY);
    assert.equal(command.env.NPM_CONFIG_REGISTRY, adapter.OFFICIAL_NPM_REGISTRY);
    assert.equal(command.env.DSHM_NPM_REGISTRY, adapter.OFFICIAL_NPM_REGISTRY);
    assert.equal(command.env.DSHM_MIRROR_SYNC, '0');
    assert.equal(command.windowsHide, true);
    if (command.args.includes('view')) assert.ok(command.args.includes('--registry=' + adapter.OFFICIAL_NPM_REGISTRY));
  }
});

test('official manager incidental repairs require installed, manifest and lock agreement', async () => {
  const { result, commands } = await scenario({ collateralRepair: true });
  const repaired = result.plugins.find(x => x.name === 'plugin');
  assert.equal(result.outcome, 'success');
  assert.equal(repaired.status, 'updated');
  assert.equal(repaired.before, '1.0.0');
  assert.equal(repaired.after, '2.0.0');
  assert.equal(repaired.reconciledBy, 'git-plugin');
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 2);
});

test('unlisted GitHub plugins use the installed dsh-m stable-tag resolver without CDN catalogues', async () => {
  for (const unavailable of [false, true]) {
    let requests = 0;
    const original = githubItem(); delete original.latestSha; delete original.latestTag;
    const snapshot = await adapter.discover({ profileDir: profile }, {
      version: 'fixture', installed: { listInstalledPlugins: async () => ({ items: [original], complete: true, profileDir: profile }) },
      market: { listInstalledWithMeta: async (cfg, _opts, deps) => {
        assert.equal(cfg.communityCatalog, false);
        const inventory = await deps.listInstalledPlugins(profile);
        return { ...inventory, items: inventory.items.map(x => ({ ...x, outdated: false })) };
      } },
      versions: { createGithubRequestBudget: () => ({ reserve: () => 'ok' }),
        githubLatestTag: async (repo, timeout, _signal, budget) => {
          requests++; assert.equal(repo, 'owner/plugin'); assert.ok(timeout > 0 && timeout <= 15000);
          assert.equal(budget.reserve(), 'ok');
          if (unavailable) throw new Error('fixture GitHub unavailable');
          return { tag: 'v1.0.0', sha: newSha };
        } }
    });
    assert.equal(requests, 1);
    if (unavailable) assert.equal(snapshot.items[0].latestErrorCode, 'github-probe-failed');
    else {
      assert.equal(snapshot.items[0].latestProvider, 'dsh-m/githubLatestTag');
      assert.equal(snapshot.items[0].latestSha, newSha);
      assert.equal(snapshot.items[0].outdated, true);
    }
  }
});

test('stable Git tags ignore prereleases, dereference annotated tags and reject ambiguous commits', () => {
  const lines = [oldSha + '\trefs/tags/v1.9.0', oldSha + '\trefs/tags/v2.0.0',
    newSha + '\trefs/tags/v2.0.0^{}', oldSha + '\trefs/tags/v9.0.0-beta.1'].join('\n');
  assert.deepEqual(adapter.stableGithubTag(lines), { tag: 'v2.0.0', sha: newSha });
  assert.throws(() => adapter.stableGithubTag(lines + '\n' + oldSha + '\trefs/tags/2.0.0'), /conflicting/);
  assert.throws(() => adapter.stableGithubTag(''), /no stable/);
});

test('GitHub API rate limits fall back only to the same repository official Git tags', async () => {
  const original = githubItem(); delete original.latestSha; delete original.latestTag;
  const snapshot = await adapter.discover({ profileDir: profile }, {
    version: 'fixture', installed: { listInstalledPlugins: async () => ({ items: [original], complete: true, profileDir: profile }) },
    market: { listInstalledWithMeta: async (_cfg, _opts, deps) => ({ ...(await deps.listInstalledPlugins(profile)) }) },
    versions: { createGithubRequestBudget: () => ({}), githubLatestTag: async () => { throw new Error('GitHub API rate limit exceeded'); } },
    gitTags: async (repo, timeout) => {
      assert.equal(repo, 'owner/plugin'); assert.ok(timeout > 0 && timeout <= 15000);
      return { tag: 'v2.0.0', sha: newSha };
    }
  });
  assert.equal(snapshot.items[0].latestProvider, 'github/git-ls-remote');
  assert.equal(snapshot.items[0].latestError, undefined);
  assert.equal(snapshot.items[0].latestSha, newSha);
  assert.match(snapshot.items[0].latestWarning, /rate limit/);
});

test('an unchanged recheck preserves pending restart while Desktop remains closed', async () => {
  const { result, commands } = await scenario({ allCurrent: true, desktopRunning: false, priorPendingRestart: true });
  assert.equal(result.outcome, 'success');
  assert.equal(result.pendingRestart, true);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  assert.deepEqual(lifecycleActions(commands), ['Status']);
});

test('failed discovery never stops DSH or installs and cannot report current', async () => {
  for (const options of [{ failedDiscovery: true }, { incompleteDiscovery: true }]) {
    const { result, commands } = await scenario(options);
    assert.equal(result.outcome, 'needs-attention');
    assert.equal(result.plugins.filter(x => x.status === 'unverified').length, 3);
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
    assert.deepEqual(lifecycleActions(commands), ['Status']);
  }
});

test('network failures and changed inventory stay unverified', async () => {
  for (const options of [{ unverifiedLookup: true }, { changedVersion: true }]) {
    const { result, commands } = await scenario({ ...options, checkOnly: true });
    assert.equal(result.plugins.find(x => x.name === 'plugin').status, 'unverified');
    assert.equal(result.outcome, 'needs-attention');
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  }
});

test('installation failure retains pending and does not restart into uncertain state', async () => {
  const { result, commands } = await scenario({ failedInstall: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.ok(result.plugins.some(x => x.status === 'failed' && x.splitState));
  assert.equal(result.pendingRestart, true);
  assert.deepEqual(lifecycleActions(commands).filter(x => x !== 'Status'), ['Stop']);
});

test('Windows filesystem stages a fixture containing a read-only runtime file', { skip: process.platform !== 'win32' }, () => {
  const fixtureRoot = fs.mkdtempSync(path.join(here, '.dsh-ops-fixture-'));
  const resolvedRoot = fs.realpathSync(fixtureRoot);
  const resolvedHere = fs.realpathSync(here);
  const relativeRoot = path.relative(resolvedHere, resolvedRoot);
  assert.ok(relativeRoot.startsWith('.dsh-ops-fixture-') && !relativeRoot.includes(path.sep));
  let readOnlyFile;
  try {
    const fixtureProfile = path.join(resolvedRoot, 'desktop');
    const plugin = path.join(fixtureProfile, 'node_modules', 'dsh-ops');
    fs.mkdirSync(path.join(plugin, 'runtime'), { recursive: true });
    readOnlyFile = path.join(plugin, 'runtime', 'readonly.exe');
    fs.writeFileSync(readOnlyFile, 'fixture runtime');
    fs.chmodSync(readOnlyFile, 0o444);
    const entry = { before: '1.0.0', target: '2.0.0' };
    const staged = prepareDshOpsBackup(fs, fixtureProfile, path.join(resolvedRoot, 'result.json'), entry, '1.0.0');
    assert.ok(fs.existsSync(path.join(fixtureProfile, '.agent-updater-dsh-ops-pending.json')));
    fs.renameSync(staged.source, staged.backup);
    readOnlyFile = path.join(staged.backup, 'runtime', 'readonly.exe');
    assert.equal(fs.readFileSync(readOnlyFile, 'utf8'), 'fixture runtime');
    assert.equal(fs.existsSync(plugin), false);
    assert.ok(fs.existsSync(path.join(path.dirname(staged.backup), 'backup-info.json')));
  } finally {
    if (readOnlyFile && fs.existsSync(readOnlyFile)) fs.chmodSync(readOnlyFile, 0o666);
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  }
});

test('dsh-ops upgrade preserves its old runtime on the profile volume before official add', async () => {
  const { result, commands, files } = await scenario({ dshOps: true });
  const entry = result.plugins.find(x => x.name === 'dsh-ops');
  assert.equal(result.outcome, 'success');
  assert.equal(entry.status, 'updated');
  assert.equal(entry.backupStaged, true);
  assert.match(entry.backupPath.replace(/\\/g, '/'), /\.agent-updater-dsh-ops-backups\/run-fixture\/dsh-ops$/);
  assert.equal(files.get(entry.backupPath.replace(/\\/g, '/') + '/runtime/readonly.exe'), 'preserved-runtime');
  assert.ok([...files.keys()].some(key => key.endsWith('/run-fixture/backup-info.json')));
  assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), false);
  assert.equal(entry.finalVerified, true);
  assert.equal(commands.find(x => actionOf(x) === 'Start').pendingMarkerPresent, true);
  assert.ok(commands.some(x => x.args.at(-1) === 'dsh-ops@2.0.0'));
  assert.ok(commands.findIndex(x => actionOf(x) === 'Stop') < commands.findIndex(x => x.args.at(-1) === 'dsh-ops@2.0.0'));
});

test('dsh-ops build approval warning retains backup marker and blocks all later installs', async () => {
  const { result, commands, files } = await scenario({ dshOps: true, needsDshOpsBuild: true });
  const entry = result.plugins.find(x => x.name === 'dsh-ops');
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(entry.status, 'needs-build-approval');
  assert.equal(entry.splitState, true);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 1);
  assert.equal(result.plugins.find(x => x.name === 'dsh-m').status, 'deferred');
  assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), true);
});

test('dsh-ops final readback drift or failed Desktop restart never clears marker', async () => {
  for (const option of [{ badDshOpsFinal: true }, { restartFails: true }, { restartExitFailed: true }]) {
    const { result, commands, files } = await scenario({ dshOps: true, ...option });
    const entry = result.plugins.find(x => x.name === 'dsh-ops');
    assert.equal(result.outcome, 'needs-attention');
    if (option.badDshOpsFinal) {
      assert.equal(entry.status, 'failed');
      assert.equal(entry.splitState, true);
      assert.equal(entry.finalVerified, undefined);
    }
    if (option.badDshOpsFinal) assert.equal(commands.some(x => actionOf(x) === 'Start'), false);
    else assert.equal(commands.find(x => actionOf(x) === 'Start').pendingMarkerPresent, true);
    assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), true);
  }
});

test('dsh-ops backup errors or links stop before installation and preserve the original tree', async () => {
  for (const option of [{ stageBackupFails: true }, { unsafeDshOpsLink: true }]) {
    const { result, commands, files } = await scenario({ dshOps: true, ...option });
    const entry = result.plugins.find(x => x.name === 'dsh-ops');
    assert.equal(result.outcome, 'needs-attention');
    assert.equal(entry.status, 'failed');
    assert.match(entry.reason, /backup failed/);
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
    assert.equal(files.get(profile + '/node_modules/dsh-ops/runtime/readonly.exe'), 'preserved-runtime');
    assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), false);
    assert.equal(result.plugins.find(x => x.name === 'dsh-m').status, 'deferred');
    assert.deepEqual(lifecycleActions(commands).filter(x => x !== 'Status'), ['Stop', 'Start']);
  }
});

test('dsh-ops install failure or mismatched lock retains backup and stops later updates', async () => {
  for (const option of [{ failedInstall: true }, { badDshOpsLock: true }]) {
    const { result, commands, files } = await scenario({ dshOps: true, ...option });
    const entry = result.plugins.find(x => x.name === 'dsh-ops');
    assert.equal(result.outcome, 'needs-attention');
    assert.equal(entry.status, 'failed');
    assert.equal(entry.splitState, true);
    assert.equal(files.get(entry.backupPath.replace(/\\/g, '/') + '/runtime/readonly.exe'), 'preserved-runtime');
    assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), true);
    assert.equal(commands.filter(x => x.args.includes('plugin')).length, 1);
    assert.equal(result.plugins.find(x => x.name === 'dsh-m').status, 'deferred');
  }
});

test('unresolved prior dsh-ops staging blocks all operations before stopping Desktop', async () => {
  const { result, commands, files } = await scenario({ dshOps: true, priorDshOpsMarker: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.match(result.reason, /Unresolved dsh-ops backup marker/);
  assert.equal(result.plugins.find(x => x.name === 'dsh-ops').status, 'failed');
  assert.match(result.plugins.find(x => x.name === 'dsh-ops').reason, /backup marker/);
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
  assert.deepEqual(lifecycleActions(commands), ['Status']);
  assert.equal(files.get(profile + '/node_modules/dsh-ops/runtime/readonly.exe'), 'preserved-runtime');
  assert.equal(files.has(profile + '/.agent-updater-dsh-ops-pending.json'), true);
});

test('dsh-ops is never staged during a check or when no upgrade is needed', async () => {
  for (const option of [{ checkOnly: true }, { allCurrent: true }]) {
    const { result, files } = await scenario({ dshOps: true, ...option });
    const entry = result.plugins.find(x => x.name === 'dsh-ops');
    assert.equal(entry.backupPath, undefined);
    assert.equal(files.get(profile + '/node_modules/dsh-ops/runtime/readonly.exe'), 'preserved-runtime');
  }
});

test('GitHub version alone does not prove the selected commit was installed', async () => {
  const { result } = await scenario({ missingShaReadback: true });
  const plugin = result.plugins.find(x => x.name === 'git-plugin');
  assert.equal(plugin.status, 'failed');
  assert.equal(plugin.splitState, true);
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(result.plugins.find(x => x.name === 'dsh-m').status, 'deferred');
});

test('changed local declaration stops further updates and records all remaining plugins', async () => {
  const { result, commands } = await scenario({ changedLocalDeclaration: true });
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 1);
  assert.equal(result.plugins.length, 4);
  assert.equal(result.plugins.find(x => x.name === 'dsh-m').status, 'deferred');
  assert.equal(result.plugins.find(x => x.name === 'git-plugin').splitState, true);
  assert.equal(result.plugins.find(x => x.name === 'local-plugin').status, 'unverified');
});

test('peer incompatibility remains blocked without an npm installation', async () => {
  const { result, commands } = await scenario({ checkOnly: true, incompatible: true });
  assert.equal(result.plugins.find(x => x.name === 'plugin').status, 'blocked');
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
});

test('selected version remains visible when its compatibility metadata is unavailable', async () => {
  const { result, commands } = await scenario({ checkOnly: true, metadataFailed: true });
  const plugin = result.plugins.find(x => x.name === 'plugin');
  assert.equal(plugin.status, 'unverified');
  assert.equal(plugin.target, '2.0.0');
  assert.equal(result.outcome, 'needs-attention');
  assert.equal(commands.filter(x => x.args.includes('plugin')).length, 0);
});
