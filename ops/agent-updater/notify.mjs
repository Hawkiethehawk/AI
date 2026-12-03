import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { advance,summary } from './notification-state.mjs';
const stateRoot='/home/ubuntu/.local/state/agent-updater/notification-rounds';
function atomic(file,data){const temp=file+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify(data,null,2)+'\n',{mode:0o600});fs.renameSync(temp,file);}
async function publish(payload){
  const token=fs.readFileSync('/home/ubuntu/.config/agent-updater/ntfy.token','utf8').trim();
  const response=await fetch('http://127.0.0.1:2586/',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('ntfy HTTP '+response.status);
  const r=await response.json();if(r.topic!=='agent-update'||!r.id)throw new Error('ntfy receipt did not identify agent-update');
  return {id:r.id,topic:r.topic,time:r.time};
}
// Publish a fully written owner record atomically. Creating dispatch.lock with
// O_EXCL and writing afterwards can leave an empty, permanent lock on ENOSPC.
export async function lock(root,{io=fs,waitMs=45000,pollMs=100,now=Date.now,
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
  const file=path.join(root,'dispatch.lock'),nonce=randomBytes(12).toString('hex');
  const candidate=path.join(root,`.dispatch-${process.pid}-${nonce}.tmp`);
  const ownRecord=JSON.stringify({pid:process.pid,nonce});
  const until=now()+waitMs;
  try{
    io.writeFileSync(candidate,ownRecord,{flag:'wx',mode:0o600});
    const fd=io.openSync(candidate,'r+');try{io.fsyncSync(fd);}finally{io.closeSync(fd);}
    const candidateStat=io.lstatSync(candidate);
    while(true){
      try{
        io.linkSync(candidate,file);
        return()=>{
          const current=io.lstatSync(file);
          if(current.dev!==candidateStat.dev||current.ino!==candidateStat.ino||io.readFileSync(file,'utf8')!==ownRecord)
            throw new Error('Unified notification lock ownership changed');
          io.unlinkSync(file);
        };
      }catch(error){
        if(error.code!=='EEXIST')throw error;
        let stat,raw,owner;
        try{
          stat=io.lstatSync(file);
          if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Unified notification lock is not a regular file');
          raw=io.readFileSync(file,'utf8');owner=JSON.parse(raw);
          if(!Number.isSafeInteger(owner?.pid)||owner.pid<=0)throw new SyntaxError('Invalid lock owner');
        }catch(e){
          if(e.code==='ENOENT')continue;
          if(!(e instanceof SyntaxError))throw e;
          if(now()>=until)throw new Error('Unified notification lock is empty or invalid; retained for review');
          await sleep(pollMs);continue;
        }
        let alive=true;try{process.kill(owner.pid,0);}catch(e){alive=e.code==='EPERM';}
        if(!alive){
          // Serialize cleanup for this exact old inode. Without this guard two
          // stale-lock cleaners can race and unlink a new owner's lock.
          const reap=path.join(root,`.dispatch-reap-${stat.dev}-${stat.ino}.lock`);
          try{
            io.linkSync(candidate,reap);
          }catch(e){
            if(e.code!=='EEXIST')throw e;
            if(now()>=until)throw new Error('Unified notification stale-lock cleanup is busy');
            await sleep(pollMs);continue;
          }
          try{
            try{
              const current=io.lstatSync(file);
              if(current.dev===stat.dev&&current.ino===stat.ino&&io.readFileSync(file,'utf8')===raw)io.unlinkSync(file);
            }catch(e){if(e.code!=='ENOENT')throw e;}
          }finally{
            try{
              const marker=io.lstatSync(reap);
              if(marker.dev===candidateStat.dev&&marker.ino===candidateStat.ino)io.unlinkSync(reap);
            }catch{}
          }
          continue;
        }
        if(now()>=until)throw new Error('Unified notification collector is busy');
        await sleep(pollMs);
      }
    }
  }finally{
    // A leftover uniquely named candidate is harmless; never hide a returned
    // unlock function just because cleaning that candidate failed.
    try{io.unlinkSync(candidate);}catch{}
  }
}
export async function collect(event,{root=stateRoot,sender=publish,now=Date.now()}={}){
  fs.mkdirSync(root,{recursive:true,mode:0o700});const unlock=await lock(root),latest=path.join(root,'latest.json');
  try{
    let previous=null;try{previous=JSON.parse(fs.readFileSync(latest,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
    const state=advance(previous,event,now);
    if(state){atomic(path.join(root,'round-'+state.roundId+'.json'),state);atomic(latest,state);}
    // Persist unsent phases and retry them without resending successful phases.
    const files=fs.readdirSync(root).filter(f=>/^round-\d{4}-\d{2}-\d{2}-\d+\.json$/.test(f)).sort();
    for(const name of files){
      const file=path.join(root,name),record=state&&name==='round-'+state.roundId+'.json'?state:JSON.parse(fs.readFileSync(file,'utf8'));
      for(const notice of record.notices){
        if(notice.receipt)continue;
        try{notice.receipt=await sender(notice.payload);delete notice.lastError;}catch(error){notice.lastError=error.message;}
        atomic(file,record);if(record.roundId===state?.roundId)atomic(latest,record);if(!notice.receipt)break;
      }
    }
    return {status:'accepted',topic:'agent-update',roundId:state?.roundId,unified:summary(state)};
  }finally{unlock();}
}
export async function notify(report,config,phase=report.finishedAt?'finish':'start'){
  const event={phase,report};if(config.mode==='local')return collect(event);
  if(config.mode!=='ssh')throw new Error('Unsupported notification transport');
  return new Promise((resolve,reject)=>{
    let stdout='',stderr='';
    const child=spawn('C:/Windows/System32/OpenSSH/ssh.exe',['-o','BatchMode=yes','-o','ConnectTimeout=15',config.target,
      '/usr/bin/node',config.remoteScript],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    const timer=setTimeout(()=>child.kill(),90000);
    child.stdout.on('data',d=>stdout=(stdout+d).slice(-32000));child.stderr.on('data',d=>stderr=(stderr+d).slice(-500));
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.on('close',code=>{clearTimeout(timer);if(code!==0)reject(new Error('Unified reporting SSH failed (exit '+code+'): '+stderr));
      else{try{resolve(JSON.parse(stdout));}catch{reject(new Error('Unified reporting receipt unreadable'));}}});
    child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(event));
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    if(process.argv.includes('--flush'))console.log(JSON.stringify(await collect(null)));
    else{let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>131072)throw new Error('Report too large');}
      const event=JSON.parse(input);console.log(JSON.stringify(await collect(event.phase?event:{phase:'finish',report:event})));}
  }catch(error){console.error(error.message);process.exitCode=1;}
}
