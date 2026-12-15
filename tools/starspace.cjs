#!/usr/bin/env node
"use strict";
const { parseArgs } = require("node:util");
const path = require("node:path");
const usage = `星绘空间 · 离线套版和商品组装
  node tools/starspace.cjs workflow plan   --recipe <制图方案.json> --source <已生成目录> [--json]
  node tools/starspace.cjs workflow finish --recipe <制图方案.json> --source <已生成目录> --out <成品目录> [--json]

来源目录必须含制图清单.json 和完整场景图。plan 只读，finish 写独立商品库并回读导出。
  --preset jewelry-v1     中性主图、SKU 图和详情图模板
  --workspace <名称>      隔离的本机工作区，默认 offline
  --version <版本号>      默认 0 表示新建或重放，重新套版需明确当前版本
  --dry-run               仅检查方案、文件、摘要和任务数量
不会调用生图渠道或向店铺提交商品。`;

const json = process.argv.includes("--json");
async function main() {
  const {positionals,values} = parseArgs({allowPositionals:true, options:{
    help:{type:"boolean",short:"h"}, json:{type:"boolean"}, "dry-run":{type:"boolean"},
    source:{type:"string"},recipe:{type:"string"},out:{type:"string"},preset:{type:"string"},
    workspace:{type:"string",default:"offline"},version:{type:"string",default:"0"}
  }});
  if (values.help || !positionals.length) return {help:usage};
  const [group,command] = positionals;
  if (positionals.length !== 2 || group!=="workflow" || !["plan","finish"].includes(command)) throw Error(usage);
  if (!values.source || !values.recipe || !/^[a-zA-Z0-9_-]{1,60}$/.test(values.workspace) ||
      !/^\d{1,9}$/.test(values.version)) throw Error(usage);
  const options = {...values, version:Number(values.version),
    workspace:path.resolve(__dirname,"../local/cli-assembly",values.workspace)};
  const workflow = require("../cli/workflow.cjs");
  if (command === "plan" || values["dry-run"]) return workflow.plan(options);
  if (!values.out) throw Error("请指定 --out 成品目录");
  return workflow.finish(options);
}

main().then(data => {
  if (json) return console.log(JSON.stringify({ok:true,data}));
  if (data.help) return console.log(data.help);
  console.log(data.sources+" 张已生成图片，"+data.sku_ids.length+" 个 SKU，"+ data.outputs+" 张套版成品，本次 0 积分。");
  if (data.out) console.log((data.reused?"复用":"保存")+"商品版本 "+data.version+"，回读通过。\n"+data.out);
}).catch(err => {
  const message = err.issues?.map(i=>i.path.join(".")+" "+i.message).join("，") || err.message;
  const error = {code:err.code || "CLI_ERROR",message};
  if (json) console.log(JSON.stringify({ok:false,error}));
  else console.error(error.code+" "+message);
  process.exitCode=1;
});
