import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const home = process.env.USERPROFILE || process.env.HOME || 'C:/Users/cy';
const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'agy-powertools');
const manifestPath = path.join(pluginDir, 'plugin.json');
const args = process.argv.slice(2);

function readInstalledVersion() {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || typeof data.version !== 'string' || !data.version.trim()) {
    throw new Error('agy-powertools plugin.json missing valid version');
  }
  return data.version.trim();
}

async function main() {
  const currentVersion = readInstalledVersion();
  if (args.includes('--version')) {
    console.log(currentVersion);
    return;
  }

  const updatesMod = await import(pathToFileURL(path.join(pluginDir, 'lib', 'updates.mjs')).href);
  const managerMod = await import(pathToFileURL(path.join(pluginDir, 'lib', 'update-manager.mjs')).href);
  const lifecycleMod = await import(pathToFileURL(path.join(pluginDir, 'lib', 'lifecycle.mjs')).href);

  const project = updatesMod.projectInfo();
  const check = await updatesMod.checkForUpdates({
    currentVersion,
    project,
    home,
    channel: 'stable'
  });

  if (check.status === 'current') {
    console.log(`agy-powertools ${currentVersion} is already up to date.`);
    return;
  }

  if (check.status === 'rate-limited') {
    throw new Error('GitHub update check rate-limited (fetch failed / 403)');
  }

  if (check.status !== 'available') {
    throw new Error(`agy-powertools update check returned status=${check.status}`);
  }

  if (!check.canInstall || !check.asset?.url || (!check.asset.sha256 && !check.asset.checksumUrl)) {
    throw new Error(`agy-powertools v${check.version} has no verifiable release bundle`);
  }

  if (args.includes('--check-only')) {
    console.log(`Update available: ${currentVersion} -> ${check.version}`);
    return;
  }

  const paths = lifecycleMod.maintenancePaths(home);
  const jobDir = path.join(paths.data, 'jobs', randomUUID());
  fs.mkdirSync(jobDir, { recursive: true });
  const plan = {
    format: 1,
    home: paths.home,
    expectedRoot: paths.root,
    version: check.version,
    asset: check.asset,
    job: jobDir,
    lockNonce: null
  };

  // Pass verify: null so scheduled updates work reliably even when Antigravity GUI is closed.
  const result = await managerMod.runUpdateJob(plan, { verify: null });
  const afterVersion = readInstalledVersion();
  if (afterVersion !== check.version) {
    throw new Error(`Post-update version mismatch: expected ${check.version}, got ${afterVersion}`);
  }
  console.log(`Updated agy-powertools ${currentVersion} -> ${afterVersion} (${result?.replacement || 'installed'}).`);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
