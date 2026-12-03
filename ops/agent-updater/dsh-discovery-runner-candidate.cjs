'use strict';
const path = require('node:path');
const semver = require('C:/Program Files/nodejs/node_modules/npm/node_modules/semver');
const { buildProviderCommand } = require('./dsh-discovery-command-candidate.cjs');
const { DSHM_GITHUB_REGISTRY } = require('./dsh-market.cjs');
const statuses = new Set(['local-kept','unchanged','unverified','update-available-compatibility-unverified']);
function validateSafeReport(value) {
  const top = ['provider','version','providerSource','source','complete','items'];
  if (!value || Object.keys(value).some(k=>!top.includes(k)) || value.provider!=='dsh-m' || value.version!=='0.12.19' ||
      value.providerSource!=='official-npm-verified-isolated' || value.source!==DSHM_GITHUB_REGISTRY ||
      value.complete!==true || !Array.isArray(value.items) || value.items.length>1000) throw Error('Invalid isolated discovery result');
  const seen=new Set();
  for (const item of value.items) {
    if (!item || Object.keys(item).some(k=>!['name','currentVersion','source','status','targetVersion','targetSha'].includes(k)) ||
        typeof item.name!=='string' || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(item.name) || seen.has(item.name) ||
        !(item.currentVersion===null || (typeof item.currentVersion==='string' && semver.valid(item.currentVersion)===item.currentVersion)) ||
        !statuses.has(item.status) || (item.source!==undefined && !['npm','github'].includes(item.source)) ||
        (item.targetVersion!==undefined && (typeof item.targetVersion!=='string' || semver.valid(item.targetVersion)!==item.targetVersion)) ||
        (item.targetSha!==undefined && (typeof item.targetSha!=='string' || !/^[a-f0-9]{40}$/.test(item.targetSha)))) throw Error('Invalid isolated discovery item');
    seen.add(item.name);
  }
  return value;
}
async function runReadonlyDiscovery({ checkOnly, fileSystem, spawn, profileDir, cacheDir, dependencies, workDir, timeoutMs=75000 }) {
  if (checkOnly !== true) throw Error('Fallback is restricted to check-only');
  const command = buildProviderCommand({ fileSystem, profileDir, cacheDir, dependencies, workDir });
  return await new Promise((resolve,reject) => {
    let text='', done=false;
    const fail=()=>{if(done)return;done=true;clearTimeout(timer);reject(Error('Isolated official discovery unverified'));};
    let child;
    try { child=spawn(command.file,command.args,{cwd:path.resolve(workDir),env:command.env,windowsHide:true,stdio:['ignore','pipe','pipe']}); }
    catch { return reject(Error('Isolated official discovery unverified')); }
    const timer=setTimeout(()=>{child.kill(); fail();},timeoutMs);
    child.stdout.on('data', chunk=>{text+=String(chunk);if(text.length>1024*1024){child.kill();fail();}});
    child.stderr.on('data',()=>{});
    child.on('error',fail);
    child.on('close', code=>{
      if(done)return;
      if(code!==0)return fail();
      try { const result=validateSafeReport(JSON.parse(text));done=true;clearTimeout(timer);resolve(result); }
      catch {fail();}
    });
  });
}
module.exports={runReadonlyDiscovery,validateSafeReport};
