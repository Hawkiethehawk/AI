// Read-only dsh-m Web inventory adapter. The official DSH CLI performs mutations.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/';
const DSHM_GITHUB_REGISTRY = 'https://raw.githubusercontent.com/iasiv5/dsh-m/main/registry.json';
const safePackage = name => typeof name === 'string' &&
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name);
const localSource = spec => typeof spec === 'string' && /^(workspace:|file:|link:)/i.test(spec.trim());

function githubSource(spec) {
  if (typeof spec !== 'string') return null;
  const match = /^github:([A-Za-z0-9][A-Za-z0-9-]*\/([A-Za-z0-9._-]+))#([0-9a-f]{40})$/i.exec(spec);
  if (!match || match[2] === '.' || match[2] === '..') return null;
  return { repo: match[1], ref: match[3].toLowerCase() };
}

function remoteSource(spec, semver) {
  if (typeof spec !== 'string' || !spec.trim() || localSource(spec)) return false;
  if (githubSource(spec)) return true;
  try { return Boolean(semver.validRange(spec)); } catch { return false; }
}

function selectTarget(name, source, before, item, semver) {
  if (!safePackage(name)) throw new Error('Unsupported package name');
  if (localSource(source)) return { local: true };
  if (!remoteSource(source, semver)) throw new Error('Unsupported package source; declaration preserved');
  if (!item || item.pkg !== name || item.spec !== source) throw new Error('dsh-m inventory is missing or no longer matches the profile');
  if (item.version !== before || !semver.valid(before)) throw new Error('Installed version changed or is not semver');
  if (item.latestErrorCode || item.latestError) throw new Error('dsh-m latest lookup is unverified');
  const github = githubSource(source);
  if (github) {
    const tagVersion = typeof item.latestTag === 'string' ? semver.valid(item.latestTag) : null;
    if (item.source !== 'github' || !/^[0-9a-f]{40}$/i.test(item.latestSha || '') ||
        !tagVersion || semver.prerelease(tagVersion)) {
      throw new Error('dsh-m did not verify a stable GitHub tag and full commit');
    }
    if (semver.lt(tagVersion, before)) throw new Error('Upstream target would downgrade the installed version');
    const sha = item.latestSha.toLowerCase();
    const changed = github.ref !== sha;
    if (item.outdated !== changed) throw new Error('dsh-m GitHub outdated flag does not match its commit');
    return { kind: 'github', repo: github.repo, sha, tag: item.latestTag, version: tagVersion,
      spec: 'github:' + github.repo + '#' + sha, needsUpdate: changed };
  }
  const version = semver.valid(item.latestVersion);
  if (item.source !== 'npm' || !version || version !== item.latestVersion || semver.prerelease(version)) {
    throw new Error('dsh-m did not verify a stable exact npm version');
  }
  if (semver.lt(version, before)) throw new Error('Upstream target would downgrade the installed version');
  const changed = semver.gt(version, before);
  if (item.outdated !== changed) throw new Error('dsh-m npm outdated flag does not match its version');
  return { kind: 'npm', version, spec: name + '@' + version, needsUpdate: changed };
}

function installedCommit(lock, name, target) {
  const source = target && githubSource(target.spec);
  if (!safePackage(name) || !source || source.repo !== target.repo ||
      !/^[0-9a-f]{40}$/i.test(target.sha || '') || source.ref !== target.sha.toLowerCase()) return null;
  const url = 'https://codeload.github.com/' + target.repo + '/tar.gz/' + target.sha;
  const dependency = lock?.importers?.['.']?.dependencies?.[name];
  const pkg = lock?.packages?.[name + '@' + url];
  if (dependency?.specifier !== target.spec ||
      !(dependency.version === url || dependency.version?.startsWith(url + '(')) ||
      pkg?.resolution?.tarball !== url || pkg.version !== target.version) return null;
  return target.sha;
}

// Strict post-resolution evidence only. Callers must validate before any real
// installation and separately enforce the network source and redirects.
function validateNpmLock(lock, name, version, semver) {
  if (!safePackage(name) || typeof version !== 'string' || semver.valid(version) !== version ||
      !lock || String(lock.lockfileVersion) !== '9.0' || !lock.packages || !lock.snapshots) {
    throw new Error('Unsupported npm lockfile or target');
  }
  const root = lock.importers?.['.']?.dependencies?.[name];
  if (!root || root.specifier !== version || typeof root.version !== 'string' || root.version.split('(')[0] !== version) {
    throw new Error('Target npm importer does not match exact version');
  }
  const queue = [[name, root.version]], seen = new Set();
  while (queue.length) {
    const [pkgName, reference] = queue.pop();
    if (!safePackage(pkgName) || typeof reference !== 'string') throw new Error('Unsupported dependency reference');
    const release = reference.split('(')[0];
    if (semver.valid(release) !== release || !/^[^()]+(?:\([^()]+\))*$/.test(reference)) {
      throw new Error('Unsupported dependency reference');
    }
    const snapshotKey = pkgName + '@' + reference;
    if (seen.has(snapshotKey)) continue;
    seen.add(snapshotKey);
    const pkg = lock.packages[pkgName + '@' + release], snapshot = lock.snapshots[snapshotKey];
    if (!pkg || !snapshot || typeof snapshot !== 'object') throw new Error('Incomplete dependency graph');
    const resolution = pkg.resolution;
    const integrity = resolution?.integrity;
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ||
        Buffer.from(integrity.slice(7), 'base64').length !== 64 ||
        Buffer.from(integrity.slice(7), 'base64').toString('base64') !== integrity.slice(7)) {
      throw new Error('Missing or invalid SHA-512 integrity');
    }
    let url;
    try { url = new URL(resolution.tarball); } catch { throw new Error('Missing official npm tarball source'); }
    const basename = pkgName.split('/').pop();
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw new Error('Invalid tarball URL'); }
    if (url.protocol !== 'https:' || url.host !== 'registry.npmjs.org' || url.username || url.password ||
        url.search || url.hash || pathname !== '/' + pkgName + '/-/' + basename + '-' + release + '.tgz') {
      throw new Error('Dependency source is not the official npm tarball');
    }
    const required = snapshot.dependencies || {}, optional = snapshot.optionalDependencies || {};
    if (typeof required !== 'object' || Array.isArray(required) || typeof optional !== 'object' || Array.isArray(optional) ||
        Object.keys(required).some(dep => Object.hasOwn(optional, dep)) ||
        (pkg.peerDependencies && (typeof pkg.peerDependencies !== 'object' || Array.isArray(pkg.peerDependencies)))) {
      throw new Error('Malformed or ambiguous dependency graph');
    }
    const deps = { ...required, ...optional };
    for (const [peer, range] of Object.entries(pkg.peerDependencies || {})) {
      if (!safePackage(peer) || typeof range !== 'string' || !semver.validRange(range)) throw new Error('Invalid peer dependency');
      const ref = deps[peer];
      if (ref === undefined && pkg.peerDependenciesMeta?.[peer]?.optional === true) continue;
      if (typeof ref !== 'string' || !semver.valid(ref.split('(')[0]) ||
          !semver.satisfies(ref.split('(')[0], range)) throw new Error('Peer dependency is missing or incompatible');
    }
    for (const [dep, ref] of Object.entries(deps)) queue.push([dep, ref]);
  }
  return { complete: true, packages: seen.size };
}

function isolatedCache(profileDir) {
  const cache = process.env.DSHM_CACHE_DIR;
  if (!cache || !path.isAbsolute(cache)) throw new Error('DSHM_CACHE_DIR must be an isolated absolute path');
  const relation = path.relative(path.resolve(profileDir), path.resolve(cache));
  if (!relation || (!relation.startsWith('..' + path.sep) && relation !== '..' && !path.isAbsolute(relation))) {
    throw new Error('DSHM_CACHE_DIR must be outside the profile');
  }
}

// Map upstream diagnostics to fixed safe labels. Never return the original
// text: it can include proxy URLs or credentials. Mixed/unknown failures
// remain unknown. This classification never changes retry or source policy.
function safeRegistryFailureKind(registry) {
  if (registry?.status !== 'unavailable' || !Array.isArray(registry.errors) || registry.errors.length === 0) return 'unknown';
  const classify = text => {
    if (typeof text !== 'string') return 'unknown';
    if (/registry\s*校验失败|schema\s*(?:validation|error|invalid)|invalid\s+json|unexpected token|not valid json|不是合法\s*(?:JSON|UTF-8)|语法错误/i.test(text)) return 'schema-json';
    if (/请求被取消|aborted|aborterror|cancelled|canceled|certificate|\bCERT_[A-Z_]+|\bTLS_[A-Z_]+|ssl/i.test(text)) return 'certificate-or-cancel';
    if (/请求超时|超出\s*deadline|timed?\s*out|\bETIMEDOUT\b/i.test(text)) return 'timeout';
    if (/\b(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)\b/i.test(text)) return 'connection';
    if (/\bHTTP\s+(?:429|5\d\d)\b/i.test(text)) return 'upstream-429-5xx';
    return 'unknown';
  };
  const values = new Set(registry.errors.map(classify));
  return values.size === 1 ? values.values().next().value : 'unknown';
}

async function discover({ profileDir, deadlineMs = 60000 }, injected = {}) {
  if (!profileDir || !path.isAbsolute(profileDir)) throw new Error('An absolute Web profile path is required');
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) throw new Error('A positive discovery deadline is required');
  isolatedCache(profileDir);
  process.env.DSHM_NPM_REGISTRY = OFFICIAL_NPM_REGISTRY;
  process.env.DSHM_MIRROR_SYNC = '0';
  process.env.DSHM_COMMUNITY_CATALOG = '0';
  process.env.DSHM_REGISTRY_URL = DSHM_GITHUB_REGISTRY;
  const moduleDir = path.join(profileDir, 'node_modules', 'dsh-m');
  const semver = injected.semver || createRequire(path.join(moduleDir, 'package.json'))('semver');
  const load = file => import(pathToFileURL(path.join(moduleDir, 'lib', 'core', file)).href);
  const market = injected.market || await load('market.js');
  const installed = injected.installed || await load('installed.js');
  let inventory;
  const result = await market.listInstalledWithMeta({
    registryUrl: DSHM_GITHUB_REGISTRY, timeoutMs: 15000, cacheTtlMin: 0, communityCatalog: false
  }, { namespace: 'cli', profile: 'web', profileDir, deadlineMs, force: true, probeMode: 'only' }, {
    listInstalledPlugins: async (...args) => {
      inventory = await installed.listInstalledPlugins(...args);
      if (!inventory || !Array.isArray(inventory.items) || inventory.complete !== true ||
          path.resolve(inventory.profileDir || '') !== path.resolve(profileDir)) {
        throw new Error('dsh-m Web inventory is incomplete or for a different profile');
      }
      if (inventory.items.some(item => !safePackage(item?.pkg))) {
        throw new Error('dsh-m Web inventory contains an unsafe package name');
      }
      return { ...inventory, items: inventory.items.filter(item => safePackage(item.pkg) && remoteSource(item.spec, semver)) };
    }
  });
  if (!inventory || !result || !Array.isArray(result.items) ||
      path.resolve(result.profileDir || '') !== path.resolve(profileDir)) throw new Error('dsh-m returned an invalid Web inventory');
  const registry = result.registryState;
  if (!registry || registry.status !== 'ready' || registry.stale === true ||
      registry.configuredAddress !== DSHM_GITHUB_REGISTRY || registry.activeAddress !== DSHM_GITHUB_REGISTRY) {
    const error = new Error('dsh-m official GitHub registry is unavailable, stale, or not the active source');
    const status = ['ready', 'unavailable', 'loading'].includes(registry?.status) ? registry.status : 'unknown';
    const stale = typeof registry?.stale === 'boolean' ? registry.stale : null;
    const category = !registry ? 'registry_state_missing' : stale === true ? 'registry_stale' :
      status !== 'ready' ? 'registry_not_ready' : 'official_registry_mismatch';
    error.registryDiagnostic = { status, stale, category, ...(registry?.status === 'unavailable' ? { failureKind: safeRegistryFailureKind(registry) } : {}) };
    throw error;
  }
  const expected = inventory.items.filter(item => safePackage(item.pkg) && remoteSource(item.spec, semver));
  const byName = new Map(result.items.map(item => [item.pkg, item]));
  if (new Set(expected.map(item => item.pkg)).size !== expected.length ||
      byName.size !== result.items.length || result.items.length !== expected.length ||
      expected.some(item => !byName.has(item.pkg))) throw new Error('dsh-m returned an incomplete or duplicated upstream inventory');
  const fields = ['pkg', 'spec', 'source', 'version', 'latestVersion',
    'latestSha', 'latestTag', 'latestProvider', 'latestErrorCode', 'outdated'];
  return {
    provider: 'dsh-m', version: injected.version || JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8')).version,
    profileDir: result.profileDir, complete: true, checkedAt: new Date().toISOString(),
    registry: { status: registry.status, configuredAddress: registry.configuredAddress,
      activeAddress: registry.activeAddress, stale: registry.stale === true },
    community: { status: result.community?.status, enabled: result.community?.enabled },
    items: inventory.items.map(original => {
      if (!safePackage(original.pkg) || !remoteSource(original.spec, semver)) {
        // Do not leak arbitrary unsupported source URLs or query credentials into logs.
        return { pkg: original.pkg, version: original.version,
          source: localSource(original.spec) ? 'local' : 'unknown', protected: true,
          ...(original.pkg === 'dsh-purge-community' && typeof original.spec === 'string' && original.spec.startsWith('file:')
            ? { verification: 'official-file-proof-required' } : {}) };
      }
      const item = byName.get(original.pkg);
      const safe = Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
      if (item.latestError) safe.latestError = 'Upstream discovery failed; see dsh-m error code';
      return safe;
    }),
    // Other dependencies are intentionally not queried or mutated.
    others: Array.isArray(inventory.others)
      ? inventory.others.filter(item => safePackage(item?.pkg)).map(item => ({ pkg: item.pkg }))
      : [],
    otherCount: Number.isSafeInteger(inventory.others) && inventory.others >= 0 ? inventory.others : undefined
  };
}

module.exports = { OFFICIAL_NPM_REGISTRY, DSHM_GITHUB_REGISTRY,
  localSource, remoteSource, githubSource, selectTarget, installedCommit, validateNpmLock, safeRegistryFailureKind, discover };
