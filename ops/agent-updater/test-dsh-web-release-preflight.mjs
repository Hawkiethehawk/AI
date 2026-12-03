import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const {preflightReleaseAsset} = createRequire(import.meta.url)('./dsh-web-release-preflight.cjs');
const root='https://github.com/kingcharleslzy-ai/dsh-purge', version='1.6.93', tag='v'+version;
const name=`dsh-purge-community-${version}.tgz`, asset=`${root}/releases/download/${tag}/${name}`;
const api='https://api.github.com/repos/kingcharleslzy-ai/dsh-purge/releases/tags/'+tag;
const cdn='https://release-assets.githubusercontent.com/github-production-release-asset/1/a?signature=secret';
const sha=(alg,b)=>createHash(alg).update(b).digest('hex');
const candidate={version,assetUrl:asset,verification:'candidate',source:{repository:'kingcharleslzy-ai/dsh-purge',tag}};
function tarEntry(name, bytes, type='0') {
  bytes=Buffer.from(bytes); const h=Buffer.alloc(512);
  h.write(name,0,100,'utf8'); h.write('0000644\0',100); h.write('0000000\0',108); h.write('0000000\0',116);
  h.write(bytes.length.toString(8).padStart(11,'0')+'\0',124); h.write('00000000000\0',136); h.fill(32,148,156);
  h.write(type,156); h.write('ustar\0',257); h.write('00',263);
  let sum=0; for(const b of h)sum+=b; h.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
  return Buffer.concat([h,bytes,Buffer.alloc((512-bytes.length%512)%512)]);
}
function pack(meta={name:'dsh-purge-community',version,peerDependencies:{x:'^1.0.0'},scripts:{test:'node test'}} , extra=[]) {
  return gzipSync(Buffer.concat([tarEntry('package/package.json',JSON.stringify(meta)),...extra,Buffer.alloc(1024)]));
}
function mock({archive=pack(),badHash=false,apiCode=200,sums,assetLocation=cdn,finalCode=200}={}) {
  const digest=badHash?'0'.repeat(64):sha('sha256',archive);
  const release={tag_name:tag,draft:false,prerelease:false,html_url:`${root}/releases/tag/${tag}`,
    assets:[{name,state:'uploaded',browser_download_url:asset,size:archive.length,digest:'sha256:'+digest}]};
  const mk=(url,status,body,headers={})=>{const r=new Response(body,{status,headers});Object.defineProperty(r,'url',{value:url});return r};
  return async (url,options)=>{
    assert.equal(options.credentials,'omit');
    if(url===api) return apiCode===200?mk(url,200,JSON.stringify(release)):mk(url,403,null,{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(Date.now()/1000)+3600)});
    if(url===`${root}/releases/download/${tag}/SHA256SUMS.txt`) return mk(url,200,sums??`${digest}  ${name}\n`);
    if(url===asset) return mk(url,302,null,{location:assetLocation});
    if(url===cdn) return mk(url,finalCode,finalCode===200?archive:null);
    throw Error('unhandled '+url);
  };
}
function run(extra={}) {return preflightReleaseAsset({candidate,deadline:Date.now()+2000,profile:'/profile',semver:{},verifyPeerContract:()=>{},fetchImpl:mock(),...extra})}

test('verifies official digest, archive identity, peers and SHA512',async()=>{
  const archive=pack(); let seen;
  const r=await run({fetchImpl:mock({archive}),verifyPeerContract:(metadata)=>{seen=metadata.peerDependencies}});
  assert.equal(r.status,'preflight-passed');assert.deepEqual(seen,{x:'^1.0.0'});assert.equal(r.installationVerified,false);
  assert.equal(r.integrity,'sha512-'+createHash('sha512').update(archive).digest('base64'));
  assert.equal(JSON.stringify(r).includes('secret'),false);
});
test('explicit rate limit can use same release checksum asset',async()=>{
  const r=await run({fetchImpl:mock({apiCode:403})});
  assert.equal(r.status,'preflight-passed');assert.equal(r.evidence,'github-release-checksums');
});
test('fails closed for wrong digest, checksum ambiguity and asset redirect',async()=>{
  for(const options of [{badHash:true},{apiCode:403,sums:'0'.repeat(64)+'  other.tgz\n'},
    {assetLocation:'https://evil.test/github-production-release-asset/a?secret=1'},{finalCode:404}]) {
    const r=await run({fetchImpl:mock(options)});assert.equal(r.status,'deferred');assert.equal(JSON.stringify(r).includes('secret'),false);
  }
});
test('rejects incompatible peers, unsafe manifests and malicious tar entries',async()=>{
  assert.equal((await run({verifyPeerContract:()=>{throw Error('secret')}})).status,'deferred');
  assert.equal((await run({verifyPeerContract:()=>false})).status,'deferred');
  for(const archive of [pack({name:'wrong',version}),pack({name:'dsh-purge-community',version:'1.0.0'}),
    pack({name:'dsh-purge-community',version,scripts:{postinstall:'bad'}}),
    pack({name:'dsh-purge-community',version,peerDependenciesMeta:{foo:{optional:'true'}}}),
    pack({name:'dsh-purge-community',version,peerDependencies:'invalid'}),
    pack(undefined,[tarEntry('package/../evil','x')]),pack(undefined,[tarEntry('package/link','x','2')]),
    pack(undefined,[tarEntry('package/package.json','{}')])]) {
    assert.equal((await run({fetchImpl:mock({archive})})).status,'deferred');
  }
});
test('rejects bad candidates and times out as deferred',async()=>{
  assert.equal((await run({candidate:{...candidate,assetUrl:asset+'?token=secret'}})).status,'deferred');
  assert.equal((await run({verifyPeerContract:null})).status,'deferred');
  assert.equal((await run({deadline:Date.now()+30,fetchImpl:()=>new Promise(()=>{})})).status,'deferred');
});
