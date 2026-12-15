const crypto = require("node:crypto");

const path = require("node:path");
const { runInTransaction, DEFAULT_BILLING_RATES } = require("../../db/sqlite");

const { authError, parseJsonObject, getQuotaDateString } = require("./auth-support");
const { resolveDateRange, createTimeBuckets } = require("../../context/date-range");

const TOOLBOX_MODULE_LABELS = {
  hero: "主视觉海报图",
  benefits: "核心卖点图",
  lifestyle: "场景使用图",
  details: "细节特写图",
  specs: "尺寸规格图",
  comparison: "对比评测图",
  scene: "场景氛围图"
};

const ACTION_TYPE_LABELS = {
  tuba_image: "AI 生图",
  image_edit: "AI 改图",
  direct_image: "单图精修",
  toolbox_page: "套图生图",
  toolbox_retry: "套图重试",
  canvas_run: "画布生图",
  canvas_plan: "AI 推理规划",
  kimi_brief: "策划帮写",
  kimi_listing: "Listing 文案",
  kimi_compliance: "合规改写",
  kimi_text: "AI 文本",
  listing_generate: "Listing 文案",
  prompt_brief: "策划帮写",
  refund: "自动退款",
  token_settle_extra: "Token 补扣",
  token_settle_refund: "Token 退差",
  topup: "后台充值",
  admin_deduct: "后台扣减",
  grant: "开户赠分",
  redeem: "兑换入账",
  pool_migration: "积分池合并",
  ai_scoring: "AI 选品打分",
  ai_rescore: "AI 重新打分",
  llm_scoring: "通用 LLM 选品打分",
  llm_rescore: "通用 LLM 单品重测",
  llm_rescore_batch: "通用 LLM 批量重测",
  scoring_settle_refund: "LLM 打分退差",
  clip_similarity: "1688 视觉比对",
  product_collect: "商品采集入库"
};

const REFUND_REASON_LABELS = {
  toolbox_page_failed: "AI 套图/分镜生图失败自动退分",
  toolbox_batch_failed: "AI 批量套图任务失败自动退分",
  batch_precheck_aborted: "批量生图预检中止自动退分",
  batch_retry_persist_aborted: "单镜重试提交中止自动退分",
  image_edit_failed: "AI 单图编辑失败自动退分",
  direct_task_failed: "AI 单图精修失败自动退分",
  direct_task_persist_failed: "单图任务创建失败自动退分",
  kimi_brief_failed: "AI 策划帮写失败自动退分",
  canvas_plan_failed: "AI 推理规划失败自动退分",
  kimi_listing_failed: "AI Listing 生成失败自动退分",
  kimi_compliance_failed: "AI 合规改写失败自动退分",
  llm_scoring_failed: "通用 LLM 打分失败自动退分",
  llm_scoring_cancelled: "通用 LLM 打分取消自动退分",
  llm_scoring_partial_refund: "通用 LLM 批次未完成退差",
  upstream_failed: "上游接口异常自动退分"
};

const PLAN_CODE_LABELS = {
  trial: "试用版",
  basic: "基础付费版",
  pro: "专业定制版"
};

/** Format one concise human-readable Chinese description for any credit_ledger row. */
function formatLedgerSummary(row, parsedMeta) {
  const meta = parsedMeta && typeof parsedMeta === "object" ? parsedMeta : parseJsonObject(row && row.meta_json, {});
  const action = String((row && row.action_type) || "").trim();
  const provider = String((row && row.provider) || "").trim().toLowerCase();
  const resource = String((row && row.resource) || "").trim();
  const delta = Number((row && row.delta) || 0);
  const clip = (text, maxLen) => {
    const s = String(text || "").trim();
    return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
  };

  if (action === "topup" || action === "admin_deduct") {
    const note = String(meta.note || "").trim();
    return note || (delta >= 0 ? "管理员后台充值" : "管理员后台扣减");
  }
  if (action === "grant") {
    const note = String(meta.note || "").trim();
    if (note) return note;
    const planLabel = meta.plan_code ? (PLAN_CODE_LABELS[String(meta.plan_code)] || String(meta.plan_code)) : "";
    return planLabel ? ("新开户赠送积分（" + planLabel + "）") : "新开户初始赠送积分";
  }
  if (action === "redeem") {
    const name = String(meta.name || "").trim();
    return name ? ("兑换码充值：" + name) : "兑换码积分充值";
  }
  if (action === "pool_migration") {
    return String(meta.note || "").trim() || "历史子账号存量积分自动合入主池";
  }
  if (action === "refund") {
    const origId = Number(meta.original_ledger_id || 0) || Number((/^refund:(\d+)$/.exec(resource) || [])[1] || 0);
    const reasonKey = String(meta.reason || "").trim();
    let base = REFUND_REASON_LABELS[reasonKey] || "";
    if (!base || reasonKey === "upstream_failed") {
      const origAct = String(meta.original_action_type || "").trim();
      if (origAct === "kimi_compliance") base = "AI 合规改写失败自动退分";
      else if (origAct === "kimi_listing") base = "AI Listing 生成失败自动退分";
      else if (origAct === "kimi_brief") base = "AI 策划帮写失败自动退分";
      else if (origAct === "llm_scoring" || origAct === "llm_rescore" || origAct === "llm_rescore_batch" || provider.includes("scoring_llm")) base = "通用 LLM 打分失败自动退分";
      else if (provider.includes("kimi")) base = "AI 文案失败自动退分";
      else if (provider.includes("tuba")) base = "AI 生图失败自动退分";
      else base = base || "任务异常自动退分";
    }
    return origId > 0 ? (base + "（原流水 #" + origId + "）") : base;
  }
  if (action === "token_settle_extra" || action === "token_settle_refund" || action === "scoring_settle_refund") {
    const tokens = Number(meta.total_tokens || 0);
    if (action === "scoring_settle_refund") {
      const refundedItems = Number(meta.refunded_items || 0);
      return refundedItems > 0 ? ("通用 LLM 打分批次退差（退还 " + refundedItems + " 件）") : "通用 LLM 打分批次退差";
    }
    const prefix = action === "token_settle_extra"
      ? (provider === "scoring_llm" ? "通用 LLM 打分 Token 补扣" : "AI Token 实际用量补扣")
      : (provider === "scoring_llm" ? "通用 LLM 打分 Token 退差" : "AI Token 实际用量退差");
    return tokens > 0 ? (prefix + "（" + tokens.toLocaleString("zh-CN") + " Tokens）") : prefix;
  }

  const note = String(meta.note || "").trim();
  if (note) return note;

  if (resource.startsWith("toolbox/batch:") || resource.startsWith("toolbox/retry:")) {
    const isRetry = resource.startsWith("toolbox/retry:") || Boolean(meta.retry);
    const parts = resource.split(":");
    const rawPageId = String(meta.page_id || parts[parts.length - 1] || "").trim();
    const sbMatch = /^storyboard-(\d+)$/i.exec(rawPageId);
    const pageTitle = clip(meta.page_title || "", 18);
    let pageLabel = pageTitle || TOOLBOX_MODULE_LABELS[rawPageId.toLowerCase()] || (sbMatch ? ("第 " + sbMatch[1] + " 镜") : rawPageId);
    if (sbMatch && pageTitle && !pageTitle.includes("镜")) {
      pageLabel = "第 " + sbMatch[1] + " 镜 · " + pageTitle;
    }
    const isCanvas = rawPageId === "studio-canvas" || String(meta.source || "").includes("canvas") || Boolean(meta.canvas_plan_id);
    const kindPrefix = sbMatch
      ? (isRetry ? "AI 分镜单镜重试" : "AI 分镜生图")
      : (isCanvas ? (isRetry ? "自由画布生图重试" : "自由画布生图") : (isRetry ? "AI 套图单图重试" : "AI 套图生图"));
    const tpl = clip(meta.template_name || "", 16);
    const prod = clip(meta.product_name || "", 18);
    const core = [kindPrefix, tpl && tpl !== pageLabel ? tpl : "", pageLabel].filter(Boolean).join(" · ");
    return prod ? (core + "（" + prod + "）") : core;
  }
  if (resource === "toolbox/compliance/rewrite" || action === "kimi_compliance") {
    const lang = String(meta.language || "").trim();
    const prod = clip(meta.product_name || "", 16);
    const detail = [prod, lang].filter(Boolean).join(" · ");
    return detail ? ("AI 合规体检与脱敏改写（" + detail + "）") : "AI 合规体检与脱敏改写";
  }
  if (resource === "toolbox/listing" || action === "kimi_listing" || action === "listing_generate") {
    const lang = String(meta.language || "").trim();
    const prod = clip(meta.product_name || "", 16);
    const detail = [prod, lang].filter(Boolean).join(" · ");
    return detail ? ("AI 多语种 Listing 文案生成（" + detail + "）") : "AI 多语种 Listing 文案生成";
  }
  if (resource === "studio/canvas/plan" || action === "canvas_plan") {
    const prod = clip(meta.product_name || "", 18);
    const cnt = Number(meta.variant_count || 0);
    const promptBit = clip(meta.prompt || "", 16);
    const detail = [prod, cnt > 0 ? (cnt + "张") : "", !prod ? promptBit : ""].filter(Boolean).join(" · ");
    return detail ? ("画布 AI 推理规划（" + detail + "）") : "画布 AI 推理规划";
  }
  if (resource === "toolbox/brief" || action === "kimi_brief" || action === "prompt_brief") {
    return "AI 商品策划与生图要求优化";
  }
  if (resource === "images/direct-tasks" || action === "direct_image") {
    const prod = clip(meta.product_name || "", 16);
    const label = clip(meta.toolbox_page_title || meta.page_title || meta.prompt || "", 18);
    const detail = [prod, label].filter(Boolean).join(" · ");
    return detail ? ("AI 单图精修 / 重绘（" + detail + "）") : "AI 单图精修 / 局部重绘";
  }
  if (resource === "images/edits" || action === "image_edit") {
    const prod = clip(meta.product_name || "", 16);
    const label = clip(meta.prompt || "", 18);
    const detail = [prod, label].filter(Boolean).join(" · ");
    return detail ? ("AI 单图编辑生成（" + detail + "）") : "AI 单图编辑生成";
  }
  if (action === "llm_scoring" || action === "llm_rescore" || action === "llm_rescore_batch" || provider === "scoring_llm") {
    const itemCount = Number(meta.item_count || 1);
    const modelLabel = clip(meta.model_name || meta.model_code || meta.model || "DeepSeek", 24);
    const baseLabel = action === "llm_rescore" ? "通用 LLM 单品重测" : (action === "llm_rescore_batch" ? "通用 LLM 批量重测" : "通用 LLM 选品打分");
    return `${baseLabel} · ${modelLabel}（${itemCount} 件）`;
  }
  if (provider.includes("tuba") || action === "tuba_image" || action === "canvas_run") {
    const prod = clip(meta.product_name || "", 16);
    const title = clip(meta.page_title || meta.template_name || meta.prompt || "", 18);
    const detail = [prod, title].filter(Boolean).join(" · ");
    return detail ? ("AI 图像生成（" + detail + "）") : "AI 图像生成";
  }
  if (provider.includes("kimi")) {
    return "AI 文案生成";
  }
  return resource || ACTION_TYPE_LABELS[action] || "积分流水记录";
}

function classifyCreditActionBucket(actionType, provider) {
  const act = String(actionType || "").trim();
  const prov = String(provider || "").trim().toLowerCase();
  if (prov.includes("tuba") || ["image_edit", "toolbox_page", "toolbox_retry", "canvas_run", "direct_image", "tuba_image"].includes(act)) {
    return "tuba";
  }
  if (prov === "scoring_llm" || ["llm_scoring", "llm_rescore", "llm_rescore_batch"].includes(act)) {
    return "scoring_llm";
  }
  if (prov.includes("kimi") || ["kimi_brief", "kimi_listing", "kimi_compliance", "kimi_text", "listing_generate", "prompt_brief", "canvas_plan"].includes(act)) {
    return "kimi";
  }
  if (act === "admin_deduct") return "admin_deduct";
  return "other";
}

function extractBatchLinkKey(item) {
  const m = item && item.meta && typeof item.meta === "object" ? item.meta : {};
  if (m.toolbox_task_id) return String(m.toolbox_task_id).trim();
  const res = String((item && item.resource) || "").trim();
  const rm = /^toolbox\/(?:batch|retry):([^:]+)/.exec(res);
  return rm && rm[1] ? String(rm[1]).trim() : "";
}

function extractRefundOriginId(item) {
  const m = item && item.meta && typeof item.meta === "object" ? item.meta : {};
  const fromMeta = Number(m.original_ledger_id || 0);
  if (Number.isInteger(fromMeta) && fromMeta > 0) return fromMeta;
  const rm = /^refund:(\d+)$/.exec(String((item && item.resource) || ""));
  return rm ? Number(rm[1]) : 0;
}

function stripInternalSortFields(item) {
  const out = Object.assign({}, item);
  delete out._sort_ts;
  delete out._sort_kind;
  delete out._sort_id;
  return out;
}

function summarizeBusinessCluster(rawChildren) {
  const internalSet = new Set(["pool_migration", "group_transfer_in", "group_transfer_out"]);
  const refundSet = new Set(["refund", "token_settle_refund", "scoring_settle_refund"]);
  const imageSet = new Set(["tuba_image", "toolbox_page", "toolbox_retry", "direct_image", "image_edit", "canvas_run"]);
  const copySet = new Set(["kimi_brief", "kimi_listing", "kimi_compliance", "kimi_text", "listing_generate", "prompt_brief"]);
  const clip = (text, n) => {
    const s = String(text || "").trim();
    return s.length > n ? s.slice(0, n) + "…" : s;
  };

  const ordered = rawChildren.slice().sort((a, b) => {
    const ta = Number(a._sort_ts || Date.parse(a.created_at || "") || 0);
    const tb = Number(b._sort_ts || Date.parse(b.created_at || "") || 0);
    if (ta !== tb) return ta - tb;
    return Number(a._sort_id || 0) - Number(b._sort_id || 0);
  });
  const first = ordered[0];
  const latest = ordered[ordered.length - 1];
  const children = ordered.map(stripInternalSortFields);

  if (ordered.every((x) => x.record_kind === "collect")) {
    const cnt = children.length;
    const plat = first.provider || "Temu";
    const sampleNames = children
      .map((c) => clip((c.meta && c.meta.product_name) || c.resource || "", 18))
      .filter(Boolean)
      .slice(0, 3);
    const title = cnt > 1
      ? `批量商品采集 · ${plat}（共 ${cnt} 件）`
      : (first.summary || `商品采集 · ${plat}`);
    const subtitle = cnt > 1 && sampleNames.length
      ? (`包含：${sampleNames.join("、")}${cnt > 3 ? ` 等 ${cnt} 件` : ""}`)
      : String((first.meta && (first.meta.product_category || first.meta.shop_name)) || "");
    return {
      event_id: "ev:" + String(latest.id),
      record_kind: "collect",
      is_free: true,
      tenant_id: first.tenant_id,
      parent_tenant_id: first.parent_tenant_id ?? null,
      billing_tenant_id: first.billing_tenant_id || first.tenant_id,
      customer_pk: first.customer_pk,
      username: first.username,
      action_type: cnt > 1 ? "product_collect_batch" : "product_collect",
      action_label: cnt > 1 ? "批量采集" : "商品采集",
      event_category: "collect",
      event_category_label: cnt > 1 ? "批量商品采集" : "商品采集",
      provider: plat,
      resource: first.resource || "",
      request_id: "",
      product_name: (first.meta && first.meta.product_name) || "",
      template_name: "",
      event_title: title,
      event_subtitle: subtitle,
      summary: title,
      gross_out: 0,
      refund: 0,
      inflow: 0,
      delta: 0,
      net_spent: 0,
      balance_before: null,
      balance_after: null,
      item_count: cnt,
      quantity: cnt,
      quantity_unit: "件",
      failed_count: 0,
      created_at: latest.created_at,
      started_at: first.created_at,
      meta: first.meta || {},
      child_items: children.reverse()
    };
  }

  if (ordered.every((x) => x.record_kind === "scoring")) {
    const qty = children.reduce((acc, c) => acc + Math.max(0, Number(c.quantity || 0)), 0);
    const st = String(latest.status || (latest.meta && latest.meta.status) || "succeeded");
    return {
      event_id: "ev:" + String(latest.id),
      record_kind: "scoring",
      is_free: true,
      tenant_id: first.tenant_id,
      parent_tenant_id: first.parent_tenant_id ?? null,
      billing_tenant_id: first.billing_tenant_id || first.tenant_id,
      customer_pk: first.customer_pk,
      username: first.username,
      action_type: first.action_type,
      action_label: first.action_label || "AI 选品打分",
      event_category: "scoring",
      event_category_label: first.action_label || "AI 选品打分",
      provider: first.provider || "",
      resource: first.resource || "",
      request_id: first.request_id || "",
      product_name: "",
      template_name: "",
      event_title: first.summary || `${first.action_label || "AI 打分"}（${qty} 件）`,
      event_subtitle: `状态：${st} · 模型：${(first.meta && first.meta.model_name) || first.provider || "默认模型"}`,
      summary: first.summary || "",
      gross_out: 0,
      refund: 0,
      inflow: 0,
      delta: 0,
      net_spent: 0,
      balance_before: null,
      balance_after: null,
      item_count: children.length,
      quantity: qty,
      quantity_unit: "件",
      failed_count: st === "failed" ? 1 : 0,
      created_at: latest.created_at,
      started_at: first.created_at,
      meta: first.meta || {},
      child_items: children.reverse()
    };
  }

  let grossOut = 0;
  let refundTotal = 0;
  let inflowTotal = 0;
  let planOut = 0;
  let imageOut = 0;
  const refundedOriginIds = new Set();
  for (const c of children) {
    const act = String(c.action_type || "");
    const d = Number(c.delta || 0);
    if (internalSet.has(act)) continue;
    if (d < 0) {
      const abs = Math.abs(d);
      grossOut += abs;
      const bkt = classifyCreditActionBucket(act, c.provider);
      if (act === "canvas_plan") planOut += abs;
      else if (bkt === "tuba") imageOut += abs;
    } else if (d > 0) {
      if (refundSet.has(act)) {
        refundTotal += d;
        const oid = extractRefundOriginId(c);
        if (oid > 0) refundedOriginIds.add(oid);
      } else {
        inflowTotal += d;
      }
    }
  }
  const netDelta = inflowTotal + refundTotal - grossOut;
  const netSpent = Math.max(0, grossOut - refundTotal);

  const imageChildren = children.filter((c) => imageSet.has(String(c.action_type || "")) && Number(c.delta || 0) < 0);
  const refundedImages = imageChildren.filter((c) => refundedOriginIds.has(Number(c.id))).length;
  const successImages = Math.max(0, imageChildren.length - refundedImages);
  const refundRows = children.filter((c) => refundSet.has(String(c.action_type || "")));
  const hasPlan = children.some((c) => c.action_type === "canvas_plan");
  const hasCopy = children.some((c) => copySet.has(String(c.action_type || "")));
  const hasLlmScore = children.some((c) => ["llm_scoring", "llm_rescore", "llm_rescore_batch"].includes(String(c.action_type || "")));

  let prodName = "";
  let tplName = "";
  let lang = "";
  let promptHint = "";
  const pageTitles = [];
  for (const c of children) {
    const m = c.meta && typeof c.meta === "object" ? c.meta : {};
    if (!prodName && m.product_name) prodName = String(m.product_name).trim();
    if (!tplName && m.template_name) tplName = String(m.template_name).trim();
    if (!lang && m.language) lang = String(m.language).trim();
    if (!promptHint && m.prompt) promptHint = String(m.prompt).trim();
    if (m.page_title && !pageTitles.includes(String(m.page_title).trim())) {
      pageTitles.push(String(m.page_title).trim());
    }
  }
  const prodPrefix = prodName ? `「${clip(prodName, 18)}」` : "";
  const repReq = (children.find((c) => c.action_type === "canvas_plan" && c.request_id)
    || children.find((c) => c.request_id)
    || {}).request_id || "";

  let category = "other";
  let catLabel = first.action_label || "积分流水";
  let title = first.summary || catLabel;
  const subtitleParts = [];
  let qty = children.length;
  let qtyUnit = "笔";

  if (children.every((c) => ["topup", "grant", "redeem"].includes(String(c.action_type || "")))) {
    category = "topup";
    catLabel = first.action_label || "充值 / 赠分";
    title = first.summary || catLabel;
    subtitleParts.push(`入账 +${inflowTotal} 积分`);
  } else if (children.every((c) => c.action_type === "admin_deduct")) {
    category = "admin_deduct";
    catLabel = "后台扣减";
    title = first.summary || "管理员后台扣减";
    subtitleParts.push(`人工调账扣减 -${grossOut} 积分`);
  } else if (children.every((c) => refundSet.has(String(c.action_type || "")))) {
    category = "refund";
    catLabel = "自动退款";
    title = first.summary || "任务异常自动退分";
    subtitleParts.push("关联原扣费位于其他筛选窗口或独立记录");
  } else if (hasLlmScore) {
    category = "llm_scoring";
    catLabel = "通用 LLM 打分";
    const llmRow = children.find((c) => ["llm_scoring", "llm_rescore", "llm_rescore_batch"].includes(String(c.action_type || ""))) || first;
    const llmMeta = llmRow.meta && typeof llmRow.meta === "object" ? llmRow.meta : {};
    const itemCnt = Number(llmMeta.item_count || 1);
    const modelName = clip(llmMeta.model_name || llmMeta.model_code || llmRow.provider || "DeepSeek", 24);
    qty = itemCnt;
    qtyUnit = "件";
    title = `${llmRow.action_label || "通用 LLM 打分"} · ${modelName}（${itemCnt} 件）`;
    if (grossOut > 0) subtitleParts.push(`预扣 -${grossOut}`);
    if (refundTotal > 0) subtitleParts.push(`退差 +${refundTotal}`);
    if (grossOut > 0 || refundTotal > 0) subtitleParts.push(`实扣 ${netSpent} 分`);
  } else if (hasPlan || children.some((c) => String((c.meta && c.meta.template_name) || "").includes("画布") || String((c.meta && c.meta.page_id) || "") === "studio-canvas")) {
    category = "canvas_vlm";
    catLabel = "画布 AI 生图";
    const totalPics = imageChildren.length || Number((first.meta && first.meta.variant_count) || 0);
    qty = Math.max(1, totalPics);
    qtyUnit = "张";
    const outcomeTag = imageChildren.length
      ? `产出 ${imageChildren.length} 张${refundedImages ? `（成功 ${successImages} · 退 ${refundedImages}）` : ""}`
      : "仅推理规划";
    title = `${prodPrefix}画布 AI 生图 · ${outcomeTag}`;
    if (planOut > 0) subtitleParts.push(`VLM推理 -${planOut}`);
    if (imageOut > 0) subtitleParts.push(`生图 -${imageOut}`);
    if (refundTotal > 0) subtitleParts.push(`失败退款 +${refundTotal}`);
    if (pageTitles.length) subtitleParts.push(clip(pageTitles.slice(0, 3).join(" / "), 42));
    else if (promptHint) subtitleParts.push("指令：" + clip(promptHint, 26));
  } else if (imageChildren.some((c) => c.action_type === "direct_image" || c.action_type === "image_edit")
    || (tplName && /(?:白底|精修|擦除|扩图|修复)/.test(tplName))) {
    category = "retouch";
    catLabel = "AI 单图精修";
    qty = Math.max(1, imageChildren.length);
    qtyUnit = "张";
    const modeLabel = pageTitles[0] || (tplName || (promptHint ? clip(promptHint, 18) : "单图精修 / 局部重绘"));
    const statusTag = refundTotal >= grossOut && grossOut > 0 ? "（失败已全额退分）" : (refundTotal > 0 ? "（部分退分）" : "");
    title = `${prodPrefix}${modeLabel}${statusTag}`;
    if (grossOut > 0) subtitleParts.push(`原扣 -${grossOut}`);
    if (refundTotal > 0) subtitleParts.push(`退还 +${refundTotal}`);
    subtitleParts.push(`实扣 ${netSpent} 分`);
  } else if (imageChildren.length > 0) {
    category = "storyboard";
    const isSb = imageChildren.some((c) => /:storyboard-\d+/i.test(String(c.resource || "")) || String((c.meta && c.meta.page_id) || "").startsWith("storyboard-"));
    catLabel = isSb ? "AI 分镜套图" : "AI 套图生成";
    qty = imageChildren.length;
    qtyUnit = "张";
    const namePart = tplName || catLabel;
    const distinctPages = pageTitles.filter((p) => p !== namePart);
    title = `${prodPrefix}${clip(namePart, 20)}（共 ${imageChildren.length} 张${refundedImages ? ` · 成功 ${successImages} / 退 ${refundedImages}` : ""}）`;
    if (grossOut > 0) subtitleParts.push(`原扣 -${grossOut}`);
    if (refundTotal > 0) subtitleParts.push(`退款 +${refundTotal}`);
    if (distinctPages.length) subtitleParts.push(clip(distinctPages.slice(0, 4).join(" / "), 46));
    else if (refundTotal === 0 && grossOut > 0) subtitleParts.push(`实扣 ${netSpent} 分`);
  } else if (hasCopy) {
    category = "copywriting";
    catLabel = first.action_label || "AI 文案策划";
    qty = 1;
    qtyUnit = "次";
    title = `${prodPrefix}${catLabel}${lang ? "（" + lang + "）" : ""}`;
    if (grossOut > 0) subtitleParts.push(`扣减 -${grossOut}`);
    if (refundTotal > 0) subtitleParts.push(`退差/退款 +${refundTotal}`);
    subtitleParts.push(`实扣 ${netSpent} 分`);
  } else if (first.action_type === "pool_migration") {
    category = "other";
    catLabel = "积分池合并";
    title = first.summary || "历史存量积分合并";
  }

  return {
    event_id: "ev:" + String(latest.id),
    record_kind: "credit",
    is_free: false,
    tenant_id: (ordered.find((x) => x.parent_tenant_id) || first).tenant_id,
    parent_tenant_id: (ordered.find((x) => x.parent_tenant_id) || first).parent_tenant_id ?? null,
    billing_tenant_id: first.billing_tenant_id || first.tenant_id,
    customer_pk: first.customer_pk,
    username: (ordered.find((x) => x.username && x.username !== "system") || first).username,
    action_type: category,
    action_label: catLabel,
    event_category: category,
    event_category_label: catLabel,
    provider: first.provider || "",
    resource: first.resource || "",
    request_id: repReq,
    product_name: prodName,
    template_name: tplName,
    event_title: title,
    event_subtitle: subtitleParts.filter(Boolean).join(" · "),
    summary: title,
    gross_out: grossOut,
    refund: refundTotal,
    inflow: inflowTotal,
    delta: netDelta,
    net_spent: netSpent,
    balance_before: first.balance_before ?? null,
    balance_after: latest.balance_after ?? null,
    item_count: children.length,
    quantity: qty,
    quantity_unit: qtyUnit,
    failed_count: refundedImages || (refundRows.length > 0 && grossOut > 0 ? refundRows.length : 0),
    created_at: latest.created_at,
    started_at: first.created_at,
    meta: latest.meta || first.meta || {},
    child_items: children.reverse()
  };
}

/** Merge multi-step ledger records (e.g. canvas_plan + N tuba_image + refunds, or burst collects) into business events. */
function groupLedgerIntoBusinessEvents(itemsDesc) {
  const list = Array.isArray(itemsDesc) ? itemsDesc : [];
  if (!list.length) return [];

  const creditList = [];
  const otherList = [];
  for (const item of list) {
    if (item && item.record_kind === "credit") creditList.push(item);
    else if (item) otherList.push(item);
  }

  const n = creditList.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => {
    let p = i;
    while (parent[p] !== p) {
      parent[p] = parent[parent[p]];
      p = parent[p];
    }
    return p;
  };
  const unite = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const idToIdx = new Map();
  const reqToIdx = new Map();
  const batchToIdx = new Map();
  const skipMergeActions = new Set(["topup", "admin_deduct", "grant", "redeem", "pool_migration", "group_transfer_in", "group_transfer_out"]);

  for (let i = 0; i < n; i += 1) {
    const it = creditList[i];
    const numId = Number(it.id || 0);
    if (numId > 0) idToIdx.set(numId, i);
    const act = String(it.action_type || "");
    if (skipMergeActions.has(act)) continue;
    const scopeId = Number(it.billing_tenant_id || it.tenant_id || 0);
    const reqId = String(it.request_id || "").trim();
    if (reqId) {
      const rk = scopeId + ":req:" + reqId;
      if (reqToIdx.has(rk)) unite(reqToIdx.get(rk), i);
      else reqToIdx.set(rk, i);
    }
    const batchId = extractBatchLinkKey(it);
    if (batchId) {
      const bk = scopeId + ":batch:" + batchId;
      if (batchToIdx.has(bk)) unite(batchToIdx.get(bk), i);
      else batchToIdx.set(bk, i);
    }
  }

  for (let i = 0; i < n; i += 1) {
    const origId = extractRefundOriginId(creditList[i]);
    if (origId > 0 && idToIdx.has(origId)) {
      unite(idToIdx.get(origId), i);
    }
  }

  const creditGroups = new Map();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    let bucket = creditGroups.get(root);
    if (!bucket) {
      bucket = [];
      creditGroups.set(root, bucket);
    }
    bucket.push(creditList[i]);
  }

  const events = [];
  for (const grp of creditGroups.values()) {
    events.push(summarizeBusinessCluster(grp));
  }

  const collectItems = [];
  for (const it of otherList) {
    if (it.record_kind === "collect") collectItems.push(it);
    else events.push(summarizeBusinessCluster([it]));
  }
  collectItems.sort((a, b) => Number(b._sort_ts || 0) - Number(a._sort_ts || 0));
  let curCollectCluster = [];
  const flushCollect = () => {
    if (curCollectCluster.length) {
      events.push(summarizeBusinessCluster(curCollectCluster));
      curCollectCluster = [];
    }
  };
  for (const col of collectItems) {
    if (!curCollectCluster.length) {
      curCollectCluster.push(col);
      continue;
    }
    const prev = curCollectCluster[curCollectCluster.length - 1];
    const gapMs = Math.abs(Number(prev._sort_ts || 0) - Number(col._sort_ts || 0));
    if (Number(prev.tenant_id) === Number(col.tenant_id) && String(prev.provider || "") === String(col.provider || "") && gapMs <= 5 * 60 * 1000) {
      curCollectCluster.push(col);
    } else {
      flushCollect();
      curCollectCluster.push(col);
    }
  }
  flushCollect();

  events.sort((a, b) => {
    const tb = Date.parse(String(b.created_at || "")) || 0;
    const ta = Date.parse(String(a.created_at || "")) || 0;
    if (tb !== ta) return tb - ta;
    const ib = Number(String(b.event_id || "").replace(/^\D+/g, "")) || 0;
    const ia = Number(String(a.event_id || "").replace(/^\D+/g, "")) || 0;
    return ib - ia;
  });
  return events;
}

function formatActionLabel(actionType) {
  const key = String(actionType || "").trim();
  return ACTION_TYPE_LABELS[key] || key || "其他";
}

/** Own billing rules; cross-domain collaborators are injected by AuthService. */
class BillingService {
  constructor(context, services) {
    this.db = context.db;
    this.services = services;
    this.permanentProductsStore = context.permanentProductsStore || null;
  }

  /** Always bill the main account: sub-accounts never hold balances and always consume their parent main account's pool. */
  resolveBillingTenantId(tenantId) {
    const actor = this.db.prepare("SELECT id, parent_tenant_id FROM tenants WHERE id = ?").get(Number(tenantId));
    if (!actor) throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
    return Number(actor.parent_tenant_id || actor.id);
  }

  ledgerPayer(ledger) {
    const meta = parseJsonObject(ledger.meta_json, {});
    const fixedPayer = Number(ledger.payer_tenant_id || meta.billing_tenant_id || 0);
    if (fixedPayer > 0) return fixedPayer;
    const rawPayer = Number(ledger.tenant_id);
    const payerTenant = this.db.prepare("SELECT id, parent_tenant_id FROM tenants WHERE id = ?").get(rawPayer);
    if (payerTenant && payerTenant.parent_tenant_id) return Number(payerTenant.parent_tenant_id);
    const migrated = this.db.prepare("SELECT payer_tenant_id FROM credit_pool_migrations WHERE actor_tenant_id = ?").get(Number(ledger.tenant_id));
    if (migrated) return Number(migrated.payer_tenant_id);
    return rawPayer;
  }

  /** Idempotently consolidate any legacy sub-account balances into the main account's shared credit pool. */
  enableSharedPool(tenantId, userId) {
    this.services.accounts.ensureOwnerGroup(tenantId, userId);
    return runInTransaction(this.db, () => {
      const owner = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(Number(tenantId));
      let balance = Number(owner.credits_balance || 0), moved = 0;
      const now = new Date().toISOString();
      const subs = this.db.prepare("SELECT id, credits_balance FROM tenants WHERE parent_tenant_id = ?").all(Number(tenantId));
      for (const sub of subs) {
        const amount = Math.max(0, Number(sub.credits_balance || 0));
        if (amount > 0) {
          balance += amount;
          moved += amount;
          this.db.prepare("UPDATE tenants SET credits_balance = 0, credit_pool_mode = 'shared', updated_at = ? WHERE id = ?").run(now, sub.id);
          this.db.prepare(
            "INSERT INTO credit_pool_migrations (actor_tenant_id, payer_tenant_id, moved_credits, created_at) VALUES (?, ?, ?, ?) "
            + "ON CONFLICT(actor_tenant_id) DO UPDATE SET payer_tenant_id = excluded.payer_tenant_id, moved_credits = credit_pool_migrations.moved_credits + excluded.moved_credits, created_at = excluded.created_at"
          ).run(sub.id, Number(tenantId), amount, now);
          const insert = this.db.prepare("INSERT INTO credit_ledger (tenant_id, delta, balance_after, action_type, provider, resource, meta_json, created_at) VALUES (?, ?, ?, 'pool_migration', 'group', ?, ?, ?)");
          const meta = JSON.stringify({ billing_tenant_id: Number(tenantId), actor_tenant_id: sub.id, note: "历史子账号存量积分自动合入主池" });
          insert.run(sub.id, -amount, 0, "pool-migration:" + sub.id, meta, now);
          insert.run(Number(tenantId), amount, balance, "pool-migration:" + sub.id, meta, now);
        } else {
          this.db.prepare("UPDATE tenants SET credit_pool_mode = 'shared', updated_at = ? WHERE id = ?").run(now, sub.id);
        }
      }
      this.db.prepare("UPDATE tenants SET credits_balance = ?, credit_pool_mode = 'shared', updated_at = ? WHERE id = ?").run(balance, now, Number(tenantId));
      return { shared_pool: true, billing_tenant_id: Number(tenantId), balance, moved_credits: moved };
    });
  }

  getBillingRates() {
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'billing_rates'").get();
      const parsed = row ? parseJsonObject(row.value_json, {}) : {};
      const multRaw = parsed.model_multipliers && typeof parsed.model_multipliers === "object" && !Array.isArray(parsed.model_multipliers)
        ? parsed.model_multipliers
        : {};
      return {
        credits_per_yuan: Math.max(1, Math.min(100000, Math.floor(Number(parsed.credits_per_yuan !== undefined ? parsed.credits_per_yuan : DEFAULT_BILLING_RATES.credits_per_yuan)))),
        tuba_image_cost: Math.max(0, Math.floor(Number(parsed.tuba_image_cost !== undefined ? parsed.tuba_image_cost : DEFAULT_BILLING_RATES.tuba_image_cost))),
        kimi_brief_cost: Math.max(0, Math.floor(Number(parsed.kimi_brief_cost !== undefined ? parsed.kimi_brief_cost : DEFAULT_BILLING_RATES.kimi_brief_cost))),
        canvas_plan_cost: Math.max(0, Math.floor(Number(parsed.canvas_plan_cost !== undefined ? parsed.canvas_plan_cost : (parsed.kimi_brief_cost !== undefined ? parsed.kimi_brief_cost : DEFAULT_BILLING_RATES.canvas_plan_cost)))),
        canvas_plan_always: parsed.canvas_plan_always === undefined ? Boolean(DEFAULT_BILLING_RATES.canvas_plan_always) : Boolean(parsed.canvas_plan_always),
        kimi_listing_cost: Math.max(0, Math.floor(Number(parsed.kimi_listing_cost !== undefined ? parsed.kimi_listing_cost : DEFAULT_BILLING_RATES.kimi_listing_cost))),
        kimi_billing_mode: parsed.kimi_billing_mode === "token" ? "token" : "fixed",
        kimi_credits_per_1k_tokens: Math.max(0.1, Number(parsed.kimi_credits_per_1k_tokens !== undefined ? parsed.kimi_credits_per_1k_tokens : DEFAULT_BILLING_RATES.kimi_credits_per_1k_tokens)),
        llm_scoring_cost: Math.max(0, Math.floor(Number(parsed.llm_scoring_cost !== undefined ? parsed.llm_scoring_cost : DEFAULT_BILLING_RATES.llm_scoring_cost))),
        llm_scoring_billing_mode: parsed.llm_scoring_billing_mode === "token" ? "token" : "fixed",
        llm_scoring_credits_per_1k_tokens: Math.max(0.1, Number(parsed.llm_scoring_credits_per_1k_tokens !== undefined ? parsed.llm_scoring_credits_per_1k_tokens : DEFAULT_BILLING_RATES.llm_scoring_credits_per_1k_tokens)),
        model_multipliers: multRaw
      };
    } catch (_) {
      return Object.assign({}, DEFAULT_BILLING_RATES);
    }
  }

  updateBillingRates(patch, adminUserId) {
    const curr = this.getBillingRates();
    const input = patch && typeof patch === "object" ? patch : {};
    const clampCost = (val, fallback) => {
      if (val === undefined || val === null || val === "") return fallback;
      const n = Math.floor(Number(val));
      if (!Number.isFinite(n) || n < 0 || n > 10000) {
        throw authError("单价必须为 0 ~ 10000 的整数积分。", 400, "INVALID_BILLING_RATE");
      }
      return n;
    };
    const nextMode = input.kimi_billing_mode !== undefined
      ? (input.kimi_billing_mode === "token" ? "token" : "fixed")
      : curr.kimi_billing_mode;
    const per1kRaw = input.kimi_credits_per_1k_tokens !== undefined && input.kimi_credits_per_1k_tokens !== ""
      ? Number(input.kimi_credits_per_1k_tokens)
      : curr.kimi_credits_per_1k_tokens;
    if (!Number.isFinite(per1kRaw) || per1kRaw < 0.1 || per1kRaw > 1000) {
      throw authError("每 1K Token 消耗积分需在 0.1 ~ 1000 之间。", 400, "INVALID_BILLING_RATE");
    }
    const nextLlmMode = input.llm_scoring_billing_mode !== undefined
      ? (input.llm_scoring_billing_mode === "token" ? "token" : "fixed")
      : curr.llm_scoring_billing_mode;
    const llmPer1kRaw = input.llm_scoring_credits_per_1k_tokens !== undefined && input.llm_scoring_credits_per_1k_tokens !== ""
      ? Number(input.llm_scoring_credits_per_1k_tokens)
      : curr.llm_scoring_credits_per_1k_tokens;
    if (!Number.isFinite(llmPer1kRaw) || llmPer1kRaw < 0.1 || llmPer1kRaw > 1000) {
      throw authError("通用 LLM 打分每 1K Token 消耗积分需在 0.1 ~ 1000 之间。", 400, "INVALID_BILLING_RATE");
    }
    let nextCreditsPerYuan = curr.credits_per_yuan;
    if (input.credits_per_yuan !== undefined && input.credits_per_yuan !== null && input.credits_per_yuan !== "") {
      const cpy = Math.floor(Number(input.credits_per_yuan));
      if (!Number.isFinite(cpy) || cpy < 1 || cpy > 100000) {
        throw authError("1 元兑换积分数必须为 1 ~ 100000 的整数。", 400, "INVALID_BILLING_RATE");
      }
      nextCreditsPerYuan = cpy;
    }
    const next = {
      credits_per_yuan: nextCreditsPerYuan,
      tuba_image_cost: clampCost(input.tuba_image_cost, curr.tuba_image_cost),
      kimi_brief_cost: clampCost(input.kimi_brief_cost, curr.kimi_brief_cost),
      canvas_plan_cost: clampCost(input.canvas_plan_cost, curr.canvas_plan_cost),
      canvas_plan_always: input.canvas_plan_always !== undefined ? Boolean(input.canvas_plan_always) : curr.canvas_plan_always,
      kimi_listing_cost: clampCost(input.kimi_listing_cost, curr.kimi_listing_cost),
      kimi_billing_mode: nextMode,
      kimi_credits_per_1k_tokens: Math.round(per1kRaw * 100) / 100,
      llm_scoring_cost: clampCost(input.llm_scoring_cost, curr.llm_scoring_cost),
      llm_scoring_billing_mode: nextLlmMode,
      llm_scoring_credits_per_1k_tokens: Math.round(llmPer1kRaw * 100) / 100,
      model_multipliers: input.model_multipliers && typeof input.model_multipliers === "object" && !Array.isArray(input.model_multipliers)
        ? input.model_multipliers
        : curr.model_multipliers
    };
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('billing_rates', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    this.services.audit.writeAuditLog({ userId: adminUserId || null, action: "billing_rates_updated", resource: "billing_rates", meta: next });
    return next;
  }

  getDailyUsage(tenantId) {
    const usageDate = getQuotaDateString();
    const row = this.db.prepare(
      "SELECT usage_date, scored_count, collected_count, image_edit_count, toolbox_count, tuba_calls, kimi_calls, llm_scoring_calls, credits_spent "
      + "FROM daily_usage_counters WHERE tenant_id = ? AND usage_date = ?"
    ).get(Number(tenantId), usageDate);
    return row ? {
      usage_date: row.usage_date,
      scored_count: Number(row.scored_count || 0),
      collected_count: Number(row.collected_count || 0),
      image_edit_count: Number(row.image_edit_count || 0),
      toolbox_count: Number(row.toolbox_count || 0),
      tuba_calls: Number(row.tuba_calls || 0),
      kimi_calls: Number(row.kimi_calls || 0),
      llm_scoring_calls: Number(row.llm_scoring_calls || 0),
      credits_spent: Number(row.credits_spent || 0)
    } : {
      usage_date: usageDate,
      scored_count: 0,
      collected_count: 0,
      image_edit_count: 0,
      toolbox_count: 0,
      tuba_calls: 0,
      kimi_calls: 0,
      llm_scoring_calls: 0,
      credits_spent: 0
    };
  }

  _checkApiTokenBudget(tokenId, tenantId, userId, amount) {
    let token = this.db.prepare("SELECT * FROM api_tokens WHERE id = ? AND tenant_id = ? AND user_id = ?")
      .get(Number(tokenId), Number(tenantId), Number(userId));
    if (!token || Number(token.is_active) !== 1 || (token.expires_at && Date.parse(token.expires_at) <= Date.now())) {
      throw authError("API Key 已失效，无法继续扣费。", 401, "API_TOKEN_INVALID");
    }
    if (token.max_credits !== null && Number(token.used_credits || 0) + amount > Number(token.max_credits)) {
      throw authError("API Key 剩余预算不足。", 402, "API_TOKEN_QUOTA_EXCEEDED", {
        remaining: Math.max(0, Number(token.max_credits) - Number(token.used_credits || 0)), required: amount
      });
    }
  }

  /** Reconcile the original operation against its original Key; another actor or Key cannot bypass outstanding paid work. */
  settleOutstandingForPayer(payerId) {
    const pending = this.db.prepare("SELECT id, tenant_id, meta_json FROM credit_ledger WHERE payer_tenant_id = ? AND settlement_outstanding > 0").all(Number(payerId));
    for (const row of pending) {
      const meta = parseJsonObject(row.meta_json, {});
      const result = this.settleTokenCharge(row.id, { usage: meta.usage, model: meta.model, channelName: meta.channel_name });
      if (result.outstanding_credits > 0) {
        const hasKey = Boolean(meta.api_token_id);
        throw authError(
          hasKey
            ? "共享积分池存在已成功调用的待结算费用，请恢复原 API Key 并增加其预算后重试。"
            : "共享积分池存在已成功调用的待结算费用，请充值主账号积分后重试。",
          402,
          "PAID_SETTLEMENT_REQUIRED",
          {
            ledger_id: Number(row.id),
            outstanding_credits: result.outstanding_credits,
            actor_tenant_id: Number(row.tenant_id),
            actor_username: meta.actor_username || null,
            api_token_id: meta.api_token_id ? Number(meta.api_token_id) : null
          }
        );
      }
    }
  }

  /** Attribute pending actual costs to their original API Key for explicit self-service budget recovery. */
  apiTokenPendingBudgets(tenantId) {
    const totals = new Map();
    for (const row of this.db.prepare("SELECT meta_json, settlement_outstanding FROM credit_ledger WHERE tenant_id = ? AND settlement_outstanding > 0").all(Number(tenantId))) {
      const key = Number(parseJsonObject(row.meta_json, {}).api_token_id || 0);
      if (key) totals.set(key, (totals.get(key) || 0) + Number(row.settlement_outstanding));
    }
    return totals;
  }

  chargeCredits(tenantId, userId, amount, options) {
    const opts = options || {};
    const requestedCost = Number(amount ?? 0);
    if (!Number.isSafeInteger(requestedCost) || requestedCost < 0) {
      throw authError("扣费金额必须为非负整数。", 400, "INVALID_CREDIT_DELTA");
    }
    const provider = String(opts.provider || "tuba");
    const actionType = String(opts.actionType || (provider === "scoring_llm" ? "llm_scoring" : (provider === "kimi" ? "kimi_text" : "tuba_image")));
    const usageCol = opts.usageCounterCol || (provider === "scoring_llm" ? "llm_scoring_calls" : (provider === "kimi" ? "kimi_calls" : "tuba_calls"));
    const allowedUsageCols = new Set(["tuba_calls", "kimi_calls", "llm_scoring_calls", "image_edit_count", "toolbox_count"]);
    const usageDate = getQuotaDateString();
    const now = new Date().toISOString();

    return runInTransaction(this.db, () => {
      const operationKey = opts.operationKey ? String(opts.operationKey) : null;
      if (operationKey) {
        const existing = this.db.prepare("SELECT * FROM credit_ledger WHERE tenant_id = ? AND operation_key = ?").get(Number(tenantId), operationKey);
        if (existing) {
          const metadata = parseJsonObject(existing.meta_json, {});
          if (String(metadata.parameter_digest || "") !== String(opts.parameterDigest || "")) {
            throw authError("同一操作 ID 的参数已变化，请创建新的操作。", 409, "OPERATION_PARAMETER_CONFLICT");
          }
          return { ledger_id: Number(existing.id), charged: Math.abs(Number(existing.delta)), balance_after: Number(existing.balance_after), provider: existing.provider, existing: true };
        }
      }
      const payerId = this.resolveBillingTenantId(tenantId);
      this.settleOutstandingForPayer(payerId);
      const tenant = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(payerId);
      if (!tenant) throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
      const user = userId ? this.db.prepare("SELECT role FROM users WHERE id = ?").get(Number(userId)) : null;
      const isAdmin = Boolean(user && user.role === "admin");
      const currentBalance = Number(tenant.credits_balance || 0);

      if (!isAdmin && requestedCost > 0 && currentBalance < requestedCost) {
        throw authError(
          "可用积分不足（当前剩余 " + currentBalance + " 积分，本次 " + provider.toUpperCase() + " 调用需要 " + requestedCost + " 积分），请联系管理员充值。",
          402,
          "INSUFFICIENT_CREDITS",
          { balance: currentBalance, required: requestedCost, provider: provider }
        );
      }

      const deduct = isAdmin ? Math.min(currentBalance, requestedCost) : requestedCost;
      if (opts.apiTokenId) this._checkApiTokenBudget(opts.apiTokenId, tenantId, userId, deduct);
      const nextBalance = currentBalance - deduct;
      if (deduct > 0) {
        this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?")
          .run(nextBalance, now, payerId);
        if (opts.apiTokenId) {
          this.db.prepare("UPDATE api_tokens SET used_credits = used_credits + ? WHERE id = ?")
            .run(deduct, Number(opts.apiTokenId));
        }
      }

      const deferUsageCounter = Boolean(opts.deferUsageCounter);
      const txMeta = Object.assign({}, opts.meta || {});
      txMeta.billing_tenant_id = payerId;
      if (provider === "kimi" || provider === "scoring_llm") {
        txMeta.billing_rates_snapshot = this.getBillingRates();
      }
      if (deferUsageCounter) {
        txMeta.usage_counter_deferred = true;
        txMeta.usage_counter_col = usageCol;
      }
      if (opts.parameterDigest) txMeta.parameter_digest = String(opts.parameterDigest);
      txMeta.actor_username = this.db.prepare("SELECT username FROM users WHERE id = ? AND tenant_id = ?").get(Number(userId), Number(tenantId))?.username || "system";
      if (opts.apiTokenId) txMeta.api_token_id = Number(opts.apiTokenId);
      const ledgerRes = this.db.prepare(
        "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at, payer_tenant_id, operation_key) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        Number(tenantId),
        userId ? Number(userId) : null,
        -deduct,
        nextBalance,
        actionType,
        provider,
        opts.resource ? String(opts.resource) : null,
        opts.requestId ? String(opts.requestId) : null,
        JSON.stringify(txMeta),
        now,
        payerId,
        operationKey
      );

      this.db.prepare(
        "INSERT OR IGNORE INTO daily_usage_counters (tenant_id, usage_date, scored_count, collected_count, image_edit_count, toolbox_count, tuba_calls, kimi_calls, credits_spent) VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0)"
      ).run(Number(tenantId), usageDate);
      const countIncrement = Math.max(1, Number(opts.callCount || 1));
      const setClauses = ["credits_spent = credits_spent + ?"];
      const params = [deduct];
      if (!deferUsageCounter && allowedUsageCols.has(usageCol)) {
        setClauses.push(usageCol + " = " + usageCol + " + ?");
        params.push(countIncrement);
      }
      if (opts.secondaryCol && allowedUsageCols.has(opts.secondaryCol) && opts.secondaryCol !== usageCol) {
        setClauses.push(opts.secondaryCol + " = " + opts.secondaryCol + " + ?");
        params.push(countIncrement);
      }
      params.push(Number(tenantId), usageDate);
      this.db.prepare("UPDATE daily_usage_counters SET " + setClauses.join(", ") + " WHERE tenant_id = ? AND usage_date = ?").run(...params);

      return {
        ledger_id: Number(ledgerRes.lastInsertRowid),
        charged: deduct,
        balance_after: nextBalance,
        provider: provider
      };
    });
  }

  refundCredits(ledgerId, reason) {
    const txId = Number(ledgerId || 0);
    if (!txId) return { refunded: false, amount: 0 };
    const refundResource = "refund:" + txId;
    const now = new Date().toISOString();
    return runInTransaction(this.db, () => {
      const orig = this.db.prepare("SELECT * FROM credit_ledger WHERE id = ?").get(txId);
      if (!orig || Number(orig.delta) > 0) return { refunded: false, amount: 0 };
      const dup = this.db.prepare("SELECT id FROM credit_ledger WHERE original_ledger_id = ? AND action_type = 'refund'").get(txId);
      if (dup) return { refunded: false, amount: 0 };

      const settled = this.db.prepare(
        "SELECT COALESCE(SUM(delta), 0) AS delta FROM credit_ledger WHERE original_ledger_id = ? AND action_type IN ('token_settle_extra', 'token_settle_refund', 'scoring_settle_refund')"
      ).get(txId);
      const refundAmount = Math.max(0, -(Number(orig.delta) + Number(settled.delta)));
      if (refundAmount === 0) return { refunded: false, amount: 0 };
      const origMeta = parseJsonObject(orig.meta_json, {});
      const payerId = this.ledgerPayer(orig);
      const tenant = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(payerId);
      const nextBalance = Number(tenant ? tenant.credits_balance : 0) + refundAmount;
      this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?")
        .run(nextBalance, now, payerId);
      this.db.prepare(
        "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at) "
        + "VALUES (?, ?, ?, ?, 'refund', ?, ?, ?, ?, ?)"
      ).run(
        Number(orig.tenant_id),
        orig.user_id || null,
        refundAmount,
        nextBalance,
        orig.provider || null,
        refundResource,
        orig.request_id || null,
        JSON.stringify({
          billing_tenant_id: payerId,
          reason: String(reason || "upstream_failed"),
          original_ledger_id: txId,
          original_action_type: String(orig.action_type || ""),
          original_resource: String(orig.resource || ""),
          api_token_id: origMeta.api_token_id || null
        }),
        now
      );

      const origDate = getQuotaDateString(orig.created_at);
      this.db.prepare(
        "UPDATE daily_usage_counters SET credits_spent = MAX(0, credits_spent - ?) WHERE tenant_id = ? AND usage_date = ?"
      ).run(refundAmount, Number(orig.tenant_id), origDate);
      if (String(orig.provider || "") === "scoring_llm" && !origMeta.usage_counter_deferred && origMeta.usage_counter_recorded === undefined) {
        const reservedItems = Math.max(0, Math.floor(Number(origMeta.item_count || 1)));
        if (reservedItems > 0) {
          this.db.prepare(
            "UPDATE daily_usage_counters SET llm_scoring_calls = MAX(0, llm_scoring_calls - ?) WHERE tenant_id = ? AND usage_date = ?"
          ).run(reservedItems, Number(orig.tenant_id), origDate);
        }
        origMeta.usage_counter_recorded = 0;
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(origMeta), txId);
      }
      if (origMeta.api_token_id) {
        this.db.prepare("UPDATE api_tokens SET used_credits = MAX(0, used_credits - ?) WHERE id = ? AND tenant_id = ?")
          .run(refundAmount, Number(origMeta.api_token_id), Number(orig.tenant_id));
      }
      this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = 0 WHERE id = ?").run(txId);

      return { refunded: true, amount: refundAmount, balance_after: nextBalance };
    });
  }

  settleTokenCharge(ledgerId, settleOpts) {
    const txId = Number(ledgerId || 0);
    if (!txId) return { charged: 0, balance_after: 0, billing_mode: "fixed" };
    const opts = settleOpts || {};
    const usage = opts.usage && typeof opts.usage === "object" ? opts.usage : null;
    const currentRates = this.getBillingRates();
    const now = new Date().toISOString();

    return runInTransaction(this.db, () => {
      const orig = this.db.prepare("SELECT * FROM credit_ledger WHERE id = ?").get(txId);
      if (!orig) return { charged: 0, balance_after: 0, billing_mode: currentRates.kimi_billing_mode };
      const prevMeta = parseJsonObject(orig.meta_json, {});
      const rates = prevMeta.billing_rates_snapshot || currentRates;
      const settlementProvider = String(opts.provider || orig.provider || "kimi").trim().toLowerCase() === "scoring_llm" ? "scoring_llm" : "kimi";
      const activeMode = settlementProvider === "scoring_llm" ? rates.llm_scoring_billing_mode : rates.kimi_billing_mode;
      const activePer1k = Math.max(0.1, Number((settlementProvider === "scoring_llm" ? rates.llm_scoring_credits_per_1k_tokens : rates.kimi_credits_per_1k_tokens) || 1));
      const settlementDelta = Number(this.db.prepare("SELECT COALESCE(SUM(delta), 0) AS delta FROM credit_ledger WHERE original_ledger_id = ? AND action_type IN ('token_settle_extra', 'token_settle_refund', 'scoring_settle_refund')").get(txId).delta);
      const precharged = Math.max(0, Math.abs(Number(orig.delta || 0)) - settlementDelta);
      const payerId = this.ledgerPayer(orig);
      const tenant = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(payerId);
      let balance = Number(tenant ? tenant.credits_balance : 0);
      if (this.db.prepare("SELECT id FROM credit_ledger WHERE original_ledger_id = ? AND action_type = 'refund'").get(txId)) {
        throw authError("此笔扣费已退款，不能再次结算。", 409, "CHARGE_ALREADY_REFUNDED");
      }
      if (prevMeta.settlement_result && prevMeta.settlement_result.settlement_status !== "pending_budget") return prevMeta.settlement_result;

      const totalTokens = usage ? Number(usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0))) : 0;
      const modelName = String(opts.model || "");
      const mult = Number((rates.model_multipliers && modelName && rates.model_multipliers[modelName]) || 1);
      const validMult = Number.isFinite(mult) && mult > 0 ? mult : 1;

      const enrichedMeta = Object.assign({}, prevMeta, {
        model: modelName,
        channel_name: String(opts.channelName || ""),
        billing_mode: activeMode,
        usage: usage || null
      });
      const finishSettlement = (result) => {
        enrichedMeta.settlement_result = result;
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(enrichedMeta), txId);
        return result;
      };

      if ((activeMode !== "token" && prevMeta.settlement_result?.settlement_status !== "pending_budget") || totalTokens <= 0) {
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(enrichedMeta), txId);
        return finishSettlement({ charged: precharged, balance_after: balance, billing_mode: "fixed" });
      }

      const per1k = activePer1k;
      const actualCost = prevMeta.settlement_result?.settlement_status === "pending_budget" && Number.isSafeInteger(prevMeta.actual_cost)
        ? prevMeta.actual_cost : Math.max(1, Math.ceil((totalTokens / 1000) * per1k * validMult));
      enrichedMeta.actual_cost = actualCost;
      enrichedMeta.model_multiplier = validMult;
      this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(enrichedMeta), txId);

      const diff = actualCost - precharged;
      if (diff === 0) {
        this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = 0 WHERE id = ?").run(txId);
        return finishSettlement({ charged: actualCost, balance_after: balance, billing_mode: "token" });
      }

      const origDate = getQuotaDateString(orig.created_at);
      if (diff > 0) {
        let extraDeduct = Math.min(balance, diff);
        if (prevMeta.api_token_id) {
          const token = this.db.prepare("SELECT * FROM api_tokens WHERE id = ? AND tenant_id = ? AND user_id = ?")
            .get(Number(prevMeta.api_token_id), Number(orig.tenant_id), Number(orig.user_id));
          const usable = token && Number(token.is_active) === 1 && (!token.expires_at || Date.parse(token.expires_at) > Date.now());
          const remaining = usable ? (token.max_credits === null ? extraDeduct : Math.max(0, Number(token.max_credits) - Number(token.used_credits || 0))) : 0;
          extraDeduct = Math.min(extraDeduct, remaining);
        }
        if (extraDeduct > 0) {
          balance -= extraDeduct;
          this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?")
            .run(balance, now, payerId);
          if (prevMeta.api_token_id) {
            this.db.prepare("UPDATE api_tokens SET used_credits = used_credits + ? WHERE id = ?")
              .run(extraDeduct, Number(prevMeta.api_token_id));
          }
          this.db.prepare(
            "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at) "
            + "VALUES (?, ?, ?, ?, 'token_settle_extra', ?, ?, ?, ?, ?)"
          ).run(
            Number(orig.tenant_id),
            orig.user_id || null,
            -extraDeduct,
            balance,
            settlementProvider,
            "settle:" + txId,
            orig.request_id || null,
            JSON.stringify({ billing_tenant_id: payerId, total_tokens: totalTokens, model: modelName, original_ledger_id: txId, api_token_id: prevMeta.api_token_id || null }),
            now
          );
          this.db.prepare(
            "UPDATE daily_usage_counters SET credits_spent = credits_spent + ? WHERE tenant_id = ? AND usage_date = ?"
          ).run(extraDeduct, Number(orig.tenant_id), origDate);
        }
        const origUser = orig.user_id ? this.db.prepare("SELECT role FROM users WHERE id = ?").get(Number(orig.user_id)) : null;
        const adminExempt = Boolean(origUser && origUser.role === "admin" && !prevMeta.api_token_id);
        const outstanding = adminExempt ? 0 : (diff - extraDeduct);
        this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = ? WHERE id = ?").run(outstanding, txId);
        return finishSettlement({ charged: precharged + extraDeduct, balance_after: balance, billing_mode: "token", outstanding_credits: outstanding, settlement_status: outstanding ? "pending_budget" : "settled" });
      }

      // Partial refund when actual token usage costs less than pre-charged deposit
      const refundDiff = precharged - actualCost;
      balance += refundDiff;
      this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?")
        .run(balance, now, payerId);
      this.db.prepare(
        "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at) "
        + "VALUES (?, ?, ?, ?, 'token_settle_refund', ?, ?, ?, ?, ?)"
      ).run(
        Number(orig.tenant_id),
        orig.user_id || null,
        refundDiff,
        balance,
        settlementProvider,
        "settle:" + txId,
        orig.request_id || null,
        JSON.stringify({ billing_tenant_id: payerId, total_tokens: totalTokens, model: modelName, original_ledger_id: txId, api_token_id: prevMeta.api_token_id || null }),
        now
      );
      this.db.prepare(
        "UPDATE daily_usage_counters SET credits_spent = MAX(0, credits_spent - ?) WHERE tenant_id = ? AND usage_date = ?"
      ).run(refundDiff, Number(orig.tenant_id), origDate);
      if (prevMeta.api_token_id) {
        this.db.prepare("UPDATE api_tokens SET used_credits = MAX(0, used_credits - ?) WHERE id = ? AND tenant_id = ?")
          .run(refundDiff, Number(prevMeta.api_token_id), Number(orig.tenant_id));
      }
      return finishSettlement({ charged: actualCost, balance_after: balance, billing_mode: "token" });
    });
  }

  /** Record settled succeeded LLM scoring item count directly (used for 0-credit LLM models). */
  recordLlmScoringUsage(tenantId, succeededCount, dateOverride) {
    const tid = Number(tenantId || 0);
    const inc = Math.max(0, Math.floor(Number(succeededCount || 0)));
    if (!tid || inc <= 0) return;
    const usageDate = dateOverride || getQuotaDateString();
    runInTransaction(this.db, () => {
      this.db.prepare(
        "INSERT OR IGNORE INTO daily_usage_counters (tenant_id, usage_date, scored_count, collected_count, image_edit_count, toolbox_count, tuba_calls, kimi_calls, llm_scoring_calls, credits_spent) "
        + "VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0)"
      ).run(tid, usageDate);
      this.db.prepare(
        "UPDATE daily_usage_counters SET llm_scoring_calls = llm_scoring_calls + ? WHERE tenant_id = ? AND usage_date = ?"
      ).run(inc, tid, usageDate);
    });
  }

  /** Idempotently settle a single or batched general-LLM scoring reservation across fixed or token billing modes. */
  settleLlmScoringCharge(ledgerId, settleOpts) {
    const txId = Number(ledgerId || 0);
    if (!txId) return { charged: 0, refunded: 0, balance_after: 0, billing_mode: "fixed", settlement_status: "noop" };
    const opts = settleOpts && typeof settleOpts === "object" ? settleOpts : {};
    const currentRates = this.getBillingRates();
    const now = new Date().toISOString();

    return runInTransaction(this.db, () => {
      const orig = this.db.prepare("SELECT * FROM credit_ledger WHERE id = ?").get(txId);
      if (!orig) return { charged: 0, refunded: 0, balance_after: 0, billing_mode: currentRates.llm_scoring_billing_mode, settlement_status: "missing" };
      const prevMeta = parseJsonObject(orig.meta_json, {});
      const rates = prevMeta.billing_rates_snapshot || currentRates;
      if (this.db.prepare("SELECT id FROM credit_ledger WHERE original_ledger_id = ? AND action_type = 'refund'").get(txId)) {
        return { charged: 0, refunded: Math.abs(Number(orig.delta || 0)), balance_after: Number(orig.balance_after || 0), billing_mode: rates.llm_scoring_billing_mode, settlement_status: "refunded" };
      }
      if (prevMeta.settlement_result && prevMeta.settlement_result.settlement_status !== "pending_budget") {
        return prevMeta.settlement_result;
      }

      const settlementDelta = Number(this.db.prepare("SELECT COALESCE(SUM(delta), 0) AS delta FROM credit_ledger WHERE original_ledger_id = ? AND action_type IN ('token_settle_extra', 'token_settle_refund', 'scoring_settle_refund')").get(txId).delta);
      const precharged = Math.max(0, Math.abs(Number(orig.delta || 0)) - settlementDelta);
      const payerId = this.ledgerPayer(orig);
      const tenant = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(payerId);
      let balance = Number(tenant ? tenant.credits_balance : 0);

      const totalItems = Math.max(1, Math.floor(Number(opts.totalItems ?? prevMeta.item_count ?? 1)));
      const succeededCount = Math.max(0, Math.floor(Number(opts.succeededCount ?? 0)));
      const uncertainCount = Math.max(0, Math.floor(Number(opts.uncertainCount ?? 0)));
      const billableCount = opts.billableCount !== undefined
        ? Math.max(0, Math.min(totalItems, Math.floor(Number(opts.billableCount))))
        : Math.min(totalItems, succeededCount + uncertainCount);
      const refundedItems = Math.max(0, totalItems - billableCount);
      const billingMode = (opts.billingMode || prevMeta.billing_mode || rates.llm_scoring_billing_mode) === "token" ? "token" : "fixed";
      const unitCost = Math.max(0, Math.floor(Number(opts.unitCost ?? prevMeta.unit_cost ?? rates.llm_scoring_cost ?? 0)));
      const usage = opts.usage && typeof opts.usage === "object" ? opts.usage : null;
      const rawBreakdown = Array.isArray(opts.usageByModel) ? opts.usageByModel : [];
      const modelAggMap = new Map();
      for (const row of rawBreakdown) {
        if (!row || typeof row !== "object") continue;
        const pTok = Math.max(0, Number(row.prompt_tokens || 0));
        const cTok = Math.max(0, Number(row.completion_tokens || 0));
        const tTok = Math.max(0, Number(row.total_tokens !== undefined ? row.total_tokens : (pTok + cTok)));
        if (tTok <= 0) continue;
        const mKey = String(row.model || opts.model || prevMeta.model || "").trim();
        const prevRow = modelAggMap.get(mKey) || { model: mKey, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
        prevRow.prompt_tokens += pTok;
        prevRow.completion_tokens += cTok;
        prevRow.total_tokens += tTok;
        modelAggMap.set(mKey, prevRow);
      }
      const normalizedBreakdown = Array.from(modelAggMap.values()).sort((a, b) => String(a.model).localeCompare(String(b.model)));
      const breakdownTotalTokens = normalizedBreakdown.reduce((sum, r) => sum + Number(r.total_tokens || 0), 0);
      const scalarTotalTokens = usage ? Number(usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0))) : 0;
      const totalTokens = breakdownTotalTokens > 0 ? breakdownTotalTokens : scalarTotalTokens;
      const modelName = normalizedBreakdown.length === 1
        ? normalizedBreakdown[0].model
        : String(opts.model || prevMeta.model || "");
      const resolveMultiplier = (name) => {
        const raw = Number((rates.model_multipliers && name && rates.model_multipliers[name]) || 1);
        return Number.isFinite(raw) && raw > 0 ? raw : 1;
      };
      const validMult = resolveMultiplier(modelName);
      const origDate = getQuotaDateString(orig.created_at);
      const reconcileUsageCounter = (actualSucceeded) => {
        if (prevMeta.usage_counter_recorded !== undefined) return Number(prevMeta.usage_counter_recorded);
        const cleanSucceeded = Math.max(0, Math.floor(Number(actualSucceeded || 0)));
        if (prevMeta.usage_counter_deferred) {
          if (cleanSucceeded > 0) {
            this.db.prepare(
              "INSERT OR IGNORE INTO daily_usage_counters (tenant_id, usage_date, scored_count, collected_count, image_edit_count, toolbox_count, tuba_calls, kimi_calls, llm_scoring_calls, credits_spent) "
              + "VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0)"
            ).run(Number(orig.tenant_id), origDate);
            this.db.prepare(
              "UPDATE daily_usage_counters SET llm_scoring_calls = llm_scoring_calls + ? WHERE tenant_id = ? AND usage_date = ?"
            ).run(cleanSucceeded, Number(orig.tenant_id), origDate);
          }
        } else {
          const excess = Math.max(0, totalItems - cleanSucceeded);
          if (excess > 0) {
            this.db.prepare(
              "UPDATE daily_usage_counters SET llm_scoring_calls = MAX(0, llm_scoring_calls - ?) WHERE tenant_id = ? AND usage_date = ?"
            ).run(excess, Number(orig.tenant_id), origDate);
          }
        }
        return cleanSucceeded;
      };

      if (billableCount <= 0) {
        const recorded = reconcileUsageCounter(0);
        const refundReason = String(opts.reason || (Number(opts.cancelledCount || 0) > 0 ? "llm_scoring_cancelled" : "llm_scoring_failed"));
        const nextMeta = Object.assign({}, prevMeta, {
          usage_counter_recorded: recorded,
          billable_items: 0,
          succeeded_items: 0,
          uncertain_items: 0,
          refunded_items: totalItems,
          actual_cost: 0
        });
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(nextMeta), txId);
        const ref = this.refundCredits(txId, refundReason);
        const result = {
          charged: 0,
          refunded: Number(ref.amount || 0),
          balance_after: ref.refunded ? Number(ref.balance_after) : balance,
          billing_mode: billingMode,
          settlement_status: "refunded"
        };
        nextMeta.settlement_result = result;
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(nextMeta), txId);
        return result;
      }

      let finalCost;
      let usageBreakdownMeta = null;
      if (billingMode === "token" && totalTokens > 0) {
        const per1k = Math.max(0.1, Number(rates.llm_scoring_credits_per_1k_tokens || 1));
        if (normalizedBreakdown.length > 0) {
          let weightedSum = 0;
          usageBreakdownMeta = normalizedBreakdown.map((row) => {
            const m = resolveMultiplier(row.model);
            const rawCredits = (Number(row.total_tokens) / 1000) * per1k * m;
            weightedSum += rawCredits;
            return {
              model: row.model,
              prompt_tokens: row.prompt_tokens,
              completion_tokens: row.completion_tokens,
              total_tokens: row.total_tokens,
              multiplier: m,
              weighted_credits: Math.round(rawCredits * 1000000) / 1000000
            };
          });
          const stableWeighted = Math.round(weightedSum * 1e9) / 1e9;
          const tokenBased = Math.max(1, Math.ceil(stableWeighted));
          finalCost = tokenBased + Math.max(0, uncertainCount * unitCost);
        } else {
          const stableWeighted = Math.round(((totalTokens / 1000) * per1k * validMult) * 1e9) / 1e9;
          const tokenBased = Math.max(1, Math.ceil(stableWeighted));
          finalCost = tokenBased + Math.max(0, uncertainCount * unitCost);
        }
      } else {
        finalCost = Math.max(0, billableCount * unitCost);
      }

      const recordedUsage = reconcileUsageCounter(succeededCount);
      const enrichedMeta = Object.assign({}, prevMeta, {
        model: modelName,
        channel_name: String(opts.channelName || prevMeta.channel_name || ""),
        billing_mode: billingMode,
        usage: usage || (breakdownTotalTokens > 0 ? {
          prompt_tokens: normalizedBreakdown.reduce((s, r) => s + r.prompt_tokens, 0),
          completion_tokens: normalizedBreakdown.reduce((s, r) => s + r.completion_tokens, 0),
          total_tokens: breakdownTotalTokens
        } : (prevMeta.usage || null)),
        usage_breakdown: usageBreakdownMeta || prevMeta.usage_breakdown || null,
        billable_items: billableCount,
        succeeded_items: succeededCount,
        uncertain_items: uncertainCount,
        refunded_items: refundedItems,
        actual_cost: finalCost,
        model_multiplier: validMult,
        usage_counter_recorded: recordedUsage
      });
      const finishSettlement = (result) => {
        enrichedMeta.settlement_result = result;
        this.db.prepare("UPDATE credit_ledger SET meta_json = ? WHERE id = ?").run(JSON.stringify(enrichedMeta), txId);
        return result;
      };

      const diff = finalCost - precharged;
      if (diff === 0) {
        this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = 0 WHERE id = ?").run(txId);
        return finishSettlement({ charged: finalCost, refunded: 0, balance_after: balance, billing_mode: billingMode, settlement_status: "settled" });
      }
      if (diff > 0) {
        let extraDeduct = Math.min(balance, diff);
        if (prevMeta.api_token_id) {
          const token = this.db.prepare("SELECT * FROM api_tokens WHERE id = ? AND tenant_id = ? AND user_id = ?")
            .get(Number(prevMeta.api_token_id), Number(orig.tenant_id), Number(orig.user_id));
          const usable = token && Number(token.is_active) === 1 && (!token.expires_at || Date.parse(token.expires_at) > Date.now());
          const remaining = usable ? (token.max_credits === null ? extraDeduct : Math.max(0, Number(token.max_credits) - Number(token.used_credits || 0))) : 0;
          extraDeduct = Math.min(extraDeduct, remaining);
        }
        if (extraDeduct > 0) {
          balance -= extraDeduct;
          this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?").run(balance, now, payerId);
          if (prevMeta.api_token_id) {
            this.db.prepare("UPDATE api_tokens SET used_credits = used_credits + ? WHERE id = ?").run(extraDeduct, Number(prevMeta.api_token_id));
          }
          this.db.prepare(
            "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at) "
            + "VALUES (?, ?, ?, ?, 'token_settle_extra', 'scoring_llm', ?, ?, ?, ?)"
          ).run(
            Number(orig.tenant_id),
            orig.user_id || null,
            -extraDeduct,
            balance,
            "settle:" + txId,
            orig.request_id || null,
            JSON.stringify({ billing_tenant_id: payerId, total_tokens: totalTokens, model: modelName, original_ledger_id: txId, api_token_id: prevMeta.api_token_id || null }),
            now
          );
          this.db.prepare(
            "UPDATE daily_usage_counters SET credits_spent = credits_spent + ? WHERE tenant_id = ? AND usage_date = ?"
          ).run(extraDeduct, Number(orig.tenant_id), origDate);
        }
        const origUser = orig.user_id ? this.db.prepare("SELECT role FROM users WHERE id = ?").get(Number(orig.user_id)) : null;
        const adminExempt = Boolean(origUser && origUser.role === "admin" && !prevMeta.api_token_id);
        const outstanding = adminExempt ? 0 : (diff - extraDeduct);
        this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = ? WHERE id = ?").run(outstanding, txId);
        return finishSettlement({
          charged: precharged + extraDeduct,
          refunded: 0,
          balance_after: balance,
          billing_mode: billingMode,
          outstanding_credits: outstanding,
          settlement_status: outstanding ? "pending_budget" : "settled"
        });
      }

      const refundDiff = precharged - finalCost;
      const refundAction = billingMode === "token" && refundedItems === 0 ? "token_settle_refund" : "scoring_settle_refund";
      balance += refundDiff;
      this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?").run(balance, now, payerId);
      this.db.prepare(
        "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, request_id, meta_json, created_at) "
        + "VALUES (?, ?, ?, ?, ?, 'scoring_llm', ?, ?, ?, ?)"
      ).run(
        Number(orig.tenant_id),
        orig.user_id || null,
        refundDiff,
        balance,
        refundAction,
        "settle:" + txId,
        orig.request_id || null,
        JSON.stringify({
          billing_tenant_id: payerId,
          total_tokens: totalTokens,
          refunded_items: refundedItems,
          model: modelName,
          original_ledger_id: txId,
          api_token_id: prevMeta.api_token_id || null
        }),
        now
      );
      this.db.prepare(
        "UPDATE daily_usage_counters SET credits_spent = MAX(0, credits_spent - ?) WHERE tenant_id = ? AND usage_date = ?"
      ).run(refundDiff, Number(orig.tenant_id), origDate);
      if (prevMeta.api_token_id) {
        this.db.prepare("UPDATE api_tokens SET used_credits = MAX(0, used_credits - ?) WHERE id = ? AND tenant_id = ?")
          .run(refundDiff, Number(prevMeta.api_token_id), Number(orig.tenant_id));
      }
      this.db.prepare("UPDATE credit_ledger SET settlement_outstanding = 0 WHERE id = ?").run(txId);
      return finishSettlement({
        charged: finalCost,
        refunded: refundDiff,
        balance_after: balance,
        billing_mode: billingMode,
        settlement_status: "settled"
      });
    });
  }

  adjustTenantCredits(tenantId, delta, note, adminUserId) {
    const amount = Math.floor(Number(delta || 0));
    if (!Number.isFinite(amount) || amount === 0) {
      throw authError("积分变动值不能为 0。", 400, "INVALID_CREDIT_DELTA");
    }
    const now = new Date().toISOString();
    return runInTransaction(this.db, () => {
      const payerId = this.resolveBillingTenantId(tenantId);
      const tenant = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(payerId);
      if (!tenant) throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
      const current = Number(tenant.credits_balance || 0);
      const nextBalance = Math.max(0, current + amount);
      const actualDelta = nextBalance - current;
      this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?").run(nextBalance, now, payerId);
      this.db.prepare(
        "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, meta_json, created_at) "
        + "VALUES (?, ?, ?, ?, ?, 'admin', 'admin_adjust', ?, ?)"
      ).run(
        Number(tenantId),
        adminUserId || null,
        actualDelta,
        nextBalance,
        actualDelta >= 0 ? "topup" : "admin_deduct",
        JSON.stringify({ billing_tenant_id: payerId, note: String(note || (actualDelta >= 0 ? "管理员充值" : "管理员扣减")) }),
        now
      );
      this.services.audit.writeAuditLog({
        tenantId: Number(tenantId),
        userId: adminUserId || null,
        action: "admin_credit_adjust",
        resource: "tenant:" + tenantId,
        meta: { delta: actualDelta, balance_after: nextBalance, note: String(note || "") }
      });
      return { tenant_id: Number(tenantId), billing_tenant_id: payerId, delta: actualDelta, balance: nextBalance };
    });
  }

  listCreditLedger(tenantId, limit) {
    return this.queryCreditLedger(tenantId, { limit: limit }).items;
  }

  creditLedgerScope(tenantId, scopeMode) {
    const tid = Number(tenantId);
    if (String(scopeMode || "").toLowerCase() === "actor") {
      return { sql: "cl.tenant_id = ?", params: [tid] };
    }
    const tenant = this.db.prepare("SELECT parent_tenant_id FROM tenants WHERE id = ?").get(tid);
    const isMainOrRoot = !tenant || !tenant.parent_tenant_id;
    return isMainOrRoot
      ? {
        sql: "(cl.payer_tenant_id = ? AND NOT (cl.action_type = 'pool_migration' AND cl.tenant_id != ?))",
        params: [tid, tid]
      }
      : { sql: "cl.tenant_id = ?", params: [tid] };
  }

  queryCreditLedger(tenantId, options) {
    const opts = options && typeof options === "object" ? options : {};
    const safeLimit = Math.max(1, Math.min(200, Number(opts.limit || 40)));
    const safeOffset = Math.max(0, Math.floor(Number(opts.offset || 0)));
    const { sql: scope, params: scopeParams } = this.creditLedgerScope(tenantId, opts.scope_mode);
    const where = [scope];
    const params = [...scopeParams];
    const sumWhere = [scope];
    const sumParams = [...scopeParams];

    if (opts.action_type && String(opts.action_type).trim()) {
      where.push("cl.action_type = ?");
      params.push(String(opts.action_type).trim());
    }
    if (opts.provider && String(opts.provider).trim()) {
      where.push("cl.provider = ?");
      params.push(String(opts.provider).trim());
    }
    if (opts.direction === "in") {
      where.push("cl.delta > 0");
    } else if (opts.direction === "out") {
      where.push("cl.delta < 0");
    }

    const range = resolveDateRange({
      date: opts.date,
      date_from: opts.date_from,
      date_to: opts.date_to,
      start_at: opts.start_at,
      end_at: opts.end_at,
      minutes: opts.minutes
    }, null);
    if (range.startIso) {
      where.push("cl.created_at >= ?");
      params.push(range.startIso);
      sumWhere.push("cl.created_at >= ?");
      sumParams.push(range.startIso);
    }
    if (range.endIso) {
      where.push("cl.created_at < ?");
      params.push(range.endIso);
      sumWhere.push("cl.created_at < ?");
      sumParams.push(range.endIso);
    }
    if (opts.q && String(opts.q).trim()) {
      const kw = "%" + String(opts.q).trim().toLowerCase() + "%";
      where.push("(LOWER(COALESCE(cl.action_type, '')) LIKE ? OR LOWER(COALESCE(cl.provider, '')) LIKE ? OR LOWER(COALESCE(cl.resource, '')) LIKE ? OR LOWER(COALESCE(cl.meta_json, '')) LIKE ?)");
      params.push(kw, kw, kw, kw);
    }

    const fromSql = "FROM credit_ledger cl LEFT JOIN users u ON u.id = cl.user_id ";
    const whereSql = "WHERE " + where.join(" AND ");
    const countRow = this.db.prepare(
      "SELECT COUNT(*) AS total " + fromSql + whereSql
    ).get(...params);

    const rows = this.db.prepare(
      "SELECT cl.*, u.username " + fromSql + whereSql + " ORDER BY cl.id DESC LIMIT ? OFFSET ?"
    ).all(...params, safeLimit, safeOffset);

    const summaryRow = this.db.prepare(
      "SELECT "
      + "COALESCE(SUM(CASE WHEN delta > 0 AND action_type NOT IN ('refund', 'token_settle_refund', 'scoring_settle_refund', 'pool_migration', 'group_transfer_in', 'group_transfer_out') THEN delta ELSE 0 END), 0) AS total_in, "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN ABS(delta) ELSE 0 END), 0) AS total_out, "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND (LOWER(COALESCE(provider, '')) LIKE '%tuba%' OR action_type IN ('image_edit', 'toolbox_page', 'toolbox_retry', 'canvas_run', 'direct_image', 'tuba_image')) THEN ABS(delta) ELSE 0 END), 0) AS tuba_out, "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND (LOWER(COALESCE(provider, '')) = 'scoring_llm' OR action_type IN ('llm_scoring', 'llm_rescore', 'llm_rescore_batch')) THEN ABS(delta) ELSE 0 END), 0) AS llm_scoring_out, "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND NOT (LOWER(COALESCE(provider, '')) LIKE '%tuba%' OR action_type IN ('image_edit', 'toolbox_page', 'toolbox_retry', 'canvas_run', 'direct_image', 'tuba_image')) AND (LOWER(COALESCE(provider, '')) LIKE '%kimi%' OR action_type IN ('kimi_brief', 'kimi_listing', 'kimi_compliance', 'kimi_text', 'listing_generate', 'prompt_brief', 'canvas_plan')) THEN ABS(delta) ELSE 0 END), 0) AS kimi_out, "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND action_type = 'admin_deduct' THEN ABS(delta) ELSE 0 END), 0) AS admin_deduct_out, "
      + "COALESCE(SUM(CASE WHEN delta > 0 AND action_type IN ('refund', 'token_settle_refund', 'scoring_settle_refund') THEN delta ELSE 0 END), 0) AS total_refund, "
      + "COALESCE(SUM(CASE WHEN action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN 1 ELSE 0 END), 0) AS tx_count "
      + "FROM credit_ledger cl WHERE " + sumWhere.join(" AND ")
    ).get(...sumParams);

    const mapRow = (r) => {
      const meta = parseJsonObject(r.meta_json, {});
      const deltaNum = Number(r.delta || 0);
      const balAfter = Number(r.balance_after || 0);
      const ts = Date.parse(String(r.created_at || ""));
      return {
        id: Number(r.id),
        _sort_ts: Number.isFinite(ts) ? ts : 0,
        _sort_kind: 0,
        _sort_id: Number(r.id),
        record_kind: "credit",
        is_free: false,
        tenant_id: Number(r.tenant_id),
        billing_tenant_id: this.ledgerPayer(r),
        customer_pk: r.username || meta.actor_username || "system",
        username: r.username || meta.actor_username || "system",
        delta: deltaNum,
        balance_before: balAfter - deltaNum,
        balance_after: balAfter,
        action_type: r.action_type,
        action_label: formatActionLabel(r.action_type),
        provider: r.provider || "",
        resource: r.resource || "",
        summary: formatLedgerSummary(r, meta),
        request_id: r.request_id || "",
        meta: meta,
        created_at: r.created_at
      };
    };

    const windowRows = this.db.prepare(
      "SELECT cl.*, u.username " + fromSql + whereSql + " ORDER BY cl.id DESC LIMIT 600"
    ).all(...params);
    const allEvents = groupLedgerIntoBusinessEvents(windowRows.map(mapRow));

    const total = Number(countRow && countRow.total || 0);
    const totalIn = Number(summaryRow && summaryRow.total_in || 0);
    const totalOut = Number(summaryRow && summaryRow.total_out || 0);
    const totalRefund = Number(summaryRow && summaryRow.total_refund || 0);

    return {
      items: rows.map((r) => stripInternalSortFields(mapRow(r))),
      events: allEvents.slice(safeOffset, safeOffset + safeLimit),
      events_total: allEvents.length,
      total: total,
      limit: safeLimit,
      offset: safeOffset,
      has_more: (safeOffset + rows.length) < total,
      range: {
        start_iso: range.startIso,
        end_iso: range.endIso,
        date_from: range.date_from,
        date_to: range.date_to,
        start_at: range.start_at,
        end_at: range.end_at,
        window_minutes: range.window_minutes,
        is_precise: range.is_precise
      },
      summary: {
        total_in: totalIn,
        total_out: totalOut,
        tuba_out: Number(summaryRow && summaryRow.tuba_out || 0),
        kimi_out: Number(summaryRow && summaryRow.kimi_out || 0),
        llm_scoring_out: Number(summaryRow && summaryRow.llm_scoring_out || 0),
        admin_deduct_out: Number(summaryRow && summaryRow.admin_deduct_out || 0),
        total_refund: totalRefund,
        net_spent: Math.max(0, totalOut - totalRefund),
        tx_count: Number(summaryRow && summaryRow.tx_count || 0),
        refund_rate_pct: totalOut > 0 ? Number(((totalRefund / totalOut) * 100).toFixed(1)) : 0
      }
    };
  }

  getQuotaAndBillingSummary(tenantId, userId, queryOptions) {
    const user = userId
      ? this.db.prepare("SELECT id, tenant_id, username, role, status, created_at, last_login_at FROM users WHERE id = ?").get(Number(userId))
      : this.db.prepare("SELECT id, tenant_id, username, role, status, created_at, last_login_at FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1").get(Number(tenantId));
    const policy = this.services.policy.resolveTenantPolicy(tenantId, {
      allowSuspended: Boolean(queryOptions && queryOptions.allowSuspended)
    });
    const usage = this.getDailyUsage(tenantId);
    const activeDevRow = user
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ? AND revoked_at IS NULL").get(Number(user.id))
      : this.db.prepare("SELECT COUNT(*) AS cnt FROM user_devices WHERE tenant_id = ? AND revoked_at IS NULL").get(Number(tenantId));
    const activeDevices = Number(activeDevRow && activeDevRow.cnt || 0);
    const ledgerPage = this.queryCreditLedger(tenantId, queryOptions);
    const isAdmin = Boolean(user && user.role === "admin");
    const isSub = Boolean(policy.group && policy.group.is_sub_account);

    const buildQuotaEntry = (used, limit, label, unit) => {
      const u = Math.max(0, Number(used || 0));
      const l = Math.max(0, Number(limit || 0));
      return {
        label: label,
        unit: unit,
        used: u,
        limit: l,
        remaining: l > 0 ? Math.max(0, l - u) : 0,
        percent: l > 0 ? Math.min(100, Math.round((u / l) * 100)) : 0
      };
    };

    return {
      account: {
        user_id: user ? Number(user.id) : null,
        tenant_id: Number(tenantId),
        username: user ? user.username : policy.tenant.name,
        role: user ? user.role : "owner",
        class: policy.tenant.class,
        account_class: policy.tenant.account_class,
        account_type: policy.tenant.account_type,
        is_admin: isAdmin,
        is_sub_account: isSub,
        can_manage_group: Boolean(!isSub && user && user.role === "owner"),
        can_redeem: !isSub,
        group: policy.group
      },
      subscription: policy.subscription,
      features: policy.features,
      limits: policy.limits,
      balance: policy.credits.balance,
      shared_pool: policy.credits.shared_pool,
      billing_tenant_id: policy.credits.billing_tenant_id,
      rates: policy.credits.rates,
      usage_today: usage,
      active_devices: activeDevices,
      quotas: {
        scored: buildQuotaEntry(usage.scored_count, policy.limits.daily_score_limit, "今日 AI 打分", "件"),
        collected: buildQuotaEntry(usage.collected_count, policy.limits.daily_collect_limit, "今日商品采集", "件"),
        devices: buildQuotaEntry(activeDevices, policy.limits.max_devices, "在线设备数", "台"),
        tuba_calls: { label: "今日 AI 生图/修图", unit: "次", used: Number(usage.tuba_calls || 0) },
        kimi_calls: { label: "今日 AI 写作", unit: "次", used: Number(usage.kimi_calls || 0) },
        llm_scoring_calls: { label: "今日通用 LLM 打分", unit: "件", used: Number(usage.llm_scoring_calls || 0) },
        image_edit_count: { label: "今日单图 Edits", unit: "次", used: Number(usage.image_edit_count || 0) },
        toolbox_count: { label: "今日工具箱批量生图", unit: "张", used: Number(usage.toolbox_count || 0) },
        credits_spent: { label: "今日消费积分", unit: "积分", used: Number(usage.credits_spent || 0) },
        rpm_limit: Number(policy.limits.rpm_limit || 0)
      },
      summary: ledgerPage.summary,
      pagination: {
        total: ledgerPage.total,
        limit: ledgerPage.limit,
        offset: ledgerPage.offset,
        has_more: ledgerPage.has_more
      },
      ledger: ledgerPage.items
    };
  }

  estimateCredits(tenantId, userId, input) {
    const opts = input && typeof input === "object" ? input : {};
    const action = String(opts.action || "toolbox_batch").trim().toLowerCase();
    const count = Math.max(1, Math.min(100, Math.floor(Number(opts.count || 1))));
    const policy = this.services.policy.resolveTenantPolicy(tenantId);
    const rates = policy.credits.rates;
    const balance = Number(policy.credits.balance || 0);
    const user = userId ? this.db.prepare("SELECT role FROM users WHERE id = ?").get(Number(userId)) : null;
    const isAdmin = Boolean(user && user.role === "admin");

    let provider = "tuba";
    let unitCost = Number(rates.tuba_image_cost || 0);
    let billingMode = "fixed";
    let isDeposit = false;
    let label = "图片生成/编辑";

    if (action === "canvas_plan" || action === "studio_plan") {
      provider = "kimi";
      unitCost = Number(rates.canvas_plan_cost ?? rates.kimi_brief_cost ?? 2);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "画布 AI 推理规划";
    } else if (action === "toolbox_brief" || action === "kimi_brief") {
      provider = "kimi";
      unitCost = Number(rates.kimi_brief_cost || 0);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "AI 帮写优化";
    } else if (action === "toolbox_listing" || action === "kimi_listing") {
      provider = "kimi";
      unitCost = Number(rates.kimi_listing_cost || 0);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "一键生成 Listing";
    } else if (action === "toolbox_compliance" || action === "kimi_compliance") {
      provider = "kimi";
      unitCost = Number(rates.kimi_listing_cost || 0);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "AI 合规体检与脱敏改写";
    } else if (action === "llm_scoring" || action === "llm_rescore" || action === "llm_rescore_batch") {
      provider = "scoring_llm";
      unitCost = Number(rates.llm_scoring_cost ?? 1);
      billingMode = rates.llm_scoring_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = action === "llm_rescore" ? "通用 LLM 单品重测" : "通用 LLM 选品打分";
    } else if (action === "image_edit" || action === "direct_image") {
      label = "单图 AI 编辑";
    } else if (action === "sku_blend") {
      label = "SKU 溶图";
    } else {
      label = "工具箱套图/分镜批量";
    }

    const effectiveCount = provider === "kimi" ? 1 : count;
    const estimatedCredits = Math.max(0, unitCost * effectiveCount);
    const sufficient = isAdmin || estimatedCredits === 0 || balance >= estimatedCredits;
    const shortfall = sufficient ? 0 : (estimatedCredits - balance);
    const balanceAfter = isAdmin ? Math.max(0, balance - estimatedCredits) : Math.max(0, balance - estimatedCredits);

    return {
      action: action,
      label: label,
      provider: provider,
      count: effectiveCount,
      unit_cost: unitCost,
      estimated_credits: estimatedCredits,
      billing_mode: billingMode,
      is_deposit: isDeposit,
      credits_per_1k_tokens: Number(provider === "scoring_llm" ? (rates.llm_scoring_credits_per_1k_tokens || 1) : (rates.kimi_credits_per_1k_tokens || 2)),
      current_balance: balance,
      balance_after: balanceAfter,
      sufficient: sufficient,
      shortfall: shortfall,
      is_admin: isAdmin,
      rates: rates
    };
  }

  consumeDailyQuota(tenantId, counterColumn, amount, maxLimit) {
    const allowedCols = {
      scored_count: "今日 AI 打分额度已达上限",
      collected_count: "今日商品采集入库额度已达上限",
      image_edit_count: "今日 AI 修图额度已达上限",
      toolbox_count: "今日工具箱批量生图额度已达上限"
    };
    if (!Object.prototype.hasOwnProperty.call(allowedCols, counterColumn)) {
      throw new Error("Invalid quota counter column: " + String(counterColumn));
    }
    const delta = Math.max(0, Math.floor(Number(amount || 0)));
    const limit = Math.max(0, Math.floor(Number(maxLimit || 0)));
    if (delta === 0) {
      return this.getDailyUsage(tenantId);
    }
    const usageDate = getQuotaDateString();
    return runInTransaction(this.db, () => {
      this.db.prepare(
        "INSERT OR IGNORE INTO daily_usage_counters (tenant_id, usage_date, scored_count, collected_count, image_edit_count, toolbox_count) VALUES (?, ?, 0, 0, 0, 0)"
      ).run(Number(tenantId), usageDate);
      const updated = this.db.prepare(
        "UPDATE daily_usage_counters SET " + counterColumn + " = " + counterColumn + " + ? "
        + "WHERE tenant_id = ? AND usage_date = ? AND (" + counterColumn + " + ?) <= ?"
      ).run(delta, Number(tenantId), usageDate, delta, limit);
      if (!updated || updated.changes !== 1) {
        const current = this.getDailyUsage(tenantId);
        throw authError(
          allowedCols[counterColumn] + "（当前已用 " + current[counterColumn] + " / 上限 " + limit + "），请明日再试或联系管理员升级套餐。",
          429,
          "QUOTA_EXCEEDED",
          { counter: counterColumn, used: current[counterColumn], limit: limit, remaining: Math.max(0, limit - current[counterColumn]), requested: delta }
        );
      }
      return this.getDailyUsage(tenantId);
    });
  }

  releaseDailyQuota(tenantId, counterColumn, amount, usageDateOverride) {
    const allowedCols = new Set(["scored_count", "collected_count", "image_edit_count", "toolbox_count"]);
    if (!allowedCols.has(counterColumn)) {
      throw new Error("Invalid quota counter column: " + String(counterColumn));
    }
    const delta = Math.max(0, Math.floor(Number(amount || 0)));
    if (delta === 0) {
      return this.getDailyUsage(tenantId, usageDateOverride);
    }
    const usageDate = usageDateOverride && /^\d{4}-\d{2}-\d{2}$/.test(String(usageDateOverride).trim())
      ? String(usageDateOverride).trim()
      : getQuotaDateString();
    return runInTransaction(this.db, () => {
      this.db.prepare(
        "UPDATE daily_usage_counters SET " + counterColumn + " = MAX(0, " + counterColumn + " - ?) "
        + "WHERE tenant_id = ? AND usage_date = ?"
      ).run(delta, Number(tenantId), usageDate);
      return this.getDailyUsage(tenantId, usageDate);
    });
  }

  getTenantUsageAnalytics(tenantId, options, trafficLogs) {
    const opts = options && typeof options === "object" ? options : {};
    const rawRange = String(opts.range || "today").trim().toLowerCase();
    const range = rawRange === "7d" || rawRange === "30d" ? rawRange : "today";
    const rawCat = String(opts.category || "all").trim().toLowerCase();
    const category = ["image", "text", "scoring", "other", "collection"].indexOf(rawCat) >= 0 ? rawCat : "all";
    const dayCount = range === "30d" ? 30 : (range === "7d" ? 7 : 1);

    const policy = this.services.policy.resolveTenantPolicy(tenantId);
    const nowMs = Date.now();
    const dates = [];
    for (let offset = dayCount - 1; offset >= 0; offset -= 1) {
      dates.push(getQuotaDateString(nowMs - offset * 24 * 60 * 60 * 1000));
    }

    const bucketMap = new Map();
    if (range === "today") {
      for (let h = 0; h < 24; h += 1) {
        const hh = String(h).padStart(2, "0") + ":00";
        bucketMap.set(hh, { key: hh, label: hh, total: 0, success: 0, failed: 0, credits: 0, _latSum: 0, _latCnt: 0 });
      }
    } else {
      for (const d of dates) {
        bucketMap.set(d, { key: d, label: d.slice(5), total: 0, success: 0, failed: 0, credits: 0, _latSum: 0, _latCnt: 0 });
      }
    }

    const toLocalBucketKey = (isoStr) => {
      const ms = Date.parse(isoStr);
      if (!Number.isFinite(ms)) return null;
      const shifted = new Date(ms + 8 * 60 * 60 * 1000);
      return range === "today"
        ? (shifted.toISOString().slice(11, 13) + ":00")
        : shifted.toISOString().slice(0, 10);
    };

    const rawEvents = trafficLogs && typeof trafficLogs.getTenantTrafficForDates === "function"
      ? trafficLogs.getTenantTrafficForDates(dates, tenantId)
      : [];

    const breakdown = { image: 0, text: 0, scoring: 0, other: 0 };
    const errors = { rate_limit_429: 0, quota_or_credit_402: 0, auth_401_403: 0, other_4xx_5xx: 0 };
    const durations = [];
    let totalCalls = 0;
    let successCalls = 0;
    let failedCalls = 0;

    const filteredEvents = [];
    for (const ev of rawEvents) {
      const cType = category === "collection" && /\/products\/collect(?:\?|$)/.test(ev.path || ev.url || "") ? "collection" : ev.call_type || "other";
      if (category !== "all" && cType !== category) continue;
      filteredEvents.push(ev);
      breakdown[cType] = (breakdown[cType] || 0) + 1;
      totalCalls += 1;

      const st = Number(ev.status || 0);
      const isOk = st > 0 && st < 400;
      if (isOk) successCalls += 1;
      else {
        failedCalls += 1;
        if (st === 429) errors.rate_limit_429 += 1;
        else if (st === 402) errors.quota_or_credit_402 += 1;
        else if (st === 401 || st === 403) errors.auth_401_403 += 1;
        else errors.other_4xx_5xx += 1;
      }

      const dur = Math.max(0, Number(ev.duration_ms || 0));
      durations.push(dur);

      const bKey = toLocalBucketKey(ev.ts);
      const bucket = bKey ? bucketMap.get(bKey) : null;
      if (bucket) {
        bucket.total += 1;
        if (isOk) bucket.success += 1;
        else bucket.failed += 1;
        bucket._latSum += dur;
        bucket._latCnt += 1;
      }
    }

    // Read SQLite credit_ledger across UTC+8 dates for exact credit spend/refund trends
    const rangeStartIso = new Date(dates[0] + "T00:00:00+08:00").toISOString();
    const rangeEndIso = new Date(dates[dates.length - 1] + "T23:59:59.999+08:00").toISOString();
    const ledgerScope = this.creditLedgerScope(tenantId);
    const ledgerRows = this.db.prepare(
      "SELECT delta, action_type, provider, created_at FROM credit_ledger cl WHERE " + ledgerScope.sql
      + " AND cl.created_at >= ? AND cl.created_at <= ? ORDER BY cl.id ASC"
    ).all(...ledgerScope.params, rangeStartIso, rangeEndIso);

    let creditsSpent = 0;
    let creditsRefunded = 0;
    for (const lr of ledgerRows) {
      const delta = Number(lr.delta || 0);
      const act = String(lr.action_type || "");
      const prov = String(lr.provider || "").toLowerCase();
      const ledgerCat = prov === "tuba" ? "image" : (prov === "kimi" ? "text" : "other");
      if (category !== "all" && ledgerCat !== category) continue;

      if (delta < 0 && act !== "admin_deduct" && act !== "group_transfer_out" && act !== "pool_migration") {
        const spent = Math.abs(delta);
        creditsSpent += spent;
        const bKey = toLocalBucketKey(lr.created_at);
        const bucket = bKey ? bucketMap.get(bKey) : null;
        if (bucket) bucket.credits += spent;
      } else if (act === "refund" || act === "token_settle_refund" || act === "scoring_settle_refund") {
        creditsRefunded += Math.max(0, delta);
      }
    }

    // Backfill historical 7d/30d days from SQLite daily_usage_counters when JSONL HTTP logs are absent
    if (range !== "today") {
      const counterRows = this.db.prepare(
        "SELECT usage_date, scored_count, collected_count, image_edit_count, toolbox_count, tuba_calls, kimi_calls, credits_spent "
        + "FROM daily_usage_counters WHERE tenant_id = ? AND usage_date >= ? AND usage_date <= ?"
      ).all(Number(tenantId), dates[0], dates[dates.length - 1]);
      for (const cr of counterRows) {
        const b = bucketMap.get(String(cr.usage_date || ""));
        if (!b || b.total > 0) continue;
        const imgN = Number(cr.tuba_calls || 0) || (Number(cr.image_edit_count || 0) + Number(cr.toolbox_count || 0));
        const txtN = Number(cr.kimi_calls || 0);
        const scN = Number(cr.scored_count || 0);
        const othN = Number(cr.collected_count || 0);
        const addCount = category === "image" ? imgN : (category === "text" ? txtN : (category === "scoring" ? scN : ((category === "other" || category === "collection") ? othN : (imgN + txtN + scN + othN))));
        if (addCount > 0) {
          b.total = addCount;
          b.success = addCount;
          totalCalls += addCount;
          successCalls += addCount;
          if (category === "all" || category === "image") breakdown.image += imgN;
          if (category === "all" || category === "text") breakdown.text += txtN;
          if (category === "all" || category === "scoring") breakdown.scoring += scN;
          if (category === "all" || category === "other") breakdown.other += othN;
        }
        if (category === "all" && b.credits === 0 && Number(cr.credits_spent || 0) > 0) {
          b.credits = Number(cr.credits_spent || 0);
          creditsSpent += b.credits;
        }
      }
    }

    durations.sort((a, b) => a - b);
    const avgLatencyMs = durations.length
      ? Math.round(durations.reduce((sum, x) => sum + x, 0) / durations.length)
      : 0;
    const p95LatencyMs = durations.length
      ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]
      : 0;
    const successRate = totalCalls > 0
      ? Number(((successCalls / totalCalls) * 100).toFixed(1))
      : 100.0;

    const series = Array.from(bucketMap.values()).map((b) => ({
      key: b.key,
      label: b.label,
      total: b.total,
      success: b.success,
      failed: b.failed,
      credits: b.credits,
      avg_latency_ms: b._latCnt > 0 ? Math.round(b._latSum / b._latCnt) : 0
    }));

    const recentCalls = filteredEvents.slice(-30).reverse().map((ev) => ({
      ts: ev.ts,
      request_id: ev.request_id || "-",
      method: ev.method || "GET",
      path: ev.path || ev.url || "/",
      call_type: ev.call_type || "other",
      status: Number(ev.status || 0),
      duration_ms: Number(ev.duration_ms || 0),
      error_code: ev.error_code || null
    }));

    return {
      range: range,
      category: category,
      generated_at: new Date().toISOString(),
      balance: Number(policy.credits.balance || 0),
      usage_today: this.getDailyUsage(tenantId),
      limits: policy.limits,
      summary: {
        total_calls: totalCalls,
        success_calls: successCalls,
        failed_calls: failedCalls,
        success_rate: successRate,
        avg_latency_ms: avgLatencyMs,
        p95_latency_ms: p95LatencyMs,
        credits_spent: creditsSpent,
        credits_refunded: creditsRefunded,
        breakdown: breakdown,
        errors: errors
      },
      series: series,
      recent_calls: recentCalls
    };
  }

  /** Unified shared credit pool only: reject independent pool mode; idempotently consolidate legacy sub balances on shared. */
  adminSetCreditPoolMode(tenantId, mode, adminUserId) {
    const tid = Number(tenantId);
    const tenant = this.db.prepare("SELECT id, parent_tenant_id, account_type, credits_balance FROM tenants WHERE id = ?").get(tid);
    if (!tenant) {
      throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
    }
    if (tenant.parent_tenant_id || String(tenant.account_type || "") === "sub") {
      throw authError("子账号统一使用所属主账号共享积分池，无独立资金池设置。", 409, "MAIN_TENANT_REQUIRED");
    }
    const normalizedMode = String(mode || "shared").trim().toLowerCase();
    if (normalizedMode !== "shared") {
      throw authError("系统统一采用主账号共享积分池，不支持独立子钱包模式。", 400, "INDEPENDENT_POOL_UNSUPPORTED");
    }
    const ownerUser = this.db.prepare("SELECT id FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1").get(tid);
    const out = this.enableSharedPool(tid, ownerUser ? Number(ownerUser.id) : (adminUserId || null));
    this.services.audit.writeAuditLog({
      tenantId: tid,
      userId: adminUserId || null,
      action: "admin_credit_pool_synced",
      resource: "tenant:" + tid,
      meta: { mode: "shared", moved_credits: out.moved_credits, balance: out.balance }
    });
    return Object.assign({ credit_pool_mode: "shared" }, out);
  }

  /** Aggregate customer-PK lifetime + today billing balances, pool modes, Tuba/Kimi spend, top-ups and refunds. */
  getAdminCustomerBillingSummary() {
    const todayStr = getQuotaDateString();
    const mainRows = this.db.prepare(
      "SELECT t.id AS tenant_id, t.name AS tenant_name, t.status AS tenant_status, t.credits_balance, t.credit_pool_mode, "
      + "u.id AS user_id, u.username, u.contact, u.status AS user_status, u.created_at, "
      + "pl.code AS plan_code, pl.name AS plan_name, s.status AS sub_status "
      + "FROM tenants t "
      + "JOIN users u ON u.tenant_id = t.id "
      + "LEFT JOIN subscriptions s ON s.tenant_id = t.id "
      + "LEFT JOIN plans pl ON pl.id = s.plan_id "
      + "WHERE t.parent_tenant_id IS NULL AND u.role = 'owner' AND u.status != 'deleted' "
      + "ORDER BY t.id DESC"
    ).all();

    const childRows = this.db.prepare(
      "SELECT t.id AS tenant_id, t.parent_tenant_id, t.credits_balance, t.status, u.id AS user_id, u.username "
      + "FROM tenants t LEFT JOIN users u ON u.tenant_id = t.id "
      + "WHERE t.parent_tenant_id IS NOT NULL AND t.status != 'deleted'"
    ).all();

    const childToParent = new Map();
    const subAccountsByMain = new Map();
    for (const c of childRows) {
      const cid = Number(c.tenant_id);
      const pid = Number(c.parent_tenant_id);
      childToParent.set(cid, pid);
      if (!subAccountsByMain.has(pid)) subAccountsByMain.set(pid, []);
      subAccountsByMain.get(pid).push({
        tenant_id: cid,
        user_id: c.user_id ? Number(c.user_id) : null,
        username: c.username || ("sub-" + cid),
        credits_balance: Number(c.credits_balance || 0),
        status: c.status
      });
    }

    const migrationRows = this.db.prepare("SELECT actor_tenant_id, payer_tenant_id FROM credit_pool_migrations").all();
    for (const m of migrationRows) {
      if (!childToParent.has(Number(m.actor_tenant_id))) {
        childToParent.set(Number(m.actor_tenant_id), Number(m.payer_tenant_id));
      }
    }

    const statsByMain = new Map();
    const ensureStat = (mainTid) => {
      let s = statsByMain.get(mainTid);
      if (!s) {
        s = {
          total_in: 0,
          total_spent: 0,
          tuba_spent: 0,
          kimi_spent: 0,
          llm_scoring_spent: 0,
          other_spent: 0,
          total_refund: 0,
          spent_today: 0,
          tuba_today: 0,
          kimi_today: 0,
          llm_scoring_today: 0,
          total_scored: 0,
          scored_today: 0,
          total_local_scored: 0,
          local_scored_today: 0,
          total_llm_scored: 0,
          total_collected: 0,
          collected_today: 0,
          tx_count: 0,
          last_tx_at: null
        };
        statsByMain.set(mainTid, s);
      }
      return s;
    };

    const todayRows = this.db.prepare(
      "SELECT tenant_id, scored_count, collected_count, tuba_calls, kimi_calls, llm_scoring_calls, credits_spent FROM daily_usage_counters WHERE usage_date = ?"
    ).all(todayStr);
    for (const row of todayRows) {
      const tid = Number(row.tenant_id);
      const mainTid = childToParent.get(tid) || tid;
      const s = ensureStat(mainTid);
      s.spent_today += Number(row.credits_spent || 0);
      s.tuba_today += Number(row.tuba_calls || 0);
      s.kimi_today += Number(row.kimi_calls || 0);
      s.llm_scoring_today += Number(row.llm_scoring_calls || 0);
      s.scored_today += Number(row.scored_count || 0);
      s.collected_today += Number(row.collected_count || 0);
    }

    const lifetimeUsageRows = this.db.prepare(
      "SELECT tenant_id, COALESCE(SUM(scored_count), 0) AS total_scored, COALESCE(SUM(llm_scoring_calls), 0) AS total_llm_scored, COALESCE(SUM(collected_count), 0) AS total_collected "
      + "FROM daily_usage_counters GROUP BY tenant_id"
    ).all();
    for (const row of lifetimeUsageRows) {
      const tid = Number(row.tenant_id);
      const mainTid = childToParent.get(tid) || tid;
      const s = ensureStat(mainTid);
      s.total_scored += Number(row.total_scored || 0);
      s.total_llm_scored += Number(row.total_llm_scored || 0);
      s.total_collected += Number(row.total_collected || 0);
    }

    // Floor lifetime local free scoring & paid LLM scoring separately from model_invocation_logs.
    try {
      const scoredFloorByMain = new Map();
      const localFloorByMain = new Map();
      const llmFloorByMain = new Map();
      const scoredLogRows = this.db.prepare(
        "SELECT tenant_id, action, model_code, credits_cost, status, item_count, done_count FROM model_invocation_logs WHERE category = 'scoring' AND tenant_id IS NOT NULL"
      ).all();
      for (const r of scoredLogRows) {
        const tid = Number(r.tenant_id);
        const mainTid = childToParent.get(tid) || tid;
        const cnt = this._computeScoringItems(r);
        scoredFloorByMain.set(mainTid, (scoredFloorByMain.get(mainTid) || 0) + cnt);
        const isLlmRow = String(r.action || "").toLowerCase().startsWith("llm_")
          || String(r.model_code || "").toLowerCase().includes("llm")
          || Number(r.credits_cost || 0) > 0;
        if (isLlmRow) {
          llmFloorByMain.set(mainTid, (llmFloorByMain.get(mainTid) || 0) + cnt);
        } else {
          localFloorByMain.set(mainTid, (localFloorByMain.get(mainTid) || 0) + cnt);
        }
      }
      for (const [mainTid, cnt] of scoredFloorByMain.entries()) {
        const s = ensureStat(mainTid);
        if (cnt > s.total_scored) s.total_scored = cnt;
      }
      for (const [mainTid, cnt] of llmFloorByMain.entries()) {
        const s = ensureStat(mainTid);
        if (cnt > s.total_llm_scored) s.total_llm_scored = cnt;
      }
      for (const [mainTid, cnt] of localFloorByMain.entries()) {
        const s = ensureStat(mainTid);
        if (cnt > s.total_local_scored) s.total_local_scored = cnt;
      }
    } catch (_) {}

    try {
      const collectedKeysByMain = new Map();
      const addCollectKey = (tidRaw, platform, keyVal) => {
        const tid = Number(tidRaw || 0);
        if (!tid) return;
        const mainTid = childToParent.get(tid) || tid;
        let set = collectedKeysByMain.get(mainTid);
        if (!set) {
          set = new Set();
          collectedKeysByMain.set(mainTid, set);
        }
        set.add(`${tid}:${String(platform || "").toLowerCase()}:${String(keyVal || "")}`);
      };
      const prodRows = this.db.prepare("SELECT tenant_id, platform, product_id, platform_id FROM products").all();
      for (const r of prodRows) addCollectKey(r.tenant_id, r.platform, r.product_id || r.platform_id);
      if (this.permanentProductsStore && this.permanentProductsStore.db) {
        const permDelRows = this.permanentProductsStore.db.prepare(
          "SELECT tenant_id, platform, product_id, workspace_platform_id, product_key FROM permanent_products WHERE workspace_deleted = 1"
        ).all();
        for (const r of permDelRows) addCollectKey(r.tenant_id, r.platform, r.product_id || r.workspace_platform_id || r.product_key);
      }
      for (const [mainTid, set] of collectedKeysByMain.entries()) {
        const s = ensureStat(mainTid);
        if (set.size > s.total_collected) s.total_collected = set.size;
      }
    } catch (_) {}

    const ledgerRows = this.db.prepare(
      "SELECT id, tenant_id, payer_tenant_id, delta, action_type, provider, meta_json, created_at FROM credit_ledger ORDER BY id ASC"
    ).all();
    const internalTypes = new Set(["pool_migration", "group_transfer_in", "group_transfer_out"]);
    const refundTypes = new Set(["refund", "token_settle_refund", "scoring_settle_refund"]);
    const tubaTypes = new Set(["image_edit", "toolbox_page", "toolbox_retry", "canvas_run", "direct_image", "tuba_image"]);
    const kimiTypes = new Set(["kimi_brief", "kimi_listing", "kimi_compliance", "kimi_text", "listing_generate", "prompt_brief"]);
    const scoringLlmTypes = new Set(["llm_scoring", "llm_rescore", "llm_rescore_batch"]);

    for (const r of ledgerRows) {
      const action = String(r.action_type || "");
      if (internalTypes.has(action)) continue;
      const payer = this.ledgerPayer(r);
      const mainTid = payer;
      const s = ensureStat(mainTid);
      const delta = Number(r.delta || 0);
      const prov = String(r.provider || "").toLowerCase();
      s.tx_count += 1;
      if (!s.last_tx_at || String(r.created_at || "") > s.last_tx_at) {
        s.last_tx_at = r.created_at || null;
      }
      if (delta > 0) {
        if (refundTypes.has(action)) {
          s.total_refund += delta;
        } else {
          s.total_in += delta;
        }
      } else if (delta < 0) {
        const abs = Math.abs(delta);
        s.total_spent += abs;
        if (prov.includes("tuba") || tubaTypes.has(action)) {
          s.tuba_spent += abs;
        } else if (prov === "scoring_llm" || scoringLlmTypes.has(action)) {
          s.llm_scoring_spent += abs;
        } else if (prov.includes("kimi") || kimiTypes.has(action)) {
          s.kimi_spent += abs;
        } else {
          s.other_spent += abs;
        }
      }
    }

    const customers = mainRows.map((m) => {
      const mainTid = Number(m.tenant_id);
      const s = ensureStat(mainTid);
      const subs = subAccountsByMain.get(mainTid) || [];
      const mainBalance = Number(m.credits_balance || 0);
      const totalLlmScored = Math.max(0, Number(s.total_llm_scored || 0));
      const totalLocalScored = Math.max(Number(s.total_local_scored || 0), Math.max(0, Number(s.total_scored || 0) - totalLlmScored));
      const llmToday = Math.max(0, Number(s.llm_scoring_today || 0));
      const localToday = Math.max(0, Number(s.scored_today || 0) - llmToday);
      return {
        tenant_id: mainTid,
        user_id: Number(m.user_id),
        username: m.username,
        contact: m.contact || "",
        tenant_name: m.tenant_name || "",
        user_status: m.user_status,
        tenant_status: m.tenant_status,
        plan_code: m.plan_code || "trial",
        plan_name: m.plan_name || "试用版",
        sub_status: m.sub_status || "trial",
        credit_pool_mode: "shared",
        shared_pool: true,
        main_balance: mainBalance,
        sub_balance_total: 0,
        credits_balance: mainBalance,
        sub_count: subs.length,
        sub_accounts: subs,
        total_in: s.total_in,
        total_spent: s.total_spent,
        tuba_spent: s.tuba_spent,
        kimi_spent: s.kimi_spent,
        llm_scoring_spent: s.llm_scoring_spent,
        other_spent: s.other_spent,
        total_refund: s.total_refund,
        net_spent: Math.max(0, s.total_spent - s.total_refund),
        spent_today: s.spent_today,
        tuba_today: s.tuba_today,
        kimi_today: s.kimi_today,
        llm_scoring_today: llmToday,
        total_scored: Math.max(Number(s.total_scored || 0), totalLocalScored + totalLlmScored),
        scored_today: Math.max(Number(s.scored_today || 0), localToday + llmToday),
        total_local_scored: totalLocalScored,
        local_scored_today: localToday,
        total_llm_scored: totalLlmScored,
        total_collected: s.total_collected,
        collected_today: s.collected_today,
        tx_count: s.tx_count,
        last_tx_at: s.last_tx_at
      };
    });

    const totals = customers.reduce((acc, c) => {
      acc.customer_count += 1;
      acc.shared_pool_count += c.shared_pool ? 1 : 0;
      acc.total_balance += c.credits_balance;
      acc.total_in += c.total_in;
      acc.total_spent += c.total_spent;
      acc.tuba_spent += c.tuba_spent;
      acc.kimi_spent += c.kimi_spent;
      acc.llm_scoring_spent += c.llm_scoring_spent;
      acc.total_refund += c.total_refund;
      acc.spent_today += c.spent_today;
      acc.total_scored += c.total_scored;
      acc.scored_today += c.scored_today;
      acc.total_local_scored += c.total_local_scored;
      acc.local_scored_today += c.local_scored_today;
      acc.total_llm_scored += c.total_llm_scored;
      acc.llm_scoring_today += c.llm_scoring_today;
      acc.total_collected += c.total_collected;
      acc.collected_today += c.collected_today;
      return acc;
    }, {
      customer_count: 0,
      shared_pool_count: 0,
      total_balance: 0,
      total_in: 0,
      total_spent: 0,
      tuba_spent: 0,
      kimi_spent: 0,
      llm_scoring_spent: 0,
      total_refund: 0,
      spent_today: 0,
      total_scored: 0,
      scored_today: 0,
      total_local_scored: 0,
      local_scored_today: 0,
      total_llm_scored: 0,
      llm_scoring_today: 0,
      total_collected: 0,
      collected_today: 0
    });

    return { customers: customers, totals: totals };
  }

  /** Compute effective scored item count for one scoring invocation row. */
  _computeScoringItems(row) {
    const status = String((row && row.status) || "").trim().toLowerCase();
    const done = Math.max(0, Number((row && row.done_count) || 0));
    const total = Math.max(0, Number((row && row.item_count) || 0));
    if (status === "failed" || status === "cancelled" || status === "interrupted" || status === "uncertain") {
      return done;
    }
    if (done > 0) return done;
    return Math.max(1, total);
  }

  /** Build fast in-memory tenant -> customer-PK attribution map and account selector list for unified ledger queries. */
  _loadTenantAttributionMap() {
    const formatDisplayUsername = (name) => String(name || "").replace(/#deleted_\d+_\d+$/, " (已删)");
    const tenantRows = this.db.prepare("SELECT id, parent_tenant_id, name, status, credits_balance FROM tenants ORDER BY id DESC").all();
    const userRows = this.db.prepare("SELECT id, tenant_id, username, role, status FROM users ORDER BY id ASC").all();
    const firstUserByTenant = new Map();
    const firstRoleByTenant = new Map();
    const userById = new Map();
    for (const u of userRows) {
      const uid = Number(u.id);
      const tid = Number(u.tenant_id || 0);
      const uname = formatDisplayUsername(u.username || "");
      userById.set(uid, uname);
      if (tid > 0 && !firstUserByTenant.has(tid)) {
        firstUserByTenant.set(tid, uname);
        firstRoleByTenant.set(tid, String(u.role || "owner"));
      }
    }
    const migrationRows = this.db.prepare("SELECT actor_tenant_id, payer_tenant_id FROM credit_pool_migrations").all();
    const migratedParent = new Map();
    for (const m of migrationRows) {
      migratedParent.set(Number(m.actor_tenant_id), Number(m.payer_tenant_id));
    }
    const map = new Map();
    const accountOptions = [];
    for (const t of tenantRows) {
      const tid = Number(t.id);
      const parentTid = t.parent_tenant_id ? Number(t.parent_tenant_id) : (migratedParent.get(tid) || null);
      const billingTid = parentTid || tid;
      const tenantUser = firstUserByTenant.get(tid) || String(t.name || ("tenant-" + tid));
      const pkUser = firstUserByTenant.get(billingTid) || tenantUser;
      const info = {
        tenant_id: tid,
        parent_tenant_id: parentTid,
        billing_tenant_id: billingTid,
        tenant_username: tenantUser,
        pk_username: pkUser,
        role: parentTid ? "sub" : (firstRoleByTenant.get(tid) || "owner"),
        status: String(t.status || "active"),
        credits_balance: Number(t.credits_balance || 0)
      };
      map.set(tid, info);
      if (info.status !== "deleted") {
        accountOptions.push({
          tenant_id: tid,
          parent_tenant_id: parentTid,
          billing_tenant_id: billingTid,
          username: tenantUser,
          customer_pk: pkUser,
          role: info.role,
          credits_balance: info.credits_balance
        });
      }
    }
    return { map, userById, formatDisplayUsername, accountOptions };
  }

  /** Query AI scoring invocations (0 credits) formatted as unified ledger items. */
  _queryScoringLedgerItems(range, filterTid, kwLower, attr, actorOnly) {
    const where = ["m.category = 'scoring'"];
    const params = [];
    if (range.startIso) {
      where.push("m.created_at >= ?");
      params.push(range.startIso);
    }
    if (range.endIso) {
      where.push("m.created_at < ?");
      params.push(range.endIso);
    }
    const sql = "SELECT m.id, m.request_id, m.model_id, m.model_code, m.model_name, m.tenant_id, m.user_id, m.username, "
      + "m.action, m.batch_id, m.item_count, m.done_count, m.error_count, m.threshold_used, m.credits_cost, m.status, m.http_status, "
      + "m.duration_ms, m.inference_ms, m.download_ms, m.error_code, m.error_message, m.created_at, m.finished_at "
      + "FROM model_invocation_logs m WHERE " + where.join(" AND ") + " AND COALESCE(m.credits_cost, 0) = 0 ORDER BY m.id DESC";
    let rows = [];
    try {
      rows = this.db.prepare(sql).all(...params);
    } catch (_) {
      return [];
    }

    const items = [];
    for (const r of rows) {
      const tid = Number(r.tenant_id || 0);
      const tInfo = attr.map.get(tid) || null;
      const billingTid = tInfo ? tInfo.billing_tenant_id : tid;
      const parentTid = tInfo ? tInfo.parent_tenant_id : null;
      if (filterTid > 0 && (actorOnly ? tid !== filterTid : (tid !== filterTid && billingTid !== filterTid))) continue;

      const rawAction = String(r.action || "").trim().toLowerCase();
      let actionType = "ai_scoring";
      let actionLabel = "AI 选品打分";
      if (rawAction === "clip_similarity") {
        actionType = "clip_similarity";
        actionLabel = "1688 视觉比对";
      } else if (rawAction === "rescore_product") {
        actionType = "ai_rescore";
        actionLabel = "AI 单品重打分";
      } else if (rawAction === "rescore_batch") {
        actionType = "ai_rescore";
        actionLabel = "AI 批量重打分";
      }

      const actorName = attr.formatDisplayUsername(
        r.username
        || (r.user_id ? attr.userById.get(Number(r.user_id)) : "")
        || (tInfo ? tInfo.tenant_username : "")
        || "system"
      );
      const pkName = (tInfo && tInfo.pk_username) || actorName;
      const qty = this._computeScoringItems(r);
      const status = String(r.status || "succeeded").trim().toLowerCase();
      const modelLabel = String(r.model_name || r.model_code || "默认模型").trim();
      const durMs = Math.max(0, Number(r.duration_ms || 0));
      const statusNote = status === "failed"
        ? (`失败${r.error_code ? " · " + r.error_code : ""}`)
        : (status === "cancelled" ? "已取消" : (status === "running" ? "进行中" : `耗时 ${durMs}ms`));
      const summary = `${actionLabel} · ${modelLabel}（${qty} 件，${statusNote}）`;
      const provider = String(r.model_code || "9999-cpu").trim() || "9999-cpu";
      const resource = r.batch_id ? ("scoring/batch:" + String(r.batch_id)) : ("scoring/" + (rawAction || "score"));

      if (kwLower) {
        const hay = [
          actorName, pkName, actionType, actionLabel, rawAction, provider, modelLabel,
          resource, r.request_id || "", r.batch_id || "", r.error_code || "", r.error_message || "", summary
        ].join(" ").toLowerCase();
        if (!hay.includes(kwLower)) continue;
      }

      const ts = Date.parse(String(r.created_at || ""));
      if (!Number.isFinite(ts)) continue;
      items.push({
        id: "score:" + Number(r.id),
        _sort_ts: ts,
        _sort_kind: 1,
        _sort_id: Number(r.id),
        record_kind: "scoring",
        is_free: true,
        quantity: qty,
        quantity_unit: "件",
        status: status,
        tenant_id: tid,
        parent_tenant_id: parentTid,
        billing_tenant_id: billingTid,
        customer_pk: pkName,
        username: actorName,
        delta: 0,
        balance_before: null,
        balance_after: null,
        action_type: actionType,
        action_label: actionLabel,
        provider: provider,
        resource: resource,
        summary: summary,
        request_id: r.request_id || "",
        meta: {
          source_table: "model_invocation_logs",
          invocation_id: Number(r.id),
          action: rawAction || "score_submit",
          model_id: r.model_id ? Number(r.model_id) : null,
          model_code: r.model_code || "",
          model_name: modelLabel,
          batch_id: r.batch_id || null,
          item_count: Number(r.item_count || 0),
          done_count: Number(r.done_count || 0),
          error_count: Number(r.error_count || 0),
          scored_items: qty,
          threshold_used: r.threshold_used !== null && r.threshold_used !== undefined ? Number(r.threshold_used) : null,
          status: status,
          http_status: Number(r.http_status || 200),
          duration_ms: durMs,
          inference_ms: r.inference_ms !== null && r.inference_ms !== undefined ? Number(r.inference_ms) : null,
          download_ms: r.download_ms !== null && r.download_ms !== undefined ? Number(r.download_ms) : null,
          error_code: r.error_code || null,
          error_message: r.error_message || null
        },
        created_at: r.created_at
      });
    }
    return items;
  }

  /** Query product collection events (0 credits) from products + workspace-deleted permanent archive. */
  _queryCollectionLedgerItems(range, filterTid, kwLower, attr, actorOnly) {
    const items = [];
    const seenKeys = new Set();
    const startMs = range.startIso ? Date.parse(range.startIso) : null;
    const endMs = range.endIso ? Date.parse(range.endIso) : null;

    const pushRow = (spec) => {
      const tid = Number(spec.tenant_id || 0);
      const tInfo = attr.map.get(tid) || null;
      const billingTid = tInfo ? tInfo.billing_tenant_id : tid;
      const parentTid = tInfo ? tInfo.parent_tenant_id : null;
      if (filterTid > 0 && (actorOnly ? tid !== filterTid : (tid !== filterTid && billingTid !== filterTid))) return;

      const ts = Date.parse(String(spec.created_at || ""));
      if (!Number.isFinite(ts)) return;
      if (startMs !== null && Number.isFinite(startMs) && ts < startMs) return;
      if (endMs !== null && Number.isFinite(endMs) && ts >= endMs) return;

      const plat = String(spec.platform || "temu").trim().toLowerCase() || "temu";
      const pid = String(spec.product_id || spec.platform_id || spec.product_key || "").trim();
      const dedupeKey = `${tid}:${plat}:${pid}`;
      if (pid && seenKeys.has(dedupeKey)) return;
      if (pid) seenKeys.add(dedupeKey);

      const actorName = attr.formatDisplayUsername(
        spec.username || (tInfo ? tInfo.tenant_username : "") || "system"
      );
      const pkName = (tInfo && tInfo.pk_username) || actorName;
      const prodName = String(spec.product_name || "").trim();
      const clippedName = prodName.length > 36 ? (prodName.slice(0, 36) + "…") : prodName;
      const rawScore = spec.score !== null && spec.score !== undefined && spec.score !== "" ? Number(spec.score) : NaN;
      const scorePct = Number.isFinite(rawScore) ? (rawScore > 0 && rawScore <= 1 ? Math.round(rawScore * 1000) / 10 : Math.round(rawScore * 10) / 10) : null;
      const scoreTag = scorePct !== null ? `（潜力 ${scorePct}%）` : "";
      const delTag = spec.workspace_deleted ? " [工作区已删·归档保留]" : "";
      const platLabel = plat === "1688" ? "1688" : (plat === "tiktok" ? "TikTok" : (plat === "shein" ? "SHEIN" : "Temu"));
      const summary = `商品采集入库 · ${platLabel}${clippedName ? " · " + clippedName : (pid ? " · " + pid : "")}${scoreTag}${delTag}`;
      const resource = `${plat}:${pid || spec.row_id}`;

      if (kwLower) {
        const hay = [
          actorName, pkName, "product_collect", "商品采集入库", "采集", plat, platLabel,
          pid, prodName, spec.product_category || "", spec.shop_name || "", resource, summary
        ].join(" ").toLowerCase();
        if (!hay.includes(kwLower)) return;
      }

      items.push({
        id: spec.id,
        _sort_ts: ts,
        _sort_kind: 2,
        _sort_id: Number(spec.row_id || 0),
        record_kind: "collect",
        is_free: true,
        quantity: 1,
        quantity_unit: "件",
        status: spec.workspace_deleted ? "deleted" : "succeeded",
        tenant_id: tid,
        parent_tenant_id: parentTid,
        billing_tenant_id: billingTid,
        customer_pk: pkName,
        username: actorName,
        delta: 0,
        balance_before: null,
        balance_after: null,
        action_type: "product_collect",
        action_label: "商品采集入库",
        provider: platLabel,
        resource: resource,
        summary: summary,
        request_id: "",
        meta: {
          source_table: spec.source_table,
          platform: plat,
          platform_id: spec.platform_id || "",
          product_id: spec.product_id || "",
          product_name: prodName,
          product_category: String(spec.product_category || ""),
          shop_name: String(spec.shop_name || ""),
          score: scorePct,
          workspace_deleted: Boolean(spec.workspace_deleted)
        },
        created_at: new Date(ts).toISOString()
      });
    };

    try {
      const pWhere = ["1 = 1"];
      const pParams = [];
      if (range.startIso) {
        pWhere.push("p.created_at >= ?");
        pParams.push(range.startIso);
      }
      if (range.endIso) {
        pWhere.push("p.created_at < ?");
        pParams.push(range.endIso);
      }
      const pRows = this.db.prepare(
        "SELECT p.id, p.tenant_id, p.platform, p.platform_id, p.product_id, p.created_at, "
        + "CASE WHEN json_valid(p.payload_json) THEN COALESCE(json_extract(p.payload_json, '$.product_name'), '') ELSE '' END AS product_name, "
        + "CASE WHEN json_valid(p.payload_json) THEN COALESCE(json_extract(p.payload_json, '$.product_category'), '') ELSE '' END AS product_category, "
        + "CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.score') ELSE NULL END AS score, "
        + "CASE WHEN json_valid(p.payload_json) THEN COALESCE(json_extract(p.payload_json, '$.shop_name'), '') ELSE '' END AS shop_name "
        + "FROM products p WHERE " + pWhere.join(" AND ") + " ORDER BY p.id DESC"
      ).all(...pParams);
      for (const r of pRows) {
        pushRow({
          id: "collect:" + Number(r.id),
          row_id: Number(r.id),
          source_table: "products",
          tenant_id: r.tenant_id,
          platform: r.platform,
          platform_id: r.platform_id,
          product_id: r.product_id,
          product_name: r.product_name,
          product_category: r.product_category,
          shop_name: r.shop_name,
          score: r.score,
          workspace_deleted: false,
          created_at: r.created_at
        });
      }
    } catch (_) {}

    if (this.permanentProductsStore && this.permanentProductsStore.db) {
      try {
        const permRows = this.permanentProductsStore.db.prepare(
          "SELECT id, tenant_id, username, platform, product_key, product_id, workspace_platform_id, "
          + "product_name, product_category, score, first_archived_at, "
          + "CASE WHEN json_valid(minimal_json) THEN COALESCE(json_extract(minimal_json, '$.collected_at'), json_extract(minimal_json, '$.saved_at'), first_archived_at) ELSE first_archived_at END AS collected_ts "
          + "FROM permanent_products WHERE workspace_deleted = 1 ORDER BY id DESC"
        ).all();
        for (const r of permRows) {
          const tsCandidate = Date.parse(String(r.collected_ts || "")) ? r.collected_ts : r.first_archived_at;
          pushRow({
            id: "collect:perm:" + Number(r.id),
            row_id: Number(r.id),
            source_table: "permanent_products",
            tenant_id: r.tenant_id,
            username: r.username,
            platform: r.platform,
            platform_id: r.workspace_platform_id,
            product_id: r.product_id,
            product_key: r.product_key,
            product_name: r.product_name,
            product_category: r.product_category,
            score: r.score,
            workspace_deleted: true,
            created_at: tsCandidate
          });
        }
      } catch (_) {}
    }

    return items;
  }

  /** Query global credit + free scoring/collection ledger across all tenants with customer-PK attribution, unified time filters & lossless trend series. */
  queryAdminGlobalLedger(options) {
    const opts = options && typeof options === "object" ? options : {};
    const safeLimit = Math.max(1, Math.min(2000, Number(opts.limit || 60)));
    const safeOffset = Math.max(0, Math.floor(Number(opts.offset || 0)));
    const filterTid = (opts.tenant_id !== undefined && opts.tenant_id !== null && String(opts.tenant_id).trim() !== "" && Number.isInteger(Number(opts.tenant_id)) && Number(opts.tenant_id) > 0)
      ? Number(opts.tenant_id)
      : 0;
    const actorOnly = String(opts.scope_mode || "").toLowerCase() === "actor";
    const typeFilter = String(opts.type || "").trim().toLowerCase() || "all";
    const kwLower = opts.q && String(opts.q).trim() ? String(opts.q).trim().toLowerCase() : "";

    const range = resolveDateRange({
      date: opts.date,
      date_from: opts.date_from,
      date_to: opts.date_to,
      start_at: opts.start_at,
      end_at: opts.end_at,
      minutes: opts.minutes
    }, null);

    const creditOnlyTypes = new Set(["credit_only", "tuba", "kimi", "scoring_llm", "topup", "refund", "deduct", "admin_deduct"]);
    const includeCredit = typeFilter === "all" || creditOnlyTypes.has(typeFilter);
    const includeScoring = typeFilter === "all" || typeFilter === "scoring" || typeFilter === "free";
    const includeCollect = typeFilter === "all" || typeFilter === "collect" || typeFilter === "free";

    const attr = this._loadTenantAttributionMap();
    const internalActions = new Set(["pool_migration", "group_transfer_in", "group_transfer_out"]);
    const refundActions = new Set(["refund", "token_settle_refund", "scoring_settle_refund"]);
    const tubaTypes = new Set(["image_edit", "toolbox_page", "toolbox_retry", "canvas_run", "direct_image", "tuba_image"]);
    const kimiTypes = new Set(["kimi_brief", "kimi_listing", "kimi_compliance", "kimi_text", "listing_generate", "prompt_brief", "canvas_plan"]);
    const scoringLlmTypes = new Set(["llm_scoring", "llm_rescore", "llm_rescore_batch"]);

    const creditItems = [];
    if (includeCredit) {
      const where = ["1 = 1"];
      const params = [];
      if (filterTid > 0) {
        if (actorOnly) {
          where.push("cl.tenant_id = ?");
          params.push(filterTid);
        } else {
          where.push("(cl.tenant_id = ? OR cl.payer_tenant_id = ?)");
          params.push(filterTid, filterTid);
        }
      }
      const TUBA_SQL = "(LOWER(COALESCE(cl.provider, '')) LIKE '%tuba%' OR cl.action_type IN ('image_edit', 'toolbox_page', 'toolbox_retry', 'canvas_run', 'direct_image', 'tuba_image'))";
      const KIMI_SQL = "(LOWER(COALESCE(cl.provider, '')) LIKE '%kimi%' OR cl.action_type IN ('kimi_brief', 'kimi_listing', 'kimi_compliance', 'kimi_text', 'listing_generate', 'prompt_brief', 'canvas_plan'))";
      const SCORING_LLM_SQL = "(LOWER(COALESCE(cl.provider, '')) = 'scoring_llm' OR cl.action_type IN ('llm_scoring', 'llm_rescore', 'llm_rescore_batch'))";
      if (typeFilter === "tuba") {
        where.push(`(cl.delta < 0 AND ${TUBA_SQL})`);
      } else if (typeFilter === "kimi") {
        where.push(`(cl.delta < 0 AND NOT ${TUBA_SQL} AND ${KIMI_SQL})`);
      } else if (typeFilter === "scoring_llm") {
        where.push(`(${SCORING_LLM_SQL})`);
      } else if (typeFilter === "topup") {
        where.push("(cl.delta > 0 AND cl.action_type NOT IN ('refund', 'token_settle_refund', 'scoring_settle_refund', 'pool_migration', 'group_transfer_in', 'group_transfer_out'))");
      } else if (typeFilter === "refund") {
        where.push("(cl.delta > 0 AND cl.action_type IN ('refund', 'token_settle_refund', 'scoring_settle_refund'))");
      } else if (typeFilter === "deduct") {
        where.push("(cl.delta < 0 AND cl.action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out'))");
      } else if (typeFilter === "admin_deduct") {
        where.push("(cl.delta < 0 AND cl.action_type = 'admin_deduct')");
      }
      if (range.startIso) {
        where.push("cl.created_at >= ?");
        params.push(range.startIso);
      }
      if (range.endIso) {
        where.push("cl.created_at < ?");
        params.push(range.endIso);
      }
      if (kwLower) {
        const kw = "%" + kwLower + "%";
        where.push("(LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(tu.username, '')) LIKE ? OR LOWER(COALESCE(pu.username, '')) LIKE ? OR LOWER(COALESCE(cl.action_type, '')) LIKE ? OR LOWER(COALESCE(cl.provider, '')) LIKE ? OR LOWER(COALESCE(cl.resource, '')) LIKE ? OR LOWER(COALESCE(cl.request_id, '')) LIKE ? OR LOWER(COALESCE(cl.meta_json, '')) LIKE ?)");
        params.push(kw, kw, kw, kw, kw, kw, kw, kw);
      }

      const fromSql = " FROM credit_ledger cl "
        + "LEFT JOIN users u ON u.id = cl.user_id "
        + "LEFT JOIN tenants t ON t.id = cl.tenant_id "
        + "LEFT JOIN users tu ON tu.id = (SELECT u2.id FROM users u2 WHERE u2.tenant_id = cl.tenant_id ORDER BY u2.id ASC LIMIT 1) "
        + "LEFT JOIN users pu ON pu.id = (SELECT u3.id FROM users u3 WHERE u3.tenant_id = COALESCE(cl.payer_tenant_id, t.parent_tenant_id, cl.tenant_id) ORDER BY u3.id ASC LIMIT 1) ";
      const whereSql = " WHERE " + where.join(" AND ");
      const rows = this.db.prepare(
        "SELECT cl.*, u.username AS actor_username, tu.username AS tenant_username, pu.username AS pk_username, t.parent_tenant_id "
        + fromSql + whereSql + " ORDER BY cl.id DESC"
      ).all(...params);

      for (const r of rows) {
        const meta = parseJsonObject(r.meta_json, {});
        const actorName = attr.formatDisplayUsername(r.actor_username || meta.actor_username || r.tenant_username || "system");
        const pkName = attr.formatDisplayUsername(r.pk_username || r.tenant_username || actorName);
        const deltaNum = Number(r.delta || 0);
        const balAfter = Number(r.balance_after || 0);
        const ts = Date.parse(String(r.created_at || ""));
        creditItems.push({
          id: Number(r.id),
          _sort_ts: Number.isFinite(ts) ? ts : 0,
          _sort_kind: 0,
          _sort_id: Number(r.id),
          record_kind: "credit",
          is_free: false,
          quantity: 1,
          quantity_unit: "笔",
          status: "succeeded",
          tenant_id: Number(r.tenant_id),
          parent_tenant_id: r.parent_tenant_id ? Number(r.parent_tenant_id) : null,
          billing_tenant_id: this.ledgerPayer(r),
          customer_pk: pkName,
          username: actorName,
          delta: deltaNum,
          balance_before: balAfter - deltaNum,
          balance_after: balAfter,
          action_type: r.action_type,
          action_label: formatActionLabel(r.action_type),
          provider: r.provider || "",
          resource: r.resource || "",
          summary: formatLedgerSummary(r, meta),
          request_id: r.request_id || "",
          meta: meta,
          created_at: r.created_at
        });
      }
    }

    const scoringItems = includeScoring ? this._queryScoringLedgerItems(range, filterTid, kwLower, attr, actorOnly) : [];
    const collectItems = includeCollect ? this._queryCollectionLedgerItems(range, filterTid, kwLower, attr, actorOnly) : [];

    // Collect observed timestamps across all included streams for unified lossless time buckets.
    const observedTs = [];
    for (const it of creditItems) {
      if (!internalActions.has(String(it.action_type || "")) && it._sort_ts > 0) observedTs.push(it._sort_ts);
    }
    for (const it of scoringItems) {
      if (it._sort_ts > 0) observedTs.push(it._sort_ts);
    }
    for (const it of collectItems) {
      if (it._sort_ts > 0) observedTs.push(it._sort_ts);
    }

    const todayDate = getQuotaDateString();
    const bucketSpec = createTimeBuckets(range, observedTs, Date.now());
    const bucketMap = new Map();
    const points = bucketSpec.buckets.map((b) => {
      const pt = {
        key: b.key,
        label: b.label,
        full_label: b.full_label,
        inflow: 0,
        outflow: 0,
        tuba_out: 0,
        kimi_out: 0,
        llm_scoring_out: 0,
        other_out: 0,
        admin_deduct_out: 0,
        refund: 0,
        net_spent: 0,
        tx_count: 0,
        scoring_calls: 0,
        scoring_items: 0,
        collect_count: 0,
        free_count: 0,
        activity_count: 0
      };
      bucketMap.set(b.key, pt);
      return pt;
    });

    let totalIn = 0;
    let totalOut = 0;
    let tubaOut = 0;
    let kimiOut = 0;
    let llmScoringOut = 0;
    let otherOut = 0;
    let adminDeductOut = 0;
    let totalRefund = 0;
    let txCount = 0;
    let scoringCalls = 0;
    let scoringItemTotal = 0;
    let collectCount = 0;

    const actorStatsMap = new Map();
    const ensureActorStat = (ev) => {
      const tid = Number(ev.tenant_id || 0);
      const tInfo = attr.map.get(tid) || null;
      const uname = String(ev.username || (tInfo && tInfo.tenant_username) || "system");
      const key = tid > 0 ? String(tid) : ("user:" + uname);
      let st = actorStatsMap.get(key);
      if (!st) {
        st = {
          tenant_id: tid,
          parent_tenant_id: ev.parent_tenant_id ?? (tInfo ? tInfo.parent_tenant_id : null),
          billing_tenant_id: Number(ev.billing_tenant_id || (tInfo && tInfo.billing_tenant_id) || tid),
          username: uname,
          customer_pk: String(ev.customer_pk || (tInfo && tInfo.pk_username) || uname),
          role: (ev.parent_tenant_id || (tInfo && tInfo.parent_tenant_id)) ? "sub" : ((tInfo && tInfo.role) || "owner"),
          credits_balance: tInfo ? Number(tInfo.credits_balance || 0) : 0,
          inflow: 0,
          outflow: 0,
          tuba_out: 0,
          kimi_out: 0,
          llm_scoring_out: 0,
          admin_deduct_out: 0,
          other_out: 0,
          refund: 0,
          net_spent: 0,
          tx_count: 0,
          scoring_calls: 0,
          scoring_items: 0,
          collect_count: 0,
          event_count: 0
        };
        actorStatsMap.set(key, st);
      }
      return st;
    };

    for (const ev of creditItems) {
      const actionType = String(ev.action_type || "");
      if (internalActions.has(actionType) || !ev._sort_ts) continue;
      const bKey = bucketSpec.keyForMs(ev._sort_ts);
      const pt = bucketMap.get(bKey);
      const ast = ensureActorStat(ev);
      ast.tx_count += 1;
      if (pt) {
        pt.tx_count += 1;
        pt.activity_count += 1;
      }
      txCount += 1;
      const prov = String(ev.provider || "").toLowerCase();
      if (ev.delta > 0) {
        if (refundActions.has(actionType)) {
          if (pt) pt.refund += ev.delta;
          ast.refund += ev.delta;
          totalRefund += ev.delta;
        } else {
          if (pt) pt.inflow += ev.delta;
          ast.inflow += ev.delta;
          totalIn += ev.delta;
        }
      } else if (ev.delta < 0) {
        const abs = Math.abs(ev.delta);
        if (pt) pt.outflow += abs;
        ast.outflow += abs;
        totalOut += abs;
        if (prov.includes("tuba") || tubaTypes.has(actionType)) {
          if (pt) pt.tuba_out += abs;
          ast.tuba_out += abs;
          tubaOut += abs;
        } else if (prov === "scoring_llm" || scoringLlmTypes.has(actionType)) {
          if (pt) pt.llm_scoring_out += abs;
          ast.llm_scoring_out += abs;
          llmScoringOut += abs;
        } else if (prov.includes("kimi") || kimiTypes.has(actionType)) {
          if (pt) pt.kimi_out += abs;
          ast.kimi_out += abs;
          kimiOut += abs;
        } else {
          if (pt) pt.other_out += abs;
          ast.other_out += abs;
          otherOut += abs;
          if (actionType === "admin_deduct") {
            if (pt) pt.admin_deduct_out += abs;
            ast.admin_deduct_out += abs;
            adminDeductOut += abs;
          }
        }
      }
    }

    for (const ev of scoringItems) {
      const qty = Math.max(0, Number(ev.quantity || 0));
      const ast = ensureActorStat(ev);
      ast.scoring_calls += 1;
      ast.scoring_items += qty;
      const bKey = bucketSpec.keyForMs(ev._sort_ts);
      const pt = bucketMap.get(bKey);
      if (pt) {
        pt.scoring_calls += 1;
        pt.scoring_items += qty;
        pt.free_count += 1;
        pt.activity_count += 1;
      }
      scoringCalls += 1;
      scoringItemTotal += qty;
    }

    for (const ev of collectItems) {
      const ast = ensureActorStat(ev);
      ast.collect_count += 1;
      const bKey = bucketSpec.keyForMs(ev._sort_ts);
      const pt = bucketMap.get(bKey);
      if (pt) {
        pt.collect_count += 1;
        pt.free_count += 1;
        pt.activity_count += 1;
      }
      collectCount += 1;
    }

    for (const pt of points) {
      pt.net_spent = Math.max(0, pt.outflow - pt.refund);
    }

    const freeCount = scoringCalls + collectCount;
    const activityCount = txCount + freeCount;

    const merged = creditItems.concat(scoringItems, collectItems);
    merged.sort((a, b) => {
      if (b._sort_ts !== a._sort_ts) return b._sort_ts - a._sort_ts;
      if (a._sort_kind !== b._sort_kind) return a._sort_kind - b._sort_kind;
      return b._sort_id - a._sort_id;
    });

    const allEvents = groupLedgerIntoBusinessEvents(merged);
    for (const bv of allEvents) {
      const tid = Number(bv.tenant_id || 0);
      const key = tid > 0 ? String(tid) : ("user:" + String(bv.username || "system"));
      const ast = actorStatsMap.get(key);
      if (ast) ast.event_count += 1;
    }
    const actorsBreakdown = Array.from(actorStatsMap.values()).map((ast) => {
      ast.net_spent = Math.max(0, ast.outflow - ast.refund);
      return ast;
    }).sort((a, b) => (b.net_spent - a.net_spent)
      || (b.outflow - a.outflow)
      || ((b.scoring_items + b.collect_count) - (a.scoring_items + a.collect_count)));

    const total = merged.length;
    const pageItems = merged.slice(safeOffset, safeOffset + safeLimit).map(stripInternalSortFields);
    const eventsTotal = allEvents.length;
    const pageEvents = allEvents.slice(safeOffset, safeOffset + safeLimit);

    const isFilteredRange = Boolean(range.start !== null || range.end !== null);
    const isToday = bucketSpec.granularity === "hour"
      && bucketSpec.date_from === todayDate
      && bucketSpec.date_to === todayDate
      && range.window_minutes === 0
      && !range.is_precise;

    return {
      items: pageItems,
      total: total,
      events: pageEvents,
      events_total: eventsTotal,
      events_has_more: (safeOffset + pageEvents.length) < eventsTotal,
      limit: safeLimit,
      offset: safeOffset,
      has_more: (safeOffset + pageItems.length) < total,
      account_options: attr.accountOptions,
      actors_breakdown: actorsBreakdown.slice(0, 50),
      scope_mode: actorOnly ? "actor" : "pool",
      filter_tenant_id: filterTid,
      range: {
        start_iso: range.startIso,
        end_iso: range.endIso,
        date_from: range.date_from,
        date_to: range.date_to,
        start_at: range.start_at,
        end_at: range.end_at,
        window_minutes: range.window_minutes,
        is_precise: range.is_precise
      },
      summary: {
        total_in: totalIn,
        total_out: totalOut,
        tuba_out: tubaOut,
        kimi_out: kimiOut,
        llm_scoring_out: llmScoringOut,
        other_out: otherOut,
        admin_deduct_out: adminDeductOut,
        business_out: Math.max(0, totalOut - adminDeductOut),
        total_refund: totalRefund,
        net_spent: Math.max(0, totalOut - totalRefund),
        tx_count: txCount,
        scoring_calls: scoringCalls,
        scoring_items: scoringItemTotal,
        collect_count: collectCount,
        free_count: freeCount,
        activity_count: activityCount,
        refund_rate_pct: totalOut > 0 ? Number(((totalRefund / totalOut) * 100).toFixed(1)) : 0
      },
      trend: {
        granularity: bucketSpec.granularity,
        today_date: todayDate,
        date_from: bucketSpec.date_from,
        date_to: bucketSpec.date_to,
        start_iso: bucketSpec.start_iso,
        end_iso: bucketSpec.end_iso,
        is_today: isToday,
        is_filtered_range: isFilteredRange,
        totals: {
          inflow: totalIn,
          outflow: totalOut,
          tuba_out: tubaOut,
          kimi_out: kimiOut,
          llm_scoring_out: llmScoringOut,
          other_out: otherOut,
          admin_deduct_out: adminDeductOut,
          refund: totalRefund,
          net_spent: Math.max(0, totalOut - totalRefund),
          tx_count: txCount,
          scoring_calls: scoringCalls,
          scoring_items: scoringItemTotal,
          collect_count: collectCount,
          free_count: freeCount,
          activity_count: activityCount
        },
        points: points
      }
    };
  }

  /** Export matching admin credit + free scoring/collection ledger entries as UTF-8 CSV with BOM. */
  buildAdminBillingCsv(options) {
    const data = this.queryAdminGlobalLedger(Object.assign({}, options || {}, { limit: 2000, offset: 0 }));
    const esc = (val) => {
      const s = String(val === undefined || val === null ? "" : val).replace(/"/g, '""');
      return `"${s}"`;
    };
    const header = ["流水ID", "时间", "客户PK", "操作账号", "账单类型", "服务商/来源", "变更积分", "业务计量", "变更后余额", "简介/备注", "请求ID"].map(esc).join(",");
    const lines = [header];
    for (const item of data.items) {
      const note = item.summary || (item.meta && item.meta.note) || item.resource || "";
      const qtyLabel = `${Number(item.quantity || 1)} ${item.quantity_unit || "笔"}`;
      const balLabel = item.is_free ? "不扣费" : item.balance_after;
      lines.push([
        item.id,
        item.created_at,
        item.customer_pk,
        item.username,
        item.action_label || item.action_type,
        item.provider,
        item.delta,
        qtyLabel,
        balLabel,
        note,
        item.request_id
      ].map(esc).join(","));
    }
    return {
      count: data.items.length,
      csv: "\ufeff" + lines.join("\r\n")
    };
  }
}
module.exports = { BillingService, formatLedgerSummary, formatActionLabel, groupLedgerIntoBusinessEvents };
