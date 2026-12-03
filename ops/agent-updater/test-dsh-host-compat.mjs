import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { loadHostCompatibility } = require('./dsh-host-compat.cjs');
const layout = { bootEntry: path.resolve('E:/dsh/resources/app/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'), runtimeVersion: '0.2.2-rc.1' };
const api = (evaluate = () => undefined) => ({ getDshRuntimeVersion: () => layout.runtimeVersion,
  evaluatePluginCompatibility: evaluate });

test('loads only the selected host API and passes full metadata without granting exemptions', async () => {
  const manifest = { name: 'plugin', version: '1.2.3', engines: { dsh: '^9.0.0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '^8.0.0' },
    peerDependenciesMeta: { '@deepseek-ai/dsh-tools': { optional: true } } };
  const helper = await loadHostCompatibility({ layout, importModule: async url => {
    assert.equal(url, pathToFileURL(layout.bootEntry).href);
    return api((actual, exemptions, runtime) => {
      assert.equal(actual, manifest);
      assert.deepEqual(exemptions, {});
      assert.equal(runtime, layout.runtimeVersion);
      return { runtimeVersion: runtime, requirements: { 'engines.dsh': '^9.0.0' } };
    });
  } });
  assert.deepEqual(helper.evaluate(manifest), ['engines.dsh: DSH 0.2.2-rc.1 requires ^9.0.0']);
});

test('delegates the acceptance decision to the host', async () => {
  const helper = await loadHostCompatibility({ layout, importModule: async () => api() });
  assert.deepEqual(helper.evaluate({ name: 'plugin', version: '1.2.3' }), []);
});

test('missing API, importer errors, or mismatched runtime all fail closed', async () => {
  await assert.rejects(() => loadHostCompatibility({ layout, importModule: async () => { throw Error('load failure'); } }), /could not be loaded/);
  await assert.rejects(() => loadHostCompatibility({ layout, importModule: async () => ({ getDshRuntimeVersion() {} }) }), /API is unavailable/);
  await assert.rejects(() => loadHostCompatibility({ layout, importModule: async () => ({ ...api(), getDshRuntimeVersion: () => '0.2.3' }) }), /does not match/);
  await assert.rejects(() => loadHostCompatibility({ layout: { ...layout, bootEntry: 'relative.js' }, importModule: async () => api() }), /not verified/);
});

test('malformed official compatibility responses do not become an approval', async () => {
  for (const result of [null, {}, { runtimeVersion: layout.runtimeVersion, requirements: {} },
    { runtimeVersion: 'different', requirements: { 'engines.dsh': '^1.0.0' } }]) {
    const helper = await loadHostCompatibility({ layout, importModule: async () => api(() => result) });
    assert.throws(() => helper.evaluate({}), /compatibility (result is|requirements are) invalid/);
  }
});
