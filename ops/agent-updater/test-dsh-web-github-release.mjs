import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const {discoverGithubRelease} = createRequire(import.meta.url)('./dsh-web-github-release.cjs');
const repo = 'https://github.com/kingcharleslzy-ai/dsh-purge';
const api = 'https://api.github.com/repos/kingcharleslzy-ai/dsh-purge/releases/latest';
const installedUrl = `${repo}/releases/download/v1.6.86/dsh-purge-community-1.6.86.tgz`;
const base = () => {
  const tag = 'v1.6.93';
  const name = 'dsh-purge-community-1.6.93.tgz';
  return {tag_name: tag, draft: false, prerelease: false, html_url: `${repo}/releases/tag/${tag}`,
    assets: [{name, state: 'uploaded', browser_download_url: `${repo}/releases/download/${tag}/${name}`} ]};
};
function mock(release = base(), opts = {}) {
  return async (url, request) => {
    assert.equal(url, api);
    assert.equal(request.redirect, 'error');
    assert.equal(request.method, 'GET');
    assert.equal(Object.keys(request.headers).some(x => /authorization/i.test(x)), false);
    const response = new Response(JSON.stringify(release), {status: opts.status ?? 200, headers: opts.headers});
    Object.defineProperty(response, 'url', {value: opts.url ?? api});
    Object.defineProperty(response, 'redirected', {value: opts.redirected ?? false});
    return response;
  };
}
const run = (other = {}) => discoverGithubRelease({installedUrl, currentVersion: '1.6.86', deadline: Date.now() + 2000, fetchImpl: mock(), ...other});

test('discovers a pinned same-repository stable release without network', async () => {
  const result = await run();
  assert.equal(result.version, '1.6.93');
  assert.equal(result.installedVersion, '1.6.86');
  assert.equal(result.updateAvailable, true);
  assert.equal(result.verification, 'candidate');
  assert.equal(result.assetUrl, `${repo}/releases/download/v1.6.93/dsh-purge-community-1.6.93.tgz`);
  assert.equal(result.source.apiUrl, api);
});

function fallbackMock({apiStatus = 403, rate = '0', reset = String(Math.floor(Date.now()/1000)+3600), latestLocation = `${repo}/releases/tag/v1.6.93`,
  assetLocation = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/asset?signature=secret',
  assetFinal = 200} = {}) {
  const visited = [];
  const respond = (url, status, headers) => {
    const response = new Response(null, {status, headers});
    Object.defineProperty(response, 'url', {value:url});
    return response;
  };
  const fetchImpl = async (url, request) => {
    visited.push(url);
    if (url === api) return respond(url, apiStatus, {'x-ratelimit-remaining':rate, 'x-ratelimit-reset':reset});
    assert.equal(request.redirect, 'manual');
    assert.equal(request.credentials, 'omit');
    if (url === `${repo}/releases/latest`) return respond(url, 302, {location:latestLocation});
    if (url === `${repo}/releases/download/v1.6.93/dsh-purge-community-1.6.93.tgz`) return respond(url, 302, {location:assetLocation});
    if (url === assetLocation) return respond(url, assetFinal, {'content-length':'1234'});
    throw Error('unexpected URL');
  };
  return {fetchImpl, visited};
}

test('explicit rate limit falls back to same-repository latest and safe HEAD, returning only a candidate', async () => {
  const {fetchImpl, visited} = fallbackMock();
  const r = await run({fetchImpl});
  assert.equal(visited.length, 4);
  assert.equal(r.version, '1.6.93');
  assert.equal(r.verification, 'candidate');
  assert.equal(r.source.discovery, 'rate-limit-fallback');
  assert.equal(r.source.assetAccess, 'head-ok');
  assert.equal(JSON.stringify(r).includes('secret'), false);
});

test('fallback is forbidden unless rate limit evidence is clear and current', async () => {
  for (const options of [{rate:'1'}, {reset:'not-a-number'}, {reset:'0'}, {reset:String(Math.floor(Date.now()/1000)+90000)}]) {
    const {fetchImpl, visited} = fallbackMock(options);
    await assert.rejects(run({fetchImpl}));
    assert.equal(visited.length, 1);
  }
});

test('fallback rejects release and asset redirect tampering without exposing signed query', async () => {
  for (const latestLocation of [`${repo}/releases/tag/v1.6.93-rc.1`, `${repo}/releases/tag/v1.6.85`, `${repo}/releases/tag/v1.6.93?token=secret`,
    'https://github.com.evil.test/kingcharleslzy-ai/dsh-purge/releases/tag/v1.6.93', `${repo}/releases/tag/v1.6.093`]) {
    await assert.rejects(run({fetchImpl:fallbackMock({latestLocation}).fetchImpl}), e => !e.message.includes('secret'));
  }
  for (const assetLocation of ['https://evil.test/github-production-release-asset/123/a?secret=1',
    'http://release-assets.githubusercontent.com/github-production-release-asset/123/a',
    'https://secret@release-assets.githubusercontent.com/github-production-release-asset/123/a',
    'https://release-assets.githubusercontent.com.evil.test/github-production-release-asset/123/a']) {
    await assert.rejects(run({fetchImpl:fallbackMock({assetLocation}).fetchImpl}), e => !e.message.includes('secret'));
  }
  await assert.rejects(run({fetchImpl:fallbackMock({assetFinal:404}).fetchImpl}));
  await assert.rejects(run({fetchImpl:fallbackMock({assetFinal:302}).fetchImpl}));
});

test('does not request a downgrade or a prerelease', async () => {
  for (const r of [{...base(), tag_name: 'v1.6.85'}, {...base(), prerelease: true}, {...base(), draft: true},
    {...base(), tag_name: 'v1.6.93-rc.1'}, {...base(), tag_name: 'v01.6.93'}, {...base(), tag_name: '1.6.93'}]) {
    await assert.rejects(run({fetchImpl: mock(r)}));
  }
});

test('reports an already current release without proposing an update', async () => {
  const r = base();
  r.tag_name = 'v1.6.86';
  r.html_url = `${repo}/releases/tag/v1.6.86`;
  r.assets = [{name: 'dsh-purge-community-1.6.86.tgz', state: 'uploaded', browser_download_url: installedUrl}];
  assert.equal((await run({fetchImpl: mock(r)})).updateAvailable, false);
});

test('rejects untrusted installed sources and version mismatch without exposing input', async () => {
  for (const u of [installedUrl.replace('github.com', 'github.com.evil.test'), installedUrl.replace('https://', 'https://secret@'),
    installedUrl + '?token=secret', installedUrl.replace('1.6.86.tgz', '1.6.87.tgz'), installedUrl.replace('/v1.6.86/', '/v1.6.86-rc.1/'),
    installedUrl.replace('dsh-purge/', 'other-repo/')]) {
    await assert.rejects(run({installedUrl: u}), e => !e.message.includes('secret'));
  }
  await assert.rejects(run({currentVersion: '1.6.85'}));
});

test('rejects missing, duplicate, unuploaded or cross-origin assets', async () => {
  const a = base().assets[0];
  for (const assets of [[], [a,a], [{...a,state:'new'}], [{...a,browser_download_url:a.browser_download_url.replace('github.com','evil.test')}],
    [{...a,browser_download_url:a.browser_download_url+'?token=secret'}], [{...a,name:'different.tgz'}]]) {
    await assert.rejects(run({fetchImpl: mock({...base(), assets})}));
  }
  await assert.rejects(run({fetchImpl: mock({...base(), html_url:'https://evil.test/'})}));
});

test('rejects redirects, oversized responses, failures and expired deadlines', async () => {
  await assert.rejects(run({fetchImpl: mock(base(), {redirected:true})}));
  await assert.rejects(run({fetchImpl: mock(base(), {url:'https://evil.test/'})}));
  await assert.rejects(run({fetchImpl: mock(base(), {status:403})}));
  await assert.rejects(run({fetchImpl: mock(base(), {headers:{'content-length':'2097153'}})}));
  await assert.rejects(run({deadline: Date.now()-1}));
  await assert.rejects(run({deadline: Date.now()+30, fetchImpl: () => new Promise(() => {})}), /timed out/);
  await assert.rejects(run({fetchImpl: async () => { throw Error('secret'); }}), e => !e.message.includes('secret'));
});
