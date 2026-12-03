'use strict';

// Preflight only: never installs, writes an archive, or authorizes production use.
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const ROOT = 'https://github.com/kingcharleslzy-ai/dsh-purge';
const API = 'https://api.github.com/repos/kingcharleslzy-ai/dsh-purge';
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const ASSET_LIMIT = 16 * 1024 * 1024;
function bad() { throw Error('preflight rejected'); }

async function bytesOf(response, limit) {
  const length = response.headers?.get('content-length');
  if (length !== null && length !== undefined && (!/^\d+$/.test(length) || BigInt(length) > BigInt(limit))) bad();
  if (!response.body?.getReader) bad();
  const reader = response.body.getReader(), parts = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) bad();
      parts.push(Buffer.from(item.value));
    }
  } finally { reader.releaseLock(); }
  if (length != null && BigInt(length) !== BigInt(size)) bad();
  return Buffer.concat(parts);
}

function manifestFromArchive(archive) {
  const tar = zlib.gunzipSync(archive, {maxOutputLength: 64 * 1024 * 1024});
  if (tar.length % 512) bad();
  let pos = 0, manifest, ended = false;
  const seen = new Set();
  while (pos + 512 <= tar.length) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every(x => x === 0)) {
      if (pos + 1024 > tar.length || !tar.subarray(pos).every(x => x === 0)) bad();
      ended = true; break;
    }
    const text = (offset, length) => h.subarray(offset, offset + length).toString('utf8').replace(/\0.*$/s, '');
    const pathText = (offset, length) => {
      const field = h.subarray(offset, offset + length), end = field.indexOf(0);
      if (end >= 0 && !field.subarray(end).every(byte => byte === 0)) bad();
      return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
    };
    const octal = (offset, length) => {
      const value = text(offset, length).trim();
      if (!/^[0-7]+$/.test(value)) bad();
      const result = parseInt(value, 8);
      if (!Number.isSafeInteger(result)) bad();
      return result;
    };
    const checksum = octal(148, 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== checksum) bad();
    const prefix = pathText(345, 155), name = (prefix ? prefix + '/' : '') + pathText(0, 100);
    const type = h[156], size = octal(124, 12);
    if (![0, 48, 53].includes(type) || !name.startsWith('package/') || name.includes('\\') ||
        /[\x00-\x1f\x7f\ufffd]/.test(name) || name.split('/').some((part, i, a) => part === '..' || part === '.' || (part === '' && i !== a.length-1)) ||
        (name.endsWith('/') && type !== 53) || (type === 53 && size !== 0)) bad();
    const key = name.replace(/\/$/, '');
    if (seen.has(key)) bad();
    seen.add(key);
    pos += 512;
    if (pos + Math.ceil(size / 512) * 512 > tar.length) bad();
    if (name === 'package/package.json') {
      if (type === 53 || size > 1024 * 1024) bad();
      try { manifest = JSON.parse(tar.subarray(pos, pos + size).toString('utf8')); } catch { bad(); }
    }
    pos += Math.ceil(size / 512) * 512;
  }
  if (!ended || !manifest || typeof manifest !== 'object' || Array.isArray(manifest)) bad();
  return manifest;
}

async function preflightReleaseAsset({candidate, deadline, verifyPeerContract, profile, semver, fetchImpl = globalThis.fetch} = {}) {
  if (!candidate || candidate.verification !== 'candidate' || typeof candidate.version !== 'string' || candidate.version.length > 64 ||
      !VERSION.test(candidate.version) || candidate.source?.repository !== 'kingcharleslzy-ai/dsh-purge' ||
      typeof verifyPeerContract !== 'function' || !profile || !semver || typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(deadline) || deadline <= Date.now()) return {status:'deferred', reason:'invalid preflight input'};
  const version = candidate.version, tag = `v${version}`, name = `dsh-purge-community-${version}.tgz`;
  const release = `${ROOT}/releases/download/${tag}`, assetUrl = `${release}/${name}`;
  if (candidate.assetUrl !== assetUrl || candidate.source.tag !== tag) return {status:'deferred', reason:'invalid preflight input'};
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Error('timeout')); }, Math.min(deadline - Date.now(), 2147483647)); });
  const work = (async () => {
    async function request(url, redirect) {
      let r;
      try { r = await fetchImpl(url, {method:'GET', redirect, signal:controller.signal, credentials:'omit', headers:{'User-Agent':'dsh-web-updater', 'Accept':'application/vnd.github+json'}}); }
      catch { bad(); }
      if (!r || r.url !== url || r.redirected) bad();
      return r;
    }
    async function download(url, limit) {
      let r = await request(url, 'manual');
      if (REDIRECT.has(r.status)) {
        let u;
        try { u = new URL(r.headers?.get('location')); } catch { bad(); }
        if (u.protocol !== 'https:' || u.hostname !== 'release-assets.githubusercontent.com' || u.port || u.username || u.password || u.hash ||
            !u.pathname.startsWith('/github-production-release-asset/')) bad();
        r = await request(u.href, 'manual');
      }
      if (r.status !== 200) bad();
      return bytesOf(r, limit);
    }
    async function checksumAsset() {
      const sums = (await download(`${release}/SHA256SUMS.txt`, 65536)).toString('utf8');
      const lines = sums.split(/\r?\n/).filter(line => line.endsWith(`  ${name}`) || line.endsWith(` *${name}`));
      if (lines.length !== 1 || !/^[0-9a-f]{64} [ *][^/\r\n]+$/.test(lines[0])) bad();
      return lines[0].slice(0,64);
    }
    let digest, expectedSize, evidence;
    const apiUrl = `${API}/releases/tags/${tag}`;
    const api = await request(apiUrl, 'error');
    if (api.status === 200) {
      let data;
      try { data = JSON.parse((await bytesOf(api, 2 * 1024 * 1024)).toString('utf8')); } catch { bad(); }
      if (data?.tag_name !== tag || data.draft !== false || data.prerelease !== false || data.html_url !== `${ROOT}/releases/tag/${tag}` || !Array.isArray(data.assets)) bad();
      const matches = data.assets.filter(x => x?.name === name);
      if (matches.length !== 1 || matches[0].state !== 'uploaded' || matches[0].browser_download_url !== assetUrl ||
          !Number.isSafeInteger(matches[0].size) || matches[0].size < 1 || matches[0].size > ASSET_LIMIT) bad();
      expectedSize = matches[0].size;
      if (typeof matches[0].digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(matches[0].digest)) {
        digest = matches[0].digest.slice(7); evidence = 'github-api-digest';
      } else if (matches[0].digest == null) {
        const sums = data.assets.filter(x => x?.name === 'SHA256SUMS.txt');
        if (sums.length !== 1 || sums[0].state !== 'uploaded' || sums[0].browser_download_url !== `${release}/SHA256SUMS.txt`) bad();
        digest = await checksumAsset(); evidence = 'github-release-checksums';
      } else bad();
    } else if (api.status === 403 && api.headers?.get('x-ratelimit-remaining') === '0') {
      const reset = api.headers?.get('x-ratelimit-reset');
      const t = /^\d+$/.test(reset || '') ? Number(reset)*1000 : 0;
      if (!Number.isSafeInteger(t) || t <= Date.now() || t > Date.now() + 86400000) bad();
      digest = await checksumAsset(); evidence = 'github-release-checksums';
    } else bad();
    const archive = await download(assetUrl, ASSET_LIMIT);
    if ((expectedSize !== undefined && archive.length !== expectedSize) || crypto.createHash('sha256').update(archive).digest('hex') !== digest) bad();
    const metadata = manifestFromArchive(archive);
    if (metadata.name !== 'dsh-purge-community' || metadata.version !== version ||
        (metadata.peerDependencies !== undefined && (!metadata.peerDependencies || typeof metadata.peerDependencies !== 'object' || Array.isArray(metadata.peerDependencies) ||
          Object.values(metadata.peerDependencies).some(x => typeof x !== 'string'))) ||
        (metadata.peerDependenciesMeta !== undefined && (!metadata.peerDependenciesMeta || typeof metadata.peerDependenciesMeta !== 'object' || Array.isArray(metadata.peerDependenciesMeta) ||
          Object.values(metadata.peerDependenciesMeta).some(x => !x || typeof x !== 'object' || Array.isArray(x) ||
            (x.optional !== undefined && typeof x.optional !== 'boolean')))) ||
        (metadata.engines !== undefined && (!metadata.engines || typeof metadata.engines !== 'object' || Array.isArray(metadata.engines) ||
          (metadata.engines.dsh !== undefined && (typeof metadata.engines.dsh !== 'string' || !metadata.engines.dsh)))) ||
        (metadata.scripts !== undefined && (!metadata.scripts || typeof metadata.scripts !== 'object' || Array.isArray(metadata.scripts) ||
          Object.keys(metadata.scripts).some(k => ['preinstall','install','postinstall','prepare','prepublish','prepublishOnly','prepack','postpack'].includes(k)))) ||
        metadata.bundleDependencies || metadata.bundledDependencies) bad();
    const peerResult = await verifyPeerContract(metadata, profile, semver);
    if (peerResult === false) bad();
    return {status:'preflight-passed', installationVerified:false, version, assetUrl, size:archive.length, sha256:digest,
      integrity:'sha512-' + crypto.createHash('sha512').update(archive).digest('base64'), evidence};
  })();
  try { return await Promise.race([work, timeout]); }
  catch { return {status:'deferred', reason:'release asset preflight failed'}; }
  finally { clearTimeout(timer); controller.abort(); }
}

module.exports = {preflightReleaseAsset};
