export const hosts=['local','vpshk'];
const bad=new Set(['failed','unverified','deferred','partial','needs-attention']);
const labels={local:'本机工具',vpshk:'云服务器'};
const phases={start:'开始',exception:'异常',end:'结束'};
export const roundTimeoutMs=30*60000;
function compactReport(r){return {host:r.host,runId:r.runId,date:r.date,mode:r.mode,startedAt:r.startedAt,finishedAt:r.finishedAt,
  outcome:r.outcome,sourceRunId:r.sourceRunId,error:r.error?.slice(0,700),components:(r.components||[]).map(c=>({id:c.id,status:c.status,before:c.before,after:c.after,
    reason:c.reason?.slice(0,700),pendingRestart:c.pendingRestart,updated:c.updated,
    issues:c.issues?.map(i=>({name:i.name,status:i.status,reason:i.reason?.slice(0,500)}))}))};}
function problems(state){
  const result=[];
  for(const host of hosts){
    const group=state.groups[host],report=group.report;
    if(group.status==='unreported')result.push(`${labels[host]}：30 分钟内未收到结束记录${report?'':'（未收到启动记录）'}`);
    if(!report)continue;
    if(report.error)result.push(`${labels[host]}：${report.error}`);
    for(const c of report.components||[]){
      if(bad.has(c.status)||c.pendingRestart)result.push(`${labels[host]} / ${c.id}：${c.reason||(c.pendingRestart?'待启动验收':c.status)}`);
      for(const issue of c.issues||[])result.push(`${labels[host]} / ${issue.name}：${issue.reason||issue.status}`);
    }
    if(report.finishedAt&&report.outcome!=='success'&&!result.some(x=>x.startsWith(labels[host])))result.push(`${labels[host]}：${report.outcome}`);
  }
  return [...new Set(result)];
}
function groupText(g){
  if(g.status==='waiting')return '等待开始';if(g.status==='running')return '运行中';if(g.status==='unreported')return '未收到结果';
  return g.report?.outcome==='success'&&!g.report.components?.some(c=>bad.has(c.status)||c.pendingRestart)?'完成':'异常';
}
export function notificationPayload(s,phase){
  const local=groupText(s.groups.local);
  const lines=[`状态：${phases[phase]}`,`本机：${local}`,`云服务器：${groupText(s.groups.vpshk)}`];
  if(phase!=='start'){
    const issues=problems(s);if(issues.length)lines.push('异常：'+issues.slice(0,5).join('\n'));else if(phase==='end')lines.push('结果：全部完成');
    if(issues.length>5)lines.push(`其余 ${issues.length-5} 项详见运行日志`);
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
  const issues=problems(s);if(issues.length)enqueue(s,'exception',now);
  if(!s.closed&&hosts.every(h=>['completed','unreported'].includes(s.groups[h].status))){
    s.closed=true;s.finishedAt=new Date(now).toISOString();s.outcome=issues.length?'needs-attention':'success';enqueue(s,'end',now);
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
      sentAt:n.receipt?.time,lastError:n.lastError})),issues:problems(s)};
}
