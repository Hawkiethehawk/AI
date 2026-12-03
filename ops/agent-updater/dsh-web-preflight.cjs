// Offline evidence inspection only. This module never authorizes installation.
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const market = require('./dsh-web-market.cjs');

function reject(message) { throw new Error(message); }
function manifestFromArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 16 * 1024 * 1024) reject('Archive size is invalid');
  const tar = zlib.gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 });
  let pos = 0, manifest, ended = false;
  while (pos + 512 <= tar.length) {
    const header = tar.subarray(pos, pos + 512);
    if (header.every(byte => byte === 0)) { ended = true; break; }
    const text = (start, size) => header.subarray(start, start + size).toString('utf8').replace(/\0.*$/s, '');
    const number = (start, size) => {
      const value = text(start, size).trim();
      if (!/^[0-7]+$/.test(value)) reject('Unsupported tar numeric field');
      return parseInt(value, 8);
    };
    const expected = number(148, 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (sum !== expected) reject('Invalid tar header checksum');
    const name = (text(345, 155) ? text(345, 155) + '/' : '') + text(0, 100);
    const type = header[156], size = number(124, 12);
    if (!name.startsWith('package/') || name.includes('\\') || name.split('/').includes('..') ||
        ![0, 48, 53].includes(type)) reject('Unsupported or unsafe archive entry');
    pos += 512;
    if (!Number.isSafeInteger(size) || pos + size > tar.length) reject('Truncated archive');
    if (name === 'package/package.json') {
      if (manifest || type === 53 || size > 1024 * 1024) reject('Invalid package manifest');
      try { manifest = JSON.parse(tar.subarray(pos, pos + size).toString('utf8')); }
      catch { reject('Invalid package manifest JSON'); }
    }
    pos += Math.ceil(size / 512) * 512;
  }
  if (!ended || !manifest || typeof manifest !== 'object' || Array.isArray(manifest)) reject('Missing package manifest or tar terminator');
  return manifest;
}

function inspectNpmEvidence({ lock, name, version, artifacts }, semver) {
  market.validateNpmLock(lock, name, version, semver);
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) reject('Missing offline artifact evidence');
  const root = lock.importers['.'].dependencies[name];
  const queue = [[name, root.version]], seen = new Set();
  while (queue.length) {
    const [pkg, ref] = queue.pop(), snapshotKey = pkg + '@' + ref;
    if (seen.has(snapshotKey)) continue;
    seen.add(snapshotKey);
    const release = ref.split('(')[0], key = pkg + '@' + release;
    const entry = lock.packages[key], snapshot = lock.snapshots[snapshotKey], artifact = artifacts[key];
    if (!artifact || typeof artifact.archiveBase64 !== 'string' || artifact.archiveBase64.length > 24 * 1024 * 1024 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(artifact.archiveBase64)) {
      reject('Missing or malformed archive bytes');
    }
    const bytes = Buffer.from(artifact.archiveBase64, 'base64');
    if (bytes.toString('base64') !== artifact.archiveBase64) reject('Noncanonical archive bytes');
    const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
    if (integrity !== entry.resolution.integrity || artifact.metadata?.integrity !== integrity ||
        artifact.metadata?.tarball !== entry.resolution.tarball || artifact.metadata?.name !== pkg ||
        artifact.metadata?.version !== release) reject('Artifact, lock and registry metadata disagree');
    const manifest = manifestFromArchive(bytes);
    if (manifest.name !== pkg || manifest.version !== release ||
        (manifest.scripts !== undefined && (!manifest.scripts || typeof manifest.scripts !== 'object' ||
          Array.isArray(manifest.scripts) || Object.keys(manifest.scripts).length)) ||
        manifest.bundleDependencies || manifest.bundledDependencies) {
      reject('Manifest identity, scripts or bundled dependencies are unsupported');
    }
    const deps = { ...(snapshot.dependencies || {}), ...(snapshot.optionalDependencies || {}) };
    const declared = { ...(manifest.dependencies || {}), ...(manifest.optionalDependencies || {}), ...(manifest.peerDependencies || {}) };
    for (const [dep, range] of Object.entries(declared)) {
      if (typeof range !== 'string' || !semver.validRange(range)) reject('Non-registry or invalid declared dependency');
      const actual = deps[dep];
      const optionalPeer = manifest.peerDependenciesMeta?.[dep]?.optional === true &&
        !Object.hasOwn(manifest.dependencies || {}, dep) && !Object.hasOwn(manifest.optionalDependencies || {}, dep);
      if (actual === undefined && optionalPeer) continue;
      if (typeof actual !== 'string' || !semver.satisfies(actual.split('(')[0], range)) reject('Dependency closure or range mismatch');
    }
    for (const [dep, actual] of Object.entries(deps)) {
      if (!Object.hasOwn(declared, dep)) reject('Undeclared lock dependency');
      queue.push([dep, actual]);
    }
  }
  return { evidence: 'consistent', packages: seen.size, productionAuthorized: false,
    limitations: ['Registry metadata authenticity and network/redirect policy are not established offline',
      'Installation sandbox, scripts disabled and frozen offline store are not established',
      'GitHub dependency graph verification is not implemented'] };
}

module.exports = { inspectNpmEvidence, manifestFromArchive };
