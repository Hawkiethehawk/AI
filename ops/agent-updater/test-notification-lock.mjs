import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { lock } from './notify.mjs';

async function scratch(fn) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-notify-lock-'));
  try{return await fn(root);}
  finally{
    if(path.dirname(root)!==os.tmpdir()||!path.basename(root).startsWith('agent-notify-lock-'))
      throw new Error('Unsafe temporary directory');
    fs.rmSync(root,{recursive:true,force:true});
  }
}
const enospc=()=>Object.assign(new Error('injected out of space'),{code:'ENOSPC'});

test('ENOSPC during owner write leaves no public or temporary lock',()=>scratch(async root=>{
  const io={...fs,writeFileSync(file,data,options){fs.writeFileSync(file,'',options);throw enospc();}};
  await assert.rejects(lock(root,{io}),{code:'ENOSPC'});
  assert.deepEqual(fs.readdirSync(root),[]);
}));
test('ENOSPC during fsync leaves no public or temporary lock',()=>scratch(async root=>{
  const io={...fs,fsyncSync(){throw enospc();}};
  await assert.rejects(lock(root,{io}),{code:'ENOSPC'});
  assert.deepEqual(fs.readdirSync(root),[]);
}));
test('empty or malformed existing lock is retained and explicitly reported',()=>scratch(async root=>{
  const file=path.join(root,'dispatch.lock');fs.writeFileSync(file,'');
  await assert.rejects(lock(root,{waitMs:0}),/empty or invalid; retained for review/);
  assert.equal(fs.readFileSync(file,'utf8'),'');assert.deepEqual(fs.readdirSync(root),['dispatch.lock']);
}));
test('a live owner is not removed',()=>scratch(async root=>{
  const file=path.join(root,'dispatch.lock');fs.writeFileSync(file,JSON.stringify({pid:process.pid}));
  await assert.rejects(lock(root,{waitMs:0}),/collector is busy/);
  assert.equal(JSON.parse(fs.readFileSync(file)).pid,process.pid);
}));
test('a dead valid owner is recovered',()=>scratch(async root=>{
  const file=path.join(root,'dispatch.lock');fs.writeFileSync(file,JSON.stringify({pid:2147483647}));
  const unlock=await lock(root);assert.equal(JSON.parse(fs.readFileSync(file)).pid,process.pid);unlock();
  assert.deepEqual(fs.readdirSync(root),[]);
}));
test('concurrent collectors hold at most one lock',()=>scratch(async root=>{
  let active=0,peak=0;
  await Promise.all(Array.from({length:8},async()=>{
    const unlock=await lock(root,{pollMs:2});active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,5));active--;unlock();
  }));
  assert.equal(peak,1);assert.deepEqual(fs.readdirSync(root),[]);
}));
test('unlock does not remove a replacement lock',()=>scratch(async root=>{
  const file=path.join(root,'dispatch.lock'),unlock=await lock(root);
  fs.unlinkSync(file);fs.writeFileSync(file,'replacement');
  assert.throws(unlock,/ownership changed/);assert.equal(fs.readFileSync(file,'utf8'),'replacement');
}));
test('multiple processes safely take over a stale owner and serialize',()=>scratch(async root=>{
  fs.writeFileSync(path.join(root,'dispatch.lock'),JSON.stringify({pid:2147483647}));
  const mod=pathToFileURL(path.resolve('notify.mjs')).href;
  const code=`import fs from 'node:fs'; import path from 'node:path'; import {lock} from ${JSON.stringify(mod)};
    const root=process.argv[1],unlock=await lock(root,{pollMs:2});
    fs.appendFileSync(path.join(root,'trace'),'enter '+process.pid+'\\n');
    await new Promise(r=>setTimeout(r,15));
    fs.appendFileSync(path.join(root,'trace'),'exit '+process.pid+'\\n');unlock();`;
  await Promise.all(Array.from({length:6},()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',code,root],{stdio:['ignore','ignore','pipe']});
    let stderr='';child.stderr.on('data',d=>stderr+=d);child.on('error',reject);
    child.on('close',code=>code===0?resolve():reject(new Error('child failed '+code+': '+stderr)));
  })));
  const lines=fs.readFileSync(path.join(root,'trace'),'utf8').trim().split('\n');
  assert.equal(lines.length,12);
  for(let i=0;i<lines.length;i+=2){
    const [entry,pid]=lines[i].split(' '),[exit,exitPid]=lines[i+1].split(' ');
    assert.equal(entry,'enter');assert.equal(exit,'exit');assert.equal(pid,exitPid);
  }
  assert.equal(fs.existsSync(path.join(root,'dispatch.lock')),false);
  assert.deepEqual(fs.readdirSync(root),['trace']);
}));
