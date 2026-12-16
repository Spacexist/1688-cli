"use strict";
const fs = require("node:fs/promises");
const { invalid, objectValue, parseJson, numberOption } = require("./studio-input.cjs");

// Names here are fixed HTTP contracts. The server remains responsible for scopes,
// versions, tenant identity, approvals and the shop queue. Never replay a POST.
const listing = {
  attributes:"listing_attributes",recommend:"recommend_listing",modules:"listing_modules",
  "save-module":"save_listing_module","sync-modules":"sync_listing_modules",
  preview:"listing_preview", templates:"listing_templates", select:"select_listing_template",
  review:"review_listing", receipt:"record_listing_receipt", center:"delivery_center"
};
const matrix = {preview:"publish/preview", approve:"publish/approve", summary:"matrix/summary", orders:"matrix/orders"};
const ops = ["shops","board","import","sync","schedule","watch","select","todo","preview","submit","update","export","admin","policy","account"];
const after = ["draft","delivery","reconcile","retry"];
const groups = {
  listing:[...Object.keys(listing), ...after, "publish"],
  ops,
  matrix:[...Object.keys(matrix), ...after],
  shop:["list","status","create","config","cdp","configure","login","tasks","sync","remove"]
};
const common = ["url","token"];
const flags = {
  ...Object.fromEntries(Object.keys(groups).map(group => [group,[...common,"action","file","apply"]])),
  "tool list":common, "tool show":[...common,"name"], "tool call":[...common,"name","file","apply","max-credits","out"]
};
const help = [
  "店铺控制台    <组> --action <动作> [--file 请求.json] [--apply] [--json]",
  ...Object.entries(groups).map(([k,v]) => "  " + k.padEnd(10) + v.join(" | ")),
  "  先预检再建草稿。单店 publish 与多店 approve 均为正式提交，须逐款授权、--apply 和请求内 confirm=true。",
  "  tool list | tool show --name <工具> | tool call --name <工具> [--file 请求.json]",
  "  工具按当前服务端授权发现。非只读 tool call 须 --apply，计费另加 --max-credits。"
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
  const data = await client.request("GET","/api/v1/mcp/manifest");
  if (!Array.isArray(data?.capabilities)) invalid("服务未返回可用的工具清单。");
  return data.capabilities;
}
async function invoke(client, name, args, qrFile) {
  const rpc = {jsonrpc:"2.0", id:1, method:"tools/call", params:{name, arguments:args}};
  const response = await client.request("POST","/mcp",rpc,{rpc:true});
  const result = response.result;
  if (response.error || result?.isError) {
    const error = response.error || result.structuredContent || {};
    throw Object.assign(new Error(error.message || "工具调用失败。"), {
      code:error.code || "TOOL_ERROR", details:error.details ?? error.data
    });
  }
  if (response.id !== rpc.id || !result || result.isError !== false) invalid("工具回执不完整，请回查原任务。");
  if (qrFile && result.structuredContent?.is_logged_in === false) {
    const png = result.content?.find(c => c.type === "image" && c.mimeType === "image/png");
    if (!png || typeof png.data !== "string" || !png.data.startsWith("iVBORw0KGgo")) invalid("没有获得可用的登录二维码。");
    await fs.writeFile(qrFile, Buffer.from(png.data,"base64"), {flag:"wx",mode:0o600});
    return {...result.structuredContent, qr_file:qrFile};
  }
  return result.structuredContent;
}

async function tools(client, kind, values, input) {
  if (kind !== "tool list" && !values.name) invalid("请指定 --name 工具名。");
  const caps = await catalog(client);
  if (kind === "tool list") return caps.map(({mcp_name:name,title,scope,risk}) => ({name,title,scope,risk}));
  const spec = caps.find(c => c.mcp_name === values.name || c.name === values.name);
  if (!spec) invalid("当前身份或服务版本未提供此工具，请用 tool list 核对。");
  if (kind === "tool show") return spec;
  if (spec.risk !== "read") needApply(values);
  if (spec.name === "ali1688.get_login_qr") {
    if (!/\.png$/i.test(values.out || "")) invalid("登录二维码须用 --out 指定私有目录中的新 PNG，扫码后请删除。");
    if (await fs.stat(values.out).catch(err => { if (err.code !== "ENOENT") throw err; })) invalid("输出文件已存在。");
  } else if (values.out !== undefined) invalid("只有临时登录二维码可指定 --out。");
  if (spec.risk === "paid") {
    const cap = numberOption(values["max-credits"],"--max-credits",0);
    if (spec.name === "production.images.generate" || spec.mcp_name === "production_images_generate") {
      needKey(input);
      if (input.max_credits !== cap) invalid("请求中的 max_credits 须与本次授权上限一致。");
    } else if (spec.name === "canvas.generate_copywriting") {
      if (typeof input.client_operation_id !== "string" || !input.client_operation_id.trim()) invalid("请提供 client_operation_id。");
      const estimate = caps.find(c => c.name === "account.estimate_credits" && c.risk === "read");
      if (!estimate) invalid("当前账号无估价能力，本次未提交。");
      const quote = await invoke(client,estimate.mcp_name,{action:"kimi_listing",count:1});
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
  return invoke(client,spec.mcp_name,input,values.out);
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
    exact(input,["items","mode","request_key","confirm",...(kind === "matrix" ? ["multi_shop"] : [])]);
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
  const body = await readBody(values.file);
  const client = require("./studio.cjs").studioClient(values);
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
    if (["save-module","sync-modules","recommend"].includes(action)) needApply(values);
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
