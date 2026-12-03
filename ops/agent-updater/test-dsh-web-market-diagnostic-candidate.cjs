'use strict';
// All inputs are synthetic. No network, services, tasks, or installs.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const adapter = require('./dsh-web-market-diagnostic-candidate.cjs');

const unavailable = errors => ({ status: 'unavailable', stale: false, errors,
  configuredAddress: adapter.DSHM_GITHUB_REGISTRY, activeAddress: null });
test('error text maps to fixed categories without exposing text or secrets', () => {
  for (const [message, expected] of [
    ['custom-url 失败：请求超时', 'timeout'],
    ['EAI_AGAIN fake-user:SECRET@example.invalid', 'connection'],
    ['HTTP 429 https://user:SECRET@host.invalid/?token=SECRET', 'upstream-429-5xx'],
    ['HTTP 503 user=SECRET', 'upstream-429-5xx'],
    ['registry 校验失败 — sample invalid value', 'schema-json'],
    ['unexpected token near private data', 'schema-json'],
    ['CERT_HAS_EXPIRED proxy password=SECRET', 'certificate-or-cancel'],
    ['AbortError token=SECRET', 'certificate-or-cancel'],
    ['fetch failed password=SECRET', 'unknown'],
  ]) {
    const result = adapter.safeRegistryFailureKind(unavailable([message]));
    assert.equal(result, expected); assert.equal(result.includes('SECRET'), false);
  }
  assert.equal(adapter.safeRegistryFailureKind(unavailable(['ECONNRESET', 'other failure'])), 'unknown');
  assert.equal(adapter.safeRegistryFailureKind(unavailable([])), 'unknown');
  assert.equal(adapter.safeRegistryFailureKind(unavailable([null])), 'unknown');
  assert.equal(adapter.safeRegistryFailureKind({ status: 'ready', errors: ['ETIMEDOUT'] }), 'unknown');
});

test('registry failures remain failures; one call, controlled diagnostics only', async () => {
  const profile = path.resolve('fixture', 'profile'), cache = path.resolve('fixture', 'isolated-cache');
  const old = process.env.DSHM_CACHE_DIR; process.env.DSHM_CACHE_DIR = cache;
  try {
    for (const [state, expected] of [
      [unavailable(['HTTP 503 https://user:SECRET@host.invalid/?token=SECRET']), 'upstream-429-5xx'],
      [unavailable(['registry 校验失败: token=SECRET']), 'schema-json'],
      [unavailable(['unrecognized password=SECRET']), 'unknown'],
    ]) {
      let calls = 0;
      const installed = { listInstalledPlugins: async () => ({ items: [], complete: true, profileDir: profile }) };
      const market = { listInstalledWithMeta: async (config, options, deps) => {
        calls++; assert.equal(config.registryUrl, adapter.DSHM_GITHUB_REGISTRY);
        assert.equal(options.force, true); await deps.listInstalledPlugins();
        return { profileDir: profile, items: [], registryState: state };
      } };
      await assert.rejects(adapter.discover({ profileDir: profile, deadlineMs: 1000 },
        { market, installed, semver: {}, version: 'fixture' }), e => {
        assert.equal(e.registryDiagnostic.category, 'registry_not_ready');
        assert.equal(e.registryDiagnostic.failureKind, expected);
        assert.equal(JSON.stringify(e.registryDiagnostic).includes('SECRET'), false);
        assert.equal(JSON.stringify(e.registryDiagnostic).includes('://'), false);
        return true;
      });
      assert.equal(calls, 1);
    }
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});

test('stale and mismatched official source still fail without retry', async () => {
  const profile = path.resolve('fixture', 'profile'), old = process.env.DSHM_CACHE_DIR;
  process.env.DSHM_CACHE_DIR = path.resolve('fixture', 'isolated-cache');
  try {
    for (const state of [
      { status: 'ready', stale: true, configuredAddress: adapter.DSHM_GITHUB_REGISTRY, activeAddress: adapter.DSHM_GITHUB_REGISTRY },
      { status: 'ready', stale: false, configuredAddress: adapter.DSHM_GITHUB_REGISTRY, activeAddress: 'https://mirror.invalid/' },
    ]) {
      let calls = 0;
      const installed = { listInstalledPlugins: async () => ({ items: [], complete: true, profileDir: profile }) };
      const market = { listInstalledWithMeta: async (_c, _o, deps) => { calls++; await deps.listInstalledPlugins(); return { profileDir: profile, items: [], registryState: state }; } };
      await assert.rejects(adapter.discover({ profileDir: profile, deadlineMs: 1000 }, { market, installed, semver: {}, version: 'fixture' }));
      assert.equal(calls, 1);
    }
  } finally { if (old === undefined) delete process.env.DSHM_CACHE_DIR; else process.env.DSHM_CACHE_DIR = old; }
});
