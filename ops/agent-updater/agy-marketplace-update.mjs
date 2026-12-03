import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const home = process.env.USERPROFILE || process.env.HOME || 'C:/Users/cy';
const agyExe = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
const appDataDir = path.join(home, '.gemini', 'antigravity');
const args = process.argv.slice(2);
const versionOnly = args.includes('--version');
const checkOnly = args.includes('--check-only');

const MARKETPLACE_URLS = Object.freeze({
  'antigravity-plugins-official': 'https://www.gstatic.com/antigravity/plugins/marketplace.json',
  'antigravity-plugins-partners': 'https://www.gstatic.com/antigravity/plugins-partners/marketplace.json'
});

function runHidden(file, cmdArgs, { timeout = 90000, extraEnv = {} } = {}) {
  const res = spawnSync(file, cmdArgs, {
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    code: res.status ?? -1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: res.error ? res.error.message : null
  };
}

function listMarketplacePlugins() {
  const res = runHidden(agyExe, ['plugin', 'list', '--json'], { timeout: 30000 });
  if (res.code !== 0) {
    throw new Error(`agy plugin list failed (exit ${res.code}): ${res.error || res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout);
  if (!Array.isArray(parsed)) {
    throw new Error('agy plugin list --json did not return an array');
  }
  return parsed
    .filter((p) => p && typeof p.name === 'string' && typeof p.source === 'string' && p.source.trim())
    .sort((a, b) => a.name.localeCompare(b.name));
}

function fingerprint(plugins) {
  const lines = plugins.map((p) => `${p.name}@${p.source}=${p.version || 'unknown'}:${p.enabled ? '1' : '0'}`);
  const hash = crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 8);
  return {
    semver: `0.${plugins.length}.0-${hash}`,
    summary: plugins.map((p) => `${p.name}=${p.version || 'unknown'}`).join(', ')
  };
}

function parseNumericTriple(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isRemoteNewer(localVer, remoteVer) {
  const l = String(localVer || '').trim();
  const r = String(remoteVer || '').trim();
  if (!r || l === r) return false;
  const lt = parseNumericTriple(l);
  const rt = parseNumericTriple(r);
  if (lt && rt) {
    for (let i = 0; i < 3; i++) {
      if (rt[i] !== lt[i]) return rt[i] > lt[i];
    }
    return false;
  }
  // For versions with suffixes/build tags (e.g. 1.3.4-agy.ee8575e8), treat exact mismatch as update candidate.
  return true;
}

async function fetchMarketplaceCatalog(source) {
  const url = MARKETPLACE_URLS[source];
  if (!url) {
    throw new Error(`Unsupported marketplace source: ${source}`);
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'agent-updater-agy-marketplace' },
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
      const json = await res.json();
      if (!json || !Array.isArray(json.plugins)) {
        throw new Error(`Invalid marketplace catalog schema from ${url}`);
      }
      const map = new Map();
      for (const entry of json.plugins) {
        if (entry && typeof entry.name === 'string') {
          map.set(entry.name, entry);
        }
      }
      return map;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error(`Failed to fetch marketplace catalog ${source}: ${lastErr?.message || lastErr}`);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function installWithRetry(target) {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    last = runHidden(agyExe, ['plugin', 'install', target], { timeout: 120000 });
    if (last.code === 0) return last;
    const combined = `${last.error || ''}\n${last.stderr}\n${last.stdout}`;
    if (attempt < 2 && /ECONNRESET|ETIMEDOUT|EAI_AGAIN|EOF|timeout|connection|TLS|fetch failed/i.test(combined)) {
      sleepSync(2000);
      continue;
    }
    break;
  }
  return last;
}

function syncInitializedPluginCli(plugin) {
  const wrapper = path.join(appDataDir, 'bin', `${plugin.name}.cmd`);
  if (!fs.existsSync(wrapper) || !plugin.path) return null;
  const launcher = path.join(plugin.path, 'skills', plugin.name, 'scripts', `${plugin.name}.cmd`);
  if (!fs.existsSync(launcher)) return null;
  const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
  const res = runHidden(comspec, ['/d', '/c', `"${launcher}" --version`], {
    timeout: 120000,
    extraEnv: { ANTIGRAVITY_APP_DATA_DIR: appDataDir }
  });
  return { ok: res.code === 0, output: (res.stdout + '\n' + res.stderr).trim() };
}

async function main() {
  const before = listMarketplacePlugins();
  const fpBefore = fingerprint(before);

  if (versionOnly) {
    console.log(fpBefore.semver);
    console.log(`plugins: ${fpBefore.summary}`);
    return;
  }

  if (before.length === 0) {
    console.log('No marketplace plugins installed.');
    return;
  }

  const sources = [...new Set(before.map((p) => p.source))];
  const catalogs = new Map();
  for (const src of sources) {
    catalogs.set(src, await fetchMarketplaceCatalog(src));
  }

  const candidates = [];
  const failures = [];
  for (const plugin of before) {
    const catalog = catalogs.get(plugin.source);
    const remote = catalog?.get(plugin.name);
    if (!remote || !remote.version) {
      failures.push(`${plugin.name}@${plugin.source}: not found in official marketplace catalog`);
      continue;
    }
    if (isRemoteNewer(plugin.version, remote.version)) {
      candidates.push({ plugin, remoteVersion: remote.version });
    } else {
      console.log(`CURRENT ${plugin.name}@${plugin.source} (${plugin.version})`);
    }
  }

  if (checkOnly) {
    console.log(fpBefore.semver);
    if (candidates.length > 0) {
      console.log('updates-available: ' + candidates.map((c) => `${c.plugin.name} ${c.plugin.version} -> ${c.remoteVersion}`).join(', '));
    } else {
      console.log('all marketplace plugins up to date');
    }
    if (failures.length > 0) {
      console.error('Marketplace check failures:\n- ' + failures.join('\n- '));
      process.exit(1);
    }
    return;
  }

  for (const { plugin, remoteVersion } of candidates) {
    const target = `${plugin.name}@${plugin.source}`;
    console.log(`UPDATING ${target}: ${plugin.version} -> ${remoteVersion}`);
    const res = installWithRetry(target);
    if (res.code !== 0) {
      const detail = (res.error || res.stderr || res.stdout).trim().replace(/\s+/g, ' ').slice(0, 320);
      failures.push(`${target} (${plugin.version} -> ${remoteVersion}): exit=${res.code} ${detail}`);
      continue;
    }
    console.log(`UPDATED_CMD_OK ${target}`);
  }

  const after = listMarketplacePlugins();
  const afterMap = new Map(after.map((p) => [p.name, p]));

  for (const prev of before) {
    const cur = afterMap.get(prev.name);
    if (!cur) {
      failures.push(`${prev.name}: missing from plugin list after update`);
      continue;
    }
    if (cur.enabled !== prev.enabled) {
      failures.push(`${prev.name}: enabled state changed (${prev.enabled} -> ${cur.enabled})`);
    }
    const planned = candidates.find((c) => c.plugin.name === prev.name);
    if (planned && cur.version !== planned.remoteVersion) {
      failures.push(`${prev.name}: version after update is ${cur.version}, expected ${planned.remoteVersion}`);
    }
    if (cur.version !== prev.version) {
      const cliSync = syncInitializedPluginCli(cur);
      if (cliSync && !cliSync.ok) {
        failures.push(`${prev.name} CLI sync failed: ${cliSync.output.slice(0, 300)}`);
      }
    }
  }

  const fpAfter = fingerprint(after);
  console.log(`summary: ${fpBefore.semver} -> ${fpAfter.semver}`);
  console.log(`plugins: ${fpAfter.summary}`);

  if (failures.length > 0) {
    console.error('Marketplace plugin update failures:\n- ' + failures.join('\n- '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
