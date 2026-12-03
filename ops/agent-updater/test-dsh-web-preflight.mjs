import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { inspectNpmEvidence } = require('./dsh-web-preflight.cjs');
const semver = createRequire(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'))('semver');

function archive(manifest) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write('package/package.json');
  const octal = (offset, length, value) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
  octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, bytes.length); octal(136, 12, 0);
  header.fill(32, 148, 156); header[156] = 48;
  octal(148, 8, header.reduce((sum, byte) => sum + byte, 0));
  return zlib.gzipSync(Buffer.concat([header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512), Buffer.alloc(1024)]));
}
function fixture() {
  const manifests = [ { name: 'root', version: '1.0.0', dependencies: { child: '^2.0.0' } },
    { name: 'child', version: '2.0.0' } ];
  const lock = { lockfileVersion: '9.0', importers: { '.': { dependencies: { root: { specifier: '1.0.0', version: '1.0.0' } } } }, packages: {}, snapshots: {} };
  const artifacts = {};
  for (const manifest of manifests) {
    const key = manifest.name + '@' + manifest.version, bytes = archive(manifest);
    const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
    const tarball = `https://registry.npmjs.org/${manifest.name}/-/${manifest.name}-${manifest.version}.tgz`;
    lock.packages[key] = { resolution: { integrity, tarball } };
    lock.snapshots[key] = manifest.name === 'root' ? { dependencies: { child: '2.0.0' } } : {};
    artifacts[key] = { archiveBase64: bytes.toString('base64'), metadata: { name: manifest.name, version: manifest.version, integrity, tarball } };
  }
  return { lock, name: 'root', version: '1.0.0', artifacts };
}
function replaceManifest(evidence, name, manifest) {
  const key = name + '@' + manifest.version, bytes = archive(manifest);
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  evidence.lock.packages[key].resolution.integrity = integrity;
  evidence.artifacts[key].metadata.integrity = integrity;
  evidence.artifacts[key].archiveBase64 = bytes.toString('base64');
}

test('complete offline npm evidence can be inspected but never authorizes installation', () => {
  const result = inspectNpmEvidence(fixture(), semver);
  assert.equal(result.evidence, 'consistent');
  assert.equal(result.packages, 2);
  assert.equal(result.productionAuthorized, false);
  assert.ok(result.limitations.length >= 3);
});
test('rejects modified archive, metadata disagreement, missing nodes and unofficial origins', () => {
  for (const mutate of [
    e => { e.artifacts['child@2.0.0'].archiveBase64 = Buffer.from('corrupt').toString('base64'); },
    e => { e.artifacts['child@2.0.0'].metadata.integrity = 'sha512-fake'; },
    e => { delete e.artifacts['child@2.0.0']; },
    e => { e.lock.packages['child@2.0.0'].resolution.tarball = 'https://mirror.invalid/child.tgz'; },
    e => { e.lock.snapshots['root@1.0.0'].dependencies.child = 'file:../child'; },
  ]) { const e = fixture(); mutate(e); assert.throws(() => inspectNpmEvidence(e, semver)); }
});
test('rejects lifecycle scripts, unresolved declarations and malformed archive content', () => {
  for (const manifest of [
    { name: 'child', version: '2.0.0', scripts: { preinstall: 'touch marker' } },
    { name: 'child', version: '2.0.0', dependencies: { sneaky: '^1.0.0' } },
    { name: 'child', version: '2.0.0', dependencies: { sneaky: 'github:owner/repo#main' } },
    { name: 'impostor', version: '2.0.0' },
  ]) { const e = fixture(); replaceManifest(e, 'child', manifest); assert.throws(() => inspectNpmEvidence(e, semver)); }
  const e = fixture(), broken = Buffer.from('not gzip');
  const digest = 'sha512-' + crypto.createHash('sha512').update(broken).digest('base64');
  e.artifacts['child@2.0.0'].archiveBase64 = broken.toString('base64');
  e.artifacts['child@2.0.0'].metadata.integrity = digest;
  e.lock.packages['child@2.0.0'].resolution.integrity = digest;
  assert.throws(() => inspectNpmEvidence(e, semver));
});
