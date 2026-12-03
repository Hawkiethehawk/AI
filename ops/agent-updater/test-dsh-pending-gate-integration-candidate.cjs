'use strict';
// VM + in-memory fs/process only. No real DSH, task, lifecycle or installer.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const here = __dirname;
const stateDir = path.resolve(here, 'state', 'dsh');
const runId = '2026-11-16T01-00-00-000Z-1234';
const runDir = path.join(stateDir, 'runs', runId);
const output = path.join(runDir, 'dsh-result.json');
const marker = path.join(stateDir, 'pending-restart.json');
const lockPath = path.join(stateDir, 'run.lock');

async function scenario({ markerState = 'present', lockPid = 1234 } = {}) {
  const files = new Map(), calls = { spawn: 0, markerWrites: 0, markerUnlinks: 0, host: 0 };
  const fakeFs = {
    realpathSync: p => p,
    lstatSync(p) {
      if (p === stateDir || p === runDir) return { isDirectory: () => true, isSymbolicLink: () => false };
      if (p === lockPath) return { isFile: () => true, isSymbolicLink: () => false, size: 100 };
      if (p === marker) {
        if (markerState === 'present') return { isFile: () => true, isSymbolicLink: () => false };
        const e = Error(markerState); e.code = markerState === 'denied' ? 'EACCES' : 'ENOENT'; throw e;
      }
      const e = Error('unexpected lstat'); e.code = 'ENOENT'; throw e;
    },
    readFileSync(p) { if (p === lockPath) return JSON.stringify({ pid: lockPid, runId }); throw Error('unexpected read'); },
    writeFileSync(p, data) { if (p === marker || p.startsWith(marker + '.')) { calls.markerWrites++; throw Error('marker must not be written'); } files.set(p, data); },
    renameSync(a, b) { assert.ok(files.has(a)); files.set(b, files.get(a)); files.delete(a); },
    unlinkSync(p) { if (p === marker) { calls.markerUnlinks++; throw Error('marker must not be unlinked'); } files.delete(p); },
    existsSync(p) { return p === marker && markerState === 'present'; },
  };
  const mockProcess = { argv: ['mock-electron', 'updater', '--output', output], env: { AGENT_UPDATER_RUN_DIR: runDir },
    ppid: 1234, pid: 5678, platform: 'win32', execPath: 'fake-electron', kill: () => true };
  const code = fs.readFileSync(path.join(here, 'dsh-updater-pending-gate-candidate.cjs'), 'utf8');
  const modules = {
    'node:fs': fakeFs,
    'node:child_process': { spawn: () => { calls.spawn++; throw Error('spawn forbidden'); } },
    'C:/Program Files/nodejs/node_modules/npm/node_modules/semver': {},
    './dsh-market.cjs': { OFFICIAL_NPM_REGISTRY: 'official', DSHM_GITHUB_REGISTRY: 'official' },
    './dsh-ops-backup.cjs': {},
    './dsh-host-layout.cjs': { resolveHostLayout: () => { calls.host++; throw Error('host sentinel'); } },
    './dsh-host-compat.cjs': {},
  };
  await vm.runInNewContext(code, { require: name => Object.hasOwn(modules, name) ? modules[name] : require(name),
    process: mockProcess, __dirname: here, console: { log() {}, error() {} }, setTimeout, clearTimeout });
  return { calls, result: files.has(output) ? JSON.parse(files.get(output)) : null };
}
test('present and unreadable marker record a block without touching marker or lifecycle', async () => {
  for (const markerState of ['present', 'denied']) {
    const s = await scenario({ markerState });
    assert.equal(s.result.outcome, 'needs-attention'); assert.equal(s.result.pendingRestart, true);
    assert.equal(s.calls.spawn + s.calls.host + s.calls.markerWrites + s.calls.markerUnlinks, 0);
  }
});
test('mismatched parent lock does not write unverified output or run lifecycle', async () => {
  const s = await scenario({ markerState: 'absent', lockPid: 9876 });
  assert.equal(s.result, null); assert.equal(s.calls.spawn + s.calls.host + s.calls.markerWrites + s.calls.markerUnlinks, 0);
});
test('matching lock and absent marker reach the next fake stage only', async () => {
  const s = await scenario({ markerState: 'absent' });
  assert.equal(s.calls.host, 1); assert.equal(s.calls.spawn + s.calls.markerWrites + s.calls.markerUnlinks, 0);
  assert.equal(s.result.outcome, 'failed'); assert.match(s.result.error, /host sentinel/);
});
