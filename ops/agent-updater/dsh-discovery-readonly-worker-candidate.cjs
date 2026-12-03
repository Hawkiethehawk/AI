'use strict';
// Only Node --permission, official verified provider and an isolated cache.
const path = require('node:path');
const { discoverWithProvider } = require('./dsh-provider-fallback-candidate.cjs');
const { sanitizeDiscovery } = require('./dsh-discovery-sanitize-candidate.cjs');
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const providerRoot = value('--provider-root');
const profileDir = value('--profile-dir');
const expectedRoot = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/vendor/dsh-m-0.12.19');
const expectedProfile = path.resolve('C:/Users/cy/.dsh/profiles/desktop');
if (!providerRoot || !profileDir || path.resolve(providerRoot).toLowerCase() !== expectedRoot.toLowerCase() ||
    path.resolve(profileDir).toLowerCase() !== expectedProfile.toLowerCase()) {
  throw Error('Unverified discovery paths');
}
discoverWithProvider({ providerRoot, profileDir, deadlineMs: 60000 })
  .then(snapshot => process.stdout.write(JSON.stringify(sanitizeDiscovery(snapshot)) + '\n'))
  .catch(() => { console.error('Official isolated discovery unverified'); process.exitCode = 1; });
