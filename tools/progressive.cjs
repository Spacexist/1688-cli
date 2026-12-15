"use strict";
const {randomUUID} = require("node:crypto");
const string = {type:"string"};
const action = {action:string,args:{type:"object"},full:{type:"boolean"}};
function tool(name,description,properties,required=[],read=true) {
  return {name,description,inputSchema:{type:"object",properties,required,additionalProperties:false},
    annotations:{readOnlyHint:read,destructiveHint:!read,openWorldHint:!read}};
}
const tools = [
  tool("overview","并行查店铺、商品数、近期生产进度和发品任务。无需先查工具。",{}),
  tool("lookup","按关键词找操作，精确操作名只返回该项参数。传 cursor 展开上次结果，勿重做写入。",{query:string,cursor:string}),
  tool("read","get_run(args.id) 查生产进度和缺项。可查 cdp、shops、products(args.q)、tasks、competitors、sales。默认摘要，full 可取详情。",action,["action"]),
  tool("write","run 创建生产任务，preflight 仅预检，draft 需授权。login(args.id) 按要求打开登录窗口，configure(args.id,ip,port) 配置。prepare(args.shop_ids) 导入预检，save 保存商品。上架、删除须明确授权。",action,["action"],false)
];
const alias = new Map(Object.entries({
  cdp:"ali1688_list_cdp",login:"ali1688_login_cdp",configure:"ali1688_configure_cdp",
  shops:"ali1688_list_shops",products:"products_list_summary",tasks:"ali1688_list_publish_tasks",
  run:"ali1688_create_production_run",get_run:"ali1688_get_production_run",
  competitors:"ali1688_list_competitors",sales:"ali1688_seller_overview",prepare:"local_prepare_product",save:"canvas_save_product_draft"
}));
const labels = {
  account_get_profile:"账户", account_get_billing_summary:"账单",account_estimate_credits:"额度",
  products_list_summary:"商品库 搜索 货号",products_get_detail:"商品详情",products_delete_one:"删除商品",
  products_export_json:"导出商品",canvas_save_product_draft:"保存商品草稿 库存 修改价格",
  canvas_list_templates:"主图 SKU 套版模板",
  production_images_list:"商品图片 制图任务 生图估价",production_images_get:"图片任务进度 候选图 扣费",
  production_images_compose:"主图 SKU 图片套版",production_images_generate:"图片生成 生图 单张重做",
  production_images_adopt:"选图 采用候选图片",production_images_resume_download:"图片重新下载",
  ali1688_list_shops:"店铺",ali1688_get_shop_status:"店铺登录状态",ali1688_list_companies:"采集公司",
  ali1688_get_company_products:"公司商品",ali1688_scrape_company:"采集店铺商品",
  ali1688_list_scrape_jobs:"采集任务",ali1688_list_publish_tasks:"发品任务 上架",
  ali1688_publish_batch:"上架 发布 店铺草稿",ali1688_prepare_publish:"上架预检",
  ali1688_create_production_run:"生产任务 预检 保存草稿",ali1688_get_production_run:"生产任务 进度 缺项 回执",
  local_prepare_product:"导入商品 预检",local_attach_image:"上传图片",local_list_publish_templates:"店铺模板"
};
const reads = new Set(["shops","products","tasks","competitors","sales","get_run"].map(k=>alias.get(k)).concat([
  "ali1688_list_cdp","products_get_detail","products_export_json","account_get_profile","account_get_billing_summary","account_estimate_credits",
  "ali1688_get_shop_status","ali1688_list_companies","ali1688_get_company_products","ali1688_list_scrape_jobs",
  "ali1688_get_scrape_job","ali1688_prepare_publish","ali1688_get_publish_delivery","ali1688_list_seller_offers",
  "ali1688_get_seller_offer","ali1688_traffic_overview","local_list_publish_templates",
  "canvas_list_templates","production_images_list","production_images_get"
]));
const fields = ("id name shop_id shop_name login_status platform platform_id product_id product_name cargo_number min_order unit version " +
  "sku_id sku_price sku_stock status stage task_id batch_id offer_id draft_id draft_url url verified saved error_code error_message blockers unverified total " +
  "draft_check source received_at checked_at reopened missing differences field expected actual existing_draft_id " +
  "run goal replayed stock code message live_only_blockers can_queue_draft can_queue_live cdp_id image_storage mode label").split(" ");
function brief(value) {
  if (!value || typeof value!=="object") return typeof value==="string"?value.slice(0,120):value;
  if (Array.isArray(value)) return value.slice(0,5).map(brief);
  return Object.fromEntries(fields.filter(k=>Object.hasOwn(value,k)).map(k=>[k,brief(value[k])]));
}
fields.push("job_id","candidate_id","action","target","kind","index","adopted_version","can_resume_download","credits_cost",
  "estimate","count","unit_credits","total_credits","billing_refunded","storage",
  "channel","configured","supports_reference");
function summary(data) {
  const out=brief(data);
  for(const key of ["routes","records","shops","tasks","competitors","products","product","results","items","pagination","targets","preflight","jobs","candidates"]) {
    if(data?.[key]) out[key]=brief(data[key]);
  }
  if (JSON.stringify(out).length >= 2000) return brief(data);
  return out;
}
function recentRuns(runs) {
  return runs?.slice(0,5).map(r => ({
    id:r.id, shop_id:r.shop_id, cargo_number:r.cargo_number, goal:r.goal, status:r.status, stage:r.stage,
    draft_id:r.draft_id, draft_verified:r.stage==="draft_verified", unverified:r.unverified, error_code:r.error_code,
    blockers:r.blockers?.map(({ code }) => ({ code })), live_only_blockers:r.live_only_blockers?.map(({ code }) => ({ code }))
  }));
}
function progressive(call) {
  let catalog;
  const recent=new Map();
  return async msg=>{
    const reply = result=>({jsonrpc:"2.0",id:msg.id,result});
    const result = (data,isError=false,images=[])=>reply({content:[{type:"text",text:JSON.stringify(data)},...images],isError});
    if(msg.method==="tools/list") return reply({tools});
    if(msg.method!=="tools/call") return call(msg);
    const {name,arguments:a={}}=msg.params||{};
    const invoke=async (name,args={})=>call({...msg,params:{name,arguments:args}});
    if(name==="overview"){
      const rows=await Promise.all([invoke(alias.get("shops")),invoke(alias.get("products"),{limit:1}),
        invoke(alias.get("tasks"),{limit:5}),invoke(alias.get("sales")).catch(()=>null)]);
      const [s,p,t,sales]=rows.map(r=>r?.result?.structuredContent||{});
      return result({shops:brief(s.shops)??{error:s.code||"UNAVAILABLE"},shop_count:s.shops?.length,
        production_runs:recentRuns(sales.production_runs),
        products:p.pagination?.total??p.summary?.total??{error:p.code||"UNAVAILABLE"},tasks:brief(t.tasks)??{error:t.code||"UNAVAILABLE"}});
    }
    if(name==="lookup"){
      if(a.cursor){
        const record=recent.get(a.cursor);
        if(!record||Date.now()>record.until) return result({error:"结果已过期，请按任务号或商品号读取，勿重复提交。"},true);
        return result(record.data,record.error);
      }
      const q=String(a.query||"").trim().toLowerCase();
      if(!q) return result({topics:["商品","生产任务","店铺","竞对","采集","图片","模板","上架","交付","账户"]});
      if(!catalog||catalog.until<Date.now()){
        const list=await call({jsonrpc:"2.0",id:msg.id,method:"tools/list"});
        if(!list.result?.tools) return list;
        catalog={items:list.result.tools,until:Date.now()+60000};
      }
      const exact=catalog.items.find(t=>t.name===(alias.get(q)||q));
      const route=t=>reads.has(t.name)?"read":"write";
      if(exact) return result({tool:route(exact),action:exact.name,description:exact.description,args:exact.inputSchema});
      const matches=catalog.items.flatMap(t=>{
        const title=labels[t.name]||t.annotations?.title||t.title||t.name;
        const text=[t.name,title,t.description].join(" ").toLowerCase();
        return text.includes(q)?[{tool:route(t),action:t.name,title,required:t.inputSchema.required||[]}]:[];
      });
      return result({matches:matches.slice(0,8),total:matches.length});
    }
    if(!["read","write"].includes(name)||typeof a.action!=="string") return result({error:"请选择 read 或 write，并指定 action"},true);
    const op=alias.get(a.action)||a.action;
    // Earlier clients sent template reads through write. Keep that route while exposing read.
    if(op!=="canvas_list_templates"&&reads.has(op)!==(name==="read")) return result({error:"操作类型不匹配，请用 lookup 查询该操作。"},true);
    const r=await invoke(op,a.args||{});
    const data=r.result?.structuredContent;
    if(!data) return r;
    const images=r.result.content.filter(c=>c.type==="image");
    const error=!!r.result.isError;
    const text=JSON.stringify(data);
    if(a.full||text.length<=1100) return result(data,error,images);
    const cursor=randomUUID();
    for(const [key,value] of recent) if(value.until<Date.now()) recent.delete(key);
    if(recent.size>=6) recent.delete(recent.keys().next().value);
    recent.set(cursor,{data,error,until:Date.now()+300000});
    const preview=summary(data);
    if(data.production_runs) preview.production_runs=recentRuns(data.production_runs);
    return result({action:op,code:data.code,message:data.message?.slice?.(0,240),preview,
      cursor,hint:"5分钟内用 lookup(cursor) 展开，勿重复提交。"},error,images);
  };
}
module.exports={progressive,tools};
