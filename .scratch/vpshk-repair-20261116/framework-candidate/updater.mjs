import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { notify } from './notify.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const configIndex = argv.indexOf('--config');
if (configIndex < 0 || !argv[configIndex + 1]) throw new Error('--config is required');
const configPath = path.resolve(argv[configIndex + 1]);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const checkOnly = argv.includes('--check-only');
const force = argv.includes('--force-run');
const completedSuccessfully = outcome => ['success', 'success-with-warnings'].includes(outcome);
const minFreeBytes = config.minFreeBytes ?? 0;
if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) throw new Error('minFreeBytes must be a nonnegative safe integer');
const stateDir = path.resolve(config.stateDir);
fs.mkdirSync(stateDir, { recursive: true });
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
const runDir = path.join(stateDir, 'runs', runId);
const lockFile = path.join(stateDir, 'run.lock');
const day = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());
const sanitize = text => String(text)
  .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
  .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
  .replace(/([?&](?:token|key|signature|auth)=)[^&\s]+/gi, '$1[redacted]');
function atomicJson(file, data) {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function acquireLock() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, runId, host: os.hostname() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let previous;
      try { previous = JSON.parse(fs.readFileSync(lockFile, 'utf8')); }
      catch { console.error('Lock is unreadable; refusing an overlapping run.'); return false; }
      if (alive(previous.pid)) return false;
      try { fs.unlinkSync(lockFile); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
  return false;
}
if (!acquireLock()) { console.log('Another updater run is active; no changes made.'); process.exit(0); }
let report;
let log;
try {
  const previousFile = path.join(stateDir, 'latest-apply.json');
  if (!checkOnly && !force && fs.existsSync(previousFile)) {
    const previous = JSON.parse(fs.readFileSync(previousFile, 'utf8'));
    if (previous.date === day() && previous.finishedAt && completedSuccessfully(previous.outcome)) {
      console.log('Today already completed successfully; no duplicate update.'); process.exitCode = 0;
    }
  }
  if (process.exitCode === undefined) {
    fs.mkdirSync(runDir, { recursive: true });
    log = fs.createWriteStream(path.join(runDir, 'run.log'), { flags: 'a', mode: 0o600 });
    report = {
      schema: 1, runId, host: config.host, machine: os.hostname(),
      date: day(), timezone: 'Asia/Shanghai', mode: checkOnly ? 'check-only' : 'apply',
      startedAt: new Date().toISOString(), finishedAt: null, outcome: 'running', components: []
    };
    const deadline = Date.now() + (config.maxRunSeconds || 1680) * 1000;
    const latestName = checkOnly ? 'latest-check.json' : 'latest-apply.json';
    const save = () => {
      atomicJson(path.join(runDir, 'result.json'), report);
      atomicJson(path.join(stateDir, latestName), report);
    };
    const write = message => {
      const line = new Date().toISOString() + ' ' + sanitize(message) + '\n';
      log.write(line); process.stdout.write(line);
    };
    save();
    const env = { ...process.env, ...config.env, AGENT_UPDATER_RUN_DIR: runDir };
    async function reportPhase(phase) {
      if (checkOnly || !config.notification) return;
      try {
        report.notification = await notify(report, config.notification, phase);
        write('UNIFIED-REPORT phase=' + phase + ' round=' + report.notification.roundId);
      } catch (error) {
        report.notification = {status:'failed',reason:sanitize(error.message)};
        write('UNIFIED-REPORT-FAILED ' + report.notification.reason);
      }
      save();
    }
    await reportPhase('start');
    async function command(spec, timeoutSeconds = 60, label = 'command') {
      if (!spec || !Array.isArray(spec.args)) throw new Error('Invalid command specification');
      const remaining = Math.max(1, deadline - Date.now());
      const duration = Math.min(timeoutSeconds * 1000, remaining);
      write('START ' + label);
      return await new Promise(resolve => {
        let tail = '', outputBytes = 0, settled = false, timedOut = false;
        const child = spawn(spec.file, spec.args, {
          cwd: config.workDir || here, env: { ...env, ...spec.env },
          windowsHide: true, detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe']
        });
        function consume(data) {
          const text = sanitize(data.toString());
          tail = (tail + text).slice(-16384);
          if (outputBytes < 256000) {
            log.write(text); outputBytes += text.length;
          }
        }
        child.stdout.on('data', consume); child.stderr.on('data', consume);
        const timer = setTimeout(() => {
          timedOut = true;
          if (process.platform === 'win32') {
            const killer = spawn('C:\\Windows\\System32\\taskkill.exe',
              ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => child.kill());
          } else {
            try { process.kill(-child.pid, 'SIGTERM'); } catch {}
            setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 3000).unref();
          }
        }, duration);
        function finish(code, error) {
          if (settled) return;
          settled = true; clearTimeout(timer);
          write('END ' + label + ' exit=' + code + (timedOut ? ' timeout' : ''));
          resolve({ code, timedOut, output: tail, error: error ? sanitize(error.message) : undefined });
        }
        child.on('error', e => finish(-1, e));
        child.on('close', code => finish(code ?? -1));
        child.on('exit', code => {
          clearTimeout(timer);
          setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(code ?? -1); }, 200);
        });
      });
    }
    function versionOf(result) {
      if (result.code !== 0) return null;
      const match = result.output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
      return match ? match[0] : null;
    }
    for (const item of config.components) {
      const component = { id: item.id, startedAt: new Date().toISOString(), status: 'running' };
      report.components.push(component); save();
      try {
        if (!checkOnly && minFreeBytes > 0) {
          const storage = fs.statfsSync(stateDir, { bigint: true });
          const freeBytes = storage.bavail * storage.bsize;
          if (freeBytes < BigInt(minFreeBytes)) {
            component.status = 'deferred';
            component.reason = 'Insufficient disk space for safe update: available ' + freeBytes +
              ' bytes; required reserve ' + minFreeBytes + ' bytes';
            continue;
          }
        }
        if (Date.now() >= deadline) {
          component.status = 'deferred'; component.reason = 'Run time budget exhausted';
          continue;
        }
        if (item.kind === 'dsh') {
          const detailPath = path.join(runDir, 'dsh-result.json');
          const spec = { ...item.command, args: [...item.command.args,
            '--output', detailPath, '--deadline', String(Math.min(deadline, Date.now() + ((item.timeoutSeconds || 600) - 20) * 1000)),
            ...(checkOnly ? ['--check-only'] : [])] };
          const result = await command(spec, item.timeoutSeconds || 600, item.id);
          let detail;
          try { detail = JSON.parse(fs.readFileSync(detailPath, 'utf8')); } catch {}
          if (!detail || !detail.finishedAt) {
            component.status = 'failed';
            component.reason = result.timedOut ? 'DSH updater timed out; inspect package state before retry' :
              (result.error || 'DSH did not produce a completed result');
          } else {
            component.status = detail.outcome;
            component.reason = detail.reason || detail.error;
            component.detailFile = detailPath;
            component.updated = detail.plugins.filter(x => x.status === 'updated').map(x => x.name);
            component.held = detail.plugins.filter(x => x.status === 'kept-compatible')
              .map(x => ({ name: x.name, current: x.current, blockedCandidate: x.blockedCandidate, reason: x.reason }));
            component.warnings = Array.isArray(detail.warnings) ? detail.warnings : [];
            component.pendingRestart = detail.pendingRestart === true;
            component.lifecycle = detail.lifecycle;
            component.issues = detail.plugins.filter(x =>
              !['updated', 'unchanged', 'local-kept', 'update-available', 'kept-compatible'].includes(x.status)
            ).map(x => ({ name: x.name, status: x.status, reason: x.reason }));
            if (Array.isArray(detail.peerWarnings)) component.issues.push(...detail.peerWarnings.map(x => ({ name: x.name, status: 'unverified', reason: x.reason })));
            if (detail.healthWarning) component.issues.push({ name: detail.healthWarning.name, status: 'unverified', reason: detail.healthWarning.reason });
            if (completedSuccessfully(component.status) && (component.issues.length || component.pendingRestart)) {
              component.status = 'needs-attention';
            }
            if (result.code !== 0 && !component.issues.length) {
              component.status = 'failed'; component.reason = result.error || 'DSH command failed';
            }
          }
          continue;
        }
        const before = await command(item.version, 30, item.id + ':version-before');
        component.before = versionOf(before);
        if (!component.before) {
          if (item.allowUnknownBeforeUpdate && !checkOnly) {
            component.before = 'unknown';
            component.beforeVerified = false;
          } else {
            component.status = 'failed';
            component.reason = before.error || 'Installed version could not be verified';
            continue;
          }
        }
        if (checkOnly) {
          component.status = 'verified';
          if (item.id === 'pi-extensions' && item.inspect) {
            const inspected = await command(item.inspect, 60, item.id + ':list');
            if (inspected.code !== 0) { component.status = 'failed'; component.reason = 'Pi extension listing failed'; }
            else component.extensionInventory = sanitize(inspected.output).slice(-6000);
          }
          continue;
        }
        // npm may unlink a pre-existing custom launcher even with --bin-links=false.
        const launchers = (item.preserveLaunchers || []).map((file, index) => {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('Protected launcher is not a file');
          const backup = path.join(runDir, item.id + '-launcher-' + index + '.backup');
          if (stat.isFile()) { fs.copyFileSync(file, backup); fs.chmodSync(backup, 0o600); }
          return { file, mode:stat.mode, link:stat.isSymbolicLink() ? fs.readlinkSync(file) : null, backup };
        });
        let update;
        try {
          for (let attempt = 0; attempt <= Math.min(item.networkRetries || 0, 2); attempt++) {
            component.attempts = attempt + 1;
            update = await command(item.update, item.timeoutSeconds || 300, item.id + ':update');
            if (update.code === 0 || update.timedOut || Date.now() >= deadline ||
              !/ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket connection/i.test(update.output)) break;
            if (attempt < Math.min(item.networkRetries || 0, 2)) await new Promise(resolve => setTimeout(resolve, 2000));
          }
        }
        finally {
          for (const launcher of launchers) {
            const temp = launcher.file + '.agent-updater-' + process.pid;
            if (launcher.link !== null) fs.symlinkSync(launcher.link, temp);
            else { fs.copyFileSync(launcher.backup, temp); fs.chmodSync(temp, launcher.mode); }
            fs.renameSync(temp, launcher.file);
          }
        }
        component.exitCode = update.code;
        component.timedOut = update.timedOut;
        const after = await command(item.version, 30, item.id + ':version-after');
        component.after = versionOf(after);
        if (update.code !== 0 || update.timedOut) {
          component.status = 'failed'; component.reason = update.error ||
            (update.timedOut ? 'Update timed out' : 'Update returned a nonzero exit code');
          component.outputTail = sanitize(update.output).slice(-3000);
        } else if (!component.after) {
          component.status = 'unverified'; component.reason = 'Update exited successfully but version readback failed';
        } else if (item.id === 'pi-extensions') {
          const inspected = await command(item.inspect, 60, item.id + ':list-after');
          component.status = inspected.code === 0 ? 'updated-or-current' : 'unverified';
          component.extensionInventory = sanitize(inspected.output).slice(-6000);
          if (inspected.code !== 0) component.reason = 'Pi extension inventory readback failed';
        } else {
          component.status = component.before === component.after ? 'unchanged' : 'updated';
        }
      } catch (e) {
        component.status = 'failed'; component.reason = sanitize(e.message);
      } finally {
        component.finishedAt = new Date().toISOString(); save();
        if (['failed','unverified','deferred','partial','needs-attention'].includes(component.status) || component.pendingRestart) {
          await reportPhase('progress');
        }
      }
    }
    const bad = new Set(['failed', 'unverified', 'deferred', 'partial', 'needs-attention']);
    report.outcome = report.components.some(x => bad.has(x.status)) ? 'needs-attention' :
      report.components.some(x => x.status === 'success-with-warnings' || x.held?.length) ? 'success-with-warnings' : 'success';
    report.finishedAt = new Date().toISOString();
    save(); write('RUN-END mode=' + report.mode + ' outcome=' + report.outcome);
    await reportPhase('finish');
    await new Promise(resolve => log.end(resolve));
    process.exitCode = completedSuccessfully(report.outcome) ? 0 : 1;
    // Retain 30 days; deletion stays under this updater's own runs directory.
    const runsRoot = path.join(stateDir, 'runs');
    const cutoff = Date.now() - 30 * 86400000;
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === runId) continue;
      const target = path.resolve(runsRoot, entry.name);
      if (path.dirname(target) === path.resolve(runsRoot) && fs.statSync(target).mtimeMs < cutoff) {
        fs.rmSync(target, { recursive: true });
      }
    }
  }
} catch (e) {
  if (report) {
    report.outcome = 'failed'; report.finishedAt = new Date().toISOString(); report.error = sanitize(e.message);
    if (!checkOnly && config.notification) {
      try { report.notification = await notify(report, config.notification); }
      catch (error) { report.notification = {status:'failed',reason:sanitize(error.message)}; }
    }
    atomicJson(path.join(runDir, 'result.json'), report);
    atomicJson(path.join(stateDir, checkOnly ? 'latest-check.json' : 'latest-apply.json'), report);
  }
  console.error(sanitize(e.stack || e)); process.exitCode = 1;
} finally {
  try {
    const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (owner.runId === runId) fs.unlinkSync(lockFile);
  } catch {}
}
