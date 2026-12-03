'use strict';
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const { selectTarget, localSource, DSHM_GITHUB_REGISTRY } = require('./dsh-market.cjs');

// Never return package declarations, arbitrary upstream strings or exceptions.
function sanitizeDiscovery(snapshot) {
  const registry = snapshot?.registry;
  if (snapshot?.provider !== 'dsh-m' || snapshot.version !== '0.12.19' ||
      snapshot.providerSource !== 'official-npm-verified-isolated' || snapshot.complete !== true ||
      registry?.status !== 'ready' || registry.stale !== false ||
      registry.configuredAddress !== DSHM_GITHUB_REGISTRY || registry.activeAddress !== DSHM_GITHUB_REGISTRY ||
      !Array.isArray(snapshot.items) || snapshot.items.length > 1000) {
    throw Error('Unverified discovery');
  }
  const seen = new Set();
  const items = snapshot.items.map(item => {
    const name = item?.pkg;
    if (typeof name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(name) || seen.has(name)) {
      throw Error('Invalid inventory identity');
    }
    seen.add(name);
    const currentVersion = semver.valid(item.version) || null;
    if (localSource(item.spec)) return { name, currentVersion, status: 'local-kept' };
    try {
      const selected = selectTarget(name, item.spec, item.version, item);
      const entry = { name, currentVersion, source: selected.kind,
        status: selected.needsUpdate ? 'update-available-compatibility-unverified' : 'unchanged' };
      if (selected.version && semver.valid(selected.version)) entry.targetVersion = selected.version;
      if (selected.sha && /^[a-f0-9]{40}$/i.test(selected.sha)) entry.targetSha = selected.sha.toLowerCase();
      return entry;
    } catch {
      return { name, currentVersion, status: 'unverified' };
    }
  });
  return { provider: 'dsh-m', version: '0.12.19', providerSource: 'official-npm-verified-isolated',
    source: DSHM_GITHUB_REGISTRY, complete: true, items };
}
module.exports = { sanitizeDiscovery };
