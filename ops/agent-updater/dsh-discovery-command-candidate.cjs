'use strict';

// Constructs arguments only; it never creates directories or starts processes.
const path = require('node:path');
const PROVIDER = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/vendor/dsh-m-0.12.19');
const NODE = 'C:/Program Files/nodejs/node.exe';
const SEMVER = 'C:/Program Files/nodejs/node_modules/npm/node_modules/semver';

function buildProviderCommand({ fileSystem, profileDir, cacheDir, dependencies, workDir }) {
  if (!fileSystem || !path.isAbsolute(profileDir) || !path.isAbsolute(cacheDir) || !path.isAbsolute(workDir) ||
      !dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw Error('External provider command inputs are not verified');
  }
  const cache = path.resolve(cacheDir), profile = path.resolve(profileDir), provider = PROVIDER;
  for (const parent of [profile, provider]) {
    const rel = path.relative(parent, cache);
    if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) {
      throw Error('Provider cache must be outside profile and vendor directories');
    }
  }
  if (fileSystem.lstatSync(cache).isSymbolicLink() ||
      fileSystem.realpathSync(cache).toLowerCase() !== cache.toLowerCase()) throw Error('Provider cache identity is invalid');
  const args = ['--permission', '--disable-warning=ExperimentalWarning',
    '--allow-fs-read=' + path.join(provider, '*'), '--allow-fs-write=' + path.join(cache, '*'),
    '--allow-fs-read=' + path.join(workDir, 'dsh-provider-fallback-candidate.cjs'),
    '--allow-fs-read=' + path.join(workDir, 'dsh-discovery-readonly-worker-candidate.cjs'),
    '--allow-fs-read=' + path.join(workDir, 'dsh-market.cjs'),
    '--allow-fs-read=' + path.join(workDir, 'dsh-discovery-sanitize-candidate.cjs'),
    '--allow-fs-read=' + path.join(SEMVER, '*'), '--allow-fs-read=' + path.join(profile, 'package.json')];
  const allowed = new Set();
  for (const name of Object.keys(dependencies)) {
    if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(name)) throw Error('Unsafe plugin package name');
    const file = path.join(profile, 'node_modules', ...name.split('/'), 'package.json');
    const real = fileSystem.realpathSync(file);
    const rel = path.relative(profile, real);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || path.basename(real).toLowerCase() !== 'package.json') {
      throw Error('Plugin manifest resolves outside the profile');
    }
    allowed.add(file); allowed.add(real);
  }
  for (const file of allowed) args.push('--allow-fs-read=' + file);
  args.push(path.join(workDir, 'dsh-discovery-readonly-worker-candidate.cjs'),
    '--provider-root', provider, '--profile-dir', profile);
  const home = path.join(cache, 'home'), temp = path.join(cache, 'tmp');
  return { file: NODE, args, env: { SystemRoot: 'C:/Windows', WINDIR: 'C:/Windows',
    PATH: 'C:/Program Files/nodejs;C:/Windows/System32', USERPROFILE: home, HOME: home,
    TEMP: temp, TMP: temp, DSH_HOME: home, DSHM_CACHE_DIR: cache,
    DSHM_NPM_REGISTRY: 'https://registry.npmjs.org/', DSHM_MIRROR_SYNC: '0',
    DSHM_COMMUNITY_CATALOG: '0', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NODE_OPTIONS: '', NODE_PATH: '' } };
}

module.exports = { buildProviderCommand, PROVIDER };
