import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { buildProviderCommand, PROVIDER } = require('./dsh-provider-command-candidate.cjs');
const profileDir = path.resolve('C:/Users/cy/.dsh/profiles/desktop');
const cacheDir = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh/runs/fixture/provider-cache');
const workDir = path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater');
const fileSystem = { lstatSync: () => ({ isSymbolicLink: () => false }), realpathSync: file => path.resolve(file) };
const input = () => ({ fileSystem, profileDir, cacheDir, workDir, dependencies: { 'dsh-m': '0.12.16', '@scope/plugin': '1.0.0' } });

test('builds permission-restricted arguments and a clean environment without spawning', () => {
  const c = buildProviderCommand(input());
  assert.ok(c.args.includes('--permission'));
  assert.ok(c.args.includes('--allow-fs-read=' + path.join(PROVIDER, '*')));
  assert.ok(c.args.includes('--allow-fs-write=' + path.join(cacheDir, '*')));
  assert.ok(c.args.includes('--allow-fs-read=' + path.join(profileDir, 'node_modules', '@scope', 'plugin', 'package.json')));
  assert.equal(c.args.some(x => x.includes('cordis.patch.yml')), false);
  assert.equal(c.env.DSHM_CACHE_DIR, cacheDir);
  assert.equal(c.env.NODE_OPTIONS, '');
  assert.equal(c.env.HTTPS_PROXY, '');
});

test('rejects unsafe names, cache overlap and linked cache', () => {
  assert.throws(() => buildProviderCommand({ ...input(), dependencies: { '../escape': '1.0.0' } }), /Unsafe plugin/);
  assert.throws(() => buildProviderCommand({ ...input(), cacheDir: path.join(profileDir, 'cache') }), /outside profile/);
  assert.throws(() => buildProviderCommand({ ...input(), cacheDir: path.join(PROVIDER, 'cache') }), /outside profile/);
  assert.throws(() => buildProviderCommand({ ...input(), fileSystem: { ...fileSystem,
    lstatSync: () => ({ isSymbolicLink: () => true }) } }), /cache identity/);
});
