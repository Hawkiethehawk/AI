'use strict';
// Static checks only: no scheduler, updater, service, SSH, or notification calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname;
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
test('daily local and cloud templates retain other components and exclude DSH', () => {
  const local = JSON.parse(read('config.local.json'));
  const cloud = JSON.parse(read('config.cloud.json'));
  assert.deepEqual(local.components.map(x => x.id), ['codex', 'omp', 'bili', 'agy', 'magpie']);
  assert.deepEqual(cloud.components.map(x => x.id), ['codex', 'omp', 'astrbot', 'napcat']);
  assert.ok(local.components.every(x => x.kind !== 'dsh'));
  assert.ok(cloud.components.every(x => x.kind !== 'dsh'));
});
test('daily runner rejects obsolete DSH parameter and selects only local config', () => {
  const source = read('run-local.ps1');
  assert.match(source, /^\s*\[CmdletBinding\(\)\]/);
  assert.match(source, /\$taskConfig\s*=\s*'config\.local\.json'/);
  assert.doesNotMatch(source, /dsh/i);
  assert.match(source, /\[switch\]\$CheckOnly/);
  assert.match(source, /\[switch\]\$ForceRun/);
});
test('inspection and registration do not invoke or wait for DSH', () => {
  const inspect = read('inspect.ps1'), register = read('register-local.ps1');
  assert.doesNotMatch(inspect, /dsh/i);
  assert.doesNotMatch(register, /dsh/i);
  assert.equal((inspect.match(/Get-ScheduledTask -TaskName 'Agent Tools Daily Update'/g) || []).length, 1);
  assert.match(register, /TaskName='Agent Tools Daily Update'/);
});
