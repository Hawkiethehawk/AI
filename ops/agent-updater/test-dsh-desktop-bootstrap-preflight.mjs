import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const real = require('./dsh-desktop-bootstrap-preflight.cjs');
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const here = path.dirname(fileURLToPath(import.meta.url));

// Only this fixture stubs the hash. No filesystem, lifecycle, scheduler, network,
// package-manager, notification or real DSH operation is available to it.
function simulated({ wrongDigest = false } = {}) {
  const source = fs.readFileSync(path.join(here, 'dsh-desktop-bootstrap-preflight.cjs'), 'utf8');
  const module = { exports: {} };
  const fakeCrypto = {
    createHash: () => ({ update: () => ({ digest: () => wrongDigest ? Buffer.alloc(64) : Buffer.from(real.INTEGRITY.slice(7), 'base64') }) }),
    timingSafeEqual: crypto.timingSafeEqual
  };
  vm.runInNewContext(source, { module, exports: module.exports, Buffer,
    require: name => name === 'node:crypto' ? fakeCrypto : name === 'node:path' ? path : (() => { throw Error('Unexpected dependency'); })() });
  return module.exports;
}

function args() {
  return { metadataUrl: real.METADATA_URL, tarballUrl: real.TARBALL_URL,
    metadata: { name: 'dsh-m', version: '0.12.19', dist: { tarball: real.TARBALL_URL, integrity: real.INTEGRITY },
      engines: { node: '>=22.19.0' }, peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' }, scripts: { prepare: 'build' } },
    archive: Buffer.from('fixture tarball'), installed: { name: 'dsh-m', version: '0.12.16' },
    declaration: '0.12.16', lockEntry: { specifier: '0.12.16', version: '0.12.16(peer)' },
    desktopNodeVersion: '24.21.0', semver,
    hostCompatibility: { runtimeVersion: '0.2.2-rc.1', evaluate: () => [] } };
}

test('fixed official package, old install and official host contract produce a non-executing plan', () => {
  const plan = simulated().verifyBootstrap(args());
  assert.equal(plan.spec, 'dsh-m@0.12.19');
  assert.equal(plan.before, '0.12.16');
  assert.equal(plan.integrity, real.INTEGRITY);
  assert.equal(Object.isFrozen(plan), true);
});

test('source, identity, integrity and archive checks fail closed', () => {
  for (const change of [x => { x.metadataUrl = 'https://example.com/meta'; },
    x => { x.tarballUrl = 'https://example.com/package.tgz'; }, x => { x.metadata.name = 'other'; },
    x => { x.metadata.version = '0.12.20'; }, x => { x.metadata.dist.integrity = 'sha512-other'; },
    x => { x.archive = Buffer.alloc(0); }]) {
    const x = args(); change(x); assert.throws(() => simulated().verifyBootstrap(x));
  }
  assert.throws(() => simulated({ wrongDigest: true }).verifyBootstrap(args()), /integrity mismatch/);
  assert.throws(() => real.verifyBootstrap(args()), /integrity mismatch/);
});

test('state drift, incompatible host, unsupported Node and install scripts fail before mutation', () => {
  for (const change of [x => { x.installed.version = '0.12.17'; }, x => { x.declaration = '^0.12.16'; },
    x => { x.lockEntry.specifier = 'other'; }, x => { x.desktopNodeVersion = '18.0.0'; },
    x => { x.hostCompatibility = {}; }, x => { x.hostCompatibility.evaluate = () => ['engines.dsh mismatch']; },
    x => { x.metadata.scripts.install = 'unreviewed'; }]) {
    const x = args(); change(x); assert.throws(() => simulated().verifyBootstrap(x));
  }
});

test('manual run paths share only the lock and never replace the scheduled latest record', () => {
  const r = real.manualPaths({ stateDir: 'E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh', runId: 'manual-dsh-bootstrap-20261116T100000-a1b2c3d4' });
  assert.equal(path.basename(r.sharedLock), 'run.lock');
  assert.equal(path.basename(r.latestManual), 'latest-manual-bootstrap.json');
  assert.notEqual(path.basename(r.latestManual), 'latest-apply.json');
  assert.throws(() => real.manualPaths({ stateDir: 'E:/other', runId: 'manual-dsh-bootstrap-20261116T100000-a1b2c3d4' }));
  assert.throws(() => real.manualPaths({ stateDir: 'E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh', runId: '../latest-apply.json' }));
});

test('final verification requires exact installed version, lock integrity, and unchanged other plugins', () => {
  const plan = simulated().verifyBootstrap(args());
  const state = { plan, manifest: { dependencies: { 'dsh-m': '0.12.19', other: '1.0.0' } },
    installed: { name: 'dsh-m', version: '0.12.19' },
    lock: { importers: { '.': { dependencies: { 'dsh-m': { specifier: '0.12.19', version: '0.12.19(peer)' } } } },
      packages: { 'dsh-m@0.12.19': { resolution: { integrity: real.INTEGRITY } } } },
    beforeDeclarations: { 'dsh-m': '0.12.16', other: '1.0.0' }, beforeVersions: { other: '1.0.0' }, currentVersions: { other: '1.0.0' } };
  assert.equal(real.verifyInstalled(state), true);
  for (const mutate of [x => { x.manifest.dependencies.other = '2.0.0'; },
    x => { x.currentVersions.other = '2.0.0'; }, x => { delete x.beforeVersions.other; },
    x => { x.lock.packages['dsh-m@0.12.19'].resolution.integrity = 'sha512-invalid'; },
    x => { x.lock.importers['.'].dependencies['dsh-m'].specifier = '^0.12.19'; }]) {
    const copy = structuredClone(state); mutate(copy); assert.equal(real.verifyInstalled(copy), false);
  }
});
