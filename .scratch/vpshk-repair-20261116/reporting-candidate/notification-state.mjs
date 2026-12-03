export const hosts=['local','local-dsh','vpshk'];
const bad=new Set(['failed','unverified','deferred','partial','needs-attention']);
const completed=new Set(['success','success-with-warnings']);
const warningStatuses=new Set(['warning','success-with-warnings','manual-acceptance-pending']);
const heldStatuses=new Set(['held','kept-compatible']);
const labels={local:'本机工具','local-dsh':'本机 DSH',vpshk:'云服务器'};
const phases={start:'开始',exception:'异常',end:'结束'};
export const roundTimeoutMs=30*60000;
const list=value=>Array.isArray(value)?value:[];
const unique=values=>[...new Set(values)];
function compactEntry(value){
  if(typeof value==='string')return value.slice(0,700);
  if(!value||typeof value!=='object')return value;
  return {...value,reason:value.reason?.slice(0,700)};
}
function compactReport(r){return {host:r.host,runId:r.runId,date:r.date,mode:r.mode,startedAt:r.startedAt,finishedAt:r.finishedAt,
  outcome:r.outcome,sourceRunId:r.sourceRunId,error:r.error?.slice(0,700),
  warnings:list(r.warnings).map(compactEntry),held:list(r.held).map(compactEntry),
  components:(r.components||[]).map(c=>({id:c.id,status:c.status,before:c.before,after:c.after,
    reason:c.reason?.slice(0,700),pendingRestart:c.pendingRestart,updated:c.updated,blockedCandidate:c.blockedCandidate,
    warnings:list(c.warnings).map(compactEntry),held:list(c.held).map(compactEntry),issues:list(c.issues).map(compactEntry)}))};}
function entryText(context,entry){
  if(typeof entry==='string')return `${context}：${entry}`;
  const name=entry?.name||entry?.id;
  return `${context}${name?' / '+name:''}：${entry?.reason||entry?.message||entry?.status||'请查看运行记录'}`;
}
function hardIssue(entry){return bad.has(entry?.status)||entry?.pendingRestart===true||['error','fatal'].includes(entry?.severity);}
function reportFindings(report,context){
  const result={issues:[],warnings:[],held:[]};
  const append=(entry,category,prefix=context)=>result[hardIssue(entry)?'issues':category].push(entryText(prefix,entry));
  if(report.error)result.issues.push(`${context}：${report.error}`);
  for(const entry of list(report.warnings))append(entry,'warnings');
  for(const entry of list(report.held))append(entry,'held');
  for(const c of report.components||[]){
    const prefix=`${context} / ${c.id}`;
    if(bad.has(c.status)||c.pendingRestart)result.issues.push(`${prefix}：${c.reason||(c.pendingRestart?'待启动验收':c.status)}`);
    if(!list(c.warnings).length&&!list(c.held).length&&(warningStatuses.has(c.status)||heldStatuses.has(c.status))){
      append({reason:c.reason||(heldStatuses.has(c.status)?'保留当前兼容版本，候选更新暂缓':'更新步骤完成，提醒事项仍待处理')},
        heldStatuses.has(c.status)?'held':'warnings',prefix);
    }
    for(const issue of list(c.issues)){
      // Unknown issues remain errors; warning labels never hide unverified evidence.
      const category=heldStatuses.has(issue?.status)?'held':warningStatuses.has(issue?.status)?'warnings':'issues';
      append(issue,category,prefix);
    }
    for(const entry of list(c.warnings))append(entry,'warnings',prefix);
    for(const entry of list(c.held))append(entry,'held',prefix);
  }
  if(report.finishedAt&&!completed.has(report.outcome)&&!result.issues.length)result.issues.push(`${context}：${report.outcome||'缺少结束状态'}`);
  if(report.outcome==='success-with-warnings'&&!result.warnings.length&&!result.held.length)
    result.warnings.push(`${context}：更新步骤完成，提醒详情请查看运行记录`);
  return result;
}
function findings(state){
  const result={issues:[],warnings:[],held:[]};
  for(const host of hosts){
    const group=state.groups[host],report=group.report;
    if(group.status==='unreported')result.issues.push(`${labels[host]}：30 分钟内未收到结束记录${report?'':'（未收到启动记录）'}`);
    if(!report)continue;
    const current=reportFindings(report,labels[host]);
    for(const key of Object.keys(result))result[key].push(...current[key]);
  }
  for(const key of Object.keys(result))result[key]=unique(result[key]);
  return result;
}
function groupText(g,host){
  if(g.status==='waiting')return '等待开始';if(g.status==='running')return '运行中';if(g.status==='unreported')return '未收到结果';
  if(!g.report)return '异常';
  const result=reportFindings(g.report,labels[host]);
  if(result.issues.length||!completed.has(g.report.outcome))return '异常';
  return result.warnings.length||result.held.length?'完成（有提醒）':'完成';
}
export function notificationPayload(s,phase){
  const local=groupText(s.groups.local,'local'),dsh=groupText(s.groups['local-dsh'],'local-dsh');
  const lines=[`状态：${phases[phase]}`,`本机：${local===dsh?local:`工具 ${local}；DSH ${dsh}`}`,`云服务器：${groupText(s.groups.vpshk,'vpshk')}`];
  const result=findings(s),reminders=[...result.warnings,...result.held];
  if(phase!=='start'){
    if(result.issues.length)lines.push('异常：'+result.issues.slice(0,5).join('\n'));
    if(reminders.length)lines.push('提醒：'+reminders.slice(0,5).join('\n'));
    if(phase==='end'&&!result.issues.length)lines.push(reminders.length?'结果：更新步骤已完成；提醒事项仍待处理':'结果：全部完成');
    const remaining=Math.max(0,result.issues.length-5)+Math.max(0,reminders.length-5);
    if(remaining)lines.push(`其余 ${remaining} 项详见运行日志`);
  }
  lines.push(`批次：${s.roundId}`);if(s.label)lines.unshift(s.label+'（结果引用已有升级记录）');
  return {topic:'agent-update',title:`AI工具统一升级｜${phases[phase]}${s.label?'（验证）':''}`,message:lines.join('\n').slice(0,3400),
    priority:phase==='exception'||s.outcome==='needs-attention'?4:3,tags:[phase==='start'?'arrow_forward':phase==='exception'?'warning':'checkered_flag']};
}
function enqueue(s,phase,now){if(!s.notices.some(n=>n.phase===phase))s.notices.push({phase,createdAt:new Date(now).toISOString(),payload:notificationPayload(s,phase)});}
export function advance(previous,event,now=Date.now()){
  let s=previous?structuredClone(previous):null;
  if(event){
    const r=event.report;
    if(!['start','progress','finish'].includes(event.phase)||!hosts.includes(r?.host)||r.mode!=='apply'||
      !/^\d{4}-\d{2}-\d{2}$/.test(r.date)||typeof r.runId!=='string'||!r.startedAt)throw new Error('Invalid updater event');
    if(event.phase==='finish'&&!r.finishedAt)throw new Error('Finish event has no completion evidence');
    if(s&&r.date<s.date)throw new Error('Refusing an event older than the current notification date');
    const old=s?.date===r.date?s.groups[r.host]:null;
    const duplicate=old?.report?.runId===r.runId&&(event.phase==='start'||(old.report.finishedAt&&event.phase!=='start'));
    if(!duplicate){
      if(!s||s.date!==r.date||s.closed){
        const sameDay=s?.date===r.date;
        const groups=Object.fromEntries(hosts.map(h=>[h,sameDay&&s.groups[h].status==='completed'?s.groups[h]:{status:'waiting'}]));
        const generation=sameDay?s.generation+1:1;
        s={schema:2,roundId:`${r.date}-${generation}`,date:r.date,generation,startedAt:new Date(now).toISOString(),
          deadline:new Date(now+roundTimeoutMs).toISOString(),closed:false,outcome:'running',
          label:event.label==='通知机制验证'?event.label:undefined,groups,notices:[]};
      }
      s.groups[r.host]={status:event.phase==='finish'?'completed':'running',report:compactReport(r),receivedAt:new Date(now).toISOString()};
    }
  }
  if(!s)return null;enqueue(s,'start',now);
  if(!s.closed&&now>=Date.parse(s.deadline))for(const h of hosts)if(s.groups[h].status!=='completed')s.groups[h].status='unreported';
  const result=findings(s);if(result.issues.length)enqueue(s,'exception',now);
  if(!s.closed&&hosts.every(h=>['completed','unreported'].includes(s.groups[h].status))){
    s.closed=true;s.finishedAt=new Date(now).toISOString();
    s.outcome=result.issues.length?'needs-attention':result.warnings.length||result.held.length?'success-with-warnings':'success';enqueue(s,'end',now);
  }
  s.updatedAt=new Date(now).toISOString();return s;
}
export function summary(s){
  if(!s)return null;
  return {schema:s.schema,roundId:s.roundId,date:s.date,startedAt:s.startedAt,deadline:s.deadline,finishedAt:s.finishedAt,
    closed:s.closed,outcome:s.outcome,label:s.label,
    groups:Object.fromEntries(hosts.map(h=>[h,{status:s.groups[h].status,runId:s.groups[h].report?.runId,
      outcome:s.groups[h].report?.outcome,finishedAt:s.groups[h].report?.finishedAt}])),
    notices:s.notices.map(n=>({phase:n.phase,status:n.receipt?'sent':'pending',id:n.receipt?.id,topic:n.receipt?.topic,
      sentAt:n.receipt?.time,lastError:n.lastError})),...findings(s)};
}
