'use strict';

// Discovery only: the caller must separately validate and install the returned asset.
const REPOSITORY = 'kingcharleslzy-ai/dsh-purge';
const API_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const REPO_URL = `https://github.com/${REPOSITORY}`;
const LATEST_URL = `${REPO_URL}/releases/latest`;
const VERSION = '(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)';
const VERSION_RE = new RegExp(`^${VERSION}$`);
const INSTALLED_RE = new RegExp(`^${REPO_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/releases/download/v(${VERSION})/dsh-purge-community-(${VERSION})\\.tgz$`);
const LIMIT = 2 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function compareVersions(a, b) {
  const aa = a.split('.').map(BigInt);
  const bb = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i] ? 1 : -1;
  return 0;
}

// The CDN URL can contain short-lived signed query parameters. Never return it.
async function fallbackAfterRateLimit(fetchImpl, signal, currentVersion) {
  async function request(url, method) {
    let response;
    try { response = await fetchImpl(url, {method, redirect: 'manual', signal, credentials: 'omit', headers: {'User-Agent': 'dsh-web-updater'}}); }
    catch { throw Error('release fallback failed'); }
    if (!response || response.redirected || response.url !== url) throw Error('release fallback failed');
    return response;
  }
  const latest = await request(LATEST_URL, 'GET');
  if (!REDIRECTS.has(latest.status)) throw Error('invalid latest release redirect');
  const location = latest.headers?.get('location');
  const prefix = `${REPO_URL}/releases/tag/v`;
  if (typeof location !== 'string' || !location.startsWith(prefix)) throw Error('invalid latest release redirect');
  const version = location.slice(prefix.length);
  if (version.length > 64 || !VERSION_RE.test(version) || compareVersions(version, currentVersion) < 0) throw Error('invalid stable release');
  const tag = `v${version}`;
  const assetName = `dsh-purge-community-${version}.tgz`;
  const assetUrl = `${REPO_URL}/releases/download/${tag}/${assetName}`;
  let head = await request(assetUrl, 'HEAD');
  if (REDIRECTS.has(head.status)) {
    const assetLocation = head.headers?.get('location');
    let cdn;
    try { cdn = new URL(assetLocation); } catch { throw Error('invalid release asset redirect'); }
    if (cdn.protocol !== 'https:' || cdn.hostname !== 'release-assets.githubusercontent.com' || cdn.port || cdn.username || cdn.password || cdn.hash ||
        !cdn.pathname.startsWith('/github-production-release-asset/')) throw Error('invalid release asset redirect');
    head = await request(cdn.href, 'HEAD');
  }
  const size = head.headers?.get('content-length');
  if (head.status !== 200 || (size !== null && size !== undefined && (!/^\d+$/.test(size) || BigInt(size) === 0n))) throw Error('release asset unavailable');
  return {installedVersion: currentVersion, version, updateAvailable: compareVersions(version, currentVersion) > 0,
    assetUrl, verification: 'candidate', source: {repository: REPOSITORY, releaseUrl: `${REPO_URL}/releases/tag/${tag}`,
      latestUrl: LATEST_URL, apiUrl: API_URL, tag, assetName, discovery: 'rate-limit-fallback', assetAccess: 'head-ok'}};
}

async function readBody(response, signal) {
  const declared = response.headers?.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > LIMIT)) throw Error('release response too large');
  if (!response.body || typeof response.body.getReader !== 'function') throw Error('invalid release response');
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw Error('release discovery timed out');
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > LIMIT) throw Error('release response too large');
      parts.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Error('invalid release response'); }
}

async function discoverGithubRelease({installedUrl, currentVersion, deadline, fetchImpl = globalThis.fetch} = {}) {
  if (typeof installedUrl !== 'string' || installedUrl.length > 2048) throw Error('invalid installed release source');
  const installed = INSTALLED_RE.exec(installedUrl);
  if (!installed || installed[1] !== installed[2]) throw Error('invalid installed release source');
  if (typeof currentVersion !== 'string' || currentVersion.length > 64 || !VERSION_RE.test(currentVersion) || currentVersion !== installed[1]) {
    throw Error('installed release version mismatch');
  }
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || typeof fetchImpl !== 'function') {
    throw Error('invalid release discovery deadline');
  }
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Error('release discovery timed out')); }, Math.min(deadline - Date.now(), 2147483647));
  });
  const work = (async () => {
    let response;
    try {
      response = await fetchImpl(API_URL, {method: 'GET', redirect: 'error', signal: controller.signal,
        headers: {'Accept': 'application/vnd.github+json', 'User-Agent': 'dsh-web-updater', 'X-GitHub-Api-Version': '2022-11-28'}});
    } catch { throw Error('release lookup failed'); }
    if (!response || response.redirected || response.url !== API_URL) throw Error('release lookup failed');
    if (response.status === 403) {
      const remaining = response.headers?.get('x-ratelimit-remaining');
      const reset = response.headers?.get('x-ratelimit-reset');
      const resetTime = /^\d+$/.test(reset || '') ? Number(reset) * 1000 : 0;
      if (remaining !== '0' || !Number.isSafeInteger(resetTime) || resetTime <= Date.now() || resetTime > Date.now() + 86400000) throw Error('release lookup failed');
      return fallbackAfterRateLimit(fetchImpl, controller.signal, currentVersion);
    }
    if (response.status !== 200) throw Error('release lookup failed');
    let release;
    try { release = await readBody(response, controller.signal); }
    catch (error) {
      const safe = new Set(['release response too large', 'release discovery timed out', 'invalid release response']);
      throw Error(safe.has(error?.message) ? error.message : 'invalid release response');
    }
    if (!release || release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') throw Error('invalid stable release');
    const tag = release.tag_name;
    const version = tag.startsWith('v') ? tag.slice(1) : '';
    if (version.length > 64 || !VERSION_RE.test(version) || compareVersions(version, currentVersion) < 0) throw Error('invalid stable release');
    const releaseUrl = `${REPO_URL}/releases/tag/${tag}`;
    if (release.html_url !== releaseUrl) throw Error('invalid stable release source');
    const assetName = `dsh-purge-community-${version}.tgz`;
    const assetUrl = `${REPO_URL}/releases/download/${tag}/${assetName}`;
    if (!Array.isArray(release.assets)) throw Error('invalid release assets');
    const matches = release.assets.filter(a => a && a.name === assetName);
    if (matches.length !== 1 || matches[0].state !== 'uploaded' || matches[0].browser_download_url !== assetUrl) throw Error('invalid release asset');
    return {installedVersion: currentVersion, version, updateAvailable: compareVersions(version, currentVersion) > 0, assetUrl,
      verification: 'candidate', source: {repository: REPOSITORY, releaseUrl, apiUrl: API_URL, tag, assetName, discovery: 'api'}};
  })();
  try { return await Promise.race([work, timeout]); }
  finally { clearTimeout(timer); controller.abort(); }
}

module.exports = {discoverGithubRelease};
