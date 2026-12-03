import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const { verifyPurgeFileSource } = createRequire(import.meta.url)('./dsh-web-purge-file-source.cjs');
const repo = 'kingcharleslzy-ai/dsh-purge';
function fixture(t, version = '1.6.86') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-purge-fixture-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('example official archive');
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const dir = path.join(root, digest); fs.mkdirSync(dir);
  const file = path.join(dir, `dsh-purge-community-${version}.tgz`); fs.writeFileSync(file, bytes);
  const tag = `v${version}`, name = path.basename(file);
  const api = `https://api.github.com/repos/${repo}/releases/tags/${tag}`;
  const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
  const release = { tag_name: tag, html_url: `https://github.com/${repo}/releases/tag/${tag}`,
    draft: false, prerelease: false, assets: [{ name, state: 'uploaded', browser_download_url: url, digest: `sha256:${digest}` }] };
  function response(body = release, status = 200, responseUrl = api) {
    const r = new Response(JSON.stringify(body), { status });
    Object.defineProperty(r, 'url', { value: responseUrl }); return r;
  }
  const source = pathToFileURL(file).href;
  const args = { source, installedVersion: version, deadline: Date.now() + 3000 };
  return { root, file, bytes, digest, api, url, release, response, args };
}
test('verifies the installed tag rather than a newer latest release', async t => {
  const f = fixture(t); let called;
  const r = await verifyPurgeFileSource({ ...f.args, fetchImpl: async url => { called = url; return f.response(); } }, { root: f.root });
  assert.equal(called, f.api); assert.match(called, /tags\/v1\.6\.86$/);
  assert.equal(r.verified, true); assert.equal(r.installedUrl, f.url); assert.equal(r.digest, f.digest);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});
test('rejects a different official digest without writing to the artifact', async t => {
  const f = fixture(t); f.release.assets[0].digest = 'sha256:' + '0'.repeat(64);
  const r = await verifyPurgeFileSource({ ...f.args, fetchImpl: async () => f.response() }, { root: f.root });
  assert.equal(r.verified, false); assert.equal(r.reason, 'official-digest-unverified'); assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});
test('rejects invalid versions, query parameters, wrong roots and mismatched local bytes before network', async t => {
  const f = fixture(t); let calls = 0; const fetchImpl = async () => { calls++; return f.response(); };
  for (const args of [{ ...f.args, installedVersion: '1.6.93' }, { ...f.args, source: f.args.source + '?x=1' },
    { ...f.args, source: pathToFileURL(path.join(os.tmpdir(), 'not-purge.tgz')).href }]) {
    assert.equal((await verifyPurgeFileSource({ ...args, fetchImpl }, { root: f.root })).verified, false);
  }
  fs.writeFileSync(f.file, 'different archive');
  assert.equal((await verifyPurgeFileSource({ ...f.args, fetchImpl }, { root: f.root })).reason, 'artifact-digest-mismatch');
  assert.equal(calls, 0);
});
test('rejects duplicate assets, changed tags, redirects and HTTP errors', async t => {
  const f = fixture(t);
  const duplicate = { ...f.release, assets: [f.release.assets[0], f.release.assets[0]] };
  const wrongTag = { ...f.release, tag_name: 'v1.6.93' };
  for (const res of [() => f.response(duplicate), () => f.response(wrongTag),
    () => f.response(f.release, 200, 'https://example.invalid/'), () => f.response({}, 403), () => f.response({}, 429), () => f.response({}, 503)]) {
    assert.equal((await verifyPurgeFileSource({ ...f.args, fetchImpl: async () => res() }, { root: f.root })).verified, false);
  }
});
test('network failure and a fetch that ignores cancellation both fail closed', async t => {
  const f = fixture(t);
  assert.equal((await verifyPurgeFileSource({ ...f.args, fetchImpl: async () => { throw Error('private error'); } }, { root: f.root })).verified, false);
  const r = await verifyPurgeFileSource({ ...f.args, deadline: Date.now() + 30, fetchImpl: () => new Promise(() => {}) }, { root: f.root });
  assert.equal(r.verified, false); assert.equal(r.reason, 'official-release-unavailable');
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});
test('rejects the artifact if it changes while the official release is queried', async t => {
  const f = fixture(t);
  const r = await verifyPurgeFileSource({ ...f.args, fetchImpl: async () => {
    fs.appendFileSync(f.file, '!'); return f.response();
  } }, { root: f.root });
  assert.equal(r.verified, false); assert.equal(r.reason, 'artifact-changed');
});
test('rejects symbolic-link archive path', async t => {
  const f = fixture(t); const orig = f.file + '.original'; fs.renameSync(f.file, orig);
  try { fs.symlinkSync(orig, f.file); } catch { t.skip('symbolic links are unavailable'); return; }
  const r = await verifyPurgeFileSource({ ...f.args, fetchImpl: async () => f.response() }, { root: f.root });
  assert.equal(r.verified, false);
});
