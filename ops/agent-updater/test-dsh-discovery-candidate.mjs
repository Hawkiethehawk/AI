import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
const require = createRequire(import.meta.url);
const { sanitizeDiscovery } = require('./dsh-discovery-sanitize-candidate.cjs');
const { buildProviderCommand, PROVIDER } = require('./dsh-discovery-command-candidate.cjs');
const { DSHM_GITHUB_REGISTRY } = require('./dsh-market.cjs');
function snapshot() { return { provider:'dsh-m', version:'0.12.19', providerSource:'official-npm-verified-isolated', complete:true,
 registry:{status:'ready', stale:false, configuredAddress:DSHM_GITHUB_REGISTRY, activeAddress:DSHM_GITHUB_REGISTRY},
 items:[{pkg:'plugin',spec:'1.0.0',source:'npm',version:'1.0.0',latestVersion:'1.1.0',outdated:true},
 {pkg:'local-plugin',spec:'file:C:/private/secret',version:'1.0.0'},
 {pkg:'bad-plugin',spec:'https://example.org/token=SUPERSECRET.tgz',version:'1.0.0', latestError:'SUPERSECRET'}] }; }
test('allowlisted report never contains specs, error details, tags, or arbitrary provider data', () => {
 const x=snapshot(); x.items[0].latestWarning='SUPERSECRET'; x.community={token:'SUPERSECRET'};
 const result=sanitizeDiscovery(x); const text=JSON.stringify(result);
 assert.equal(text.includes('SUPERSECRET'),false); assert.equal(text.includes('C:/private'),false);
 assert.equal(result.items[0].status,'update-available-compatibility-unverified');
 assert.equal(result.items[1].status,'local-kept'); assert.equal(result.items[2].status,'unverified');
});
test('rejects stale catalogue, arbitrary item identity and duplicates without echoing them', () => {
 for(const mutate of [x=>x.registry.stale=true,x=>x.items[0].pkg='SUPERSECRET/../../',x=>x.items.push(x.items[0])]){
  const x=snapshot(); mutate(x); assert.throws(()=>sanitizeDiscovery(x),/Unverified discovery|Invalid inventory identity/);
 }
});
test('restricted child grants only manifests and rejects manifests resolving outside profile', () => {
 const profileDir=path.resolve('C:/Users/cy/.dsh/profiles/desktop'),cacheDir=path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh/runs/fixture/cache'),workDir=path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater');
 const io={lstatSync:()=>({isSymbolicLink:()=>false}),realpathSync:f=>path.resolve(f)};
 const input={fileSystem:io,profileDir,cacheDir,workDir,dependencies:{'dsh-m':'0.12.16'}};
 const c=buildProviderCommand(input); assert.ok(c.args.includes('--permission')); assert.ok(c.args.includes('--allow-fs-read='+path.join(PROVIDER,'*')));
 assert.ok(c.args.some(x=>x.endsWith('dsh-discovery-sanitize-candidate.cjs')));
 assert.equal(c.args.some(x=>/cordis\.patch\.yml/i.test(x)),false); assert.equal(c.env.NODE_OPTIONS,'');
 assert.throws(()=>buildProviderCommand({...input,fileSystem:{...io,realpathSync:f=>f.includes('package.json')?'C:\\Users\\cy\\private\\package.json':path.resolve(f)}}),/outside the profile/);
});
import { EventEmitter } from 'node:events';
const { runReadonlyDiscovery, validateSafeReport } = require('./dsh-discovery-runner-candidate.cjs');
function fakeChild(stdout, code=0) {
 const c=new EventEmitter(); c.stdout=new EventEmitter(); c.stderr=new EventEmitter(); c.kill=()=>{};
 queueMicrotask(()=>{c.stdout.emit('data',stdout); c.stderr.emit('data','secret'); c.emit('close',code);}); return c;
}
function runnerInput(spawn) {
 return {checkOnly:true,spawn,fileSystem:{lstatSync:()=>({isSymbolicLink:()=>false}),realpathSync:f=>path.resolve(f)},
 profileDir:path.resolve('C:/Users/cy/.dsh/profiles/desktop'),cacheDir:path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater/state/dsh/runs/fixture/cache'),
 workDir:path.resolve('E:/LLM-Sandbox/Codex/ops/agent-updater'),dependencies:{'dsh-m':'0.12.16'}};
}
test('runner refuses apply before building command or starting child', async()=>{
 let calls=0; await assert.rejects(()=>runReadonlyDiscovery({...runnerInput(()=>{calls++;}),checkOnly:false}),/check-only/);assert.equal(calls,0);
});
test('runner uses clean environment, validates child and does not relay stderr', async()=>{
 const report=sanitizeDiscovery(snapshot()); let opts;
 const result=await runReadonlyDiscovery(runnerInput((file,args,options)=>{opts=options;return fakeChild(JSON.stringify(report));}));
 assert.deepEqual(result,report);assert.equal(opts.env.NODE_OPTIONS,'');assert.equal(opts.env.HTTPS_PROXY,'');
});
test('runner fails generically on malformed or credential-bearing output',async()=>{
 const bad=sanitizeDiscovery(snapshot());bad.items[0].latestError='SUPERSECRET';
 await assert.rejects(()=>runReadonlyDiscovery(runnerInput(()=>fakeChild(JSON.stringify(bad)))),e=>e.message==='Isolated official discovery unverified');
 assert.throws(()=>validateSafeReport({...bad,providerSource:'SUPERSECRET'}),/Invalid isolated discovery/);
});
