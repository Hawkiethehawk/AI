'use strict';

// Candidate-only read-only worker. Caller must launch with explicit Node
// permission allowlists and an isolated writable cache; it has no updater,
// lifecycle, package installation, task scheduler, or notification entry.
const path = require('node:path');
const { discoverWithProvider } = require('./dsh-provider-fallback-candidate.cjs');
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const providerRoot = value('--provider-root');
const profileDir = value('--profile-dir');
// Stable planned vendor location; candidate is intentionally not deployed here.
const expectedRoot = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/vendor/dsh-m-0.12.19');
const expectedProfile = path.resolve('C:/Users/cy/.dsh/profiles/desktop');
if (!providerRoot || !profileDir || path.resolve(providerRoot).toLowerCase() !== expectedRoot.toLowerCase() ||
    path.resolve(profileDir).toLowerCase() !== expectedProfile.toLowerCase()) {
  throw Error('Unverified candidate provider or Desktop profile path');
}
discoverWithProvider({ providerRoot, profileDir, deadlineMs: 60000 }).then(snapshot => {
  console.log(JSON.stringify(snapshot));
}).catch(error => {
  console.error('External provider discovery failed: ' + String(error.message || error));
  process.exitCode = 1;
});
