import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { verifyPeerContract } = require('./dsh-web-updater.cjs');
const npmRequire = createRequire(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'));
const semver = npmRequire('semver');
const runtime = '0.2.2-rc.1';
// The production path invokes the installed official function; this injected
// adapter models its documented host rules to exercise our delegation.
const api = {
  getDshRuntimeVersion: () => runtime,
  evaluatePluginCompatibility: (manifest, exemptions, version) => {
    assert.deepEqual(exemptions, {}); assert.equal(version, runtime);
    const engine = manifest.engines?.dsh;
    const ranges = engine !== undefined ? [engine] : Object.entries(manifest.peerDependencies || {})
      .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
      .map(([, range]) => ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? runtime : range);
    return ranges.every(range => semver.satisfies(runtime, range, { includePrerelease: true })) ? undefined : { requirements: {} };
  },
};
function check(metadata, override = api) {
  return verifyPeerContract({ name: 'test-plugin', version: '2.0.0', ...metadata }, '/no-such-profile', semver, { api: override });
}
test('official engine takes precedence and accepts its supported prerelease runtime', () => {
  const r = check({ engines: { dsh: '^0.2.1' }, peerDependencies: { '@deepseek-ai/dsh': '>=8.0.0' } });
  assert.equal(r.official, 'compatible'); assert.equal(r.runtimeVersion, runtime);
});
test('official DSH peer rules accept prerelease and workspace aliases', () => {
  for (const range of ['>=0.1.0-rc.6 <1.0.0-0', 'workspace:*']) {
    assert.equal(check({ peerDependencies: { '@deepseek-ai/dsh-llm': range } }).official, 'compatible');
  }
});
test('incompatible official engine still rejects', () => {
  assert.throws(() => check({ engines: { dsh: '>=5.0.0' } }), /compatibility/);
});
test('missing non-DSH peers are reported without falsely blocking host compatibility', () => {
  const r = check({ peerDependencies: { react: '^18.0.0', 'react-dom': '^18.0.0', optional: '^1.0.0' },
    peerDependenciesMeta: { optional: { optional: true } } });
  assert.deepEqual(r.auxiliaryPeers, ['react', 'react-dom']); assert.equal(r.official, 'compatible');
});
test('missing official compatibility API fails closed', () => {
  assert.throws(() => check({}, {}), /API is unavailable/);
});
