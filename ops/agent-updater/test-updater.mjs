import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const scratchRoot = path.resolve(root, '../../.scratch');
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'agent-updater-test-'));
const fixture = path.join(scratch, 'fixture.cjs');
fs.writeFileSync(fixture, [
  "const fs = require('node:fs');",
  "const [mode, file] = process.argv.slice(2);",
  "if (mode === 'version') console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '1.0.0');",
  "else if (mode === 'update') fs.writeFileSync(file, '2.0.0');",
  "else if (mode === 'fail') { console.error('expected failure'); process.exit(7); }",
  "else if (mode === 'corrupt') fs.writeFileSync(file, 'invalid-version');",
  "else if (mode === 'slow') setTimeout(() => fs.writeFileSync(file, '3.0.0'), 5000);",
  "else if (mode === 'unlink') { fs.unlinkSync(file); process.exit(7); }",
  "else if (mode === 'background') { require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 2500)'], {stdio:'inherit',detached:true,windowsHide:true,cwd:require('node:path').parse(process.cwd()).root}).unref(); fs.writeFileSync(file,'2.0.0'); }",
  "else if (mode === 'network-retry') { if(!fs.existsSync(file)){fs.writeFileSync(file,'1.0.0');console.error('ECONNRESET');process.exit(7);}fs.writeFileSync(file,'2.0.0'); }"
].join('\n'));
function makeConfig(name, modes) {
  const stateDir = path.join(scratch, name);
  const config = {
    host: 'fixture', stateDir, workDir: scratch, maxRunSeconds: 20,
    components: modes.map((mode, index) => {
      const file = path.join(scratch, name + '-' + index + '.version');
      const command = operation => ({ file: process.execPath, args: [fixture, operation, file] });
      return { id: 'tool-' + index, version: command('version'), update: command(mode), networkRetries:mode==='network-retry'?1:0, timeoutSeconds: ['slow','background'].includes(mode) ? 1 : 5 };
    })
  };
  const file = path.join(scratch, name + '.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return { file, stateDir };
}
function execute(test, flags = []) {
  return spawnSync(process.execPath, [path.join(root, 'updater.mjs'), '--config', test.file, ...flags],
    { encoding: 'utf8', windowsHide: true, timeout: 25000 });
}
function result(test, check = false) {
  return JSON.parse(fs.readFileSync(path.join(test.stateDir, check ? 'latest-check.json' : 'latest-apply.json'), 'utf8'));
}
try {
  const isolated = makeConfig('failure-isolation', ['fail', 'update']);
  assert.equal(execute(isolated).status, 1);
  assert.deepEqual(result(isolated).components.map(x => x.status), ['failed', 'updated']);
  console.log('PASS failure isolation and actual version readback');

  const check = makeConfig('check-only', ['update']);
  assert.equal(execute(check, ['--check-only']).status, 0);
  assert.equal(result(check, true).mode, 'check-only');
  assert.equal(fs.existsSync(path.join(scratch, 'check-only-0.version')), false);
  assert.equal(fs.existsSync(path.join(check.stateDir, 'latest-apply.json')), false);
  console.log('PASS check-only never runs updates or impersonates an apply run');

  const corrupt = makeConfig('verification', ['corrupt', 'update']);
  assert.equal(execute(corrupt).status, 1);
  assert.deepEqual(result(corrupt).components.map(x => x.status), ['unverified', 'updated']);
  console.log('PASS successful exit with broken version is unverified');

  const timeout = makeConfig('timeout', ['slow', 'update']);
  assert.equal(execute(timeout).status, 1);
  assert.equal(result(timeout).components[0].timedOut, true);
  assert.equal(result(timeout).components[1].status, 'updated');
  console.log('PASS timeout terminates its process tree and continues');

  const locked = makeConfig('overlap', ['update']);
  fs.mkdirSync(locked.stateDir);
  fs.writeFileSync(path.join(locked.stateDir, 'run.lock'), JSON.stringify({ pid: process.pid, runId: 'other-run' }));
  assert.equal(execute(locked).status, 0);
  assert.equal(fs.existsSync(path.join(locked.stateDir, 'latest-apply.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(locked.stateDir, 'run.lock'))).runId, 'other-run');
  console.log('PASS overlapping runs preserve the active lock and result');

  const protectedRun = makeConfig('protected-launcher', ['unlink']);
  const protectedConfig = JSON.parse(fs.readFileSync(protectedRun.file, 'utf8'));
  const launcher = path.join(scratch, 'custom-codex-launcher');
  fs.writeFileSync(launcher, 'custom proxy wrapper\n');
  protectedConfig.components[0].preserveLaunchers = [launcher];
  protectedConfig.components[0].update.args[2] = launcher;
  fs.writeFileSync(protectedRun.file, JSON.stringify(protectedConfig));
  assert.equal(execute(protectedRun).status, 1);
  assert.equal(fs.readFileSync(launcher, 'utf8'), 'custom proxy wrapper\n');
  assert.equal(result(protectedRun).components[0].after, '1.0.0');
  console.log('PASS failed package command cannot remove a protected launcher');

  const background = makeConfig('background-restart', ['background']);
  assert.equal(execute(background).status, 0);
  assert.equal(result(background).components[0].timedOut, false);
  assert.equal(result(background).components[0].after, '2.0.0');
  console.log('PASS a restarted background child cannot hold the updater pipe open');
  const retry = makeConfig('transient-network', ['network-retry']);
  assert.equal(execute(retry).status, 0);
  assert.equal(result(retry).components[0].attempts, 2);
  assert.equal(result(retry).components[0].after, '2.0.0');
  console.log('PASS transient network failures retry and verify the recovered version');
} finally {
  if (path.dirname(scratch) !== scratchRoot) throw new Error('Scratch cleanup path escaped its root');
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries:30, retryDelay:100 });
}
