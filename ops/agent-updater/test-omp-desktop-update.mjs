import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertOfficialUrl,
  buildDesktopLaunchEnv,
  classifyDesktopProcesses,
  compareSemver,
  downloadAndVerifyInstaller,
  isPathInsideDir,
  parseLatestYml,
  readInstalledVersion,
  runUpdate
} from './omp-desktop-update.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const scratchRoot = path.resolve(root, '../../.scratch');
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'omp-desktop-test-'));

function buildMockAsar(pkgObj) {
  const pkgBytes = Buffer.from(JSON.stringify(pkgObj), 'utf8');
  const headerObj = {
    files: {
      'package.json': {
        size: pkgBytes.length,
        offset: '0'
      }
    }
  };
  const headerStr = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const pad = (4 - (headerStr.length % 4)) % 4;
  const headerInnerSize = 4 + headerStr.length + pad;
  const headerPickleSize = 4 + headerInnerSize;
  const preamble = Buffer.alloc(16);
  preamble.writeUInt32LE(4, 0);
  preamble.writeUInt32LE(headerPickleSize, 4);
  preamble.writeUInt32LE(headerInnerSize, 8);
  preamble.writeUInt32LE(headerStr.length, 12);
  return Buffer.concat([preamble, headerStr, Buffer.alloc(pad), pkgBytes]);
}

function makeFakeInstall(dir, version, name = '@oh-my-pi/omp-gui') {
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'omp.exe'), 'fake-exe');
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), buildMockAsar({ name, version }));
}

try {
  // 1. ASAR version readback & package guard
  const installDir = path.join(scratch, 'omp-install');
  makeFakeInstall(installDir, '1.0.4');
  assert.equal(readInstalledVersion(installDir), '1.0.4');
  const badPkgDir = path.join(scratch, 'bad-pkg');
  makeFakeInstall(badPkgDir, '1.0.4', 'other-app');
  assert.throws(() => readInstalledVersion(badPkgDir), /Unexpected OMP Desktop package name/);
  console.log('PASS app.asar version readback and package guard');

  // 2. latest.yml parsing, sha512/filename/url validation, semver comparison
  const samplePayload = Buffer.from('mock-nsis-installer-bytes-v1.2.1');
  const sampleSha512 = crypto.createHash('sha512').update(samplePayload).digest('base64');
  const sampleYml = [
    'version: 1.2.1',
    'files:',
    '  - url: omp-1.2.1-setup.exe',
    `    sha512: ${sampleSha512}`,
    `    size: ${samplePayload.length}`,
    'path: omp-1.2.1-setup.exe',
    `sha512: ${sampleSha512}`,
    "releaseDate: '2026-11-30T16:17:26.651Z'"
  ].join('\n');
  const parsed = parseLatestYml(sampleYml);
  assert.equal(parsed.version, '1.2.1');
  assert.equal(parsed.fileName, 'omp-1.2.1-setup.exe');
  assert.equal(parsed.sha512, sampleSha512);
  assert.equal(parsed.size, samplePayload.length);
  assert.throws(() => parseLatestYml(sampleYml.replaceAll('omp-1.2.1-setup.exe', '../evil.exe')), /Invalid setup installer filename/);
  assert.throws(() => parseLatestYml(sampleYml.replace('url: omp-1.2.1-setup.exe', 'url: ../evil.exe')), /Invalid setup installer filename/);
  assert.throws(() => parseLatestYml(sampleYml.replaceAll(sampleSha512, 'not-valid-base64')), /Invalid or missing sha512/);
  assert.throws(() => assertOfficialUrl('https://evil.example.com/omp-1.2.1-setup.exe'), /Refusing non-official URL host/);
  assertOfficialUrl('https://github.com/nornzach/oh-my-pi-gui/releases/download/v1.2.1/omp-1.2.1-setup.exe');
  assertOfficialUrl('https://release-assets.githubusercontent.com/file');
  assert.equal(compareSemver('1.2.1', '1.0.4'), 1);
  assert.equal(compareSemver('1.2.1', '1.2.1'), 0);
  assert.equal(compareSemver('1.0.4', '1.2.1'), -1);
  assert.equal(compareSemver('1.2.1', '1.2.1-rc.1'), 1);
  console.log('PASS latest.yml parsing, official URL check, and semver comparison');

  // 3. Process classification strictly isolates Desktop from standalone CLI
  const cliExe = 'C:\\Users\\cy\\AppData\\Local\\omp\\omp.exe';
  const deskDir = 'C:\\Users\\cy\\AppData\\Local\\Programs\\omp';
  assert.equal(isPathInsideDir(cliExe, deskDir), false);
  assert.equal(isPathInsideDir(`${deskDir}\\omp.exe`, deskDir), true);
  assert.equal(isPathInsideDir(`${deskDir}\\resources\\omp.exe`, deskDir), true);
  const classified = classifyDesktopProcesses([
    { pid: 100, exePath: cliExe, cmdLine: '"C:\\Users\\cy\\AppData\\Local\\omp\\omp.exe"' },
    { pid: 200, exePath: `${deskDir}\\omp.exe`, cmdLine: '"C:\\Users\\cy\\AppData\\Local\\Programs\\omp\\omp.exe"' },
    { pid: 201, exePath: `${deskDir}\\omp.exe`, cmdLine: '"C:\\Users\\cy\\AppData\\Local\\Programs\\omp\\omp.exe" --type=renderer' },
    { pid: 202, exePath: `${deskDir}\\resources\\omp.exe`, cmdLine: '"C:\\Users\\cy\\AppData\\Local\\Programs\\omp\\resources\\omp.exe" --mode rpc' }
  ], deskDir);
  assert.deepEqual(classified.allPids, [200, 201, 202]);
  assert.deepEqual(classified.mainPids, [200]);
  assert.equal(classified.wasRunning, true);
  console.log('PASS process filtering excludes standalone CLI omp.exe');

  // 4. Download & SHA-512 verification
  const dlTarget = path.join(scratch, 'downloaded.exe');
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    url,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(samplePayload);
        controller.close();
      }
    })
  });
  const dl = await downloadAndVerifyInstaller(parsed, dlTarget, fakeFetch);
  assert.equal(dl.totalBytes, samplePayload.length);
  assert.equal(fs.existsSync(dlTarget), true);
  await assert.rejects(
    () => downloadAndVerifyInstaller({ ...parsed, sha512: crypto.createHash('sha512').update('wrong').digest('base64') }, path.join(scratch, 'bad.exe'), fakeFetch),
    /SHA-512 verification failed/
  );
  console.log('PASS download size and SHA-512 verification');

  // 5. Full update lifecycle when Desktop IS running: stop -> install -> verify -> relaunch
  const events = [];
  let running = true;
  const run1 = await runUpdate({
    installDir,
    tempRoot: path.join(scratch, 'tmp1'),
    fetchLatestMetadata: async () => parsed,
    downloadAndVerifyInstaller: async (meta, dest) => {
      events.push('download:' + meta.version);
      fs.writeFileSync(dest, samplePayload);
      return { url: 'https://github.com/mock', totalBytes: samplePayload.length, sha512: meta.sha512 };
    },
    listDesktopProcesses: () => running
      ? { all: [{ pid: 900 }], allPids: [900], mainPids: [900], wasRunning: true }
      : { all: [], allPids: [], mainPids: [], wasRunning: false },
    stopDesktopProcesses: async () => {
      events.push('stop');
      running = false;
      return { hadProcesses: true, wasRunning: true, forced: false };
    },
    runSilentInstaller: (_inst, dir) => {
      events.push('install');
      assert.equal(running, false);
      makeFakeInstall(dir, '1.2.1');
    },
    launchDesktopApp: async () => {
      events.push('relaunch');
      running = true;
      return [901];
    },
    sleep: async () => {},
    postInstallSettleMs: 0,
    log: () => {}
  });
  assert.equal(run1.status, 'updated');
  assert.equal(run1.before, '1.0.4');
  assert.equal(run1.after, '1.2.1');
  assert.deepEqual(events, ['download:1.2.1', 'stop', 'install', 'relaunch']);
  assert.deepEqual(run1.restoredPids, [901]);
  console.log('PASS running desktop stops before install and relaunches after verify');

  // 6. Already up to date never stops or downloads
  const events2 = [];
  const run2 = await runUpdate({
    installDir,
    fetchLatestMetadata: async () => parsed,
    downloadAndVerifyInstaller: async () => { events2.push('download'); throw new Error('should not download'); },
    stopDesktopProcesses: async () => { events2.push('stop'); throw new Error('should not stop'); },
    log: () => {}
  });
  assert.equal(run2.status, 'unchanged');
  assert.deepEqual(events2, []);
  console.log('PASS already up to date skips download and leaves running app untouched');

  // 7. Install failure still attempts to restore previously running desktop
  const failDir = path.join(scratch, 'fail-install');
  makeFakeInstall(failDir, '1.0.4');
  let failRunning = true;
  let recovered = false;
  await assert.rejects(() => runUpdate({
    installDir: failDir,
    tempRoot: path.join(scratch, 'tmp2'),
    fetchLatestMetadata: async () => parsed,
    downloadAndVerifyInstaller: async (meta, dest) => {
      fs.writeFileSync(dest, samplePayload);
      return { url: 'https://github.com/mock', totalBytes: samplePayload.length, sha512: meta.sha512 };
    },
    listDesktopProcesses: () => failRunning
      ? { all: [{ pid: 700 }], allPids: [700], mainPids: [700], wasRunning: true }
      : { all: [], allPids: [], mainPids: [], wasRunning: false },
    stopDesktopProcesses: async () => { failRunning = false; return { hadProcesses: true, wasRunning: true, forced: false }; },
    runSilentInstaller: () => { throw new Error('simulated installer failure'); },
    launchDesktopApp: async () => { failRunning = true; recovered = true; return [701]; },
    sleep: async () => {},
    log: () => {}
  }), /simulated installer failure/);
  assert.equal(recovered, true);
  console.log('PASS failed install still recovers previously running desktop');

  // 8. Launch env sanitizes updater CI flags
  const env = buildDesktopLaunchEnv({ CI: 'true', NO_COLOR: '1', ELECTRON_RUN_AS_NODE: '1', HTTP_PROXY: '', PATH: 'C:\\Windows' });
  assert.equal('CI' in env, false);
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false);
  assert.equal('HTTP_PROXY' in env, false);
  assert.equal(env.PATH, 'C:\\Windows');
  console.log('PASS launch env strips updater automation variables');
} finally {
  if (path.dirname(scratch) !== scratchRoot) throw new Error('Scratch cleanup escaped');
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
