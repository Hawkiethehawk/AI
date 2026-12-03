// Read-only inspection: never calls update, list, recovery, or installation commands.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { summary as notificationSummary } from './notification-state.mjs';
async function webHealth(config, deadline) {
  const health = await import(pathToFileURL(path.join(config.workDir, 'dsh-web-health.cjs')).href);
  return (health.checkWebHealth || health.default?.checkWebHealth)({ deadline });
}
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
export async function inspectStatus(config, { timer: inspectTimer = false, readJson = read, spawn = spawnSync,
  platform = process.platform, homeDir = os.homedir(), now = Date.now, checkWebHealth = webHealth } = {}) {
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date(now()));
const apply = readJson(path.join(config.stateDir, 'latest-apply.json'));
const check = readJson(path.join(config.stateDir, 'latest-check.json'));
const lock = readJson(path.join(config.stateDir, 'run.lock'));
let active = false;
if (lock?.pid) { try { process.kill(lock.pid, 0); active = true; } catch {} }
const interrupted = Boolean(apply && !apply.finishedAt && !active);
const output = {
  host: config.host, inspectedAt: new Date(now()).toISOString(), today, timezone: 'Asia/Shanghai',
  apply: apply ? {
    runId: apply.runId, date: apply.date, mode: apply.mode, startedAt: apply.startedAt,
    finishedAt: apply.finishedAt, outcome: apply.outcome, currentDay: apply.date === today,
    interrupted, effectiveOutcome: interrupted ? 'interrupted' : apply.outcome,
    reason: interrupted ? '最近一次实际升级报告未结束，更新进程已退出；检查结果不代表实际升级成功。' : undefined,
    warnings: apply.warnings || [], held: apply.held || []
  } : null,
  validation: check ? { runId: check.runId, date: check.date, mode: check.mode, outcome: check.outcome } : null,
  updaterRunning: active, interrupted, components: []
};
output.notification = apply?.notification || null;
output.unifiedNotification = notificationSummary(readJson(path.join(config.stateDir,'notification-rounds','latest.json')));
for (const item of config.components) {
  const record = apply?.components?.find(c => c.id === item.id);
  const result = { id: item.id, status: record?.status || 'no-apply-record',
    before: record?.before, after: record?.after, reason: record?.reason,
    interrupted: interrupted && record?.status === 'running',
    warnings: record?.warnings || [], held: record?.held || [], issues: record?.issues || [] };
  if (item.kind === 'dsh') {
    const detail = record?.detailFile ? readJson(record.detailFile) : null;
    result.pendingRestart = detail?.pendingRestart || false;
    result.lifecycle = detail?.lifecycle || null;
    result.warnings = record?.warnings || detail?.warnings || [];
    result.held = record?.held || detail?.held || [];
    let profileRoot;
    if (platform === 'win32') {
    const desktop = spawn('C:/Users/cy/AppData/Local/Microsoft/WindowsApps/pwsh.exe',
      ['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',path.join(config.workDir,'dsh-lifecycle.ps1'),'-Action','Status'],
      {windowsHide:true,encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe']});
    try { result.currentDesktop = desktop.status === 0 ? JSON.parse(desktop.stdout) : {verified:false}; }
    catch { result.currentDesktop = {verified:false}; }
    profileRoot = 'C:/Users/cy/.dsh/profiles/desktop/node_modules';
    } else {
      // Transport readiness does not establish plugin or manual acceptance.
      try { result.currentWeb = await checkWebHealth(config, now() + 25000); }
      catch { result.currentWeb = {ready:false,pluginHealth:'unverified'}; }
      profileRoot = path.join(homeDir, '.dsh', 'profiles', 'web', 'node_modules');
    }
    result.plugins = detail?.plugins?.map(p => {
      let current;
      try {
        current = readJson(path.join(profileRoot, p.name, 'package.json'))?.version;
      } catch {}
      return { name: p.name, status: p.status, before: p.before, after: p.after,
        current, reason: p.reason, splitState: p.splitState || false, blockedCandidate:p.blockedCandidate };
    }) || [];
  } else {
    const version = spawn(item.version.file, item.version.args, {
      cwd: config.workDir, env: { ...process.env, ...config.env, ...item.version.env },
      windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe']
    });
    const match = String(version.stdout).match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
    result.currentVersion = version.status === 0 && match ? match[0] : null;
    result.versionVerified = result.currentVersion !== null;
    if (!result.versionVerified) {
      result.versionDiagnostics = {
        status: version.status,
        error: version.error?.message || null,
        stdout: String(version.stdout || '').slice(-1000),
        stderr: String(version.stderr || '').slice(-1000)
      };
    }
    if (record?.after && result.currentVersion) result.matchesRecordedVersion = result.currentVersion === record.after;
  }
  output.components.push(result);
}
if (inspectTimer) {
  const timer = spawn('/usr/bin/systemctl', ['show', 'agent-updater.timer',
    '-p', 'ActiveState', '-p', 'UnitFileState', '-p', 'NextElapseUSecRealtime', '-p', 'LastTriggerUSec'],
    { encoding: 'utf8', timeout: 10000 });
  output.scheduler = { verified: timer.status === 0 };
  for (const line of String(timer.stdout).trim().split('\n')) {
    const split = line.indexOf('=');
    if (split > 0) output.scheduler[line.slice(0, split)] = line.slice(split + 1);
  }
  const collector = spawn('/usr/bin/systemctl', ['show','agent-updater-notify.timer','-p','ActiveState','-p','UnitFileState'], {encoding:'utf8',timeout:10000});
  output.notificationScheduler = {verified:collector.status === 0};
  for (const line of String(collector.stdout).trim().split('\n')) {
    const split=line.indexOf('=');
    if(split>0)output.notificationScheduler[line.slice(0,split)]=line.slice(split+1);
  }
}
return output;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
  console.log(JSON.stringify(await inspectStatus(config, {timer:args.includes('--timer')}), null, 2));
}
