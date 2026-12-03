import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OWNER = 'nornzach';
export const REPO = 'oh-my-pi-gui';
export const EXPECTED_PACKAGE_NAME = '@oh-my-pi/omp-gui';
export const LATEST_YML_URL = `https://github.com/${OWNER}/${REPO}/releases/latest/download/latest.yml`;
export const RELEASE_DOWNLOAD_BASE = `https://github.com/${OWNER}/${REPO}/releases/download/`;
export const ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]);

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SETUP_FILENAME_RE = /^omp-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-setup\.exe$/;
const PWSH_EXE = 'C:\\Users\\cy\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
const TASKKILL_EXE = 'C:\\Windows\\System32\\taskkill.exe';

export function defaultInstallDir(env = process.env) {
  const localAppData = env.LOCALAPPDATA || path.join(env.USERPROFILE || env.HOME || 'C:/Users/cy', 'AppData', 'Local');
  return path.win32.resolve(localAppData, 'Programs', 'omp');
}

export function normalizeWinPath(filePath) {
  return path.win32.resolve(String(filePath || '')).replace(/[\\/]+$/, '').toLowerCase();
}

export function isPathInsideDir(exePath, installDir) {
  if (!exePath || !installDir) return false;
  const normExe = normalizeWinPath(exePath);
  const normDir = normalizeWinPath(installDir);
  return normExe === normDir || normExe.startsWith(normDir + '\\');
}

export function assertOfficialUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing non-official URL host: ${parsed.protocol}//${parsed.hostname}`);
  }
  return parsed;
}

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim());
  const mb = SEMVER_RE.exec(String(b || '').trim());
  if (!ma || !mb) {
    throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const partsA = pa.split('.');
  const partsB = pb.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const ia = partsA[i];
    const ib = partsB[i];
    const numA = /^\d+$/.test(ia);
    const numB = /^\d+$/.test(ib);
    if (numA && numB) {
      const diff = Number(ia) - Number(ib);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

function unquoteYaml(value) {
  const trimmed = String(value || '').trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseLatestYml(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('latest.yml is empty');
  }
  const top = {};
  const files = [];
  let inFiles = false;
  let currentFile = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (!rawLine.startsWith(' ')) {
      inFiles = false;
      currentFile = null;
      const idx = rawLine.indexOf(':');
      if (idx < 0) continue;
      const key = rawLine.slice(0, idx).trim();
      const val = unquoteYaml(rawLine.slice(idx + 1));
      if (key === 'files') {
        inFiles = true;
      } else {
        top[key] = val;
      }
      continue;
    }

    if (inFiles) {
      const itemMatch = /^\s*-\s+([^:]+):(.*)$/.exec(rawLine);
      if (itemMatch) {
        currentFile = {};
        files.push(currentFile);
        currentFile[itemMatch[1].trim()] = unquoteYaml(itemMatch[2]);
        continue;
      }
      const fieldMatch = /^\s+([^:]+):(.*)$/.exec(rawLine);
      if (fieldMatch && currentFile) {
        currentFile[fieldMatch[1].trim()] = unquoteYaml(fieldMatch[2]);
      }
    }
  }

  const version = String(top.version || '').trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid version in latest.yml: ${version || '(missing)'}`);
  }

  const topPath = String(top.path || '').trim();
  if (topPath && !SETUP_FILENAME_RE.test(topPath)) {
    throw new Error(`Invalid setup installer filename in latest.yml: ${topPath}`);
  }
  const chosen = (topPath ? files.find(f => f.url === topPath) : null) || files[0] || null;
  if (chosen?.url && !SETUP_FILENAME_RE.test(String(chosen.url).trim())) {
    throw new Error(`Invalid setup installer filename in latest.yml: ${chosen.url}`);
  }
  const fileName = String(chosen?.url || topPath || '').trim();
  if (!SETUP_FILENAME_RE.test(fileName)) {
    throw new Error(`Invalid setup installer filename in latest.yml: ${fileName || '(missing)'}`);
  }

  const sha512 = String(chosen?.sha512 || top.sha512 || '').trim();
  const decoded = sha512 ? Buffer.from(sha512, 'base64') : Buffer.alloc(0);
  if (!sha512 || decoded.length !== 64 || decoded.toString('base64') !== sha512) {
    throw new Error('Invalid or missing sha512 in latest.yml');
  }

  let size = null;
  const rawSize = chosen?.size;
  if (rawSize !== undefined && rawSize !== '') {
    if (!/^\d+$/.test(String(rawSize))) {
      throw new Error(`Invalid installer size in latest.yml: ${rawSize}`);
    }
    size = Number(rawSize);
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error(`Invalid installer size in latest.yml: ${rawSize}`);
    }
  }

  return {
    version,
    fileName,
    sha512,
    size,
    releaseDate: top.releaseDate || null
  };
}

export function readInstalledVersion(installDir = defaultInstallDir()) {
  const exePath = path.join(installDir, 'omp.exe');
  if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) {
    throw new Error(`OMP Desktop executable not found: ${exePath}`);
  }
  const asarPath = path.join(installDir, 'resources', 'app.asar');
  const fd = fs.openSync(asarPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 32) {
      throw new Error(`Invalid app.asar size: ${stat.size}`);
    }
    const preamble = Buffer.alloc(16);
    if (fs.readSync(fd, preamble, 0, 16, 0) !== 16) {
      throw new Error('Failed to read app.asar header preamble');
    }
    const headerPickleSize = preamble.readUInt32LE(4);
    const headerStrSize = preamble.readUInt32LE(12);
    if (headerStrSize === 0 || headerStrSize > 32 * 1024 * 1024 || headerPickleSize < headerStrSize + 8) {
      throw new Error('Invalid app.asar header dimensions');
    }
    const dataOffset = 8 + headerPickleSize;
    if (16 + headerStrSize > stat.size || dataOffset > stat.size) {
      throw new Error('Corrupt app.asar header offset');
    }
    const headerBuf = Buffer.alloc(headerStrSize);
    if (fs.readSync(fd, headerBuf, 0, headerStrSize, 16) !== headerStrSize) {
      throw new Error('Failed to read app.asar header JSON');
    }
    const header = JSON.parse(headerBuf.toString('utf8'));
    const pkgMeta = header?.files?.['package.json'];
    if (!pkgMeta || pkgMeta.unpacked || typeof pkgMeta.size !== 'number' || pkgMeta.size <= 0 || pkgMeta.size > 1024 * 1024) {
      throw new Error('app.asar is missing embedded package.json');
    }
    const pkgOffset = dataOffset + Number(pkgMeta.offset);
    if (!Number.isSafeInteger(pkgOffset) || pkgOffset < dataOffset || pkgOffset + pkgMeta.size > stat.size) {
      throw new Error('app.asar package.json bounds out of range');
    }
    const pkgBuf = Buffer.alloc(pkgMeta.size);
    if (fs.readSync(fd, pkgBuf, 0, pkgMeta.size, pkgOffset) !== pkgMeta.size) {
      throw new Error('Failed to read package.json from app.asar');
    }
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    if (pkg.name !== EXPECTED_PACKAGE_NAME) {
      throw new Error(`Unexpected OMP Desktop package name: ${pkg.name}`);
    }
    const version = String(pkg.version || '').trim();
    if (!SEMVER_RE.test(version)) {
      throw new Error(`Invalid OMP Desktop version in app.asar: ${version}`);
    }
    return version;
  } finally {
    fs.closeSync(fd);
  }
}

export function classifyDesktopProcesses(processes, installDir) {
  const expectedMainExe = normalizeWinPath(path.join(installDir, 'omp.exe'));
  const matched = [];
  const mainPids = [];
  for (const proc of Array.isArray(processes) ? processes : []) {
    const pid = Number(proc?.pid ?? proc?.ProcessId);
    const exePath = proc?.exePath ?? proc?.ExecutablePath ?? '';
    const cmdLine = String(proc?.cmdLine ?? proc?.CommandLine ?? '');
    if (!Number.isInteger(pid) || pid <= 0 || !exePath) continue;
    if (!isPathInsideDir(exePath, installDir)) continue;
    matched.push({ pid, exePath, cmdLine });
    if (normalizeWinPath(exePath) === expectedMainExe && !/(?:^|\s)--type=/.test(cmdLine)) {
      mainPids.push(pid);
    }
  }
  return {
    all: matched,
    allPids: matched.map(p => p.pid),
    mainPids,
    wasRunning: mainPids.length > 0
  };
}

export function listDesktopProcesses(installDir = defaultInstallDir()) {
  const script = "$p = @(Get-CimInstance Win32_Process -Filter \"Name='omp.exe'\" -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; exePath=[string]$_.ExecutablePath; cmdLine=[string]$_.CommandLine } }); ConvertTo-Json -InputObject $p -Compress";
  const res = spawnSync(PWSH_EXE, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (res.status !== 0) {
    throw new Error(`Failed to inspect running OMP Desktop processes: ${res.error?.message || res.stderr || res.stdout}`);
  }
  const raw = String(res.stdout || '').trim();
  const parsed = raw ? JSON.parse(raw) : [];
  return classifyDesktopProcesses(Array.isArray(parsed) ? parsed : [parsed], installDir);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requestGracefulClose(mainPids, installDir) {
  if (!mainPids.length) return;
  const expectedExe = path.win32.resolve(installDir, 'omp.exe');
  const script = `
$expected = $env:OMP_DESKTOP_EXPECTED_EXE
$ids = ($env:OMP_DESKTOP_MAIN_PIDS -split ',') | Where-Object { $_ -match '^\\d+$' } | ForEach-Object { [int]$_ }
foreach ($id in $ids) {
  try {
    $proc = Get-Process -Id $id -ErrorAction Stop
    if ($proc.Path -and ($proc.Path.TrimEnd('\\') -ieq $expected.TrimEnd('\\'))) {
      $null = $proc.CloseMainWindow()
    }
  } catch {}
}
`;
  spawnSync(PWSH_EXE, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: {
      ...process.env,
      OMP_DESKTOP_EXPECTED_EXE: expectedExe,
      OMP_DESKTOP_MAIN_PIDS: mainPids.join(',')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function forceStopProcesses(pids) {
  for (const pid of pids) {
    spawnSync(TASKKILL_EXE, ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  }
}

export async function stopDesktopProcesses(installDir, deps = {}) {
  const listFn = deps.listDesktopProcesses || listDesktopProcesses;
  const gracefulFn = deps.requestGracefulClose || requestGracefulClose;
  const forceFn = deps.forceStopProcesses || forceStopProcesses;
  const sleepFn = deps.sleep || sleep;
  const gracefulWaitMs = deps.gracefulWaitMs ?? 12000;
  const forceWaitMs = deps.forceWaitMs ?? 10000;

  let state = listFn(installDir);
  if (state.allPids.length === 0) {
    return { hadProcesses: false, wasRunning: false, forced: false };
  }
  const initialWasRunning = state.wasRunning;

  if (state.mainPids.length > 0) {
    gracefulFn(state.mainPids, installDir);
    const deadline = Date.now() + gracefulWaitMs;
    while (Date.now() < deadline) {
      await sleepFn(400);
      state = listFn(installDir);
      if (state.allPids.length === 0) {
        return { hadProcesses: true, wasRunning: initialWasRunning, forced: false };
      }
    }
  }

  let forced = false;
  if (state.allPids.length > 0) {
    forced = true;
    forceFn(state.allPids);
    const deadline = Date.now() + forceWaitMs;
    while (Date.now() < deadline) {
      await sleepFn(400);
      state = listFn(installDir);
      if (state.allPids.length === 0) {
        return { hadProcesses: true, wasRunning: initialWasRunning, forced };
      }
    }
  }

  throw new Error(`OMP Desktop processes under ${installDir} did not exit (remaining PIDs: ${state.allPids.join(', ')})`);
}

export function buildDesktopLaunchEnv(baseEnv = process.env) {
  const clean = { ...baseEnv };
  for (const key of ['CI', 'NO_COLOR', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'AGENT_UPDATER_RUN_DIR']) {
    delete clean[key];
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (clean[key] === '') delete clean[key];
  }
  return clean;
}

export async function launchDesktopApp(installDir, deps = {}) {
  const listFn = deps.listDesktopProcesses || listDesktopProcesses;
  const sleepFn = deps.sleep || sleep;
  const waitMs = deps.launchWaitMs ?? 15000;
  const exePath = path.join(installDir, 'omp.exe');
  if (!fs.existsSync(exePath)) {
    throw new Error(`Cannot restore OMP Desktop; executable missing: ${exePath}`);
  }
  const spawnFn = deps.spawnDesktop || ((file, dir) => {
    const child = spawn(file, [], {
      cwd: dir,
      env: buildDesktopLaunchEnv(process.env),
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return child;
  });

  spawnFn(exePath, installDir);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleepFn(500);
    const state = listFn(installDir);
    if (state.mainPids.length > 0) {
      return state.mainPids;
    }
  }
  throw new Error('OMP Desktop relaunch was triggered but main process did not become active within timeout');
}

export async function fetchLatestMetadata(url = LATEST_YML_URL, fetchImpl = fetch) {
  assertOfficialUrl(url);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'agent-updater-omp-desktop' },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
      }
      if (res.url) assertOfficialUrl(res.url);
      const body = await res.text();
      return parseLatestYml(body);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw new Error(`Failed to fetch OMP Desktop release metadata: ${lastError?.message || lastError}`);
}

export async function downloadAndVerifyInstaller(meta, destPath, fetchImpl = fetch) {
  const url = `${RELEASE_DOWNLOAD_BASE}v${encodeURIComponent(meta.version)}/${encodeURIComponent(meta.fileName)}`;
  assertOfficialUrl(url);
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'agent-updater-omp-desktop' },
    signal: AbortSignal.timeout(420000)
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  if (res.url) assertOfficialUrl(res.url);

  const hash = crypto.createHash('sha512');
  let totalBytes = 0;
  const out = fs.createWriteStream(destPath, { mode: 0o600 });
  const reader = res.body.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      hash.update(chunk);
      totalBytes += chunk.length;
      if (!out.write(chunk)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(resolve);
    });
  } catch (error) {
    out.destroy();
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw error;
  }

  if (meta.size !== null && totalBytes !== meta.size) {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw new Error(`Installer size mismatch: expected ${meta.size}, got ${totalBytes}`);
  }

  const actualSha512 = hash.digest('base64');
  if (actualSha512 !== meta.sha512) {
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw new Error('Installer SHA-512 verification failed');
  }

  return { url, totalBytes, sha512: actualSha512 };
}

export function runSilentInstaller(installerPath, installDir) {
  const resolvedDir = path.win32.resolve(installDir).replace(/[\\/]+$/, '');
  if (/[\r\n"]/.test(resolvedDir)) {
    throw new Error(`Unsafe install directory path: ${resolvedDir}`);
  }
  // NSIS requires /D=... to be the final argument and unquoted.
  const res = spawnSync(installerPath, ['/S', '/currentuser', `/D=${resolvedDir}`], {
    windowsVerbatimArguments: /\s/.test(resolvedDir),
    windowsHide: true,
    encoding: 'utf8',
    timeout: 240000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (res.error) {
    throw new Error(`Silent NSIS installer failed to start: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Silent NSIS installer exited with code ${res.status}: ${String(res.stderr || res.stdout || '').slice(-1000)}`);
  }
}

export async function runUpdate(options = {}) {
  const installDir = options.installDir || defaultInstallDir();
  const checkOnly = options.checkOnly === true;
  const readVersionFn = options.readInstalledVersion || readInstalledVersion;
  const fetchMetaFn = options.fetchLatestMetadata || fetchLatestMetadata;
  const downloadFn = options.downloadAndVerifyInstaller || downloadAndVerifyInstaller;
  const listFn = options.listDesktopProcesses || listDesktopProcesses;
  const stopFn = options.stopDesktopProcesses || (dir => stopDesktopProcesses(dir, options));
  const installFn = options.runSilentInstaller || runSilentInstaller;
  const launchFn = options.launchDesktopApp || (dir => launchDesktopApp(dir, options));
  const sleepFn = options.sleep || sleep;
  const logFn = options.log || (msg => console.log(msg));
  const tempRoot = options.tempRoot || process.env.AGENT_UPDATER_RUN_DIR || path.join(here, 'state', 'local', 'tmp');

  const currentVersion = readVersionFn(installDir);
  const latest = await fetchMetaFn();

  if (compareSemver(latest.version, currentVersion) <= 0) {
    logFn(`omp-desktop ${currentVersion} is already up to date (latest ${latest.version}).`);
    return { status: 'unchanged', before: currentVersion, after: currentVersion, latest: latest.version };
  }

  if (checkOnly) {
    logFn(`Update available: omp-desktop ${currentVersion} -> ${latest.version} (${latest.fileName})`);
    return { status: 'update-available', before: currentVersion, after: currentVersion, latest: latest.version };
  }

  fs.mkdirSync(tempRoot, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(tempRoot, 'omp-desktop-'));
  const installerPath = path.join(stageDir, latest.fileName);

  let wasRunning = false;
  let stopped = false;
  let restoredPids = [];

  try {
    logFn(`Downloading omp-desktop ${latest.version} (${latest.fileName}) from GitHub ${OWNER}/${REPO}...`);
    const dl = await downloadFn(latest, installerPath);
    logFn(`Verified ${latest.fileName} (${dl.totalBytes} bytes, sha512 ok).`);

    const initial = listFn(installDir);
    wasRunning = initial.wasRunning;
    if (initial.allPids.length > 0) {
      logFn(`Stopping running OMP Desktop processes (${initial.allPids.length} process(es)) before install...`);
      const stopRes = await stopFn(installDir);
      stopped = true;
      logFn(`Stopped OMP Desktop (forced=${stopRes.forced}).`);
    }

    logFn(`Installing omp-desktop ${latest.version} silently to ${installDir}...`);
    installFn(installerPath, installDir);

    const afterVersion = readVersionFn(installDir);
    if (afterVersion !== latest.version) {
      throw new Error(`Post-install version mismatch: expected ${latest.version}, got ${afterVersion}`);
    }

    await sleepFn(options.postInstallSettleMs ?? 2000);
    const postState = listFn(installDir);
    if (wasRunning) {
      if (postState.mainPids.length > 0) {
        restoredPids = postState.mainPids;
        logFn(`OMP Desktop already running after install (PID: ${restoredPids.join(', ')}).`);
      } else {
        restoredPids = await launchFn(installDir);
        logFn(`Restored OMP Desktop (PID: ${restoredPids.join(', ')}).`);
      }
    } else if (postState.allPids.length > 0) {
      logFn(`Closing unexpected post-install OMP Desktop launch because app was not running prior to update...`);
      await stopFn(installDir);
    }

    logFn(`Updated omp-desktop ${currentVersion} -> ${afterVersion}.`);
    return {
      status: 'updated',
      before: currentVersion,
      after: afterVersion,
      wasRunning,
      restoredPids
    };
  } catch (error) {
    if (wasRunning && stopped) {
      try {
        const currentProcs = listFn(installDir);
        if (currentProcs.mainPids.length === 0 && fs.existsSync(path.join(installDir, 'omp.exe'))) {
          const pids = await launchFn(installDir);
          logFn(`Recovered OMP Desktop after failed update (PID: ${pids.join(', ')}).`);
        }
      } catch (restoreErr) {
        logFn(`Warning: failed to recover OMP Desktop after error: ${restoreErr?.message || restoreErr}`);
      }
    }
    throw error;
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  const args = process.argv.slice(2);
  const installDir = defaultInstallDir();
  if (args.includes('--version')) {
    console.log(readInstalledVersion(installDir));
    return;
  }
  await runUpdate({
    installDir,
    checkOnly: args.includes('--check-only')
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(err => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
