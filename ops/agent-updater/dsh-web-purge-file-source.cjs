'use strict';

// Verify the current local artifact against the matching tagged official release.
// This helper is read-only: failures never rewrite a profile or install a package.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');

const ROOT = '/home/ubuntu/.dsh/dsh-purge-community/pkgs';
const REPO = 'kingcharleslzy-ai/dsh-purge';
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA = /^[0-9a-f]{64}$/;
const MAX_FILE = 100 * 1024 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;

async function jsonLimited(response) {
  const len = response.headers?.get('content-length');
  if (len && (!/^\d+$/.test(len) || Number(len) > MAX_RESPONSE)) throw Error('response-limit');
  if (!response.body?.getReader) throw Error('response-invalid');
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) throw Error('response-limit');
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Error('response-invalid'); }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function inspectArtifact({ source, installedVersion }, io = {}) {
  const disk = io.fs || fs;
  // root is an injection seam for isolated tests; production callers omit io.
  const root = io.root || ROOT;
  if (typeof source !== 'string' || !source.startsWith('file:') || source.length > 4096 ||
      typeof installedVersion !== 'string' || !VERSION.test(installedVersion) || installedVersion.length > 64) {
    throw Error('identity-unverified');
  }
  let url, file;
  try {
    url = new URL(source);
    if (url.protocol !== 'file:' || url.host || url.search || url.hash) throw Error();
    file = fileURLToPath(url);
  } catch { throw Error('path-unverified'); }
  if (!path.isAbsolute(file) || path.resolve(file) !== file || path.resolve(root) !== root) throw Error('path-unverified');
  const relative = path.relative(root, file).split(path.sep);
  if (relative.length !== 2 || !SHA.test(relative[0]) ||
      relative[1] !== `dsh-purge-community-${installedVersion}.tgz`) throw Error('path-unverified');
  // realpath rejects symlinked root, directory, or file, including escapes.
  if (disk.realpathSync(root) !== root || disk.realpathSync(file) !== file) throw Error('path-unverified');
  const fd = disk.openSync(file, disk.constants.O_RDONLY | (disk.constants.O_NOFOLLOW || 0));
  try {
    const before = disk.fstatSync(fd);
    if (!before.isFile() || before.size <= 0 || before.size > MAX_FILE) throw Error('artifact-unverified');
    const hash = crypto.createHash('sha256'); const buf = Buffer.allocUnsafe(64 * 1024);
    let n; while ((n = disk.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
    const after = disk.fstatSync(fd);
    const current = disk.lstatSync(file);
    if (!sameFile(before, after) || !sameFile(after, current) || current.isSymbolicLink()) throw Error('artifact-changed');
    const digest = hash.digest('hex');
    if (digest !== relative[0]) throw Error('artifact-digest-mismatch');
    return { digest, version: installedVersion, file, stat: after };
  } finally { disk.closeSync(fd); }
}

async function verifyPurgeFileSource({ source, installedVersion, deadline, fetchImpl = globalThis.fetch } = {}, io = {}) {
  let artifact;
  try { artifact = inspectArtifact({ source, installedVersion }, io); }
  catch (error) {
    const reason = ['identity-unverified','path-unverified','artifact-unverified','artifact-changed','artifact-digest-mismatch'].includes(error?.message)
      ? error.message : 'artifact-unverified';
    return { verified: false, reason };
  }
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || typeof fetchImpl !== 'function') return { verified: false, reason: 'deadline-unverified' };
  const tag = `v${artifact.version}`;
  const api = `https://api.github.com/repos/${REPO}/releases/tags/${tag}`;
  const html = `https://github.com/${REPO}/releases/tag/${tag}`;
  const name = `dsh-purge-community-${artifact.version}.tgz`;
  const installedUrl = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Error('timeout')); }, Math.min(deadline - Date.now(), 2147483647));
  });
  try {
    const work = (async () => {
    const response = await fetchImpl(api, { method: 'GET', redirect: 'error', signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-web-updater', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!response || response.status !== 200 || response.redirected || response.url !== api) return { verified: false, reason: 'official-release-unavailable' };
    const release = await jsonLimited(response);
    if (release.tag_name !== tag || release.html_url !== html || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
      return { verified: false, reason: 'official-release-unverified' };
    }
    const assets = release.assets.filter(asset => asset?.name === name);
    if (assets.length !== 1 || assets[0].state !== 'uploaded' || assets[0].browser_download_url !== installedUrl ||
        assets[0].digest !== `sha256:${artifact.digest}`) return { verified: false, reason: 'official-digest-unverified' };
    const disk = io.fs || fs;
    const finalStat = disk.lstatSync(artifact.file);
    if (finalStat.isSymbolicLink() || !sameFile(artifact.stat, finalStat) || disk.realpathSync(artifact.file) !== artifact.file) {
      return { verified: false, reason: 'artifact-changed' };
    }
    return { verified: true, version: artifact.version, digest: artifact.digest, installedUrl, evidence: 'github-tag-asset-digest' };
    })();
    return await Promise.race([work, timeout]);
  } catch { return { verified: false, reason: 'official-release-unavailable' }; }
  finally { clearTimeout(timer); controller.abort(); }
}

module.exports = { verifyPurgeFileSource };
