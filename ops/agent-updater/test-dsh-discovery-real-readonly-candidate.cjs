'use strict';
// Explicit opt-in validation of read-only discovery using the previously verified test provider.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { buildProviderCommand, PROVIDER } = require('./dsh-discovery-command-candidate.cjs');
const profile = path.resolve('C:/Users/cy/.dsh/profiles/desktop');
const stage = path.resolve('C:/Users/cy/Documents/Codex/.dsh-provider-candidate-unv7wve_');
const workDir = __dirname;
const cache = fs.mkdtempSync(path.join(stage, 'readonly-validation-'));
const before = crypto.createHash('sha256').update(fs.readFileSync(path.join(profile, 'package.json'))).digest('hex');
try {
  fs.mkdirSync(path.join(cache, 'home')); fs.mkdirSync(path.join(cache, 'tmp'));
  const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
  const cmd = buildProviderCommand({ fileSystem: fs, profileDir: profile, cacheDir: cache,
    dependencies: manifest.dependencies || {}, workDir });
  const workerIndex = cmd.args.findIndex(arg => arg.endsWith('dsh-discovery-readonly-worker-candidate.cjs') && !arg.startsWith('--'));
  if (workerIndex < 0) throw Error('Worker identity invalid');
  const args = cmd.args.slice(0, workerIndex).map(arg => arg.replace(PROVIDER, stage));
  // The executable code returns only allowlisted fields; exception text never exits the child.
  const code = `const f=require('./dsh-provider-fallback-candidate.cjs'),s=require('./dsh-discovery-sanitize-candidate.cjs'); f.discoverWithProvider({providerRoot:${JSON.stringify(stage)},profileDir:${JSON.stringify(profile)},deadlineMs:60000}).then(x=>console.log(JSON.stringify(s.sanitizeDiscovery(x)))).catch(()=>{console.error('discovery unverified');process.exitCode=1})`;
  const result = spawnSync(cmd.file, [...args, '-e', code], { cwd:workDir, env:cmd.env, encoding:'utf8', timeout:75000, windowsHide:true });
  if (result.status !== 0) { console.error('Restricted discovery unverified; status=' + result.status); process.exitCode=1; }
  else {
    const report = JSON.parse(result.stdout), count = {};
    for (const item of report.items) count[item.status] = (count[item.status] || 0) + 1;
    const after = crypto.createHash('sha256').update(fs.readFileSync(path.join(profile, 'package.json'))).digest('hex');
    console.log(JSON.stringify({provider: report.provider, version:report.version, complete:report.complete,
      count, manifestUnchanged:before===after}));
  }
} finally {
  const rel = path.relative(stage, cache);
  if (!rel.startsWith('readonly-validation-') || rel.includes(path.sep) || fs.realpathSync(cache) !== cache) throw Error('Invalid temporary cache path');
  fs.rmSync(cache, { recursive:true, force:true });
}
