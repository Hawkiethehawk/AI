// Web profile updater. Discovery is delegated to the installed dsh-m API;
// mutations use only the official dsh CLI and are gated on safe lifecycle state.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const market = require('./dsh-web-market.cjs');
const { protectedInstall } = require('./dsh-web-protected-install.cjs');
const snapshots = require('./dsh-web-snapshot.cjs');
const systemd = require('./dsh-web-systemd-adapter.cjs');
const { discoverGithubRelease } = require('./dsh-web-github-release.cjs');
const { preflightReleaseAsset } = require('./dsh-web-release-preflight.cjs');
const { verifyPurgeFileSource } = require('./dsh-web-purge-file-source.cjs');
const { webPeerVersion } = require('./dsh-web-peer-baseline.cjs');

const PROFILE = '/home/ubuntu/.dsh/profiles/web';
const DSH = '/home/ubuntu/.local/bin/dsh';
const HOST_MODULES = '/home/ubuntu/.local/opt/deepseek-harness-clean/node_modules';
const SERVICE = 'deepseek-harness.service';
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const now = () => new Date().toISOString();

function sanitized(value) {
  return String(value).replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/([?&](?:token|key|signature|auth)=)[^&\s]+/gi, '$1[redacted]');
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function installed(profile, name) {
  try { return readJson(path.join(profile, 'node_modules', name, 'package.json')); }
  catch { return null; }
}
function atomicJson(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function durableJson(file, value, exclusive = false) {
  const temp = file + '.' + process.pid + '.durable';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (exclusive) { fs.linkSync(temp, file); fs.unlinkSync(temp); }
  else fs.renameSync(temp, file);
  if (process.platform !== 'win32') { const fd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
}
function cleanupBatchSnapshot(profile, output, snapshotDir) {
  const runDir = fs.realpathSync(path.dirname(output));
  const expected = path.join(runDir, 'web-dsh-batch', 'web-dsh-snapshot');
  if (path.resolve(snapshotDir) !== expected || fs.realpathSync(snapshotDir) !== expected ||
      fs.lstatSync(snapshotDir).isSymbolicLink()) throw Error('Snapshot cleanup path is not the current batch');
  const recordFile = path.join(snapshotDir, 'snapshot.json');
  if (!fs.lstatSync(recordFile).isFile() || fs.lstatSync(recordFile).isSymbolicLink()) throw Error('Snapshot cleanup evidence is invalid');
  const record = readJson(recordFile);
  if (record.version !== 1 || record.profile !== fs.realpathSync(profile)) throw Error('Snapshot cleanup identity differs');
  const expectedNames = ['node_modules', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'snapshot.json'].sort();
  if (JSON.stringify(fs.readdirSync(snapshotDir).sort()) !== JSON.stringify(expectedNames)) throw Error('Unexpected snapshot contents; retained for review');
  fs.rmSync(snapshotDir, { recursive: true });
  if (process.platform !== 'win32') { const fd = fs.openSync(path.dirname(snapshotDir), 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  const evidence = { status: 'completed', snapshotDir, finishedAt: now() };
  durableJson(path.join(runDir, 'web-dsh-snapshot-cleanup.json'), evidence, true);
  return evidence;
}
function run(file, args, timeoutMs, env = {}) {
  return new Promise(resolve => {
    // Each command has its own Linux process group. On timeout terminate the
    // group, not merely its leader (which may have spawned pnpm descendants).
    const grouped = process.platform !== 'win32';
    const child = spawn(file, args, { env: { ...process.env, ...env }, detached: grouped, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, done = false;
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-12000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-12000); });
    const signal = sig => { try { if (grouped) process.kill(-child.pid, sig); else child.kill(sig); } catch {} };
    const interrupted = () => { signal('SIGTERM'); setTimeout(() => { signal('SIGKILL'); process.exit(143); }, 1000); };
    process.once('SIGTERM', interrupted);
    const timer = setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      setTimeout(() => { signal('SIGKILL'); finish(-1); }, 1000);
    }, Math.max(1, timeoutMs));
    const finish = (code, error) => {
      if (done) return; done = true; clearTimeout(timer); process.removeListener('SIGTERM', interrupted);
      stdout = sanitized(stdout); stderr = sanitized(stderr);
      resolve({ code: code ?? -1, timedOut, stdout, stderr, output: (stdout + '\n' + stderr).slice(-12000),
        error: error ? sanitized(error.message) : undefined });
    };
    child.on('error', error => finish(-1, error));
    child.on('close', code => { if (!timedOut) finish(code); });
  });
}
function safePackageName(name) {
  return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
}
function defaultVersion(profile, name) { return installed(profile, name)?.version || null; }
function nodePackageVersion(profile, name) {
  if (!safePackageName(name)) return null;
  for (const root of [path.join(profile, 'node_modules'), HOST_MODULES]) {
    try { return readJson(path.join(root, name, 'package.json')).version || null; } catch {}
  }
  return null;
}
function verifyPeerContract(metadata, profile, semver, context = {}) {
  const api = context.api || createRequire(path.join(HOST_MODULES, '@deepseek-ai', 'dsh-app-boot', 'package.json'))('@deepseek-ai/dsh-app-boot');
  if (typeof api.getDshRuntimeVersion !== 'function' || typeof api.evaluatePluginCompatibility !== 'function') {
    throw new Error('Official DSH compatibility API is unavailable');
  }
  const runtimeVersion = api.getDshRuntimeVersion();
  if (!runtimeVersion || !semver.valid(runtimeVersion)) throw new Error('DSH runtime version is unavailable');
  // Use the installed host's own compatibility rules, with no exemptions.
  // In particular its engine rule takes precedence and includes prereleases.
  const manifest = { ...metadata, name: metadata.name || context.name };
  const issue = api.evaluatePluginCompatibility(manifest, {}, runtimeVersion);
  if (issue) throw Object.assign(new Error('Official DSH runtime compatibility requirement is not satisfied'),
    { code: 'DSH_OFFICIAL_INCOMPATIBLE' });
  const auxiliaryPeers = [];
  const auxiliaryPeerEvidence = [];
  for (const [name, range] of Object.entries(metadata.peerDependencies || {})) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-') || metadata.peerDependenciesMeta?.[name]?.optional) continue;
    const browserContext = metadata?.dsh?.client?.platform === 'web' && ['react', 'react-dom'].includes(name);
    const browserPeer = browserContext
      ? webPeerVersion(metadata, name, { packageName: context.name, io: context.webPeerIo }) : null;
    const actual = browserContext ? browserPeer?.version
      : (context.nodePackageVersion || nodePackageVersion)(profile, name);
    if (!safePackageName(name) || !actual || !semver.valid(actual) || typeof range !== 'string' ||
        !semver.validRange(range) || !semver.satisfies(actual, range)) {
      auxiliaryPeers.push(safePackageName(name) ? name : '[invalid peer name]');
    } else if (browserPeer) auxiliaryPeerEvidence.push({ name, range, ...browserPeer });
  }
  return { runtimeVersion, official: 'compatible', auxiliaryPeers, auxiliaryPeerEvidence };
}
function remaining(deadline, max) { return Math.max(1, Math.min(max, deadline - Date.now())); }
function summarizeOutcome(result, { manualHealthWarning = false } = {}) {
  const safe = new Set(['updated', 'unchanged', 'local-kept', 'kept-compatible', 'update-available']);
  const warnings = result.plugins.filter(p => p.status === 'kept-compatible').map(p => ({
    name: p.name, status: 'candidate-blocked', reason: p.reason, candidateVersion: p.blockedCandidate?.version
  }));
  const blocking = result.peerWarnings.length > 0 || result.pendingRestart === true ||
    result.plugins.some(p => !safe.has(p.status)) || (result.serviceHealth && result.serviceHealth.ready !== true);
  let healthWarning;
  if (result.serviceHealth && result.serviceHealth.pluginHealth !== 'verified') {
    if (manualHealthWarning === true && result.serviceHealth.pluginHealth === 'unverified' &&
        result.serviceHealth.ready === true && !blocking) {
      warnings.push({ name: 'dsh-web-plugin-health', status: 'manual-acceptance-pending',
        reason: 'Plugin interactive acceptance remains pending' });
    } else {
      healthWarning = { name: 'dsh-web-plugin-health', status: 'unverified',
        reason: 'Plugin loading and interactive health were not verified' };
    }
  }
  return { warnings, healthWarning, outcome: blocking || healthWarning ? 'needs-attention'
    : warnings.length ? 'success-with-warnings' : 'success' };
}
function outcomeExitCode(outcome) { return ['success', 'success-with-warnings'].includes(outcome) ? 0 : 1; }
async function packageMetadata(target, deadline) {
  const env = { npm_config_registry: 'https://registry.npmjs.org/', NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    GIT_TERMINAL_PROMPT: '0', CI: 'true', NO_COLOR: '1' };
  let result;
  if (target.kind === 'npm') {
    result = await run('/usr/bin/npm', ['view', target.spec, 'name', 'version', 'engines', 'peerDependencies',
      'peerDependenciesMeta', 'dsh', 'exports', '--json', '--registry=https://registry.npmjs.org/', '--fetch-retries=1',
      '--fetch-timeout=25000'], remaining(deadline, 40000), env);
  } else {
    const url = 'https://raw.githubusercontent.com/' + target.repo + '/' + target.sha + '/package.json';
    result = await run('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--proto', '=https', '--max-time', '30', url],
      remaining(deadline, 35000), env);
  }
  if (result.code !== 0 || result.timedOut) throw new Error('Official package metadata unavailable');
  let metadata;
  try { metadata = JSON.parse(result.stdout); } catch { throw new Error('Official package metadata invalid'); }
  if (typeof metadata === 'string') metadata = { version: metadata };
  if (!metadata || typeof metadata !== 'object' || metadata.version !== target.version) {
    throw new Error('Official package version metadata mismatch');
  }
  return metadata;
}
function profileSnapshot(profile, dir, versions) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml']) {
    const source = path.join(profile, name);
    if (fs.existsSync(source)) { fs.copyFileSync(source, path.join(dir, name), fs.constants.COPYFILE_EXCL); fs.chmodSync(path.join(dir, name), 0o600); }
  }
  atomicJson(path.join(dir, 'installed-versions.json'), versions);
}
async function inactiveGuard(profile, deadline) {
  const state = await run('/usr/bin/systemctl', ['show', SERVICE, '--property=ActiveState', '--value'], remaining(deadline, 10000));
  if (state.code !== 0 || state.timedOut || state.output.trim() !== 'inactive') {
    return { safe: false, reason: 'Web service is active or its inactive state cannot be verified; concurrent sessions are protected' };
  }
  let processes;
  try { processes = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)); }
  catch { return { safe: false, reason: 'Cannot inspect Web process state' }; }
  for (const pid of processes) {
    if (+pid === process.pid || +pid === process.ppid) continue;
    let cmd;
    try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' '); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      return { safe: false, reason: 'Cannot verify all process states' };
    }
    if (cmd.includes('/@deepseek-ai/dsh/lib/bin.js') && /(?:^|\s)(?:web|--profile\s+web)(?:\s|$)/.test(cmd)) {
      return { safe: false, reason: 'A DSH Web process is still running' };
    }
  }
  return { safe: true };
}
function availableBytes(profile) {
  const stat = fs.statfsSync(profile, { bigint: true });
  const value = stat.bavail * stat.bsize;
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}
function preserveLocalDependencies(before, after, exceptions = new Set()) {
  return Object.entries(before || {}).filter(([name, spec]) => market.localSource(spec) && !exceptions.has(name))
    .every(([name, spec]) => after?.[name] === spec);
}
function otherDeclarationsIntact(before, after, target) {
  const original = Object.keys(before || {}).filter(name => name !== target).sort();
  const current = Object.keys(after || {}).filter(name => name !== target).sort();
  return JSON.stringify(original) === JSON.stringify(current) && original.every(name => before[name] === after[name]);
}
function configurationMetadata(profile) {
  return Object.fromEntries(['cordis.yml', 'cordis.patch.yml'].map(name => {
    const file = path.join(profile, name);
    try { const s = fs.lstatSync(file); return [name, { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino, dev: s.dev, mode: s.mode }]; }
    catch (error) { if (error.code === 'ENOENT') return [name, null]; throw error; }
  }));
}
function readWorkspace(profile) {
  const file = path.join(profile, 'pnpm-workspace.yaml'), st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024) throw Error('Workspace file is unavailable');
  return fs.readFileSync(file);
}
function workspaceChange(before, after, name, version, yaml, semver) {
  if (!Buffer.isBuffer(before) || !Buffer.isBuffer(after)) return { ok: false, code: 'workspace_unreadable' };
  if (before.equals(after)) return { ok: true };
  if (!safePackageName(name) || semver.valid(version) !== version) return { ok: false, code: 'workspace_target_unverified' };
  const oldText = before.toString('utf8'), newText = after.toString('utf8');
  if (!Buffer.from(oldText).equals(before) || !Buffer.from(newText).equals(after)) return { ok: false, code: 'workspace_invalid_encoding' };
  try {
    const parseItems = text => {
      const doc = yaml.parseDocument(text, { uniqueKeys: true });
      if (doc.errors.length || doc.warnings.length || !yaml.isMap(doc.contents)) throw Error('invalid');
      const seq = doc.get('minimumReleaseAgeExclude', true);
      if (!yaml.isSeq(seq) || seq.items.some(item => !yaml.isScalar(item) || typeof item.value !== 'string')) throw Error('invalid');
      return seq.items;
    };
    const oldItems = parseItems(oldText), newItems = parseItems(newText);
    const oldTarget = oldItems.filter(item => item.value.startsWith(name + '@'));
    const newTarget = newItems.filter(item => item.value.startsWith(name + '@'));
    const exactVersions = node => {
      const values = node.value.slice(name.length + 1).split(/\s*\|\|\s*/);
      if (!values.length || values.some(v => semver.valid(v) !== v) || new Set(values).size !== values.length) throw Error('invalid');
      return values;
    };
    // pnpm may add a new sequence line rather than extending an old scalar.
    if (newItems.length === oldItems.length + 1) {
      const added = newItems.filter(item => item.value === name + '@' + version);
      if (added.length !== 1 || oldTarget.some(item => exactVersions(item).includes(version))) return { ok: false, code: 'workspace_target_change_invalid' };
      const node = added[0], index = newItems.indexOf(node);
      if (!Array.isArray(node.range) || JSON.stringify(newItems.filter((_, i) => i !== index).map(item => item.value)) !==
          JSON.stringify(oldItems.map(item => item.value))) return { ok: false, code: 'workspace_other_change' };
      const lineStart = newText.lastIndexOf('\n', node.range[0] - 1) + 1;
      const nextNewline = newText.indexOf('\n', node.range[1]);
      const lineEnd = nextNewline < 0 ? newText.length : nextNewline + 1;
      const prefix = newText.slice(lineStart, node.range[0]), raw = newText.slice(node.range[0], node.range[1]);
      const suffix = newText.slice(node.range[1], lineEnd);
      if (!/^[ \t]*-[ \t]+$/.test(prefix) || /[\r\n]/.test(raw) || !/^[ \t]*(?:\r?\n)?$/.test(suffix) ||
          newText.slice(0, lineStart) + newText.slice(lineEnd) !== oldText) return { ok: false, code: 'workspace_other_change' };
      return { ok: true, code: 'workspace_target_entry_added' };
    }
    if (oldTarget.length !== 1 || newTarget.length !== 1 || !Array.isArray(oldTarget[0].range) || !Array.isArray(newTarget[0].range)) throw Error('invalid');
    const a = { node: oldTarget[0], values: exactVersions(oldTarget[0]) }, b = { node: newTarget[0], values: exactVersions(newTarget[0]) };
    if (a.values.includes(version) || JSON.stringify(b.values) !== JSON.stringify([...a.values, version])) return { ok: false, code: 'workspace_target_change_invalid' };
    const oldOutside = oldText.slice(0, a.node.range[0]) + oldText.slice(a.node.range[1]);
    const newOutside = newText.slice(0, b.node.range[0]) + newText.slice(b.node.range[1]);
    if (oldOutside !== newOutside) return { ok: false, code: 'workspace_other_change' };
    return { ok: true, code: 'workspace_target_exclusion_added' };
  } catch { return { ok: false, code: 'workspace_structure_unverified' }; }
}
function verifyReleaseLock(manifest, lock, name, target, actual) {
  if (name !== 'dsh-purge-community' || target?.kind !== 'github-release' ||
      !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(target.version || '') ||
      target.spec !== 'https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v' + target.version + '/dsh-purge-community-' + target.version + '.tgz' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(target.integrity || '') ||
      Buffer.from(target.integrity.slice(7), 'base64').toString('base64') !== target.integrity.slice(7)) return false;
  const entry = lock?.importers?.['.']?.dependencies?.[name];
  const pkg = lock?.packages?.[name + '@' + target.spec];
  return actual === target.version && manifest.dependencies?.[name] === target.spec &&
    entry?.specifier === target.spec && entry?.version === target.spec &&
    pkg?.resolution?.tarball === target.spec && pkg?.resolution?.integrity === target.integrity;
}
function verifyInstalled(profile, name, target) {
  const manifest = readJson(path.join(profile, 'package.json'));
  const actual = defaultVersion(profile, name);
  const requireFromProfile = createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'));
  const yaml = requireFromProfile('yaml');
  const lock = yaml.parse(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'));
  if (target.kind === 'github-release') {
    return verifyReleaseLock(manifest, lock, name, target, actual);
  }
  if (target.kind === 'github') {
    return actual === target.version && manifest.dependencies?.[name] === target.spec &&
      market.installedCommit(lock, name, target) === target.sha;
  }
  const entry = lock?.importers?.['.']?.dependencies?.[name];
  return actual === target.version && manifest.dependencies?.[name] === target.version &&
    entry?.specifier === target.version && entry?.version?.split('(')[0] === target.version;
}

async function runWebUpdate(options, overrides = {}) {
  const profile = options.profile || PROFILE, output = options.output, deadline = options.deadline;
  const pending = options.pending || path.resolve(path.dirname(output), '../..', 'web-dsh-pending.json');
  const pendingRestart = options.pendingRestart || path.resolve(path.dirname(output), '../..', 'web-dsh-pending-restart.json');
  const io = { discover: market.discover, selectTarget: market.selectTarget, packageMetadata, verifyPeerContract,
    availableBytes, inactiveGuard, profileSnapshot, verifyInstalled, version: defaultVersion, run,
    protectedInstall, createSnapshot: snapshots.createSnapshot, restoreSnapshot: snapshots.restoreSnapshot,
    acquireLifecycle: systemd.acquireLifecycle, discoverGithubRelease, preflightReleaseAsset, verifyPurgeFileSource, ...overrides };
  const retainedContract = (name, before, semver) => {
    const current = installed(profile, name);
    if (!current || current.name !== name || current.version !== before || io.version(profile, name) !== before) {
      throw Error('Installed package identity or version changed');
    }
    const contract = io.verifyPeerContract(current, profile, semver, { name });
    if (contract?.official !== 'compatible' || !Array.isArray(contract.auxiliaryPeers) || contract.auxiliaryPeers.length) {
      throw Error('Installed auxiliary peer contract is unverified');
    }
    return { official: contract.official, runtimeVersion: contract.runtimeVersion,
      auxiliaryPeerEvidence: contract.auxiliaryPeerEvidence || [] };
  };
  const result = { schema: 1, profile: 'web', mode: options.checkOnly ? 'check-only' : 'apply',
    startedAt: now(), finishedAt: null, outcome: 'running', pendingRestart: fs.existsSync(pendingRestart), plugins: [],
    sources: { npm: 'https://registry.npmjs.org/', catalog: 'https://raw.githubusercontent.com/iasiv5/dsh-m/main/registry.json' } };
  const save = () => atomicJson(output, result);
  save();
  try {
    if (fs.existsSync(pending)) {
      result.plugins.push({ name: 'dsh-web', status: 'failed', reason: 'An earlier plugin operation is unfinished; inspect its journal before continuing', finishedAt: now() });
      throw new Error('An earlier plugin operation is unfinished; inspect its journal before continuing');
    }
    if (!options.checkOnly && fs.existsSync(pendingRestart)) throw new Error('Earlier restart health is unverified; review before updating');
    const manifest = readJson(path.join(profile, 'package.json'));
    const dependencies = manifest.dependencies || {};
    const semver = io.semver || createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'))('semver');
    const discovered = await io.discover({ profileDir: profile, deadlineMs: Math.min(60000, remaining(deadline, 60000)) });
    result.discovery = { provider: 'dsh-m', status: discovered.complete ? 'verified' : 'unverified',
      profileDir: discovered.profileDir, registry: discovered.registry, complete: discovered.complete };
    if (!discovered.complete || path.resolve(discovered.profileDir) !== path.resolve(profile)) {
      throw new Error('dsh-m inventory is incomplete or the profile identity differs');
    }
    const byName = new Map(discovered.items.map(item => [item.pkg, item]));
    const names = Object.keys(dependencies).sort((a, b) => a === 'dsh-m' ? 1 : b === 'dsh-m' ? -1 : a.localeCompare(b));
    const targets = new Map(), plans = [], peerWarnings = [], verifiedLocalMigrations = new Set();
    let stopped = false, journalOwned = false, batchSnapshotDir = null, batchServiceRestored = false;
    for (const name of names) {
      const source = dependencies[name];
      const isPurgeFile = name === 'dsh-purge-community' && typeof source === 'string' && source.startsWith('file:');
      const entry = { name, startedAt: now(), before: io.version(profile, name), status: 'checking' };
      result.plugins.push(entry); save();
      try {
        if (market.localSource(source) && !isPurgeFile) { entry.status = entry.before ? 'local-kept' : 'unverified'; continue; }
        if (!byName.has(name)) { entry.status = 'unverified'; entry.reason = 'Plugin source or dsh-m inventory is unverified'; continue; }
        if (stopped) { entry.status = 'deferred'; entry.reason = 'Earlier plugin operation left an unsafe or uncertain state'; continue; }
        if (Date.now() >= deadline - 240000) { entry.status = 'deferred'; entry.reason = 'Update deadline reserves recovery time'; continue; }
        if (!safePackageName(name) || !entry.before) throw new Error('Installed package name or version is unverified');
        let target, compatibility, sourceProof;
        if (name === 'dsh-purge-community' && typeof source === 'string' && (isPurgeFile || source.startsWith('https://github.com/'))) {
          let installedUrl = source;
          if (isPurgeFile) {
            sourceProof = await io.verifyPurgeFileSource({ source, installedVersion: entry.before, deadline: Math.min(deadline - 240000, Date.now() + 60000) });
            const expectedInstalledUrl = 'https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v' + entry.before + '/dsh-purge-community-' + entry.before + '.tgz';
            if (!sourceProof?.verified || sourceProof.version !== entry.before || sourceProof.evidence !== 'github-tag-asset-digest' ||
                !/^[0-9a-f]{64}$/.test(sourceProof.digest || '') || sourceProof.installedUrl !== expectedInstalledUrl) {
              entry.status = 'unverified'; entry.reason = 'Installed local artifact official source is unverified'; continue;
            }
            installedUrl = sourceProof.installedUrl;
            entry.sourceEvidence = { provider: sourceProof.evidence, sha256: sourceProof.digest };
          }
          const candidate = await io.discoverGithubRelease({ installedUrl, currentVersion: entry.before, deadline: Math.min(deadline - 240000, Date.now() + 60000) });
          const expectedUrl = 'https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v' + candidate.version + '/dsh-purge-community-' + candidate.version + '.tgz';
          if (candidate.source?.repository !== 'kingcharleslzy-ai/dsh-purge' || candidate.assetUrl !== expectedUrl ||
              candidate.installedVersion !== entry.before || semver.valid(candidate.version) !== candidate.version ||
              semver.prerelease(candidate.version) || semver.lt(candidate.version, entry.before) ||
              candidate.updateAvailable !== semver.gt(candidate.version, entry.before)) {
            throw new Error('Official release candidate identity is unverified');
          }
          entry.selection = { provider: 'github-release', kind: 'github-release', version: candidate.version };
          if (!candidate.updateAvailable) { entry.target = candidate.version; entry.status = 'unchanged'; continue; }
          const checked = await io.preflightReleaseAsset({ candidate, deadline: Math.min(deadline - 240000, Date.now() + 60000), profile, semver,
            verifyPeerContract: (metadata, p, s) => { compatibility = io.verifyPeerContract(metadata, p, s, { name }); return compatibility; } });
          if (checked.status !== 'preflight-passed' || checked.version !== candidate.version || checked.assetUrl !== expectedUrl ||
              !/^sha512-[A-Za-z0-9+/]{86}==$/.test(checked.integrity || '') ||
              Buffer.from(checked.integrity.slice(7), 'base64').toString('base64') !== checked.integrity.slice(7) ||
              compatibility?.official !== 'compatible' ||
              !['github-api-digest', 'github-release-checksums'].includes(checked.evidence)) {
            entry.status = 'deferred'; entry.reason = 'Official release asset or digest is unverified'; continue;
          }
          target = { kind: 'github-release', version: checked.version, spec: checked.assetUrl, integrity: checked.integrity };
          entry.selection.evidence = checked.evidence;
        } else {
          const selected = io.selectTarget(name, source, entry.before, byName.get(name), semver);
          entry.selection = { provider: 'dsh-m', kind: selected.kind, version: selected.version, sha: selected.sha };
          if (!selected.needsUpdate) { entry.target = selected.version || entry.before; entry.status = 'unchanged'; continue; }
          const metadata = await io.packageMetadata(selected, deadline);
          target = { ...selected, version: selected.version || metadata.version };
          if (metadata.version !== target.version || metadata.name !== name) {
            throw new Error('Official package identity or version mismatch');
          }
          if (!semver.valid(target.version) || semver.prerelease(target.version) || semver.lt(target.version, entry.before)) {
            throw new Error('Official target version is invalid, prerelease, or a downgrade');
          }
          compatibility = io.verifyPeerContract(metadata, profile, semver, { name });
        }
        if (compatibility?.official) entry.compatibility = { official: compatibility.official, runtimeVersion: compatibility.runtimeVersion,
          auxiliaryPeerEvidence: compatibility.auxiliaryPeerEvidence || [] };
        if (compatibility?.auxiliaryPeers?.length) peerWarnings.push({ name, peers: compatibility.auxiliaryPeers });
        entry.target = target.version;
        if (options.checkOnly) { entry.status = 'update-available'; continue; }
        entry.status = 'planned'; plans.push({ name, source, target, entry, sourceProof });
      } catch (error) {
        entry.status = 'unverified'; entry.reason = sanitized(error.message);
        if (error.code === 'DSH_OFFICIAL_INCOMPATIBLE' && !entry.installStartedAt && entry.selection?.version) {
          entry.blockedCandidate = { version: entry.selection.version, reason: 'official-runtime-incompatible' };
          try {
            entry.compatibility = retainedContract(name, entry.before, semver);
            entry.status = 'kept-compatible';
            entry.reason = 'Incompatible newer candidate skipped; installed version compatibility and required peers verified';
          } catch {
            entry.reason = 'Incompatible candidate skipped; installed version compatibility or required peers remain unverified';
          }
        }
        if (entry.installStartedAt) { entry.status = 'failed'; entry.splitState = true; stopped = true; result.pendingRestart = true; }
      } finally { entry.finishedAt = now(); save(); }
    }
    if (plans.length) {
      const free = io.availableBytes(profile);
      if (free < MIN_FREE_BYTES) {
        for (const plan of plans) { plan.entry.status = 'deferred'; plan.entry.reason = 'Insufficient free space for safe plugin update'; }
      } else {
        const operationDir = path.join(path.dirname(output), 'web-dsh-batch');
        fs.mkdirSync(operationDir, { mode: 0o700 });
        const beforeConfig = configurationMetadata(profile);
        const outcome = await io.protectedInstall({ profile, runDir: operationDir,
          budgets: { freeBytes: free, updateBudgetBytes: 512 * 1024 * 1024, reserveBytes: 512 * 1024 * 1024 },
          acquire: () => io.acquireLifecycle({ profile, deadline, output, pending }),
          createSnapshot: args => io.createSnapshot({ ...args, freeBytes: io.availableBytes(profile) }),
          restoreSnapshot: io.restoreSnapshot,
          journal: step => {
            const record = { schema: 1, profile, unit: 'deepseek-harness.service', worker: 'agent-updater.service',
              outputFile: output, plugins: plans.map(p => p.name), updatedAt: now(), ...step };
            durableJson(pending, record, !journalOwned); journalOwned = true;
          },
          apply: async () => {
            for (const plan of plans) {
              const { name, source, target, entry } = plan;
              if (Date.now() >= deadline - 240000) { entry.status = 'deferred'; entry.reason = 'Update deadline reserves 240 seconds for recovery'; continue; }
              if (io.availableBytes(profile) < 1024 * 1024 * 1024) {
                entry.status = 'deferred'; entry.reason = 'Update and free-space reserves are no longer available'; continue;
              }
              const guard = await io.inactiveGuard(profile, deadline);
              const beforeManifest = readJson(path.join(profile, 'package.json'));
              if (!guard.safe || beforeManifest.dependencies?.[name] !== source || io.version(profile, name) !== entry.before) {
                entry.status = 'failed'; entry.reason = 'Service or plugin state changed before install'; return { ok: false };
              }
              if (plan.sourceProof) {
                const again = await io.verifyPurgeFileSource({ source, installedVersion: entry.before, deadline: Math.min(deadline - 240000, Date.now() + 60000) });
                if (!again?.verified || again.version !== entry.before || again.digest !== plan.sourceProof.digest ||
                    again.installedUrl !== plan.sourceProof.installedUrl || again.evidence !== 'github-tag-asset-digest') {
                  entry.status = 'unverified'; entry.failureChecks = ['installed_source_unverified'];
                  entry.reason = 'Installed local artifact official source is unverified'; return { ok: false };
                }
              }
              const versions = Object.fromEntries(Object.keys(beforeManifest.dependencies || {}).map(pkg => [pkg, io.version(profile, pkg)]));
              const beforeCordis = configurationMetadata(profile);
              let beforeWorkspace;
              try { beforeWorkspace = readWorkspace(profile); }
              catch { entry.status = 'failed'; entry.failureChecks = ['workspace_read_before']; entry.reason = 'Verification failed: workspace_read_before'; return { ok: false }; }
              entry.status = 'installing'; entry.installStartedAt = now(); save();
              const update = await io.run(DSH, ['plugin', '--profile', 'web', 'add', '--save-exact', target.spec],
                remaining(deadline - 240000, 120000), { CI: 'true', NO_COLOR: '1', npm_config_registry: 'https://registry.npmjs.org/',
                  NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/', GIT_TERMINAL_PROMPT: '0' });
              entry.exitCode = update.code; entry.timedOut = update.timedOut; entry.after = io.version(profile, name);
              if (/(?:unmet peer|issues with peer dependencies|overriding peer dependency)/i.test(update.output || '')) {
                peerWarnings.push({ name, peers: ['package-manager peer warning; details unverified'] });
              }
              const after = readJson(path.join(profile, 'package.json'));
              const postGuard = await io.inactiveGuard(profile, deadline);
              const othersOk = Object.entries(versions).filter(([pkg]) => pkg !== name).every(([pkg, version]) => io.version(profile, pkg) === version);
              const failed = [];
              if (update.code !== 0) failed.push('cli_exit_nonzero');
              if (update.timedOut) failed.push('cli_timeout');
              if (!postGuard.safe) failed.push('service_state_or_concurrency');
              if (!othersOk) failed.push('other_plugin_version_changed');
              const afterCordis = configurationMetadata(profile);
              if (JSON.stringify(beforeCordis) !== JSON.stringify(afterCordis) || JSON.stringify(beforeConfig) !== JSON.stringify(afterCordis)) failed.push('cordis_metadata_changed');
              try {
                const afterWorkspace = readWorkspace(profile);
                const change = beforeWorkspace.equals(afterWorkspace) ? { ok: true } : workspaceChange(beforeWorkspace, afterWorkspace, name, target.version,
                  io.yaml || createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'))('yaml'), semver);
                if (!change.ok) failed.push(change.code);
                else if (change.code) entry.workspaceChange = change.code;
              } catch { failed.push('workspace_read_or_parse_failed'); }
              if (!otherDeclarationsIntact(beforeManifest.dependencies, after.dependencies, name)) failed.push('other_manifest_changed');
              const allowedLocal = new Set(verifiedLocalMigrations);
              if (plan.sourceProof) allowedLocal.add(name);
              if (!preserveLocalDependencies(dependencies, after.dependencies, allowedLocal)) failed.push('local_source_changed');
              try { if (!io.verifyInstalled(profile, name, target)) failed.push('installed_state_mismatch'); }
              catch { failed.push('installed_state_unverified'); }
              if (/ignored build scripts|unreviewed build scripts|needs.?build|build-blocked/i.test(update.output || '')) failed.push('build_approval_required');
              if (failed.length) {
                entry.status = 'failed'; entry.failureChecks = failed; entry.reason = 'Verification failed: ' + failed.join(', '); entry.finishedAt = now(); save(); return { ok: false };
              }
              if (plan.sourceProof) verifiedLocalMigrations.add(name);
              entry.status = 'updated'; entry.finishedAt = now(); save();
            }
            return { ok: true };
          },
          verify: async batch => batch.ok === true && plans.filter(p => p.entry.status === 'updated').every(p => io.verifyInstalled(profile, p.name, p.target))
        });
        batchSnapshotDir = outcome.snapshotDir; batchServiceRestored = outcome.serviceRestored === true;
        if (outcome.serviceHealth) result.serviceHealth = outcome.serviceHealth;
        for (const plan of plans) {
          const entry = plan.entry; entry.backupDir = outcome.snapshotDir;
          if (outcome.status === 'deferred') { entry.status = 'deferred'; entry.reason = outcome.reason; }
          else if (outcome.status === 'failed') {
            if (entry.status === 'updated') { entry.status = outcome.rolledBack ? 'rolled-back' : 'failed'; entry.reason = outcome.rolledBack ? 'Batch was rolled back' : 'Batch state is uncertain'; }
            else if (entry.status === 'installing') { entry.status = 'failed'; entry.reason = sanitized(outcome.reason || 'Install failed'); }
            else if (entry.status === 'planned') { entry.status = 'deferred'; entry.reason = sanitized(outcome.reason || 'Batch stopped after an earlier failure'); }
            entry.rolledBack = outcome.rolledBack;
            entry.splitState = outcome.installStarted && (!outcome.rolledBack || (entry.failureChecks || []).includes('cordis_metadata_changed'));
          } else if (entry.status === 'updated') targets.set(plan.name, plan.target);
          entry.finishedAt = now();
        }
        if (outcome.status === 'failed') {
          stopped = true;
          if (!outcome.serviceRestored) { result.pendingRestart = true; atomicJson(pendingRestart, { pendingRestart: true, sourceRun: output, since: now() }); }
        }
      }
    }
    for (const entry of result.plugins) {
      entry.current = io.version(profile, entry.name);
      if (['updated', 'unchanged', 'local-kept', 'kept-compatible'].includes(entry.status) && entry.current !== (entry.after || entry.before)) {
        entry.status = 'unverified'; entry.reason = 'Final installed-version readback differs';
      }
      if (entry.status === 'kept-compatible') {
        try { entry.compatibility = retainedContract(entry.name, entry.before, semver); }
        catch { entry.status = 'unverified'; entry.reason = 'Final retained-version compatibility or required peer readback failed'; }
      }
    }
    let finalVerified = !stopped;
    for (const [name, target] of targets) {
      const entry = result.plugins.find(item => item.name === name);
      try {
        if (entry?.status !== 'updated' || !io.verifyInstalled(profile, name, target) ||
            !preserveLocalDependencies(dependencies, readJson(path.join(profile, 'package.json')).dependencies, verifiedLocalMigrations)) {
          if (entry?.status === 'updated') { entry.status = 'unverified'; entry.reason = 'Final manifest/lock/version readback differs'; }
          finalVerified = false;
        }
      } catch { if (entry) { entry.status = 'unverified'; entry.reason = 'Final manifest/lock/version readback failed'; } finalVerified = false; }
    }
    result.peerWarnings = peerWarnings.map(warning => ({ name: warning.name, status: 'unverified',
      reason: 'Non-DSH peer context unverified: ' + warning.peers.join(', ') }));
    Object.assign(result, summarizeOutcome(result, options));
    const attemptedVerified = plans.filter(p => p.entry.installStartedAt).every(p => p.entry.status === 'updated');
    if (batchSnapshotDir && batchServiceRestored && result.serviceHealth?.ready === true && finalVerified && attemptedVerified && !result.pendingRestart) {
      try { result.snapshotCleanup = cleanupBatchSnapshot(profile, output, batchSnapshotDir); }
      catch (error) { result.snapshotCleanup = { status: 'unverified', reason: sanitized(error.message) }; result.outcome = 'needs-attention'; finalVerified = false; }
    }
    if (journalOwned && finalVerified) fs.unlinkSync(pending);
  } catch (error) {
    result.outcome = 'needs-attention'; result.reason = sanitized(error.message);
    if (error.registryDiagnostic) result.discovery = { provider: 'dsh-m', status: 'unverified', diagnostic: error.registryDiagnostic };
  }
  result.finishedAt = now(); save();
  return result;
}

if (require.main === module) {
  const args = process.argv.slice(2), value = key => args[args.indexOf(key) + 1];
  const output = value('--output'), deadline = Number(value('--deadline'));
  const runDir = process.env.AGENT_UPDATER_RUN_DIR;
  if (!output || !runDir || path.resolve(path.dirname(output)) !== path.resolve(runDir) || !Number.isFinite(deadline)) {
    console.error('A valid updater run directory, output and deadline are required'); process.exitCode = 1;
  } else {
    try {
      if (process.platform !== 'linux') throw new Error('DSH Web updater requires Linux');
      const realRunDir = fs.realpathSync(runDir);
      if (realRunDir !== path.resolve(runDir)) throw new Error('Updater run directory must not be a link');
      const lock = readJson(path.resolve(runDir, '../..', 'run.lock'));
      if (lock.pid !== process.ppid || lock.runId !== path.basename(runDir)) throw new Error('Updater lock ownership cannot be verified');
      const cache = path.join(runDir, 'web-dshm-cache');
      fs.mkdirSync(cache, { mode: 0o700 });
      if (fs.lstatSync(cache).isSymbolicLink() || fs.realpathSync(cache) !== path.resolve(cache)) throw new Error('Web discovery cache is not isolated');
      process.env.DSHM_CACHE_DIR = cache;
      process.env.DSHM_NPM_REGISTRY = 'https://registry.npmjs.org/';
      process.env.DSHM_MIRROR_SYNC = '0'; process.env.DSHM_COMMUNITY_CATALOG = '0';
      runWebUpdate({ output, deadline, checkOnly: args.includes('--check-only'),
        manualHealthWarning: args.includes('--manual-health-warning') }).then(result => {
        console.log('DSH-WEB-END ' + result.outcome);
        process.exitCode = outcomeExitCode(result.outcome);
      }).catch(error => { console.error(sanitized(error.message)); process.exitCode = 1; });
    } catch (error) { console.error(sanitized(error.message)); process.exitCode = 1; }
  }
}

module.exports = { runWebUpdate, verifyPeerContract, summarizeOutcome, outcomeExitCode, verifyReleaseLock, workspaceChange, preserveLocalDependencies, otherDeclarationsIntact, inactiveGuard, durableJson, MIN_FREE_BYTES };
