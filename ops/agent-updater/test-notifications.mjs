import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from './notify.mjs';
import { hosts,roundTimeoutMs } from './notification-state.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const scratchRoot=path.resolve(here,'../../.scratch');fs.mkdirSync(scratchRoot,{recursive:true});
const scratch=fs.mkdtempSync(path.join(scratchRoot,'agent-notification-test-'));
const t0=Date.parse('2026-10-27T00:30:00Z');
function report(host,{finished=false,bad=false,suffix='a'}={}){
  return {host,runId:host+'-'+suffix,date:'2026-10-27',mode:'apply',startedAt:new Date(t0).toISOString(),
    finishedAt:finished?new Date(t0+60000).toISOString():null,outcome:finished?(bad?'needs-attention':'success'):'running',
    components:[{id:'codex',status:bad?'failed':finished?'unchanged':'running',reason:bad?'fixture failure':undefined}]};
}
function scenario(name){
  const messages=[],root=path.join(scratch,name);
  const sender=async payload=>{messages.push(payload);return {id:'fixture-'+messages.length,topic:'agent-update',time:t0/1000};};
  return {root,messages,sender,send:(phase,r,now=t0)=>collect({phase,report:r},{root,sender,now}),
    flush:(now=t0)=>collect(null,{root,sender,now}),read:()=>JSON.parse(fs.readFileSync(path.join(root,'latest.json'),'utf8'))};
}
try{
  const normal=scenario('normal');
  await Promise.all(hosts.map(h=>normal.send('start',report(h))));
  assert.equal(normal.messages.length,1);assert.match(normal.messages[0].title,/开始$/);
  await normal.send('finish',report('vpshk',{finished:true}));
  assert.equal(normal.messages.length,1);
  const completed=await normal.send('finish',report('local',{finished:true}));
  assert.equal(completed.unified.outcome,'success');assert.equal(normal.messages.length,2);
  assert.match(normal.messages[1].message,/本机：完成/);assert.match(normal.messages[1].message,/云服务器：完成/);
  await normal.send('finish',report('local',{finished:true}));await normal.send('start',report('vpshk'));await normal.flush();
  assert.equal(normal.messages.length,2);
  console.log('PASS concurrent hosts share one start and one final summary; replay is silent');

  const abnormal=scenario('abnormal');
  for(const h of hosts)await abnormal.send('start',report(h));
  await abnormal.send('progress',report('local',{bad:true}));
  await abnormal.send('progress',report('vpshk',{bad:true}));
  assert.equal(abnormal.messages.length,2);
  for(const h of hosts)await abnormal.send('finish',report(h,{finished:true,bad:true}));
  assert.equal(abnormal.messages.length,3);
  assert.deepEqual(abnormal.read().notices.map(n=>n.phase),['start','exception','end']);
  assert.match(abnormal.messages[2].message,/本机工具/);assert.match(abnormal.messages[2].message,/云服务器/);
  console.log('PASS multiple failures produce one exception; final summary contains both machines');

  const missing=scenario('missing-local');await missing.send('start',report('vpshk'));
  await missing.send('finish',report('vpshk',{finished:true}));
  await missing.flush(t0+roundTimeoutMs-1);assert.equal(missing.messages.length,1);
  await missing.flush(t0+roundTimeoutMs+1);assert.equal(missing.messages.length,3);
  assert.equal(missing.read().groups.local.status,'unreported');assert.equal(missing.read().outcome,'needs-attention');
  assert.match(missing.messages[2].message,/未收到结果/);
  await missing.flush(t0+roundTimeoutMs+1000);assert.equal(missing.messages.length,3);
  await missing.send('start',report('local'),t0+roundTimeoutMs+2000);
  await missing.send('finish',report('local',{finished:true}),t0+roundTimeoutMs+3000);
  assert.equal(missing.messages.length,5);assert.equal(missing.read().generation,2);assert.equal(missing.read().outcome,'success');
  console.log('PASS an offline machine times out explicitly and late recovery remains unified');

  const recovery=scenario('delivery-recovery');let attempts=0;
  await collect({phase:'start',report:report('vpshk')},{root:recovery.root,now:t0,sender:async()=>{attempts++;throw Error('fixture offline');}});
  assert.equal(recovery.read().notices[0].receipt,undefined);
  assert.match(recovery.read().notices[0].lastError,/offline/);
  await recovery.flush();await recovery.flush();assert.equal(attempts,1);assert.equal(recovery.messages.length,1);
  assert.ok(recovery.read().notices[0].receipt.id);
  await assert.rejects(()=>recovery.send('finish',report('not-authorized',{finished:true})),/Invalid updater event/);
  assert.equal(recovery.messages.length,1);
  console.log('PASS unsent phases persist for recovery; successful phases and invalid events do not publish');
}finally{
  if(path.dirname(scratch)!==scratchRoot)throw Error('Scratch cleanup escaped root');fs.rmSync(scratch,{recursive:true,force:true});
}
