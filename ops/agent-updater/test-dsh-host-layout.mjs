import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const { resolveHostLayout } = require('./dsh-host-layout.cjs');
const exe = 'E:/dsh/DeepSeek Harness.exe';

function fixture(layouts) {
  const files = new Map();
  const normalize = p => path.normalize(p);
  for (const [layout, options] of Object.entries(layouts)) {
    const root = path.join('E:/dsh/resources', layout);
    const modules = path.join(root, 'dsh/node_modules/@deepseek-ai');
    files.set(normalize(root), 'application');
    files.set(normalize(path.join(modules, 'dsh-app-boot/package.json')),
      JSON.stringify({ name: options.bootName || '@deepseek-ai/dsh-app-boot', version: options.bootVersion || '0.2.2-rc.1' }));
    if (!options.missingBootEntry) files.set(normalize(path.join(modules, 'dsh-app-boot/lib/index.js')), 'fixture boot');
    files.set(normalize(path.join(modules, 'dsh-desktop-host/package.json')),
      JSON.stringify({ name: options.hostName || '@deepseek-ai/dsh-desktop-host', version: options.hostVersion || '0.2.2-rc.1' }));
    if (!options.missingCli) files.set(normalize(path.join(modules, 'dsh-desktop-host/lib/cli.js')), 'cli');
  }
  return {
    existsSync: p => files.has(normalize(p)),
    readFileSync: p => { const v = files.get(normalize(p)); if (v === undefined) throw Error('ENOENT'); return v; }
  };
}

test('uses unpacked app host metadata and CLI from the same resource tree', () => {
  const result = resolveHostLayout({ fileSystem: fixture({ app: {} }), execPath: exe, semver });
  assert.equal(result.layout, 'app');
  assert.equal(result.runtimeVersion, '0.2.2-rc.1');
  assert.equal(result.cli, path.join('E:/dsh/resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'));
});

test('when both trees exist, resolves the Electron-priority archive', () => {
  const result = resolveHostLayout({ fileSystem: fixture({ 'app.asar': {}, app: { bootVersion: '0.2.3' } }), execPath: exe, semver });
  assert.equal(result.layout, 'app.asar');
  assert.equal(result.runtimeVersion, '0.2.2-rc.1');
});

test('never falls back to the inactive tree when the selected archive is incomplete', () => {
  assert.throws(() => resolveHostLayout({ fileSystem: fixture({ 'app.asar': { missingCli: true }, app: {} }), execPath: exe, semver }), /CLI is invalid/);
});

test('rejects missing or malformed host metadata and unverified executables', () => {
  for (const options of [{ bootName: 'spoof' }, { bootVersion: 'latest' }, { hostName: 'spoof' }, { hostVersion: '^1.2.3' }, { missingBootEntry: true }]) {
    assert.throws(() => resolveHostLayout({ fileSystem: fixture({ app: options }), execPath: exe, semver }), /metadata or Desktop CLI is invalid/);
  }
  assert.throws(() => resolveHostLayout({ fileSystem: fixture({}), execPath: exe, semver }), /resources are missing/);
  assert.throws(() => resolveHostLayout({ fileSystem: fixture({ app: {} }), execPath: 'relative.exe', semver }), /location is not verified/);
});
