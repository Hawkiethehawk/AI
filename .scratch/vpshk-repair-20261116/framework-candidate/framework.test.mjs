import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.join(root, '.test-runs');
fs.mkdirSync(fixtureRoot, { recursive: true });

function fixture(t, detail, childExit = 0) {
  const dir = fs.mkdtempSync(path.join(fixtureRoot, 'case-'));
  t.after(() => {
    const relative = path.relative(fs.realpathSync(fixtureRoot), fs.realpathSync(dir));
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(dir, { recursive: true });
  });
  const stub = path.join(dir, 'dsh-stub.cjs');
  const calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(stub, `
    const fs = require('fs');
    const args = process.argv.slice(2);
    const detail = JSON.parse(args[0]);
    detail.finishedAt = new Date().toISOString();
    fs.appendFileSync(${JSON.stringify(calls)}, 'called\\n');
    fs.writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify(detail));
    process.exitCode = ${childExit};
  `);
  const stateDir = path.join(dir, 'state');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    host: 'vpshk', stateDir, workDir: dir,
    components: [{ id: 'dsh-web-plugins', kind: 'dsh', timeoutSeconds: 600,
      command: { file: process.execPath, args: [stub, JSON.stringify(detail)] } }]
  }));
  const run = (extra = []) => {
    const child = spawnSync(process.execPath, [path.join(root, 'updater.mjs'), '--config', config, ...extra],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert(!child.error, child.error?.message);
    return child;
  };
  const report = name => JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
  return { run, report, calls, stateDir, config, dir };
}

test('verified updates with reminders retain warnings, held candidates and daily deduplication', t => {
  const f = fixture(t, {
    outcome: 'success-with-warnings', pendingRestart: false,
    plugins: [{ name: 'sidebar', status: 'kept-compatible', current: '0.31.1',
      blockedCandidate: { version: '0.32.1' }, reason: 'Current runtime does not support the candidate' }],
    warnings: [{ name: 'dsh-web-plugin-health', status: 'manual-acceptance-pending', reason: 'Interactive acceptance pending' }]
  });
  assert.equal(f.run().status, 0);
  const report = f.report('latest-apply.json');
  assert.equal(report.outcome, 'success-with-warnings');
  assert.equal(report.components[0].held[0].blockedCandidate.version, '0.32.1');
  assert.equal(report.components[0].warnings[0].reason, 'Interactive acceptance pending');
  assert.equal(report.components[0].issues.length, 0);
  assert.equal(fs.existsSync(path.join(f.stateDir, 'run.lock')), false);
  const repeat = f.run();
  assert.equal(repeat.status, 0);
  assert.match(repeat.output.join(''), /already completed successfully/);
  assert.equal(fs.readFileSync(f.calls, 'utf8').trim().split('\n').length, 1);
});

test('real plugin failures remain failures with nonzero process status', t => {
  const f = fixture(t, { outcome: 'needs-attention', plugins: [
    { name: 'broken', status: 'failed', reason: 'Installation failed' }
  ] }, 1);
  assert.equal(f.run().status, 1);
  const report = f.report('latest-apply.json');
  assert.equal(report.outcome, 'needs-attention');
  assert.equal(report.components[0].issues[0].status, 'failed');
});

test('unknown required peer evidence remains an error', t => {
  const f = fixture(t, { outcome: 'needs-attention', plugins: [
    { name: 'unknown-peer', status: 'unverified', reason: 'Required peer evidence missing' }
  ] }, 1);
  assert.equal(f.run(['--check-only']).status, 1);
  assert.equal(f.report('latest-check.json').outcome, 'needs-attention');
  assert.equal(fs.existsSync(path.join(f.stateDir, 'latest-apply.json')), false);
});

test('a failed child cannot be accepted as a successful compatibility hold', t => {
  const f = fixture(t, { outcome: 'success', plugins: [
    { name: 'sidebar', status: 'kept-compatible', current: '0.31.1' }
  ] }, 1);
  assert.equal(f.run().status, 1);
  assert.equal(f.report('latest-apply.json').components[0].status, 'failed');
});

test('legacy unverified health evidence cannot be hidden behind a successful child outcome', t => {
  const f = fixture(t, { outcome: 'success-with-warnings', plugins: [],
    healthWarning: { name: 'health', status: 'unverified', reason: 'Health evidence unavailable' }
  });
  assert.equal(f.run().status, 1);
  assert.equal(f.report('latest-apply.json').outcome, 'needs-attention');
});

test('low disk space defers mutations before launching a component, while check-only remains available', t => {
  const f = fixture(t, { outcome: 'success', plugins: [] });
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  const storage = fs.statfsSync(f.dir, { bigint: true });
  config.minFreeBytes = Number(storage.bavail * storage.bsize + 1024n * 1024n * 1024n);
  fs.writeFileSync(f.config, JSON.stringify(config));
  assert.equal(f.run().status, 1);
  const report = f.report('latest-apply.json');
  assert.equal(report.components[0].status, 'deferred');
  assert.match(report.components[0].reason, /Insufficient disk space/);
  assert.equal(fs.existsSync(f.calls), false);
  assert.equal(f.run(['--check-only']).status, 0);
  assert.equal(f.report('latest-check.json').outcome, 'success');
});
