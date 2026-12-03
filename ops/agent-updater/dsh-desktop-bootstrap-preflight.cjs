'use strict';

// Offline/pure verification only: this module has no CLI, lifecycle, network,
// filesystem mutation, scheduler, installation or notification implementation.
const crypto = require('node:crypto');
const path = require('node:path');

const PACKAGE = 'dsh-m';
const BEFORE = '0.12.16';
const TARGET = '0.12.19';
const METADATA_URL = 'https://registry.npmjs.org/dsh-m/0.12.19';
const TARBALL_URL = 'https://registry.npmjs.org/dsh-m/-/dsh-m-0.12.19.tgz';
const INTEGRITY = 'sha512-CQavJ1m+qARrd1F3xu2ltc/6T/RN0kIdqJSUMzpbFCAhMmBRmOdr6mqDmwFicYwp0j/oP2XnAnf1ML/EoTtAgg==';
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

function verifyBootstrap({ metadata, metadataUrl, tarballUrl, archive, installed,
  declaration, lockEntry, desktopNodeVersion, semver, hostCompatibility }) {
  if (metadataUrl !== METADATA_URL || tarballUrl !== TARBALL_URL ||
      metadata?.name !== PACKAGE || metadata?.version !== TARGET ||
      metadata?.dist?.tarball !== TARBALL_URL || metadata?.dist?.integrity !== INTEGRITY) {
    throw Error('Official npm package identity, source, or pinned integrity is not verified');
  }
  if (!Buffer.isBuffer(archive) || !archive.length || archive.length > MAX_ARCHIVE_BYTES) {
    throw Error('Official npm package archive is unavailable or exceeds the size limit');
  }
  const actual = crypto.createHash('sha512').update(archive).digest();
  const expected = Buffer.from(INTEGRITY.slice('sha512-'.length), 'base64');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw Error('Official npm package archive integrity mismatch');
  }
  if (installed?.name !== PACKAGE || installed.version !== BEFORE || declaration !== BEFORE ||
      lockEntry?.specifier !== BEFORE || String(lockEntry?.version || '').split('(')[0] !== BEFORE) {
    throw Error('Installed package, declaration, or lock differs from the reviewed baseline');
  }
  if (!semver || !semver.valid(desktopNodeVersion) || typeof metadata.engines?.node !== 'string' ||
      !semver.satisfies(desktopNodeVersion, metadata.engines.node, { includePrerelease: true })) {
    throw Error('Desktop Node runtime compatibility is not verified');
  }
  if (typeof hostCompatibility?.evaluate !== 'function' || !hostCompatibility.runtimeVersion) {
    throw Error('Official DSH host compatibility API is not verified');
  }
  const issues = hostCompatibility.evaluate(metadata);
  if (!Array.isArray(issues) || issues.length) throw Error('Official DSH host compatibility requirement is not satisfied');
  const scripts = metadata.scripts || {};
  if (typeof scripts !== 'object' || Array.isArray(scripts)) throw Error('Installation script metadata is invalid');
  if (['preinstall', 'install', 'postinstall'].some(name => Object.hasOwn(scripts, name))) {
    throw Error('Installation lifecycle scripts require separate review');
  }
  return Object.freeze({ name: PACKAGE, before: BEFORE, target: TARGET, spec: `${PACKAGE}@${TARGET}`,
    metadataUrl: METADATA_URL, tarballUrl: TARBALL_URL, integrity: INTEGRITY,
    hostVersion: hostCompatibility.runtimeVersion, desktopNodeVersion });
}

function verifyInstalled({ plan, manifest, installed, lock, beforeDeclarations, beforeVersions, currentVersions }) {
  if (plan?.name !== PACKAGE || plan.target !== TARGET || plan.integrity !== INTEGRITY) return false;
  const current = manifest?.dependencies;
  const importer = lock?.importers?.['.']?.dependencies?.[PACKAGE];
  const pkg = lock?.packages?.[`${PACKAGE}@${TARGET}`];
  if (installed?.name !== PACKAGE || installed.version !== TARGET || current?.[PACKAGE] !== TARGET ||
      importer?.specifier !== TARGET || String(importer?.version || '').split('(')[0] !== TARGET ||
      pkg?.resolution?.integrity !== INTEGRITY) return false;
  if (!beforeDeclarations || !beforeVersions || !currentVersions) return false;
  const others = Object.keys(beforeDeclarations).filter(name => name !== PACKAGE).sort();
  if (JSON.stringify(others) !== JSON.stringify(Object.keys(current).filter(name => name !== PACKAGE).sort())) return false;
  return others.every(name => current[name] === beforeDeclarations[name] &&
    typeof beforeVersions[name] === 'string' && beforeVersions[name].length > 0 &&
    currentVersions[name] === beforeVersions[name]);
}

function manualPaths({ stateDir, runId }) {
  const expected = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh');
  if (typeof stateDir !== 'string' || path.resolve(stateDir).toLowerCase() !== expected.toLowerCase() ||
      typeof runId !== 'string' || !/^manual-dsh-bootstrap-\d{8}T\d{6}-[a-zA-Z0-9]{8,32}$/.test(runId)) {
    throw Error('Manual bootstrap state path or run identity is invalid');
  }
  const runDir = path.join(expected, 'runs', runId);
  return { sharedLock: path.join(expected, 'run.lock'), runDir,
    runResult: path.join(runDir, 'result.json'),
    latestManual: path.join(expected, 'latest-manual-bootstrap.json') };
}

module.exports = { verifyBootstrap, verifyInstalled, manualPaths,
  PACKAGE, BEFORE, TARGET, METADATA_URL, TARBALL_URL, INTEGRITY };
