'use strict';

// Read-only transport readiness. This does not access HTTP, credentials, user
// sessions, or plugin state. A reachable port is not proof of application health.
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');

const UNIT = 'deepseek-harness.service';
const GATEWAY = '/srv/apps/hawkie-homepage/services/dsh-gateway/gateway.py';
const DSH_MAIN = '/home/ubuntu/.local/opt/deepseek-harness-clean/node_modules/@deepseek-ai/dsh/lib/bin.js';

async function systemdState(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Error('deadline exceeded');
  const output = await new Promise((resolve, reject) => {
    execFile('/usr/bin/systemctl', ['show', UNIT, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'Job'],
      { encoding: 'utf8', timeout: Math.max(1, Math.min(3000, remaining)), maxBuffer: 16384 },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
  return Object.fromEntries(output.trim().split('\n').filter(x => x.includes('=')).map(line => {
    const n = line.indexOf('='); return [line.slice(0, n), line.slice(n + 1)];
  }));
}

async function processState(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { gateway: false, dsh: false };
  async function args(n) { return (await fs.readFile(`/proc/${n}/cmdline`)).toString().split('\0').filter(Boolean); }
  const main = await args(pid);
  const gateway = main.includes(GATEWAY);
  // The gateway launches a direct child, whose shell wrapper execs Node.
  const list = await fs.readFile(`/proc/${pid}/task/${pid}/children`, 'utf8');
  const childPids = list.trim().split(/\s+/).filter(x => /^\d+$/.test(x)).map(Number);
  let dsh = false;
  for (const child of childPids) {
    try { const argv = await args(child); if (argv.includes(DSH_MAIN) && argv.includes('web')) dsh = true; }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
  }
  return { gateway, dsh };
}

function tcpReachable(port, deadline) {
  return new Promise(resolve => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return resolve(false);
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = result => { if (!done) { done = true; socket.destroy(); resolve(result); } };
    socket.setTimeout(Math.max(1, Math.min(1500, remaining)));
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function checkWebHealth({ deadline, io = {} } = {}) {
  const result = { systemd: { verified: false }, process: { verified: false },
    listeners: { gateway: false, dsh: false }, pluginHealth: 'unverified', ready: false };
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return result;
  const getSystemd = io.systemdState || systemdState;
  const getProcess = io.processState || processState;
  const connect = io.tcpReachable || tcpReachable;
  try {
    const before = await getSystemd(deadline);
    const pid = Number(before.MainPID);
    result.systemd = { verified: true, load: before.LoadState, active: before.ActiveState,
      sub: before.SubState, mainPid: pid, job: before.Job || '0' };
    if (before.LoadState !== 'loaded' || before.ActiveState !== 'active' || before.SubState !== 'running' ||
        !Number.isSafeInteger(pid) || pid < 1 || (before.Job && before.Job !== '0')) return result;
    const p = await getProcess(pid);
    result.process = { verified: true, gateway: p.gateway === true, dsh: p.dsh === true };
    if (!result.process.gateway || !result.process.dsh || Date.now() >= deadline) return result;
    const [gateway, dsh] = await Promise.all([connect(3081, deadline), connect(3080, deadline)]);
    result.listeners = { gateway: gateway === true, dsh: dsh === true };
    if (!result.listeners.gateway || !result.listeners.dsh || Date.now() >= deadline) return result;
    const after = await getSystemd(deadline);
    result.ready = after.LoadState === 'loaded' && after.ActiveState === 'active' && after.SubState === 'running' &&
      Number(after.MainPID) === pid && (!after.Job || after.Job === '0') && Date.now() < deadline;
  } catch { /* Missing evidence remains unverified; never surface command output. */ }
  return result;
}

module.exports = { checkWebHealth, tcpReachable };
