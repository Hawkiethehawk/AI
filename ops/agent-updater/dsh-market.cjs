// Read-only dsh-m adapter. Desktop mutations remain with the official host CLI.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/';
const DSHM_GITHUB_REGISTRY = 'https://raw.githubusercontent.com/iasiv5/dsh-m/main/registry.json';
const isRateLimit = error => /rate.?limit|限额|HTTP 429/i.test(String(error?.message || error || ''));

function stableGithubTag(output) {
  const tags = new Map();
  for (const line of String(output).trim().split(/\r?\n/)) {
    const match = /^([0-9a-f]{40})\s+refs\/tags\/(v?\d+\.\d+\.\d+)(\^\{\})?$/i.exec(line);
    if (!match || !semver.valid(match[2].replace(/^v/, ''))) continue;
    const value = tags.get(match[2]) || { tag: match[2], version: match[2].replace(/^v/, '') };
    value[match[3] ? 'commit' : 'object'] = match[1].toLowerCase();
    tags.set(match[2], value);
  }
  const sorted = [...tags.values()].sort((a, b) => semver.rcompare(a.version, b.version));
  if (!sorted.length) throw new Error('GitHub Git endpoint has no stable semantic-version tags');
  const latest = sorted[0], sha = latest.commit || latest.object;
  if (sorted.some(tag => tag.version === latest.version && (tag.commit || tag.object) !== sha)) {
    throw new Error('GitHub has conflicting tags for the latest stable version');
  }
  return { tag: latest.tag, sha };
}
async function officialGitTags(repo, timeoutMs) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error('Invalid GitHub repository');
  const result = await promisify(execFile)('C:/Program Files/Git/cmd/git.exe',
    ['-c', 'credential.interactive=never', 'ls-remote', '--tags', 'https://github.com/' + repo + '.git'],
    { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stableGithubTag(result.stdout);
}

function localSource(spec) {
  return /^(workspace:|file:|link:)/i.test(String(spec).trim());
}
function githubSource(spec) {
  const match = /^github:([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)(?:#([A-Za-z0-9._/-]+))?$/.exec(String(spec));
  return match ? { repo: match[1], ref: match[2] || null } : null;
}
function remoteSource(spec) {
  if (typeof spec !== 'string' || !spec.trim() || localSource(spec)) return false;
  return Boolean(githubSource(spec) || semver.validRange(spec) ||
    /^https:\/\/[^\s?#]+\.tgz(?:\?[^\s]*)?$/.test(spec));
}
function selectTarget(name, source, before, item) {
  if (localSource(source)) return { local: true };
  if (!remoteSource(source)) throw new Error('Unsupported package source; original declaration preserved');
  if (!item || item.pkg !== name || item.spec !== source) throw new Error('dsh-m inventory is missing or no longer matches the profile');
  if (item.version !== before) throw new Error('Installed version changed after dsh-m discovery; recheck before updating');
  if (item.latestErrorCode || item.latestError) {
    throw new Error('dsh-m latest lookup is unverified (' + (item.latestErrorCode || 'network-error') + '): ' + (item.latestError || 'no detail'));
  }
  if (!semver.valid(before)) throw new Error('Installed version is not a semantic version');
  const github = githubSource(source);
  if (github) {
    if (item.source !== 'github' || !/^[0-9a-f]{40}$/i.test(item.latestSha || '')) {
      throw new Error('dsh-m did not verify a full upstream GitHub commit');
    }
    const changed = github.ref?.toLowerCase() !== item.latestSha.toLowerCase();
    if (item.outdated !== changed) throw new Error('dsh-m GitHub outdated flag does not match its commit');
    return { kind: 'github', repo: github.repo, sha: item.latestSha, tag: item.latestTag || null,
      spec: 'github:' + github.repo + '#' + item.latestSha, needsUpdate: changed };
  }
  if (item.source !== 'npm' || !semver.valid(item.latestVersion) || semver.prerelease(item.latestVersion)) {
    throw new Error('dsh-m did not verify a stable exact npm version');
  }
  const changed = semver.gt(item.latestVersion, before);
  if (item.outdated !== changed) throw new Error('dsh-m npm outdated flag does not match its version');
  return { kind: 'npm', version: item.latestVersion, spec: name + '@' + item.latestVersion, needsUpdate: changed };
}

function installedCommit(lock, name, target) {
  // Desktop uses a flat node_modules layout: realpath does not contain a commit.
  const tarball = 'https://codeload.github.com/' + target.repo + '/tar.gz/' + target.sha;
  const dependency = lock?.importers?.['.']?.dependencies?.[name];
  const pkg = lock?.packages?.[name + '@' + tarball];
  if (dependency?.specifier !== target.spec ||
    !(dependency.version === tarball || dependency.version?.startsWith(tarball + '(')) ||
    pkg?.resolution?.tarball !== tarball || pkg.version !== target.version) return null;
  return target.sha;
}

async function discover({ profileDir, deadlineMs = 60000 }, injected = {}) {
  const startedAt = Date.now();
  // An explicit route prevents dsh-m from falling back to a persisted mirror.
  process.env.DSHM_NPM_REGISTRY = OFFICIAL_NPM_REGISTRY;
  process.env.DSHM_MIRROR_SYNC = '0';
  const moduleDir = path.join(profileDir, 'node_modules', 'dsh-m');
  const load = file => import(pathToFileURL(path.join(moduleDir, 'lib', 'core', file)).href);
  const market = injected.market || await load('market.js');
  const installed = injected.installed || await load('installed.js');
  let inventory;
  const result = await market.listInstalledWithMeta({
    registryUrl: DSHM_GITHUB_REGISTRY,
    timeoutMs: 15000, cacheTtlMin: 0,
    // Installed-plugin probes still run; the optional catalogue uses CDN mirrors.
    communityCatalog: false,
    communityCatalogPin: process.env.DSHM_COMMUNITY_CATALOG_PIN || undefined
  }, {
    namespace: 'cli', profile: 'desktop', profileDir, deadlineMs, force: true, probeMode: 'only'
  }, {
    // dsh-m currently labels workspace:* as npm: exclude it BEFORE upstream probes.
    listInstalledPlugins: async (...args) => {
      inventory = await installed.listInstalledPlugins(...args);
      return { ...inventory, items: inventory.items.filter(item => remoteSource(item.spec)) };
    }
  });
  if (!inventory || !Array.isArray(result.items) || path.resolve(result.profileDir) !== path.resolve(profileDir)) {
    throw new Error('dsh-m returned an invalid Desktop inventory');
  }
  const byName = new Map(result.items.map(item => [item.pkg, item]));
  // dsh-m skips unlisted GitHub plugins when its optional CDN catalogue is off.
  // Keep using dsh-m's own stable-tag resolver and request budget for those items.
  const unprobedGithub = result.items.filter(item => item.source === 'github' &&
    githubSource(item.spec) && !item.latestSha &&
    ((!item.latestError && !item.latestErrorCode) || isRateLimit(item.latestError)));
  if (unprobedGithub.length) {
    const versions = injected.versions || await load('versions.js');
    const budget = versions.createGithubRequestBudget();
    for (const item of unprobedGithub) {
      try {
        const remaining = deadlineMs - (Date.now() - startedAt);
        if (remaining <= 0) throw new Error('GitHub update check deadline reached');
        const source = githubSource(item.spec);
        let latest, provider = 'dsh-m/githubLatestTag', warning;
        try {
          if (item.latestError) throw new Error(item.latestError);
          latest = await versions.githubLatestTag(source.repo, Math.min(15000, remaining), undefined, budget);
        } catch (error) {
          if (!isRateLimit(error)) throw error;
          const gitBudget = Math.min(15000, deadlineMs - (Date.now() - startedAt));
          if (gitBudget <= 0) throw error;
          latest = await (injected.gitTags || officialGitTags)(source.repo, gitBudget);
          provider = 'github/git-ls-remote'; warning = error.message;
        }
        if (!/^[0-9a-f]{40}$/i.test(latest.sha || '')) throw new Error('GitHub stable tag has no full commit');
        item.latestSha = latest.sha; item.latestTag = latest.tag;
        item.outdated = source.ref?.toLowerCase() !== latest.sha.toLowerCase();
        item.latestProvider = provider;
        if (warning) item.latestWarning = warning;
        delete item.latestError; delete item.latestErrorCode;
      } catch (error) {
        item.latestError = error.message; item.latestErrorCode = 'github-probe-failed';
      }
    }
  }
  const fields = ['pkg', 'name', 'spec', 'source', 'version', 'registryId', 'latestVersion',
    'latestSha', 'latestTag', 'latestProvider', 'latestWarning', 'latestError', 'latestErrorCode', 'outdated'];
  return {
    provider: 'dsh-m', version: injected.version || JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8')).version,
    profileDir: result.profileDir, complete: inventory.complete === true, checkedAt: new Date().toISOString(),
    registry: result.registryState, community: result.community,
    items: inventory.items.map(original => {
      const item = byName.get(original.pkg) || original;
      return Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
    })
  };
}

module.exports = { OFFICIAL_NPM_REGISTRY, DSHM_GITHUB_REGISTRY,
  localSource, remoteSource, githubSource, selectTarget, installedCommit, stableGithubTag, discover };
if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = name => args[args.indexOf(name) + 1];
  if (!args.includes('--profile-dir') || !arg('--profile-dir')) throw new Error('--profile-dir is required');
  // Metadata checks must not initiate mirror synchronization writes.
  process.env.DSHM_MIRROR_SYNC = '0';
  discover({ profileDir: arg('--profile-dir'), deadlineMs: Number(arg('--deadline-ms')) || 60000 })
    .then(result => process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
