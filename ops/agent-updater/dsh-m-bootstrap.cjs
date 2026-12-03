// One-time official npm bootstrap for dsh-m. The existing updater supplies
// the real lifecycle, snapshot, recovery journal, and verification framework.
// Importing this module is inert; CLI execution requires the real worker cgroup.
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { createRequire } = require('node:module');
const updater = require('./dsh-web-updater-bootstrap.cjs');

const NAME = 'dsh-m';
const VERSION = '0.12.19';
const PROFILE = '/home/ubuntu/.dsh/profiles/web';
const EXPECTED_TARBALL = 'https://registry.npmjs.org/dsh-m/-/dsh-m-0.12.19.tgz';
const MAX_TARBALL = 25 * 1024 * 1024;

function validIntegrity(value) {
  return typeof value === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(value) &&
    Buffer.from(value.slice(7), 'base64').length === 64 &&
    Buffer.from(value.slice(7), 'base64').toString('base64') === value.slice(7);
}
function metadataFields(meta) {
  if (!meta || meta.name !== NAME || meta.version !== VERSION ||
      meta.dist?.tarball !== EXPECTED_TARBALL || !validIntegrity(meta.dist?.integrity)) {
    throw Error('Official npm package identity, tarball or integrity is unverified');
  }
  return meta;
}
function fetchOfficialMetadata(deadline) {
  const timeout = Math.max(1, Math.min(30000, deadline - Date.now() - 240000));
  if (timeout <= 1) throw Error('Insufficient time for preflight and recovery');
  return new Promise((resolve, reject) => {
    const absentGlobal = '/run/codex-dsh-bootstrap-npmrc-' + process.pid;
    if (fs.existsSync(absentGlobal)) return reject(Error('Isolated npm configuration path already exists'));
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^npm_config_/i.test(key) && !/^(npm_token|node_auth_token)$/i.test(key)));
    const env = { ...inherited, npm_config_registry: 'https://registry.npmjs.org/',
      npm_config_userconfig: '/dev/null', npm_config_globalconfig: absentGlobal,
      npm_config_ignore_scripts: 'true', CI: 'true', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
    execFile('/usr/bin/npm', ['view', NAME + '@' + VERSION, '--json', '--registry=https://registry.npmjs.org/'],
      { cwd: '/', env, timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(Error('Official npm metadata lookup failed'));
        try { resolve(metadataFields(JSON.parse(stdout))); }
        catch (e) { reject(e); }
      });
  });
}
function fetchAndVerifyArchive(integrity, deadline) {
  if (!validIntegrity(integrity) || deadline - Date.now() < 245000) throw Error('Archive integrity or recovery budget is invalid');
  const timeout = Math.max(1, Math.min(30000, deadline - Date.now() - 240000));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value); };
    const req = https.get(EXPECTED_TARBALL, { timeout, headers: { accept: 'application/octet-stream' } }, response => {
      if (response.statusCode !== 200) { response.resume(); finish(Error('Official npm archive HTTP status was not 200')); return; }
      let bytes = 0; const hash = crypto.createHash('sha512');
      response.on('data', chunk => { bytes += chunk.length; if (bytes > MAX_TARBALL) { response.destroy(); finish(Error('Official npm archive exceeds size limit')); } else hash.update(chunk); });
      response.on('error', () => finish(Error('Official npm archive download failed')));
      response.on('end', () => {
        if (!bytes || 'sha512-' + hash.digest('base64') !== integrity) return finish(Error('Official npm archive digest mismatch'));
        finish(null, { verified: true, bytes });
      });
    });
    req.on('timeout', () => { req.destroy(); finish(Error('Official npm archive download timed out')); });
    req.on('error', () => finish(Error('Official npm archive download failed')));
  });
}
function verifyTarget(profile, name, target, integrity, injection = {}) {
  if (name !== NAME || target.kind !== 'npm' || target.version !== VERSION || target.spec !== NAME + '@' + VERSION || !validIntegrity(integrity)) return false;
  const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
  const installed = JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', NAME, 'package.json'), 'utf8'));
  const yaml = injection.yaml || createRequire(path.join(profile, 'node_modules', NAME, 'package.json'))('yaml');
  const lock = yaml.parse(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'));
  const entry = lock?.importers?.['.']?.dependencies?.[NAME];
  const resolution = lock?.packages?.[NAME + '@' + VERSION]?.resolution;
  return manifest.dependencies?.[NAME] === VERSION && installed.name === NAME && installed.version === VERSION &&
    entry?.specifier === VERSION && typeof entry.version === 'string' && entry.version.split('(')[0] === VERSION &&
    resolution?.integrity === integrity && (!resolution.tarball || resolution.tarball === EXPECTED_TARBALL);
}
async function bootstrap(options, injected = {}) {
  const profile = options.profile || PROFILE;
  // These functions are injectable solely for isolated tests; the CLI never
  // accepts injected functions or a nonproduction profile.
  const metadata = metadataFields(await (injected.fetchMetadata || fetchOfficialMetadata)(options.deadline));
  const archive = await (injected.fetchArchive || fetchAndVerifyArchive)(metadata.dist.integrity, options.deadline);
  if (!archive?.verified) throw Error('Official npm archive digest was not verified');
  const beforeManifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
  const beforeInstalled = JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', NAME, 'package.json'), 'utf8'));
  if (beforeInstalled.name !== NAME || typeof beforeInstalled.version !== 'string' || !beforeManifest.dependencies?.[NAME]) {
    throw Error('Installed dsh-m identity or source is unverified');
  }
  const originalDiscover = async () => ({ provider: 'official-npm-bootstrap', complete: true, profileDir: profile,
    registry: { status: 'ready', source: 'official-npm-bootstrap' }, items: [{ pkg: NAME,
      spec: beforeManifest.dependencies[NAME], version: beforeInstalled.version, source: 'npm',
      latestVersion: VERSION, outdated: beforeInstalled.version !== VERSION }] });
  const extra = injected.updaterOverrides || {};
  const result = await updater.runWebUpdate({ ...options, profile }, { ...extra,
    discover: originalDiscover,
    packageMetadata: async selected => {
      if (selected.kind !== 'npm' || selected.version !== VERSION || selected.spec !== NAME + '@' + VERSION) throw Error('Unexpected bootstrap target');
      return metadata;
    },
    verifyInstalled: (p, name, target) => verifyTarget(p, name, target, metadata.dist.integrity, injected),
  });
  // Clarify the synthetic discovery record: no dsh-m marketplace parsed here.
  if (result.discovery) result.discovery = { provider: 'official-npm-bootstrap', status: 'verified',
    profileDir: profile, complete: true, package: NAME, version: VERSION, archiveIntegrityVerified: true };
  result.bootstrap = { package: NAME, target: VERSION, officialNpmArchiveVerified: true,
    integrity: metadata.dist.integrity };
  const tmp = options.output + '.' + process.pid + '.bootstrap';
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, options.output);
  return result;
}
function verifyWorker(output, deadline) {
  const runDir = process.env.AGENT_UPDATER_RUN_DIR;
  if (process.platform !== 'linux' || !runDir || path.resolve(path.dirname(output)) !== path.resolve(runDir) ||
      fs.realpathSync(runDir) !== path.resolve(runDir) || !Number.isFinite(deadline)) throw Error('Invalid production run identity');
  const lock = JSON.parse(fs.readFileSync(path.resolve(runDir, '../..', 'run.lock'), 'utf8'));
  if (lock.pid !== process.ppid || lock.runId !== path.basename(runDir)) throw Error('Updater lock ownership is not verified');
  const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8');
  if (!cgroup.split('\n').some(line => /:\/system\.slice\/agent-updater\.service(?:\/|$)/.test(line))) {
    throw Error('Bootstrap must run inside agent-updater.service');
  }
  const cache = path.join(runDir, 'web-dshm-cache');
  fs.mkdirSync(cache, { mode: 0o700 });
  if (fs.lstatSync(cache).isSymbolicLink() || fs.realpathSync(cache) !== path.resolve(cache)) throw Error('Invalid isolated cache');
  process.env.DSHM_CACHE_DIR = cache;
  process.env.DSHM_NPM_REGISTRY = 'https://registry.npmjs.org/';
  process.env.DSHM_MIRROR_SYNC = '0'; process.env.DSHM_COMMUNITY_CATALOG = '0';
}
if (require.main === module) {
  const args = process.argv.slice(2), value = key => args[args.indexOf(key) + 1];
  const output = value('--output'), deadline = Number(value('--deadline'));
  try {
    if (!output) throw Error('Output is required');
    verifyWorker(output, deadline);
    bootstrap({ profile: PROFILE, output, deadline, checkOnly: args.includes('--check-only') }).then(result => {
      console.log('DSH-M-BOOTSTRAP-END ' + result.outcome); process.exitCode = result.outcome === 'success' ? 0 : 1;
    }).catch(() => { console.error('DSH-M-BOOTSTRAP-FAILED'); process.exitCode = 1; });
  } catch (e) { console.error('DSH-M-BOOTSTRAP-REJECTED ' + e.message); process.exitCode = 1; }
}
module.exports = { bootstrap, metadataFields, validIntegrity, verifyTarget, verifyWorker, NAME, VERSION, EXPECTED_TARBALL };
