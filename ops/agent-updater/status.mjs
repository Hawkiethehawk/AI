// Read-only inspection: never calls update, list, recovery, or installation commands.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { summary as notificationSummary } from './notification-state.mjs';
const args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const apply = read(path.join(config.stateDir, 'latest-apply.json'));
const check = read(path.join(config.stateDir, 'latest-check.json'));
const lock = read(path.join(config.stateDir, 'run.lock'));
let active = false;
if (lock?.pid) { try { process.kill(lock.pid, 0); active = true; } catch {} }
const output = {
  host: config.host, inspectedAt: new Date().toISOString(), today, timezone: 'Asia/Shanghai',
  apply: apply ? {
    runId: apply.runId, date: apply.date, mode: apply.mode, startedAt: apply.startedAt,
    finishedAt: apply.finishedAt, outcome: apply.outcome, currentDay: apply.date === today
  } : null,
  validation: check ? { runId: check.runId, date: check.date, mode: check.mode, outcome: check.outcome } : null,
  updaterRunning: active, components: []
};
output.notification = apply?.notification || null;
output.unifiedNotification = notificationSummary(read(path.join(config.stateDir,'notification-rounds','latest.json')));
for (const item of config.components) {
  const record = apply?.components?.find(c => c.id === item.id);
  const result = { id: item.id, status: record?.status || 'no-apply-record',
    before: record?.before, after: record?.after, reason: record?.reason };
  if (item.kind === 'dsh') {
    const detail = record?.detailFile ? read(record.detailFile) : null;
    result.pendingRestart = detail?.pendingRestart || false;
    result.lifecycle = detail?.lifecycle || null;
    const desktop = spawnSync('C:/Users/cy/AppData/Local/Microsoft/WindowsApps/pwsh.exe',
      ['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',path.join(config.workDir,'dsh-lifecycle.ps1'),'-Action','Status'],
      {windowsHide:true,encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe']});
    try { result.currentDesktop = desktop.status === 0 ? JSON.parse(desktop.stdout) : {verified:false}; }
    catch { result.currentDesktop = {verified:false}; }
    result.plugins = detail?.plugins?.map(p => {
      let current;
      try {
        current = read(path.join('C:/Users/cy/.dsh/profiles/desktop/node_modules', p.name, 'package.json'))?.version;
      } catch {}
      return { name: p.name, status: p.status, before: p.before, after: p.after,
        current, reason: p.reason, splitState: p.splitState || false };
    }) || [];
  } else {
    const version = spawnSync(item.version.file, item.version.args, {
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
if (args.includes('--timer')) {
  const timer = spawnSync('/usr/bin/systemctl', ['show', 'agent-updater.timer',
    '-p', 'ActiveState', '-p', 'UnitFileState', '-p', 'NextElapseUSecRealtime', '-p', 'LastTriggerUSec'],
    { encoding: 'utf8', timeout: 10000 });
  output.scheduler = { verified: timer.status === 0 };
  for (const line of String(timer.stdout).trim().split('\n')) {
    const split = line.indexOf('=');
    if (split > 0) output.scheduler[line.slice(0, split)] = line.slice(split + 1);
  }
  const collector = spawnSync('/usr/bin/systemctl', ['show','agent-updater-notify.timer','-p','ActiveState','-p','UnitFileState'], {encoding:'utf8',timeout:10000});
  output.notificationScheduler = {verified:collector.status === 0};
  for (const line of String(collector.stdout).trim().split('\n')) {
    const split=line.indexOf('=');
    if(split>0)output.notificationScheduler[line.slice(0,split)]=line.slice(split+1);
  }
}
console.log(JSON.stringify(output, null, 2));
