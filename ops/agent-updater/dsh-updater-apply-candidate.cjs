// Run with ELECTRON_RUN_AS_NODE=1 so bundled host package metadata stays readable.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const { OFFICIAL_NPM_REGISTRY, DSHM_GITHUB_REGISTRY, localSource, selectTarget, installedCommit } = require('./dsh-market.cjs');
const { prepareDshOpsBackup } = require('./dsh-ops-backup.cjs');
const { resolveHostLayout } = require('./dsh-host-layout.cjs');
const { loadHostCompatibility } = require('./dsh-host-compat.cjs');
const { buildProviderCommand } = require('./dsh-provider-command-candidate.cjs');
const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
const outputFile = option('--output');
if (!outputFile) throw new Error('--output is required');
const restartMarker = path.resolve(path.dirname(outputFile), '../..', 'pending-restart.json');
const bootstrapMarker = path.resolve(path.dirname(outputFile), '../..', 'pending-desktop-bootstrap.json');
const deadline = Number(option('--deadline')) || Date.now() + 720000;
const checkOnly = args.includes('--check-only');
// Disabled until interruption recovery and all discovery/report output are verified.
const RECOVERY_VERIFIED = false;
const profile = 'C:/Users/cy/.dsh/profiles/desktop';
const dshOpsPending = path.join(profile, '.agent-updater-dsh-ops-pending.json');
let desktopHost;
let desktopCompatibility;
const node = 'C:/Program Files/nodejs/node.exe';
const npm = 'C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js';
const curl = 'C:/Windows/System32/curl.exe';
const pwsh = 'C:/Users/cy/AppData/Local/Microsoft/WindowsApps/pwsh.exe';
const lifecycle = path.join(__dirname, 'dsh-lifecycle-apply-candidate.ps1');
let restartDesktop = false;
let restartConfirmed = false;
let suppressRestart = false;
const report = {
  schema: 1, profile: 'desktop', mode: checkOnly ? 'check-only' : 'apply',
  startedAt: new Date().toISOString(), finishedAt: null, outcome: 'running',
  pendingRestart: false, plugins: [],
  sources: { npm: OFFICIAL_NPM_REGISTRY, catalog: DSHM_GITHUB_REGISTRY, mirrorFallback: false }
};
function replaceFile(temp, target) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      if (attempt < 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw lastError;
}
function save() {
  if (!checkOnly && report.pendingRestart && !fs.existsSync(restartMarker)) {
    const markerTemp = restartMarker + '.' + process.pid + '.tmp';
    fs.writeFileSync(markerTemp, JSON.stringify({ pendingRestart: true,
      since: new Date().toISOString(), detailFile: outputFile }) + '\n');
    replaceFile(markerTemp, restartMarker);
  }
  const temp = outputFile + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n');
  replaceFile(temp, outputFile);
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function installed(name) {
  try { return readJson(path.join(profile, 'node_modules', name, 'package.json')); }
  catch { return null; }
}
function dshOpsNpmIntact(version, manifest) {
  try {
    const yaml = createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'))('yaml');
    const importer = yaml.parse(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'))?.importers?.['.']?.dependencies?.['dsh-ops'];
    return installed('dsh-ops')?.version === version && manifest.dependencies?.['dsh-ops'] === version &&
      importer?.specifier === version && importer?.version?.split('(')[0] === version;
  } catch { return false; }
}
function redact(text) {
  return String(text).replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/((?:api[_-]?key|token|authorization|password|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]');
}
function lifecycleArgs(action, expectedPids) {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', lifecycle,
    '-Action', action, ...(expectedPids ? ['-ExpectedPidsCsv', expectedPids.join(',')] : [])];
}
async function desktopStatus() {
  const check = await run(pwsh, lifecycleArgs('Status'), 25);
  if (check.code !== 0 || check.timedOut) throw new Error('Cannot safely inspect DSH Desktop');
  const status = parseJsonOutput(check.stdout);
  if (typeof status.running !== 'boolean' || !Array.isArray(status.pids) || !Array.isArray(status.hostPids) ||
      [...status.pids, ...status.hostPids].some(pid => !Number.isInteger(pid) || pid <= 0) ||
      status.running !== (status.pids.length > 0) || (!status.running && status.hostPids.length > 0)) {
    throw new Error('Cannot verify DSH Desktop process identity');
  }
  return status;
}
const samePids = (a, b) => JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));
async function verifyNoNewDesktop(entry, phase) {
  try {
    const state = await desktopStatus();
    if (!state.running && state.pids.length === 0 && state.hostPids.length === 0) return true;
  } catch {}
  suppressRestart = true; report.pendingRestart = true;
  entry.status = phase === 'after' ? 'unverified' : 'deferred';
  entry.reason = `Desktop session appeared or could not be verified ${phase} installation; no further lifecycle actions`;
  return false;
}
async function run(file, commandArgs, seconds = 60, extraEnv = {}, sterile = false) {
  return await new Promise(resolve => {
    let text = '', stdout = '', stderr = '', timedOut = false, complete = false;
    const child = spawn(file, commandArgs, {
      cwd: profile, env: { ...(sterile ? {} : process.env), CI: 'true', ...extraEnv,
        npm_config_registry: OFFICIAL_NPM_REGISTRY, NPM_CONFIG_REGISTRY: OFFICIAL_NPM_REGISTRY,
        DSHM_NPM_REGISTRY: OFFICIAL_NPM_REGISTRY, DSHM_MIRROR_SYNC: '0' },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    const capture = (data, stream) => {
      const chunk = redact(data.toString()); text = (text + chunk).slice(-262144);
      if (stream === 'stdout') stdout = (stdout + chunk).slice(-262144);
      else stderr = (stderr + chunk).slice(-262144);
    };
    child.stdout.on('data', data => capture(data, 'stdout'));
    child.stderr.on('data', data => capture(data, 'stderr'));
    const timer = setTimeout(() => {
      timedOut = true;
      const killer = spawn('C:/Windows/System32/taskkill.exe',
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
    }, Math.max(1, Math.min(seconds * 1000, deadline - Date.now())));
    function finish(code, error) {
      if (complete) return; complete = true; clearTimeout(timer);
      resolve({ code: code ?? -1, text, stdout, stderr, timedOut, error: error ? redact(error.message) : undefined });
    }
    child.on('error', e => finish(-1, e)); child.on('close', code => finish(code));
    child.on('exit', code => {
      clearTimeout(timer);
      // A restarted GUI must not keep this command waiting on inherited pipe handles.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(code); }, 200);
    });
  });
}
function parseJsonOutput(text) {
  try {
    const value = JSON.parse(text.trim());
    if (typeof value === 'string') return { version: value };
    if (value && typeof value === 'object') return value;
  } catch {}
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    try { return JSON.parse(text.slice(start).trim()); } catch {}
  }
  throw new Error('Registry did not return a JSON document');
}
function compatibility(metadata) {
  if (!desktopCompatibility) throw new Error('DSH official compatibility API is unavailable');
  return desktopCompatibility.evaluate(metadata);
}
async function candidate(name, target) {
  if (target.kind === 'github') {
    const metadata = await run(curl, ['--fail', '--silent', '--show-error', '--location',
      '--max-time', '30', 'https://raw.githubusercontent.com/' + target.repo + '/' + target.sha + '/package.json'], 35);
    if (metadata.code !== 0) throw new Error('Cannot verify tagged plugin package metadata');
    const pkg = JSON.parse(metadata.stdout);
    if (pkg.name !== name || !semver.valid(pkg.version)) throw new Error('Tagged package identity is invalid');
    if (semver.prerelease(pkg.version)) throw new Error('GitHub target is not a stable semantic version');
    return { ...target, version: pkg.version, metadata: pkg };
  }
  // dsh-m selects latest; npm here reads only the selected version's peer contract.
  const result = await run(node, [npm, 'view', target.spec, 'name', 'version',
    'engines', 'peerDependencies', 'peerDependenciesMeta', '--json', '--registry=' + OFFICIAL_NPM_REGISTRY,
    '--fetch-retries=1', '--fetch-timeout=25000'], 40,
    { ELECTRON_RUN_AS_NODE: '' });
  if (result.code !== 0) throw new Error(result.timedOut ? 'Selected npm version metadata lookup timed out' :
    result.error || 'npm metadata lookup failed: ' + result.text.slice(-700));
  const metadata = parseJsonOutput(result.stdout);
  if (metadata.name !== name || metadata.version !== target.version) throw new Error('Selected npm package identity or version could not be verified');
  return { ...target, metadata };
}
async function main() {
  if (!RECOVERY_VERIFIED) {
    report.outcome = 'needs-attention';
    report.reason = 'Candidate disabled: independent interruption recovery and restricted discovery are not verified';
    return;
  }
  // The parent updater owns the shared run.lock before invoking this worker.
  // Any pending bootstrap marker, including a symlink or unreadable file,
  // blocks both normal updates and all Desktop lifecycle operations.
  try {
    fs.lstatSync(bootstrapMarker);
    report.reason = 'Unresolved Desktop bootstrap recovery marker; inspect it before updating plugins';
    report.outcome = 'needs-attention';
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot verify Desktop bootstrap recovery marker');
  }
  desktopHost = resolveHostLayout({ fileSystem: fs, execPath: process.execPath, semver });
  desktopCompatibility = await loadHostCompatibility({ layout: desktopHost });
  report.hostRuntime = { layout: desktopHost.layout, version: desktopHost.runtimeVersion };
  const initial = await desktopStatus();
  const desktopRunning = initial.running;
  report.desktopRunning = desktopRunning;
  // Rechecking a closed application must not erase an earlier pending restart.
  try { if (readJson(restartMarker).pendingRestart) report.pendingRestart = true; } catch {}
  if (fs.existsSync(dshOpsPending)) {
    report.reason = 'Unresolved dsh-ops backup marker; inspect the previous operation before updating plugins';
    report.plugins.push({ name: 'dsh-ops', status: 'failed', reason: report.reason,
      finishedAt: new Date().toISOString() });
    report.outcome = 'needs-attention';
    return;
  }
  const manifest = readJson(path.join(profile, 'package.json'));
  const dependencies = Object.entries(manifest.dependencies || {});
  const initialVersions = new Map(dependencies.map(([name]) => [name, installed(name)?.version || null]));
  const bundles = new Set(manifest.dsh?.profile?.bundles || []);
  const unverifiedInventory = () => dependencies.filter(([name]) => bundles.has(name) || installed(name)?.dsh)
    .map(([name, source]) => ({ name, source, before: installed(name)?.version || null,
      status: localSource(source) ? 'local-kept' : 'unverified',
      ...(localSource(source) ? {} : { reason: 'dsh-m inventory could not be verified' }) }));
  const discovery = await run(node, [path.join(__dirname, 'dsh-market.cjs'), '--profile-dir', profile,
    '--deadline-ms', '60000'], 75, { ELECTRON_RUN_AS_NODE: '', DSHM_MIRROR_SYNC: '0',
      DSHM_CACHE_DIR: path.join(path.dirname(outputFile), 'dshm-cache') });
  let snapshot;
  if (discovery.code === 0 && !discovery.timedOut) {
    try { snapshot = parseJsonOutput(discovery.stdout); } catch {}
  }
  const registryReady = value => value?.complete === true && value.registry?.status === 'ready' &&
    value.registry.stale === false && value.registry.configuredAddress === DSHM_GITHUB_REGISTRY &&
    value.registry.activeAddress === DSHM_GITHUB_REGISTRY;
  if (!registryReady(snapshot)) {
    try {
      const cacheDir = path.resolve(path.dirname(outputFile), 'external-provider-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(path.join(cacheDir, 'home'), { recursive: true });
      fs.mkdirSync(path.join(cacheDir, 'tmp'), { recursive: true });
      const command = buildProviderCommand({ fileSystem: fs, profileDir: profile, cacheDir,
        dependencies: manifest.dependencies || {}, workDir: __dirname });
      const fallback = await run(command.file, command.args, 75, command.env, true);
      if (fallback.code !== 0 || fallback.timedOut) throw Error('Isolated official provider could not be verified');
      const candidate = parseJsonOutput(fallback.stdout);
      if (!registryReady(candidate) || candidate.provider !== 'dsh-m' || candidate.version !== '0.12.19' ||
          candidate.providerSource !== 'official-npm-verified-isolated' ||
          candidate.providerIntegrity !== 'sha512-CQavJ1m+qARrd1F3xu2ltc/6T/RN0kIdqJSUMzpbFCAhMmBRmOdr6mqDmwFicYwp0j/oP2XnAnf1ML/EoTtAgg==') {
        throw Error('Isolated official provider returned unverified evidence');
      }
      snapshot = candidate;
    } catch (error) {
      report.discovery = { provider: 'dsh-m', status: 'unverified', reason: redact(error.message) };
      report.plugins = unverifiedInventory(); report.reason = 'Official discovery failed; no plugins changed';
      report.outcome = 'needs-attention'; return;
    }
  }
  report.discovery = { ...snapshot, status: 'verified' }; save();
  const inventory = new Map(snapshot.items.map(item => [item.pkg, item]));
  const targets = dependencies.filter(([name]) => inventory.has(name) || bundles.has(name))
    .sort(([a], [b]) => a === 'dsh-m' ? 1 : b === 'dsh-m' ? -1 : a.localeCompare(b));
  // Discover and check every candidate while the original Desktop remains live.
  // A failed source or incompatible item is never converted into an install.
  const prepared = new Map();
  for (const [name, source] of targets) {
    if (localSource(source)) continue;
    const before = initialVersions.get(name);
    let selected;
    try {
      if (Date.now() >= deadline - 120000) { prepared.set(name, { deferred: true }); continue; }
      if (!before) throw new Error('Installed package version is unreadable');
      if (readJson(path.join(profile, 'package.json')).dependencies?.[name] !== source) throw new Error('Plugin declaration changed after discovery');
      selected = selectTarget(name, source, before, inventory.get(name));
      if (!selected.needsUpdate) { prepared.set(name, { selected }); continue; }
      const target = await candidate(name, selected);
      const blockers = semver.lt(target.version, before) ? ['Upstream target would downgrade the installed version'] : compatibility(target.metadata);
      prepared.set(name, { selected, target, blockers });
    } catch (error) { prepared.set(name, { selected, error: redact(error.message) }); }
  }
  const eligible = [...prepared.values()].some(p => p.target && !p.blockers?.length);
  if (!checkOnly && desktopRunning && eligible) {
    const beforeStop = await desktopStatus();
    if (!beforeStop.running || !samePids(beforeStop.pids, initial.pids) || !samePids(beforeStop.hostPids, initial.hostPids)) {
      report.reason = 'Desktop session changed before update; no plugins changed';
      report.plugins = unverifiedInventory(); report.outcome = 'needs-attention'; return;
    }
    restartDesktop = true;
    report.lifecycle = { initial, stoppingAt: new Date().toISOString() }; save();
    const stopped = await run(pwsh, lifecycleArgs('Stop', initial.pids), 90);
    report.lifecycle.stop = parseJsonOutput(stopped.stdout);
    if (stopped.code !== 0 || !report.lifecycle.stop.stopped) throw new Error('DSH exit failed; no plugins changed');
    console.log('DSH-STOPPED'); save();
  }
  const backupDir = path.join(path.dirname(outputFile), 'dsh-backup');
  let backedUp = false;
  for (const [name, source] of targets) {
    const entry = { name, source, before: initialVersions.get(name), status: 'checking' };
    report.plugins.push(entry); save();
    console.log('DSH CHECK ' + name);
    try {
      if (localSource(source)) { entry.status = 'local-kept'; continue; }
      if (Date.now() >= deadline - 120000) { entry.status = 'deferred'; entry.reason = 'Reserved time for Desktop restart'; continue; }
      if (!entry.before) throw new Error('Installed package version is unreadable');
      if (readJson(path.join(profile, 'package.json')).dependencies?.[name] !== source) {
        throw new Error('Plugin declaration changed after discovery; original declaration preserved');
      }
      const preflight = prepared.get(name);
      if (preflight?.deferred) { entry.status = 'deferred'; entry.reason = 'Reserved time for Desktop restart'; continue; }
      if (!preflight) throw new Error('Candidate preflight is missing');
      const selected = preflight.selected;
      if (selected) {
        entry.selection = { provider: 'dsh-m', kind: selected.kind, version: selected.version, sha: selected.sha, tag: selected.tag };
        if (selected.version) entry.target = selected.version;
        if (selected.sha) entry.targetSha = selected.sha;
      }
      if (preflight.error) throw new Error(preflight.error);
      if (!selected.needsUpdate) {
        if (installed(name)?.version !== entry.before) throw new Error('Installed version changed unexpectedly during the run');
        entry.target = selected.version || entry.before; entry.status = 'unchanged'; continue;
      }
      const target = preflight.target;
      entry.target = target.version;
      if (semver.lt(target.version, entry.before)) { entry.status = 'blocked'; entry.reason = 'Upstream target would downgrade the installed version'; continue; }
      if (target.sha) entry.targetSha = target.sha;
      const blockers = preflight.blockers;
      if (blockers.length) {
        entry.status = 'blocked'; entry.reason = 'Peer compatibility: ' + blockers.join('; '); continue;
      }
      // A previous official add also reconciles the rest of the existing profile.
      // Accept that repair only with exact manifest, lock and installed-version evidence.
      const previousInstall = report.plugins.findLast(p => p.exitCode === 0 &&
        ['updated', 'needs-build-approval'].includes(p.status));
      if (!checkOnly && target.kind === 'npm' && previousInstall &&
          entry.before !== installed(name)?.version && installed(name)?.version === target.version) {
        const yaml = createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'))('yaml');
        const importer = yaml.parse(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'))?.importers?.['.']?.dependencies?.[name];
        if (readJson(path.join(profile, 'package.json')).dependencies?.[name] !== target.version ||
            importer?.specifier !== target.version || importer?.version?.split('(')[0] !== target.version) {
          throw new Error('Incidental package repair has inconsistent manifest or lock evidence');
        }
        entry.after = installed(name).version; entry.status = 'updated';
        entry.reconciledBy = previousInstall.name; report.pendingRestart = true; continue;
      }
      if (checkOnly) { entry.status = 'update-available'; continue; }
      const installSeconds = Math.min(120, Math.floor((deadline - Date.now() - 75000) / 1000));
      if (installSeconds < 20) { entry.status = 'deferred'; entry.reason = 'Reserved time for Desktop restart'; continue; }
      if (!await verifyNoNewDesktop(entry, 'before')) break;
      if (!backedUp) {
        fs.mkdirSync(backupDir, { recursive: true });
        for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
          const original = path.join(profile, file);
          if (fs.existsSync(original)) fs.copyFileSync(original, path.join(backupDir, file));
        }
        fs.writeFileSync(path.join(backupDir, 'installed-versions.json'), JSON.stringify(
          Object.fromEntries(dependencies.map(([pkg]) => [pkg, installed(pkg)?.version || null])), null, 2));
        backedUp = true;
      }
      entry.restoreSpec = source;
      if (process.platform === 'win32' && name === 'dsh-ops') {
        try {
          const staged = prepareDshOpsBackup(fs, profile, outputFile, entry, installed('dsh-ops')?.version);
          save();
          fs.renameSync(staged.source, staged.backup);
          entry.backupStaged = true;
          save();
        } catch (error) {
          entry.status = 'failed';
          entry.reason = 'dsh-ops backup failed; no installation attempted: ' + redact(error.message);
          if (entry.backupStaged) entry.splitState = true;
          else if (entry.backupMarkerOwned) {
            try { fs.unlinkSync(dshOpsPending); }
            catch (removeError) { entry.reason += '; pending marker cleanup failed: ' + redact(removeError.message); }
          }
          break;
        }
      }
      if (!await verifyNoNewDesktop(entry, 'before')) {
        if (entry.backupStaged) entry.splitState = true;
        break;
      }
      const changed = await run(process.execPath, ['--expose-internals', desktopHost.cli,
        'plugin', '--profile', 'desktop', 'add', '--save-exact', target.spec], installSeconds);
      entry.exitCode = changed.code;
      entry.after = installed(name)?.version || null;
      if (!await verifyNoNewDesktop(entry, 'after')) { entry.splitState = true; break; }
      const manifestAfter = readJson(path.join(profile, 'package.json'));
      const localIntact = dependencies.filter(([, spec]) => localSource(spec))
        .every(([pkg, spec]) => manifestAfter.dependencies?.[pkg] === spec);
      if (entry.after !== entry.before || manifestAfter.dependencies?.[name] !== source) report.pendingRestart = true;
      if (!localIntact) {
        entry.status = 'failed'; entry.splitState = true;
        entry.reason = 'Local plugin declaration changed unexpectedly; inspect backup before continuing';
        break;
      }
      let targetIntact = entry.after === target.version;
      if (target.sha) {
        try {
          const yaml = createRequire(path.join(profile, 'node_modules', 'dsh-m', 'package.json'))('yaml');
          const lock = yaml.parse(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'));
          entry.afterSha = installedCommit(lock, name, target);
          entry.commitEvidence = 'pnpm-lock';
        } catch { entry.afterSha = null; }
        targetIntact &&= manifestAfter.dependencies?.[name] === target.spec && entry.afterSha === target.sha;
      }
      if (process.platform === 'win32' && name === 'dsh-ops' && target.kind === 'npm') {
        targetIntact &&= dshOpsNpmIntact(target.version, manifestAfter);
      }
      if (changed.code !== 0 || changed.timedOut || !targetIntact) {
        entry.status = 'failed'; entry.reason = changed.timedOut ? 'Package operation timed out; inspect state before retry' :
          'Package update or installed-version readback failed';
        entry.outputTail = changed.text.slice(-2200);
        entry.splitState = true; // A failed installer may also mutate transitive dependencies.
      } else if (/ignored build scripts|unreviewed build scripts|needs.?build|build-blocked/i.test(changed.text)) {
        entry.status = 'needs-build-approval'; entry.reason = 'Installed package has pending build approval';
        if (entry.backupStaged) { entry.splitState = true; break; }
      } else {
        entry.status = 'updated'; report.pendingRestart = true;
      }
      if (changed.timedOut || entry.splitState) break;
    } catch (error) {
      entry.status = entry.backupStaged ? 'failed' : 'unverified'; entry.reason = redact(error.message);
      if (entry.backupStaged) { entry.splitState = true; break; }
    } finally {
      entry.finishedAt = new Date().toISOString(); save();
    }
  }
  const recorded = new Set(report.plugins.map(entry => entry.name));
  for (const [name, source] of targets.filter(([name]) => !recorded.has(name))) {
    const local = localSource(source);
    const localIntact = local && readJson(path.join(profile, 'package.json')).dependencies?.[name] === source;
    report.plugins.push({ name, source, before: installed(name)?.version || null,
      status: local ? (localIntact ? 'local-kept' : 'unverified') : 'deferred',
      reason: 'Remaining updates stopped after an unsafe package state', finishedAt: new Date().toISOString() });
  }
  for (const entry of report.plugins) {
    entry.current = installed(entry.name)?.version || null;
    if (['updated', 'unchanged', 'local-kept'].includes(entry.status) &&
        entry.current !== (entry.after || entry.before)) {
      entry.status = 'unverified'; entry.reason = 'Final installed-version readback does not match the verified result';
    }
  }
  const stagedOps = report.plugins.find(entry => entry.name === 'dsh-ops' && entry.backupStaged);
  if (stagedOps?.status === 'updated') {
    try {
      const finalManifest = readJson(path.join(profile, 'package.json'));
      const localsIntact = dependencies.filter(([, spec]) => localSource(spec))
        .every(([pkg, spec]) => finalManifest.dependencies?.[pkg] === spec);
      if (!localsIntact || !dshOpsNpmIntact(stagedOps.target, finalManifest)) {
        stagedOps.status = 'failed'; stagedOps.splitState = true;
        stagedOps.reason = 'Final dsh-ops manifest, lock, installed version, or local declaration readback failed';
      } else stagedOps.finalVerified = true;
    } catch (error) {
      stagedOps.status = 'failed'; stagedOps.splitState = true;
      stagedOps.reason = 'Final dsh-ops readback failed: ' + redact(error.message);
    }
  }
  const problems = report.plugins.some(x => !['updated', 'unchanged', 'local-kept', 'update-available'].includes(x.status));
  report.outcome = problems ? 'needs-attention' : 'success';
}
main().catch(error => {
  report.outcome = 'failed'; report.error = redact(error.stack || error);
  console.error(report.error);
}).finally(async () => {
  if (report.plugins.some(entry => entry.splitState)) {
    suppressRestart = true; report.pendingRestart = true;
    if (report.outcome === 'success') report.outcome = 'needs-attention';
  }
  if (restartDesktop && !suppressRestart) {
    try {
      const state = await desktopStatus();
      if (state.running || state.pids.length || state.hostPids.length) throw new Error('A Desktop session already exists');
    } catch {
      suppressRestart = true; report.pendingRestart = true; report.outcome = 'needs-attention';
      report.reason = 'Desktop session appeared or could not be verified before restart; existing session preserved';
    }
  }
  if (restartDesktop && !suppressRestart) {
    try {
      const started = await run(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', lifecycle, '-Action', 'Start'], 120);
      report.lifecycle ||= {};
      report.lifecycle.restart = parseJsonOutput(started.stdout);
      report.lifecycle.restartedAt = new Date().toISOString();
      if (started.code !== 0 || !report.lifecycle.restart.ready || !report.lifecycle.restart.hidden) {
        report.outcome = 'needs-attention'; report.pendingRestart = true;
        report.reason = 'DSH hidden restart did not pass the process and backend-listener checks';
      } else { report.pendingRestart = false; restartConfirmed = true; }
    } catch (error) {
      report.outcome = 'needs-attention'; report.pendingRestart = true;
      report.reason = 'DSH restart failed: ' + redact(error.message);
    }
  }
  const stagedOps = report.plugins.find(entry => entry.name === 'dsh-ops' && entry.backupStaged);
  if (stagedOps?.status === 'updated' && stagedOps.finalVerified && report.outcome !== 'failed' &&
      (!restartDesktop || restartConfirmed)) {
    try { fs.unlinkSync(dshOpsPending); }
    catch (error) {
      stagedOps.status = 'failed'; stagedOps.splitState = true; report.outcome = 'needs-attention';
      stagedOps.reason = 'dsh-ops verified but pending marker could not be cleared: ' + redact(error.message);
    }
  }
  if (!checkOnly && !report.pendingRestart && report.lifecycle?.restart?.ready &&
      report.lifecycle.restart.hidden && fs.existsSync(restartMarker)) fs.unlinkSync(restartMarker);
  report.finishedAt = new Date().toISOString(); save();
  console.log('DSH-END ' + report.outcome + (report.pendingRestart ? ' pending-restart' : ''));
  process.exitCode = report.outcome === 'success' ? 0 : 1;
});
