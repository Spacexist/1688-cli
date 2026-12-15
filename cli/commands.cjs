"use strict";
const {parseArgs} = require("node:util");
const path = require("node:path");

const usage = `星绘空间 · 制图与组装    node tools/starspace.cjs <命令> [--json]

离线套版    使用已生成的场景图，0 积分，无需启动工作台
  workflow plan   --recipe <制图方案.json> --source <已生成目录>
  workflow finish --recipe <制图方案.json> --source <已生成目录> --out <成品目录>
  --preset jewelry-v1     主图、SKU 图、详情图
  --workspace <名称>      独立本机商品库，默认 offline
  --version <版本号>      首次使用 0，重新套版需核对当前版本
  --dry-run               只检查方案、文件和摘要，不写库或导出

本机制图    使用当前工作台，以下命令均不提交店铺
  workflow start [素材目录] [--tuba-proxy]   启动，首次导入商品
  workflow plan --current                 预览当前方案、张数和积分
  workflow run --max-credits <本批总积分上限>  真实付费，提交尚未生成的组合
  task status                             查询每组状态和扣分
  image resume                            只补下载已生成的结果
  workflow finish --current [--out <新目录>]  组装到当前商品库，可同时导出
  product export --out <新目录>             单独导出当前版本
  workflow stop                           停止工作台

旧命令仍可使用    start / plan / generate / status / resume / assemble / export / stop`;

const aliases = {
  start:"workflow start", stop:"workflow stop", plan:"workflow plan", generate:"workflow run",
  status:"task status", resume:"image resume", assemble:"workflow finish", export:"product export"
};
const offline = ["recipe","source","workspace","preset","version","dry-run"];
const flags = {
  "workflow plan":[...offline,"current"], "workflow finish":[...offline,"current","out"],
  "workflow run":["max-credits"], "workflow start":["tuba-proxy"], "workflow stop":[],
  "task status":[], "image resume":[], "product export":["out"]
};
const options = Object.fromEntries(["recipe","source","workspace","preset","version","out","max-credits"]
  .map(k=>[k,{type:"string"}]));
for(const name of ["dry-run","current","json","tuba-proxy"]) options[name]={type:"boolean"};
options.help={type:"boolean",short:"h"};
const isLegacy = args => Object.hasOwn(aliases,args[0]);
function invalid(message) {
  throw Object.assign(new Error(message),{code:"CLI_ARGUMENTS"});
}

function parse(args) {
  if (!args.length || args.includes("--help") || args.includes("-h")) return {kind:"help"};
  const {positionals,values,tokens} = parseArgs({args,options,allowPositionals:true,tokens:true});
  if (values.help || (!positionals.length && Object.keys(values).every(k=>k==="json"))) return {kind:"help"};
  const legacy = isLegacy(args);
  const kind = legacy ? aliases[args[0]] : positionals.slice(0,2).join(" ");
  if(!Object.hasOwn(flags,kind)) invalid("未知命令，请运行 starspace --help。");
  const names = tokens.filter(t=>t.kind==="option").map(t=>t.name);
  if (names.length!==new Set(names).size) invalid("请勿重复传入同一参数。");
  for(const key of names) {
    if (key!=="json" && !flags[kind].includes(key)) invalid(kind+" 不支持 --"+key);
  }
  const rest=positionals.slice(legacy ? 1 : 2);
  if(kind==="workflow start") values.folder=rest.shift();
  if(legacy && kind==="product export" && !values.out) values.out=rest.shift();
  if(rest.length) invalid(kind+" 收到多余参数。");
  if(kind==="product export" && !values.out) invalid("请指定 --out 成品目录。");
  if(kind==="workflow run"){
    if(!/^\d+$/.test(values["max-credits"]||"") || !Number.isSafeInteger(Number(values["max-credits"])))
      invalid("请先核对方案，并用 --max-credits 指定本批总积分上限。");
    values.cap=Number(values["max-credits"]);
  }
  if(kind==="workflow plan" || kind==="workflow finish"){
    if(legacy || values.current){
      if(offline.some(key=>Object.hasOwn(values,key))) invalid("当前工作台和离线成品参数不能混用。");
      values.current=true;
    } else {
      const {workspace="offline",version="0"}=values;
      if(!values.recipe||!values.source) invalid("请同时提供 --recipe 和 --source，或用 --current 指定当前工作台。");
      if(!/^[a-zA-Z0-9_-]{1,60}$/.test(workspace)||!/^\d{1,9}$/.test(version))invalid("请检查工作区名称和商品版本号。");
      if(kind==="workflow finish"&&!values["dry-run"]&&!values.out)invalid("请指定 --out 成品目录。");
      values.workspace=path.resolve(__dirname,"../local/cli-assembly",workspace);
      values.version=Number(version);
      return {kind:values["dry-run"] ? "workflow plan" : kind,values,offline:true};
    }
  }
  return {kind,values};
}

async function execute(args) {
  const {kind,values,offline}=parse(args);
  if(kind==="help")return {kind,data:{help:usage}};
  // An offline command must never load a provider credential or touch the active workbench.
  if(offline){
    const workflow=require("./workflow.cjs");
    const data=kind==="workflow plan" ? await workflow.plan(values) : await workflow.finish(values);
    return {kind:"offline",data};
  }
  return {kind,data:await require("../scripts/image-lab/cli.cjs").run(kind,values)};
}

function print(kind,data) {
  switch(kind){
    case "help": return console.log(data.help);
    case "offline":
      console.log(data.sources+" 张已生成图片，"+data.sku_ids.length+" 个 SKU，"+data.outputs+" 张套版成品，本次 0 积分。");
      if(data.out)console.log((data.reused?"复用":"保存")+"商品版本 "+data.version+"，回读通过。\n"+data.out);
      return;
    case "workflow start": return console.log(data.url);
    case "workflow stop": return console.log("工作台已停止。");
    case "workflow plan":
      console.table(data.tasks);
      return console.log("方案合计",data.total_credits,"积分，待提交",data.pending_credits,"积分。实际费用按渠道账单结算。");
    case "workflow run": return console.log("已新建",data.submitted.length,"项。已提交的任务不会再次生图。");
    case "task status":
      console.table(data.tasks);
      return console.log("已扣",data.debited,"积分，剩余",data.balance,"积分，商品版本",data.version);
    case "image resume": return console.log("已申请补下载",data.resumed.length,"项。");
    case "workflow finish":
      console.log(data.reused?"复用已组装商品":"已保存商品","版本",data.version);
      if(data.folder)console.log(data.folder);
      return;
    case "product export": return console.log("已导出",data.images,"张图片，商品版本",data.version,"\n"+data.folder);
  }
}
module.exports={parse,execute,print,isLegacy};
