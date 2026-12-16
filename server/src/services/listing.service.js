const { ListingRepository } = require("../repositories/listing.repository");
const { requireAuthContext } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { digest, skuIssues } = require("./listing-preview");
const { ListingModules } = require("./listing-modules");
const { assemble } = require("./listing-assembly");
const {tradeErrors}=require("../../../shared/ali1688-trade.mjs");
const { draftUrl } = require("./ali1688-draft.service");

const stale = () => appError("请按当前店铺、模板和商品版本重新核验草稿并逐款审批。", 409, "LISTING_APPROVAL_REQUIRED");
const sameProduct = (a,b) => a.product_platform === b.product_platform && a.product_platform_id === b.product_platform_id;
const verifiedDraft = t => t?.mode === "draft" && t.status === "draft" && t.stage === "draft_verified" &&
  t.draft_check?.reopened && t.draft_check.verified && t.draft_check.checked_at && draftUrl(t.draft_id) &&
  t.draft_check.differences?.length === 0 && t.draft_check.missing?.length === 0;
const confirmed = t => t.mode === "live" && t.status === "live" && t.stage === "seller_verified" && /^[1-9]\d{0,23}$/.test(t.offer_id);
function csv(rows) {
  const keys = ["shop_id","batch_id","task_id","cargo_number","version","sku_count","approval","status","stage",
    "draft_id","offer_id","checked_at","error_message","updated_at","first_verified_at","platform_status","conflicting_offer_id"];
  const quote = value => {
    const s = String(value ?? "");
    return '"' + (/^\s*[=+@-]/.test(s) ? "'" : "") + s.replaceAll('"','""') + '"';
  };
  return [keys.join(","), ...rows.map(row => keys.map(k => quote(row[k])).join(","))].join("\r\n");
}

class ListingService {
  constructor(seller) {
    this.seller = seller;
    this.repo = seller.repository;
    this.events = new ListingRepository(this.repo?.db);
    this.modules = new ListingModules(seller,this.events);
  }

  templates({shop_id, cat_id}, tenant) {
    const shop = this.seller.sellerShop(shop_id, tenant);
    const versions = this.events.history(tenant, shop_id, "template", cat_id);
    const {send_address, freight_template, album_name, album_id} = shop.publish_config;
    return {shop_id, cat_id, versions, settings:{send_address, freight_template, album_name, album_id}, online:false,
      modules:this.modules.get({shop_id,cat_id},tenant)};
  }

  select(input, tenant) {
    const {shop_id, cat_id, request_key, snapshot} = input;
    const shop = this.seller.sellerShop(shop_id, tenant);
    if (snapshot && (snapshot.shop !== shop.name || snapshot.cat_id !== cat_id))
      throw appError("快照店名或类目不匹配", 409, "TEMPLATE_TARGET_MISMATCH");
    return this.events.append(tenant, shop_id, "template", request_key, digest(input), () => {
      const latest = this.templates(input, tenant).versions[0];
      if ((latest?.event_id ?? null) !== input.expected_version)
        throw appError("模板已更新，请重新查看差异", 409, "TEMPLATE_CHANGED");
      return [{target:cat_id, cat_id, snapshot, source:"local_snapshot"}];
    });
  }

  preview(product, shop, cat, choice) {
    const selected = this.events.history(shop.tenant_id, shop.id, "template", cat)[0];
    const modules=this.modules.load(shop,cat,choice?.content_id);
    const parent=product.attributes_json.find(a=>(a.name??a.Name)==="流行元素分类");
    const value=parent?.value || parent?.Value || selected?.snapshot?.fields?.["attr.流行元素分类"] || modules.category?.attributes?.["流行元素分类"];
    if (value && modules.rules?.attributes.some(a=>a.id==="p-275934765")) {
      modules.parent=value;
      modules.linked=this.events.module(shop.tenant_id,null,"rules",digest([cat,modules.rules.signature,value]));
    }
    const result=assemble(product,shop,cat,selected,modules,choice);
    const t=product.sale_terms;
    if (t) {
      for (const message of Object.values(tradeErrors(t,product.unit)))
        result.blockers.push({code:"TRADE_INVALID",message});
      if (t.mode==="quantity" && (product.min_order!==Number(t.prices[0].from) ||
          product.sku.some(row=>Number(row.sku_price)!==Number(t.prices[0].price))))
        result.blockers.push({code:"TIER_CONFLICT",message:"区间报价与本店的起订量或单价不一致，请核对。"});
    }
    return result;
  }

  // Reconstruct the exact offer from current records, never from a caller's approval fields.
  current(task, shop) {
    const {product_platform,product_platform_id,cat_id,cargo_number,payload:p} = task;
    const product = this.seller._publishProduct(product_platform, product_platform_id,
      {cat_id,cargo_number,version:p.product_version,min_order:p.min_order});
    const now = this.preview(product, shop, cat_id, p.listing_choice);
    if (!p.product_version || !p.shop_binding || p.final_digest !== now.payload.final_digest || now.blockers.length) throw stale();
    return now.payload;
  }

  review(input, tenant) {
    const shop = this.seller.sellerShop(input.shop_id, tenant);
    return this.events.append(tenant,shop.id,"decision",input.request_key,digest(input), () => {
      const tasks = this.repo.listingTasks(shop.id,tenant);
      if (new Set(input.rows.map(r => r.task_id)).size !== input.rows.length) throw stale();
      return input.rows.map(row => {
        const task = tasks.find(t => t.id === row.task_id);
        if (!verifiedDraft(task) || task.payload.matrix || task.payload.final_digest !== row.final_digest ||
            tasks.find(t => sameProduct(t,task) && t.mode === "draft") !== task ||
            tasks.some(t => sameProduct(t,task) && t.mode === "live" && !["failed","paused_human"].includes(t.status))) throw stale();
        if (row.decision === "approved") {
          const p = this.current(task,shop);
          this.seller._checkMinimumOrder(p,"live");
          if (!task.cargo_number || !p.unit || !p.min_order || !p.gallery_image_urls.length ||
              !p.sku.length || skuIssues(p.sku).length)
            throw appError("请补齐货号、主图、单位、起订量、规格和待核实资料",409,"LISTING_INCOMPLETE");
        }
        return {target:task.id,...row, draft_id:task.draft_id, batch_id:task.batch_id, version:task.payload.product_version};
      });
    },this.repo.production.actor(requireAuthContext()));
  }

  approved(item, shop, payload, retryId, tasks = this.repo.listingTasks(shop.id,shop.tenant_id)) {
    const draft = tasks.find(t => t.mode === "draft" && sameProduct(t,item));
    if (!verifiedDraft(draft) || draft.payload.matrix || !payload.shop_binding || draft.payload.final_digest !== payload.final_digest ||
        tasks.some(t => t.mode === "live" && t.id !== retryId &&
          (sameProduct(t,item) || t.payload.source_draft_id === draft.draft_id) &&
          !["failed","paused_human"].includes(t.status))) throw stale();
    const decision = this.events.history(shop.tenant_id,shop.id,"decision",draft.id)[0];
    if (decision?.decision !== "approved" || decision.final_digest !== payload.final_digest ||
        decision.draft_id !== draft.draft_id || (payload.approval_id && payload.approval_id !== decision.event_id)) throw stale();
    const reviewer = this.events.reviewer(shop.tenant_id,shop.id,decision.event_id);
    if (!reviewer) throw stale();
    this.seller.production.auth.background1688Context(shop.tenant_id,reviewer,
      ["products:read","ali1688:read","ali1688:approve"],"listing_review");
    return {source_draft_task_id:draft.id, source_draft_id:draft.draft_id, approval_id:decision.event_id};
  }

  // A manually supplied number is only a candidate. Only a subsequent
  // authenticated seller read may advance it to seller_verified.
  recordReceipt(input,tenant) {
    const {shop_id,task_id,offer_id,final_digest,request_key} = input;
    const shop = this.seller.sellerShop(shop_id,tenant);
    return this.events.append(tenant,shop_id,"receipt",request_key,digest(input), () => {
      const tasks = this.repo.listingTasks(shop_id,tenant);
      const task = tasks.find(t=>t.id===task_id);
      if (task?.mode !== "live" || task.payload.matrix || !["unconfirmed","failed"].includes(task.status) ||
          task.payload.final_digest !== final_digest || !task.payload.source_draft_task_id ||
          tasks.some(t=>t.id!==task_id && (t.offer_id===offer_id || sameProduct(t,task) &&
            t.mode==="live" && !["paused_human","failed"].includes(t.status)))) throw stale();
      this.seller.drafts.assertBinding(task,shop);
      const known = this.repo.sellerOffer(shop_id,offer_id,tenant);
      if (known && known.updated_at < task.created_at)
        throw appError("该编号在提交前已存在，请核对原商品号。",409,"OFFER_PREDATES_TASK");
      if (known && ((known.cargo_number && known.cargo_number !== task.cargo_number) ||
          (known.title && known.title.trim() !== task.product_name.trim())))
        throw appError("该商品号的卖家货号或标题与原任务不符。",409,"OFFER_IDENTITY_MISMATCH");
      if (task.status==="failed") {
        this.current(task,shop);
        this.approved(task,shop,task.payload,task_id);
      }
      this.repo.updatePublishTask(task_id,{status:"unconfirmed",stage:"manual_pending",
        offer_id,error_code:"",error_message:""},tenant);
      return [{target:task_id,task_id,offer_id,final_digest,source:"manual"}];
    });
  }

  center(input, tenant) {
    const shop = this.seller.sellerShop(input.shop_id,tenant);
    const tasks = this.repo.listingTasks(shop.id,tenant);
    const grouped = new Map();
    for (const task of tasks) {
      const key = JSON.stringify([task.product_platform,task.product_platform_id]);
      if (!grouped.has(key)) grouped.set(key,[]);
      grouped.get(key).push(task);
    }
    const rows = [], batches = new Map();
    for (const history of grouped.values()) {
      if (input.batch_id && !history.some(t => t.batch_id === input.batch_id)) continue;
      if (input.query && !history.some(t => [t.id,t.batch_id,t.product_platform_id,t.cargo_number,t.offer_id,t.draft_id,t.product_name]
          .some(value => value.includes(input.query)))) continue;
      const task = history.find(t=>confirmed(t)) || history[0], p = task.payload;
      const draft = task.mode === "draft" ? task : history.find(t => t.id === (p.source_draft_task_id || p.matrix?.approval?.task_id));
      const decisions = draft ? this.events.history(tenant,shop.id,"decision",draft.id) : [];
      let approval = decisions[0]?.decision || "pending";
      if (p.matrix) approval = p.matrix.approval ? "approved" : "matrix";
      else if (task.mode === "draft" && verifiedDraft(task)) {
        try {
          this.current(task,shop);
          if (approval === "approved") this.approved(task,shop,p,null,tasks);
        } catch (error) {
          if (!error.statusCode || error.statusCode >= 500) throw error;
          approval = "expired";
        }
      }
      const receipts = this.events.history(tenant,shop.id,"receipt",task.id);
      const verified = confirmed(task);
      const status = task.status;
      const sellerRecord = task.offer_id && this.repo.sellerOffer(shop.id,task.offer_id,tenant);
      const group = verified ? "delivered" : ["failed","paused_human"].includes(status) ||
        ["draft_mismatch","seller_offline"].includes(task.stage) || ["expired","returned"].includes(approval) ? "attention" :
        !p.matrix && verifiedDraft(task) ? approval === "approved" ? "approved" : "approval" : "check";
      if (input.status && ![group,status,task.stage,task.error_code,approval==="returned"?"returned":null].includes(input.status)) continue;
      if (input.from && task.updated_at < input.from || input.to && task.updated_at > input.to) continue;
      const row = {shop_id:shop.id, batch_id:task.batch_id, task_id:task.id, platform:task.product_platform,
        platform_id:task.product_platform_id, version:p.product_version, cargo_number:task.cargo_number, title:task.product_name,
        cat_id:task.cat_id, mode:task.mode, sku_count:p.sku?.length || 0, sku:p.sku, min_order:p.min_order, unit:p.unit,
        gallery:p.gallery_image_urls, details:p.detail_image_urls, template_id:p.template_id, template_version:p.template_version,
        template_diff:p.template_diff, freight_template:p.shop_config?.freight_template, asset_digest:p.asset_digest,
        listing_choice:p.listing_choice,listing_modules:p.listing_modules,sale_terms:p.sale_terms,
        retries:p.retries, request_key:p.request_key, final_digest:p.final_digest, unverified:p.unverified, approval, decisions, receipts, group,
        platform_status:sellerRecord?.source==="live" && sellerRecord.updated_at >= task.created_at ? sellerRecord.status : null,
        status, stage:task.stage, error_code:task.error_code, error_message:task.error_message, updated_at:task.updated_at,
        source_draft_task_id:draft?.id, draft_id:draft?.draft_id, draft_url:draftUrl(draft?.draft_id),
        draft_check:draft?.draft_check, offer_id:task.offer_id, verified, multi_shop:!!p.matrix,
        first_verified_at:p.first_verified_at || (verified ? task.updated_at : null),
        conflicting_offer_id:p.conflicting_offer_id || null,
        checked_at:verified || task.stage==="seller_offline" ? task.updated_at : task.mode==="draft" ? draft?.draft_check?.checked_at : null,
        url:verified ? "https://detail.1688.com/offer/" + task.offer_id + ".html" : null,
        history:history.map(t => ({task_id:t.id,batch_id:t.batch_id, mode:t.mode, stage:t.stage, actor:t.payload.operator,
          draft_id:t.draft_id, offer_id:t.offer_id, created_at:t.created_at, updated_at:t.updated_at}))};
      rows.push(row);
      const id = input.batch_id || draft?.batch_id || task.batch_id;
      const b = batches.get(id) || {batch_id:id,total:0,sku_count:0,verified:0,exceptions:0,updated_at:""};
      b.total++;
      b.sku_count += row.sku_count;
      if (verified) b.verified++;
      if (group === "attention" || status === "unconfirmed") b.exceptions++;
      if (task.updated_at > b.updated_at) b.updated_at = task.updated_at;
      batches.set(id,b);
    }
    const counts = {total:rows.length,verified:rows.filter(r => r.verified).length};
    for (const key of ["approval","approved","check","attention","unconfirmed","paused_human","draft_mismatch","failed"])
      counts[key] = rows.filter(r => [r.group,r.status,r.stage].includes(key)).length;
    return {shop_id:shop.id,counts,batches:[...batches.values()],items:this.seller.images?.resignValue?.(rows,tenant) || rows,...(input.csv ? {csv:csv(rows)} : {})};
  }
}
module.exports = { ListingService };
