"use strict";
const {parseArgs} = require("node:util");
const path = require("node:path");
const consoleCli = require("./console.cjs");

const studioUsage = `精编流水线（纯 HTTP，无需 中间服务，每步自动推送 /studio 可视化）
  login --url <服务地址> --token <令牌> | --username <账号> --password <密码>
  init        [--id <编号>] [--folder <原图目录>] [--file <资料.json>] [--title <标题>] [--cargo <货号>] [--wait]
  product get    --id <编号>                读取商品、检查结果、进度、待修单和 Agent 状态
  product list   [--q <关键词>] [--status all|pending|rework|approved] [--platform <平台>] [--limit 1-100] [--offset 0]
  product update --id <编号> [--file <更新.json>] [--title <标题>] [--category-id <末级类目ID>] [--attrs <属性>] [--version <预期版本>]
  product delete --id <编号> [--version <预期版本>]  仅删除当前工作区的指定商品，不操作店铺
  task status --id <编号> 或 status --id <编号>   与 product get 相同
  gen images  --id <编号> [--folder <图目录> | --files <图1,图2> | --replace <索引:图>] [--original <原图>] [--scene <场景>] [--wait]
  gen sku     --id <编号> --file <skus.json|csv> [--wait]
  gen listing --id <编号> [--file <listing.json>] [--category-id <末级类目ID>] [--title <标题>] [--attrs <材质:F136;工艺:抛光>] [--auto] [--wait]
  gen detail  --id <编号> [--folder <详情目录> | --files <图1,图2> | --replace <索引:图>] [--wait]
  compose     --id <编号> [--series <系列>] [--frame 0.9] [--ring] [--ring-text <17+7cm>] [--wait]
  review wait --id <编号> [--step <步骤>] [--timeout <秒>]   等待审核反馈，默认接收所有步骤的决定
  feedback    [--rev <修订单号> | --id <编号>] [--pending] [--platform <平台>] [--limit 1-100] [--offset 0]
  upload      --id <编号> [--force]      终检并定稿到工作区。--force 仅为兼容保留，不能绕过阻断项
  单款默认 --platform 1688。写入可传 --version，重复 init 需明确线上版本，update/delete 未传时先读取当前版本。
  SKU 数组表示完整行清单。按 sku_id 更新时保留未提供的字段，省略整行表示删除该行。CSV 的库存列留空表示未确认。

${consoleCli.help}`;

const usage = `星绘空间 · 制图与精编 CLI    node tools/starspace.cjs <命令> [--json]

${studioUsage}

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
const studioConn = ["url","token","platform"];
const studioCommon = [...studioConn,"id","revision","summary","wait","timeout","version"];
const studioCommands = new Set([
  ...Object.keys(consoleCli.flags),
  "login","init","gen images","gen sku","gen listing","gen detail","compose","review wait","feedback","upload",
  "product get","product list","product update","product delete"
]);
const flags = {
  ...consoleCli.flags,
  login:[...studioConn,"username","password"],
  init:[...studioCommon,"folder","file","title","cargo","category","category-id","attrs"],
  "product get":[...studioConn,"id"],
  "product list":[...studioConn,"q","status","limit","offset"],
  "product update":[...studioConn,"id","file","title","cargo","category","category-id","attrs","version"],
  "product delete":[...studioConn,"id","version"],
  "gen images":[...studioCommon,"folder","files","file","original","scene","replace"],
  "gen sku":[...studioCommon,"file"],
  "gen listing":[...studioCommon,"file","title","category","category-id","cargo","attrs","auto","language","brief"],
  "gen detail":[...studioCommon,"folder","files","file","replace"],
  compose:[...studioCommon,"template","series","frame","ring","ring-text"],
  "review wait":[...studioConn,"id","step","since","timeout"],
  feedback:[...studioConn,"id","rev","pending","limit","offset"],
  upload:[...studioConn,"id","force","summary","version"],
  "workflow plan":[...offline,"current"], "workflow finish":[...offline,"current","out"],
  "workflow run":["max-credits"], "workflow start":["tuba-proxy"], "workflow stop":[],
  "task status":[], "image resume":[], "product export":["out"]
};
const stringOptions = [
  "action","name",
  "recipe","source","workspace","preset","version","out","max-credits",
  "url","token","platform","username","password","id","folder","file","files",
  "title","cargo","category","category-id","attrs","original","scene","replace","revision",
  "summary","language","brief","template","series","frame","ring-text","step","since","timeout","rev",
  "q","status","limit","offset"
];
const options = Object.fromEntries(stringOptions.map(k=>[k,{type:"string"}]));
for(const name of ["create","clipboard","stdin","apply","dry-run","current","json","tuba-proxy","wait","auto","ring","pending","force"]) options[name]={type:"boolean"};
options.help={type:"boolean",short:"h"};
const isLegacy = args => Object.hasOwn(aliases,args[0]) &&
  !(args[0]==="status" && args.some(arg=>arg==="--id" || arg.startsWith("--id=")));
function invalid(message) {
  throw Object.assign(new Error(message),{code:"CLI_ARGUMENTS"});
}

function resolveKind(positionals, legacy) {
  if (legacy) return { kind: aliases[positionals[0]], consumed: 1 };
  const two = positionals.slice(0, 2).join(" ");
  if (Object.hasOwn(flags, two)) return { kind: two, consumed: 2 };
  const one = positionals[0] || "";
  if (Object.hasOwn(flags, one)) return { kind: one, consumed: 1 };
  return { kind: two || one, consumed: 0 };
}

function parse(args, {studioOnly = false} = {}) {
  if (!args.length || args.includes("--help") || args.includes("-h")) return {kind:"help"};
  const {positionals,values,tokens} = parseArgs({args,options,allowPositionals:true,tokens:true});
  if (values.help || (!positionals.length && Object.keys(values).every(k=>k==="json"))) return {kind:"help"};
  const legacy = isLegacy(args);
  const command=resolveKind(positionals, Object.hasOwn(aliases,positionals[0]));
  const kind=command.kind==="task status" && values.id!==undefined ? "product get" : command.kind;
  const { consumed } = command;
  if(!Object.hasOwn(flags,kind)) invalid("未知命令，请运行 starspace --help。");
  if (studioOnly && !studioCommands.has(kind)) invalid("精编版仅支持工作区命令。离线制图需使用完整项目。运行 starspace --help 查看可用命令。");
  const names = tokens.filter(t=>t.kind==="option").map(t=>t.name);
  if (names.length!==new Set(names).size) invalid("请勿重复传入同一参数。");
  for(const key of names) {
    if (key!=="json" && !flags[kind].includes(key)) invalid(kind+" 不支持 --"+key);
  }
  const rest=positionals.slice(consumed);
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
  return {kind,values,studio:studioCommands.has(kind)};
}

async function execute(args, {studioOnly = false} = {}) {
  const {kind,values,offline,studio}=parse(args, {studioOnly});
  if(kind==="help") {
    const help = studioOnly ? "星绘空间 · 精编版    starspace <命令> [--json]\n\n" + studioUsage : usage;
    if(args[0]==="listing")return {kind,data:{help:consoleCli.help+"\n"+[
      '  listing --action draft --file draft.json --apply --wait --timeout 300 --json',
      '  listing --action publish --file approved.json --apply --wait --json   提交已审批版本，需 confirm=true 和 final_digest',
      '  listing --action release --file release.json --apply --timeout 300 --json   已授权单款，依次建草稿、核验、审批、正式提交',
      '  release 使用单店单款 shop_ids、products（含 version 和 final_digest）、request_key、approve_verified_draft=true 和 confirm=true。',
      '  draft.json 示例 {"shop_ids":[1],"products":[{"platform":"1688","platform_id":"A1","version":1}],"mode":"draft","request_key":"A1-v1-draft"}',
      '  单店新建草稿默认按后台上限并发，初始为 5。可传 "draft_concurrency":2 降低本批并发。',
      '  也可传旧格式 items，逐款提供 shop_ids、product_platform、product_platform_id、version、final_digest。',
      '  listing --action delivery --file batch.json --wait --json',
      '  batch.json 示例 {"batch_id":"pub1688_0123456789abcdef"}',
      '  等待最多 900 秒。超时只查询原批次，draft_received 表示已存待核验，draft_verified 表示核验通过。'
    ].join("\n")}};
    return {kind,data:{help}};
  }
  // An offline command must never load a provider credential or touch the active workbench.
  if (Object.hasOwn(consoleCli.flags,kind)) return {kind:"console",data:await consoleCli.execute(kind,values)};
  if(studio){
    return {kind:"studio", subkind:kind, data:await require("./studio.cjs").executeStudio(kind, values)};
  }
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
    case "console": return console.log(JSON.stringify(data,null,2));
    case "studio":
      if (data.image_storage?.mode === "local") {
        console.warn("图片仅本机可用，服务器尚未启用持久存储。重启后可能需要重新上传，请保留本机原件。");
      }
      if (data.product && data.pipeline) {
        const p=data.product;
        console.log(`${p.product_name} · ${p.platform} / ${p.platform_id} (v${p.version})`);
        console.table(Object.entries(data.pipeline.stages).map(([step,s])=>({步骤:step,状态:s.status,版本:s.product_version,说明:s.summary})));
        console.log("待修单", data.open_revisions.length, "Agent", data.agent.waiting ? "在线" : "离线");
        if (data.validation.issues.length) console.table(data.validation.issues.map(i=>({级别:i.severity,字段:i.field,问题:i.message})));
        console.log("使用 --json 查看完整商品详情。");
      } else if (data.items) {
        console.table(data.items.map(r=>({平台:r.platform,编号:r.platform_id,标题:r.product_name,版本:r.version,状态:r.studio_status,待修:r.open_revisions})));
        console.log("共", data.total, "款");
        if (data.next_offset != null) console.log("下一页 --offset", data.next_offset);
      } else if (data.deleted) {
        console.log(`已从工作区删除 ${data.platform} / ${data.platform_id} (v${data.version})`);
      } else if (data.decision) {
        console.log(`审核结论：${data.decision}${data.revision?.id ? " (" + data.revision.id + ")" : ""}`);
        if (data.revision?.items?.length) console.table(data.revision.items.map(i => ({ 目标: i.label || i.target, 标签: (i.tags || []).join(","), 意见: i.note || "" })));
        if (data.next_step) console.log("下一步：", data.next_step);
      } else if (data.revisions) {
        console.table(data.revisions.map(r => ({ 单号: r.id, 商品: r.platform_id, 步骤: r.step, 状态: r.status, 项数: (r.items || []).length })));
        if (data.next_offset != null) console.log("下一页 --offset", data.next_offset);
      } else if (data.revision) {
        console.log("修订单：", data.revision.id, data.revision.platform_id, data.revision.status);
        if (data.revision.items?.length) console.table(data.revision.items);
      } else if (data.saved_to) {
        console.log(`已登录 ${data.username || ""} (${data.url})，凭据保存于 ${data.saved_to}`);
      } else {
        console.log(`已完成 ${data.step || "init"} · ${data.platform_id || ""} (v${data.version || 1})`);
        if (data.studio_url) console.log("可视化链接：", data.studio_url);
      }
      return;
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
