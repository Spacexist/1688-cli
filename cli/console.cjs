"use strict";
const fs = require("node:fs/promises");
const { invalid, objectValue, parseJson, numberOption } = require("./studio-input.cjs");

// Names here are fixed HTTP contracts. The server remains responsible for scopes,
// versions, tenant identity, approvals and the shop queue. Never replay a POST.
const listing = {
  attributes:"listing_attributes",modules:"listing_modules",
  "save-module":"save_listing_module","sync-modules":"sync_listing_modules",
  preview:"listing_preview", templates:"listing_templates", select:"select_listing_template",
  review:"review_listing", receipt:"record_listing_receipt", center:"delivery_center"
};
const matrix = {preview:"publish/preview", approve:"publish/approve", summary:"matrix/summary", orders:"matrix/orders"};
const ops = ["shops","board","import","sync","schedule","watch","select","todo","preview","submit","update","export","admin","policy","account"];
const after = ["draft","delivery","reconcile","retry"];
const groups = {
  listing:[...Object.keys(listing), ...after, "publish", "release"],
  ops,
  matrix:[...Object.keys(matrix), ...after],
  shop:["list","status","create","config","cdp","configure","login","cookies","clear-cookies","tasks","sync","remove"]
};
const common = ["url","token"];
const flags = {
  ...Object.fromEntries(Object.keys(groups).map(group => [group,[...common,"action","file","apply"]])),
  "tool list":common, "tool show":[...common,"name"], "tool call":[...common,"name","file","apply","max-credits"]
};
flags.shop.push("id","name","clipboard","stdin","create");
for(const kind of ["listing","matrix","tool call"])flags[kind].push("wait","timeout");
const help = [
  "  shop --action cookies (--id 编号 | --name 店名 [--create]) (--clipboard | --stdin) --apply",
  "店铺控制台    <组> --action <动作> [--file 请求.json] [--apply] [--json]",
  ...Object.entries(groups).map(([k,v]) => "  " + k.padEnd(10) + v.join(" | ")),
  "  先预检再建草稿。单店 publish 与多店 approve 均为正式提交，须逐款授权、--apply 和请求内 confirm=true。",
  "  tool list | tool show --name <工具> | tool call --name <工具> [--file 请求.json]",
  "  工具按当前服务端授权发现。非只读 tool call 须 --apply，计费另加 --max-credits。",
  "  草稿、单店发布与交付查询可用 --wait，默认 300 秒，--timeout 最多 900 秒。查看 listing --help。",
  "  release 仅限已授权的单店单款版本。核验草稿后审批并正式发布，须 --apply、approve_verified_draft=true 和 confirm=true。"
].join("\n");

const positive = n => Number.isSafeInteger(n) && n > 0;
const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const base = "/api/v1/1688/";
function needApply(values) {
  if (values.apply !== true) invalid("请先核对目标和影响范围，获得授权后显式传 --apply。");
}
function needKey(input) {
  if (typeof input.request_key !== "string" || !input.request_key.trim()) invalid("须提供稳定的 request_key，结果未知先查原任务。");
}
function confirmed(input) {
  if (input.confirm !== true) invalid("请先取得明确授权，在请求内设置 confirm=true。");
}
function exact(body, allowed) {
  const extra = Object.keys(body).find(k => !allowed.includes(k));
  if (extra) invalid("不支持的字段 " + extra);
}
async function readBody(file) {
  if (file === undefined) return {};
  if (!file) invalid("请指定 --file 请求.json。");
  const raw = await fs.readFile(file, "utf8");
  return objectValue(parseJson(raw,"请求"),"请求");
}

async function catalog(client) {
  const data = await client.request("GET","/api/v1/cli/commands");
  if (!Array.isArray(data?.capabilities)) invalid("服务未返回可用的工具清单。");
  return data.capabilities;
}
function invoke(client,name,args) {
  return client.request("POST","/api/v1/cli/commands/"+encodeURIComponent(name),args);
}

async function tools(client, kind, values, input) {
  if (kind !== "tool list" && !values.name) invalid("请指定 --name 工具名。");
  if (kind !== "tool list" && values.name?.startsWith("local_")) {
    const call=client.localCommands();
    const found=(await call("list")).find(t=>t.name===values.name);
    if (!found) invalid("本机命令未配置或当前账号无权限。");
    if (kind==="tool show") return found;
    if (values.name!=="local_list_publish_templates") needApply(values);
    const result=await call(values.name,input);
    if (result.isError) invalid(result.structuredContent?.message || result.structuredContent?.code || "本机命令失败。");
    return result.structuredContent;
  }
  const caps = await catalog(client);
  if (kind === "tool list") {
    const list=caps.map(({command_name:name,title,scope,risk})=>({name,title,scope,risk}));
    if (process.env.STARSPACE_ASSET_DIR || process.env.STARSPACE_TEMPLATE_FILE) {
      for (const item of await client.localCommands()("list")) if (item.name.startsWith("local_"))
        list.push({name:item.name,title:item.annotations.title,risk:item.name==="local_list_publish_templates"?"read":"write"});
    }
    return list;
  }
  const spec = caps.find(c => c.command_name === values.name || c.name === values.name);
  if (!spec) invalid("当前身份或服务版本未提供此工具，请用 tool list 核对。");
  if (kind === "tool show") return spec;
  if (spec.risk !== "read") needApply(values);
  if (spec.risk === "paid") {
    const cap = numberOption(values["max-credits"],"--max-credits",0);
    if (spec.name === "production.images.generate" || spec.command_name === "production_images_generate") {
      needKey(input);
      if (input.max_credits !== cap) invalid("请求中的 max_credits 须与本次授权上限一致。");
    } else if (spec.name === "canvas.generate_copywriting") {
      if (typeof input.client_operation_id !== "string" || !input.client_operation_id.trim()) invalid("请提供 client_operation_id。");
      const estimate = caps.find(c => c.name === "account.estimate_credits" && c.risk === "read");
      if (!estimate) invalid("当前账号无估价能力，本次未提交。");
      const quote = await invoke(client,estimate.command_name,{action:"kimi_listing",count:1});
      if (quote?.billing_mode !== "fixed" || !Number.isFinite(quote.estimated_credits) ||
          quote.estimated_credits > cap || !quote.sufficient) invalid("请核对文案计费模式、报价和余额，本次未提交。");
    } else invalid("未知计费规则，未提交。");
  } else if (values["max-credits"] !== undefined) invalid("当前工具不使用 --max-credits。");

  if (spec.name === "ali1688.approve_shop_draft") {
    confirmed(input);
    needKey(input);
  }
  if (spec.name === "ali1688.retry_publish_task") {
    if (!["draft","publish"].includes(input.mode) || !positive(input.version)) invalid("重试须核对原模式和版本。");
    if (input.mode === "publish") {
      confirmed(input);
      if (!caps.some(c => ["ali1688.listing_preview","ali1688.approve_shop_draft"].includes(c.name)))
        invalid("当前服务未提供逐款审批，未恢复正式上架。");
    }
  }
  if (spec.name === "ali1688.publish_batch") {
    needKey(input);
    if (!Array.isArray(input.products) || !input.products.length || !input.products.every(p => positive(p?.version)) ||
        !Array.isArray(input.shop_ids) || !input.shop_ids.length || !input.shop_ids.every(positive))
      invalid("批次须提供目标店铺和商品版本。");
    if (input.mode === "publish") {
      confirmed(input);
      if (!caps.some(c => c.name === "ali1688.listing_preview") ||
          input.shop_ids.length !== 1 || !input.products.every(p => digest(p.final_digest)))
        invalid("正式提交须使用支持逐款审批的单店服务、版本和 final_digest。");
    } else if (input.multi_shop || input.shop_ids?.length > 1) {
      if (!matrixSupported(caps)) invalid("服务不支持多店审批，未提交。");
    }
  }
  return invoke(client,spec.command_name,input);
}

async function importCookies(client,values) {
  needApply(values);
  const name=values.name?.trim();
  if (values.file || !!values.clipboard===!!values.stdin || !!name===!!values.id ||
      (values.create && !name) || (values.id && (!/^[1-9]\d*$/.test(values.id) || !positive(+values.id))))
    invalid("指定 --id 店铺编号 或 --name 店名，并选择 --clipboard 或 --stdin。新建店铺需传 --name 和 --create。");
  let raw="";
  if (values.clipboard) {
    if (process.platform!=="win32") invalid("请使用 --stdin 管道输入。");
    try {
      raw=require("node:child_process").execFileSync("powershell.exe",
        ["-NoProfile","-NonInteractive","-Command","[Console]::OutputEncoding=[Text.UTF8Encoding]::new();[Console]::Write((Get-Clipboard -Raw))"],
        {encoding:"utf8",windowsHide:true,timeout:10000,maxBuffer:65536,stdio:["ignore","pipe","ignore"]});
    } catch { invalid("无法读取剪贴板，请复制 Cookie 请求头或使用 --stdin。"); }
  } else {
    if (process.stdin.isTTY) invalid("请通过管道传入 Cookie，避免在终端显示。");
    process.stdin.setEncoding("utf8");
    for await (const part of process.stdin) {
      raw+=part;
      if (Buffer.byteLength(raw)>65536) invalid("Cookie 请求头过长。");
    }
  }
  const pairs=new Map();
  for(const part of raw.trim().replace(/^cookie:\s*/i,"").split(";").map(s=>s.trim()).filter(Boolean)){
    const at=part.indexOf("=");
    const key=part.slice(0,at).trim().replaceAll("\\_","_"),value=part.slice(at+1).trim();
    if(at<1 || !/^[!#$%&'*+\-.^_~|0-9a-zA-Z]+$/.test(key) || /[\x00-\x1f\x7f]/.test(value) ||
        Buffer.byteLength(key+value)>4096 || (pairs.has(key) && pairs.get(key)!==value))
      invalid("Cookie 请求头格式错误或存在同名不同值，请重新复制。");
    pairs.set(key,value);
  }
  if(!pairs.size || pairs.size>500) invalid("Cookie 请求头为空或过长。");
  const {shops}=await client.request("GET",base+"shops");
  const matches=shops.filter(s=>name?s.name===name:s.id===+values.id);
  if(matches.length>1) invalid("店名重复，请用 --id 指定店铺。");
  let shop=matches[0];
  if(!shop && values.create) shop=(await client.request("POST",base+"shops",{name})).shop;
  if(!positive(shop?.id)) invalid("工作区未找到此店铺。请核对编号，或指定 --name 和 --create。");
  const cookies=[...pairs].map(([k,v])=>k+"="+v).join("; ");
  try {
    const result=await client.request("POST",base+"shops/"+shop.id+"/cookies",{cookies,verify:true});
    if (!result.import_result?.verified) throw {code:"LOGIN_REQUIRED"};
    return {shop_id:shop.id,name:shop.name,verified:true,imported_count:result.import_result.imported_count,
      login_status:result.shop?.login_status,logistics_status:result.import_result.logistics_status};
  } catch (err) {
    const code=/^[A-Z][A-Z0-9_]{1,59}$/.test(err.code)?err.code:"COOKIE_IMPORT_FAILED";
    throw Object.assign(new Error("店铺 "+shop.id+" 未能核验登录，请检查店铺浏览器和服务日志。"),{code});
  }
}

function shopAction(client, values, input) {
  const {action} = values;
  const {shop_id, ...body} = input;
  const send = (method,path,data) => client.request(method,base+path,data);
  if (action === "list" || action === "cdp") {
    exact(input,[]);
    return send("GET",action === "list" ? "shops" : "cdp");
  }
  if (action === "tasks") {
    exact(input,["shop_id","limit"]);
    if (shop_id !== undefined && !positive(shop_id)) invalid("请指定有效的 shop_id。");
    if (input.limit !== undefined) numberOption(input.limit,"limit",1,500);
    const query = new URLSearchParams(input).toString();
    return send("GET","publish-tasks"+(query ? "?"+query : ""));
  }
  if (action === "create") {
    needApply(values);
    if (typeof body.name !== "string" || !body.name.trim()) invalid("新店铺须提供 name。");
    exact(input,["name"]);
    return send("POST","shops",body);
  }
  if (!positive(shop_id)) invalid("请在 --file 中指定整数 shop_id。");
  const path = "shops/"+shop_id;
  if (action==="cookies" || action==="clear-cookies") {
    needApply(values);
    exact(body,action==="cookies"?["cookies","verify"]:[]);
    return action==="cookies" ? send("POST",path+"/cookies",body) : send("DELETE",path+"/cookies");
  }
  if (!["config","configure"].includes(action)) exact(body,[]);
  if (action === "status") return send("GET",path+"/status");
  needApply(values);
  if (action === "remove") return send("DELETE",path);
  if (action === "config") return send("PATCH",path+"/config",body);
  if (action === "sync") return send("POST",path+"/seller/sync",{});
  return send("POST","cdp/cdp-"+shop_id+(action === "login" ? "/login" : "/config"),body);
}

function matrixSupported(caps) {
  return caps.some(c => c.name === "ali1688.approve_shop_draft" ||
    (c.name === "ali1688.publish_batch" && c.input_schema?.properties?.multi_shop));
}

// POST exactly once. Waiting, resuming and timeouts only use delivery reads.
async function waitDelivery(client, initial, seconds, shopId) {
  const batch=initial.batch_id;
  if(!/^pub1688_[a-f0-9]{16}$/.test(batch))invalid("没有收到有效批次号，请查原任务，勿重发。");
  const started=Date.now(), deadline=started+seconds*1000;
  const path=base+"publish-batches/"+batch+"/delivery"+(shopId?"?shop_id="+shopId:"");
  let delivery=initial.items?initial:initial.delivery;
  let last="";
  const result=(timed_out,wait_error)=>{
    const summary={timed_out,wait_ms:Date.now()-started,...(wait_error?{wait_error}:{})};
    if(initial.items)return {...delivery,...summary};
    const tasks=initial.tasks?.map(t=>{
      const item=delivery?.items?.find(i=>i.task_id===t.id);
      return item?{...t,...item}:t;
    });
    return {...initial,tasks,delivery,...summary};
  };
  while(true){
    if(delivery?.items?.length){
      const line=delivery.items.map(row=>{
        const images=row.progress?.images;
        const extra=images?.total?" 图片 "+(images.uploaded+images.cached)+"/"+images.total+"，新传 "+images.uploaded+"，复用 "+images.cached:"";
        return row.task_id+" "+row.stage+extra;
      }).join(" | ");
      if(last!==line)console.error(batch+" "+line);
      last=line;
      if(!delivery.items.some(i=>["running","queued"].includes(i.status)||i.stage==="draft_received"))return result(false);
      await new Promise(r=>setTimeout(r,Math.max(0,Math.min(1250,deadline-Date.now()))));
    }
    const remaining=deadline-Date.now();
    if(remaining<=0)return result(true);
    try {
      delivery=await client.request("GET",path,undefined,{timeoutMs:remaining});
      if(delivery?.batch_id!==batch || !delivery.items?.length)throw Error("invalid delivery");
    } catch(err){
      return result(Date.now()>=deadline,{code:err.code||"DELIVERY_READ_FAILED",message:"请用原批次号继续查询，勿重新提交。"});
    }
  }
}

// Explicit, single-version authorization only. Reuse the existing server actions
// (including their scopes, signatures and queue), never infer approval from a draft.
async function release(client,values,input) {
  needApply(values);
  confirmed(input);
  needKey(input);
  exact(input,["shop_ids","products","request_key","approve_verified_draft","confirm","verify_after_submit"]);
  const {shop_ids,products}=input, key=input.request_key.trim();
  const p=products?.[0];
  if(input.approve_verified_draft!==true || key.length>110 ||
      !Array.isArray(shop_ids) || shop_ids.length!==1 || !positive(shop_ids[0]) ||
      !Array.isArray(products) || products.length!==1 || !p || !positive(p.version) ||
      !p.platform || !p.platform_id || !digest(p.final_digest) ||
      (input.verify_after_submit!==undefined && typeof input.verify_after_submit!=="boolean"))
    invalid("须逐款授权核验后审批和正式发布，限单店单款，指定版本、final_digest 和不超过 110 字符的请求号。");
  exact(p,["platform","platform_id","version","final_digest","cat_id","cargo_number","min_order","listing_options"]);
  const seconds=numberOption(values.timeout??300,"等待秒数",1,900);
  const caps=await catalog(client);
  const required=["prepare_publish","publish_batch","review_listing","listing_preview","get_publish_delivery"];
  if(input.verify_after_submit)required.push("reconcile_publish_batch");
  if(!required.every(name=>caps.some(c=>c.name==="ali1688."+name)))invalid("缺少预检、审批、发布或回查权限，未提交。");
  const prepared=await invoke(client,"ali1688_prepare_publish",{shop_ids,products});
  const row=prepared?.items?.[0],shop_id=shop_ids[0];
  if(prepared?.items?.length!==1 || !prepared.can_queue_draft || row?.shop_id!==shop_id ||
     row.platform!==p.platform || row.platform_id!==p.platform_id || row.version!==p.version ||
     row.final_digest!==p.final_digest || row.blockers?.length!==0 || row.live_only_blockers?.length!==0)
    invalid("预检发现阻断或已授权内容发生变化，未建草稿。");
  const batch=(mode,extra)=>runBatch(client,"listing",{...values,action:mode,wait:true,timeout:seconds},
    {shop_ids,products,mode,request_key:key+"-"+mode,...extra});
  const draft=await batch("draft",{});
  const item=draft.delivery?.items?.[0],check=item?.draft_check;
  if(draft.timed_out || draft.wait_error || draft.replayed || draft.delivery?.batch_id!==draft.batch_id ||
     draft.delivery?.items?.length!==1 || item?.shop_id!==shop_id || item.product_platform!==p.platform ||
     item.product_platform_id!==p.platform_id || item.product_version!==p.version ||
     item.mode!=="draft" || item.status!=="draft" || item.stage!=="draft_verified" ||
     !/^pt1688_[a-f0-9]{16}$/.test(item.task_id) || !/^[1-9]\d{0,23}$/.test(item.draft_id) ||
     !check?.verified || !check.reopened || !check.checked_at || check.missing?.length!==0 || check.differences?.length!==0)
    return {draft,stopped_at:"draft",published:false};
  const review=await invoke(client,"ali1688_review_listing",{shop_id,request_key:key+"-review",
    rows:[{task_id:item.task_id,final_digest:p.final_digest,decision:"approved"}]});
  const decision=review?.events?.[0];
  if(review?.events?.length!==1 || review.replayed || decision?.task_id!==item.task_id ||
      decision.draft_id!==item.draft_id || decision.batch_id!==draft.batch_id || decision.version!==p.version ||
      decision.decision!=="approved" || decision.final_digest!==p.final_digest)
    return {draft,stopped_at:"review",published:false};
  const live=await batch("publish",{confirm:true,verify_after_submit:input.verify_after_submit===true});
  return {draft_batch_id:draft.batch_id,draft_id:item.draft_id,approval_id:decision.event_id,...live};
}

async function runBatch(client,kind,values,input) {
  const tool=kind==="tool call";
  const delivery=values.action==="delivery";
  const seconds=numberOption(values.timeout??input.wait_seconds??(values.wait?300:0),"等待秒数",values.timeout!==undefined?1:0,900);
  if(values.timeout!==undefined && input.wait_seconds!==undefined)invalid("只选 --timeout 或 wait_seconds 其中一个。");
  const body={...input};
  delete body.wait_seconds;
  const single=kind==="listing" && ["draft","publish"].includes(values.action) && ("shop_ids" in body || "products" in body);
  if(single){
    needApply(values);
    if(!Array.isArray(body.shop_ids)||body.shop_ids.length!==1||body.multi_shop||"items" in body||
        (body.mode!==undefined&&body.mode!==values.action))invalid("请指定一家店铺、products 和相符的提交模式。");
    if(values.action==="publish")confirmed(body);
    else if(body.confirm)invalid("草稿不能带正式确认。");
    body.mode=values.action;
  }
  let initial;
  if(tool||single){
    // The short server wait enforces the read scope before a write.
    if(seconds)body.wait_seconds=1;
    initial=await tools(client,"tool call",single?{...values,name:"ali1688_publish_batch"}:values,body);
  } else initial=await batch(client,kind,values,body);
  return seconds?waitDelivery(client,initial,seconds,delivery?body.shop_id:undefined):initial;
}

async function batch(client, kind, values, input) {
  const {action} = values;
  const {batch_id,task_id,...rest} = input;
  const post = (path,body) => client.request("POST",base+path,body);
  if (action === "delivery" || action === "reconcile") {
    exact(input,["batch_id",...(kind === "matrix" ? ["shop_id"] : []),...(action === "reconcile" ? ["existing_draft_id"] : [])]);
    if (typeof batch_id !== "string" || !/^pub1688_[a-f0-9]{16}$/.test(batch_id) || (rest.shop_id !== undefined && !positive(rest.shop_id)))
      invalid("请核对批次号 batch_id 和店铺号 shop_id。");
    const path = "publish-batches/"+batch_id;
    if (action === "delivery") return client.request("GET",base+path+"/delivery"+(rest.shop_id ? "?shop_id="+rest.shop_id : ""));
    return post(path+"/reconcile",rest);
  }
  needApply(values);
  if (action === "retry") {
    exact(input,["task_id","version","confirm","expectedMode"]);
    if (typeof task_id !== "string" || !/^pt1688_[a-f0-9]{16}$/.test(task_id) || !positive(rest.version) || !["draft","live"].includes(rest.expectedMode))
      invalid("恢复须提供 task_id、version 和 expectedMode (draft/live)。");
    if (rest.expectedMode === "live") confirmed(rest);
    else if (rest.confirm) invalid("草稿重试不能带正式确认。");
  } else {
    needKey(input);
    const live = action === "publish";
    const mode = live ? "live" : "draft";
    exact(input,["items","mode","request_key","confirm",...(kind === "matrix" ? ["multi_shop"] : !live ? ["draft_concurrency"] : [])]);
    if ((input.mode !== undefined && input.mode !== mode) || (!live && input.confirm)) invalid("提交模式与动作不一致。");
    if (live) confirmed(input);
    if (!Array.isArray(input.items) || !input.items.length) invalid("请提供 items。");
    const shops = new Set();
    for (const item of input.items) {
      if (!positive(item?.version) || !item.product_platform || !item.product_platform_id ||
          !Array.isArray(item.shop_ids) || !item.shop_ids.length || !item.shop_ids.every(positive))
        invalid("请逐款指定商品平台、编号、版本和目标店铺。");
      for (const id of item.shop_ids) shops.add(id);
      if (kind === "listing" && (!digest(item.final_digest) || item.shop_terms || item.config_versions))
        invalid("请核对单店 final_digest，分店价请使用 matrix。");
      if (kind === "matrix" && !item.shop_ids.every(id => digest(item.config_versions?.[id])))
        invalid("分店草稿须携带预检返回的 config_versions。");
    }
    if (kind === "listing" && shops.size !== 1) invalid("单店操作只接受一家店铺。");
    if (kind === "matrix" && input.multi_shop === false) invalid("多店草稿不能关闭 multi_shop。");
  }
  // Older servers expose the same batch URL but silently discard new approval fields.
  const caps = await catalog(client);
  const supported = kind === "matrix" ? matrixSupported(caps) : caps.some(c => c.name === "ali1688.listing_preview");
  if (!supported) invalid("当前服务或账号未提供该版本的发品能力，未写入。");
  if (action === "retry") return post("publish-tasks/"+task_id+"/retry",rest);
  return post("publish/batch",{...input,mode:action === "publish" ? "live" : "draft",...(kind === "matrix" ? {multi_shop:true} : {})});
}

async function execute(kind, values) {
  const {action} = values;
  if (groups[kind] && !groups[kind].includes(action)) invalid("请用 --action 指定 " + groups[kind].join(" | "));
  if(kind==="shop" && ["clipboard","stdin","id","name","create"].some(k=>values[k]!==undefined)){
    if(action!=="cookies") invalid("该参数仅适用于 shop --action cookies。");
    return importCookies(require("./studio.cjs").studioClient(values),values);
  }
  const body = await readBody(values.file);
  const client = require("./studio.cjs").studioClient(values);
  if(kind==="listing" && action==="release")return release(client,values,body);
  const publishTool=kind==="tool call" && ["ali1688_publish_batch","ali1688.publish_batch"].includes(values.name);
  const supportsWait=publishTool || (kind==="listing" && action==="publish") ||
    (["listing","matrix"].includes(kind) && ["draft","delivery"].includes(action));
  if(supportsWait)return runBatch(client,kind,values,body);
  if(values.timeout!==undefined || values.wait)invalid("--wait 和 --timeout 仅支持草稿、单店发布、交付查询和 ali1688_publish_batch。");
  if (kind.startsWith("tool ")) return tools(client,kind,values,body);
  if (kind === "shop") return shopAction(client,values,body);
  if (kind === "ops") {
    if (action !== "shops" && !values.file) invalid("请提供 --file 请求.json。");
    if (["submit","update"].includes(action)) {
      // Compatibility with the original operations CLI. Only a local manual task is recorded.
      confirmed(body);
      needKey(body);
    } else if (!["shops","board","admin","preview","export"].includes(action)) needApply(values);
    return client.request("POST",base+"operations/"+action,body);
  }
  if (after.includes(action) || action === "publish") return batch(client,kind,values,body);
  if (kind === "listing") {
    if (["save-module","sync-modules"].includes(action)) needApply(values);
    if (["select","review","receipt"].includes(action)) {
      needApply(values);
      needKey(body);
    }
    return client.request("POST",base+listing[action],body);
  }
  if (action === "preview") {
    if ((body.mode && body.mode !== "draft") || body.confirm || body.multi_shop === false) invalid("多店预检只支持草稿。");
    body.multi_shop = true;
  }
  if (action === "approve") {
    needApply(values);
    confirmed(body);
    needKey(body);
  }
  if (action === "orders") needApply(values);
  return client.request("POST",base+matrix[action],body);
}
module.exports = { flags, help, execute };
