"use strict";
const path=require("node:path");
const fs=require("node:fs");
const { storage, origin, secret, proof }=require("./runtime.cjs");
const { spawn }=require("node:child_process");
const { setTimeout:pause }=require("node:timers/promises");
const token=()=>JSON.parse(fs.readFileSync(path.join(storage,"client.key"),"utf8"));
async function ready(){
  const nonce=secret();
  const res=await fetch(origin+"/lab/ready",{headers:{"X-Lab-Challenge":nonce},redirect:"error",signal:AbortSignal.timeout(1600)})
    .catch(e=>{if(e.cause?.code!=="ECONNREFUSED")throw e;});
  if(!res)return false;
  const data=await res.json().catch(()=>({}));
  if(!data.proof || data.proof!==proof(token(),nonce))throw Error("本机端口已由其他服务或工作区占用");
  return true;
}
async function start(args) {
  const folder=args.find(a=>!a.startsWith("--"));
  if (await ready()) {
    if (folder) throw Error("工作台已运行，未切换目录。请先检查 status。");
    return console.log(origin);
  }
  if(!folder&&!fs.existsSync(path.join(storage,"inputs.json"))) throw Error("首次启动请提供素材目录");
  fs.mkdirSync(storage,{recursive:true,mode:0o700});
  const err=fs.openSync(path.join(storage,"startup.log"),"a",0o600);
  const child=spawn(process.execPath,[path.join(__dirname,"service.cjs"),folder?path.resolve(folder):"",
    ...(args.includes("--tuba-proxy")?["--tuba-proxy"]:[])],{windowsHide:true,detached:true,stdio:["ignore","ignore",err]});
  fs.closeSync(err);
  child.unref();
  for(let i=0;i<100;i++){
    await pause(150);
    if(await ready())return console.log(origin);
    if(child.exitCode!==null)break;
  }
  throw Error("启动失败，请检查工作区内的 startup.log");
}
async function call(route,body) {
  if(!await ready())throw Error("请先使用 start 启动本机后端");
  const headers={Authorization:"Bearer "+token(),"Content-Type":"application/json"};
  const response=await fetch(origin+route,{headers,method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,redirect:"error"});
  const result=await response.json();
  if(!response.ok||!result.ok) throw Object.assign(Error(result.error?.message||"请求失败"),{code:result.error?.code||response.status});
  return result.data;
}
const state=()=>call("/lab/state");
function summary(s){
  const tasks=s.tasks.map(t=>({id:t.id,sku:t.name,scene:t.sceneName,status:t.job?.status||"pending",error:t.job?.candidates?.[0]?.error_code||undefined,resume:t.job?.candidates?.[0]?.can_resume_download||undefined}));
  return {version:s.product.version,channel:s.channel,unit:s.units,debited:s.debits.spent,balance:s.balance,assembled:s.assembled,tasks};
}
function pendingJobs(s,cap) {
  if(!Number.isSafeInteger(cap)||cap<0||s.tasks.length<1||!Number.isSafeInteger(s.units)||s.units<1||
    s.tasks.some(t=>t.request_body.count!==1||t.request_body.max_credits!==s.units)||
    new Set(s.tasks.map(t=>t.request_body.request_key)).size!==s.tasks.length)
    throw Error("请核对任务清单、单张价格与本批总积分上限。");
  if(s.tasks.some(t=>t.job?.status==="unconfirmed"))throw Error("已有任务状态未知，请先查单。");
  const pending=s.tasks.filter(t=>!t.job);
  if(!pending.length)return [];
  if(!s.channel)throw Error("请先配置支持双图的渠道。");
  if(s.assembled || pending.some(t=>t.request_body.version!==s.product.version))throw Error("商品已更新，旧方案停止提交。");
  if(s.debits.spent+pending.length*s.units>cap || pending.length*s.units>s.balance)throw Error("本批超出预算，已停止。");
  return pending;
}
async function main(argv) {
  const [mode,...args]=argv;
  if(mode==="start")return start(args);
  if(!["plan","generate","status","assemble","stop","resume","export"].includes(mode)){
    console.log("starspace start [素材目录] [--tuba-proxy] | plan | generate --max-credits <积分> | status [--json] | resume | assemble | export <新目录> | stop");
    return;
  }
  if(mode==="stop") return console.log(await call("/lab/stop",{}));
  const s=await state();
  if(mode==="export") return console.log(await require("./export.cjs").exportProduct(s,args[0]));
  if(mode==="status"){
    const out=summary(s);
    if(args.includes("--json")) console.log(JSON.stringify({...out,tasks:out.tasks.map((row,i)=>({...row,job_id:s.tasks[i].job?.job_id}))}));
    else {console.table(out.tasks);console.log("已扣",out.debited,"积分，剩余",out.balance,"积分，商品版本",out.version,origin);}
    return;
  }
  if(mode==="plan"){
    if(args.includes("--json")) {
      const bodies=s.tasks.map(t=>t.request_body);
      console.log(JSON.stringify({series:s.series,endpoint:"/api/v1/production/images/generate",
        total_credits:s.units*bodies.length,bodies},null,2));
      return;
    }
    console.table(s.tasks.map(t=>({编号:t.id,款式:t.name,场景:t.sceneName,张数:t.request_body.count,积分:t.request_body.max_credits})));
    console.log("合计",s.units*s.tasks.length,"积分，按 Tuba 实际账单收费。");
    return;
  }
  if(mode==="generate"){
    if(!args.includes("--max-credits"))throw Error("请先运行 plan 并明确 --max-credits 本批积分上限。");
    const pending=pendingJobs(s,Number(args[args.indexOf("--max-credits")+1]));
    if(!pending.length)return console.log("已提交过全部任务，未再次生图。");
    for(const task of pending){
      const job=await call("/api/v1/production/images/generate",task.request_body);
      console.log(task.id,task.name,task.sceneName,job.job_id,job.status);
      await pause(1200);
      const next=await state();
      if(next.tasks.some(t=>["unconfirmed","failed"].includes(t.job?.status)))throw Error("检测到失败或待确认的结果，请先查单。");
    }
    console.log("本次新建",pending.length,"项。重复运行将复用原任务。");
    return;
  }
  if(mode==="resume"){
    for (const t of s.tasks) for (const item of t.job?.candidates||[]) if(item.can_resume_download){
      await call("/api/v1/production/images/resume-download",{candidate_id:item.candidate_id});
      console.log("已申请补下载",t.id);
    }
    return;
  }
  if(mode==="assemble") console.log(await call("/lab/assemble",{}));
}
module.exports={main,call,state,summary,pendingJobs};
