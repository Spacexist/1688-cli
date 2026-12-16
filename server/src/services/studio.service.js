"use strict";

const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { appError } = require("../kernel/errors");
const { requireTenantId, getTenantContext } = require("../db/tenant-context");
const { hasScope } = require("../kernel/scopes");
const { reviewNoteSchema } = require("../schemas/product-draft.schema");
const { assertImageMetadataOnly } = require("../storage/image-metadata");
const { StudioRepository, STUDIO_STEPS, defaultStages } = require("../repositories/studio.repository");
const { refreshComposition } = require("./studio-composition-state");
const { composeProduct, validateMedia, stripLocalQuery, mediaKey } = require("./studio-media");
const { normalizeAttributes, productFields, applyImageChanges, invalid, stageKeys } = require("./studio-input");
const {tradeErrors}=require("../../../shared/ali1688-trade.mjs");

const MATERIAL_GRADES = ["F136", "G23", "316L", "S925", "925", "18K", "14K", "24K", "PT950"];
const RISK_WORD_PATTERNS = [
  { term: "最便宜", severity: "high", reason: "绝对化/极限价格词" },
  { term: "全网最低", severity: "high", reason: "绝对化/极限价格词" },
  { term: "第一", severity: "medium", reason: "绝对化排名词" },
  { term: "顶级", severity: "medium", reason: "绝对化修饰词" },
  { term: "国家级", severity: "high", reason: "禁限用广告词" },
  { term: "绝对", severity: "medium", reason: "绝对化承诺词" },
  { term: "永久", severity: "medium", reason: "绝对化承诺词" },
  { term: "100%纯", severity: "medium", reason: "绝对化材质承诺" }
];

function extractGrades(text) {
  const upper = String(text || "").toUpperCase();
  const found = new Set();
  for (const grade of MATERIAL_GRADES) {
    const re = new RegExp(`(?:^|[^A-Z0-9])${grade}(?:$|[^A-Z0-9])`);
    if (re.test(upper)) found.add(grade);
  }
  return Array.from(found);
}

function evaluateValidation(product, issues = []) {
  if (product.platform==="1688" || product.sale_terms) for (const [field,message] of Object.entries(tradeErrors(product.sale_terms)))
    issues.push({severity:"error",scope:"sku",field:"sale_terms."+field,code:"TRADE_INVALID",message});
  const title = String(product.product_name || product.listing_json?.title || "").trim();
  const attrs = normalizeAttributes(product.attributes_json || product.listing_json?.attributes || []);
  const skus = Array.isArray(product.sku) ? product.sku : [];
  const gallery = Array.isArray(product.gallery_image_urls) ? product.gallery_image_urls : [];
  const details = Array.isArray(product.detail_image_urls) ? product.detail_image_urls : [];

  if (!title) {
    issues.push({ severity: "error", scope: "listing", field: "product_name", code: "TITLE_MISSING", message: "缺少商品标题" });
  } else if (title.length > 60) {
    issues.push({ severity: "warn", scope: "listing", field: "product_name", code: "TITLE_LONG", message: `标题 ${title.length} 字（1688 建议 30~60 字）` });
  }

  // Risk word check on title, bullets and description
  const textBlocks = [
    { field: "product_name", label: "标题", text: title },
    { field: "listing.description", label: "描述", text: String(product.listing_json?.description || "") },
    { field: "listing.bullet_points", label: "卖点", text: (product.listing_json?.bullet_points || []).join(" ") }
  ];
  for (const block of textBlocks) {
    for (const rule of RISK_WORD_PATTERNS) {
      if (block.text.includes(rule.term)) {
        issues.push({
          severity: rule.severity === "high" ? "error" : "warn",
          scope: "listing",
          field: block.field,
          code: "RISK_WORD",
          term: rule.term,
          message: `${block.label}含风险词「${rule.term}」（${rule.reason}）`
        });
      }
    }
  }

  // Material grade conflict detection (title vs attributes)
  const titleGrades = extractGrades(title);
  const attrGrades = new Map();
  for (let i = 0; i < attrs.length; i += 1) {
    const g = extractGrades(attrs[i].name + " " + attrs[i].value);
    for (const code of g) {
      if (!attrGrades.has(code)) attrGrades.set(code, []);
      attrGrades.get(code).push({ index: i, name: attrs[i].name, value: attrs[i].value });
    }
  }
  const allGrades = new Set([...titleGrades, ...attrGrades.keys()]);
  if (allGrades.size > 1) {
    issues.push({
      severity: "error",
      scope: "attributes",
      field: "attributes_json",
      code: "MATERIAL_GRADE_CONFLICT",
      grades: Array.from(allGrades),
      message: `材质牌号冲突：检测到 ${Array.from(allGrades).join(" / ")}，请核对标题与属性键值对`
    });
  }

  if (!attrs.length) {
    issues.push({ severity: "warn", scope: "attributes", field: "attributes_json", code: "ATTRIBUTES_EMPTY", message: "尚未填写商品属性键值对" });
  } else {
    attrs.forEach((a, idx) => {
      if (!a.name || !a.value) {
        issues.push({
          severity: "warn",
          scope: "attributes",
          field: `attributes_json[${idx}]`,
          code: "ATTRIBUTE_INCOMPLETE",
          message: `第 ${idx + 1} 条属性缺少键或值`
        });
      }
    });
  }

  if (!gallery.length) {
    issues.push({ severity: "error", scope: "images", field: "gallery_image_urls", code: "GALLERY_EMPTY", message: "至少需要 1 张主图" });
  }
  if (!details.length) {
    issues.push({ severity: "warn", scope: "detail", field: "detail_image_urls", code: "DETAIL_EMPTY", message: "尚未配置商品详情图" });
  }

  if (!skus.length) {
    issues.push({ severity: "error", scope: "sku", field: "sku", code: "SKU_EMPTY", message: "至少需要 1 个 SKU 规格" });
  } else {
    const seenIds = new Set();
    let blankStockCount = 0;
    let missingImgCount = 0;
    for (let i = 0; i < skus.length; i += 1) {
      const row = skus[i];
      const skuId = String(row.sku_id || "").trim();
      if (skuId) {
        if (seenIds.has(skuId)) {
          issues.push({ severity: "error", scope: "sku", field: `sku[${i}].sku_id`, code: "SKU_DUPLICATE_ID", message: `SKU 编码重复：${skuId}` });
        }
        seenIds.add(skuId);
      }
      const p = Number(row.sku_price);
      if (!Number.isFinite(p) || p <= 0) {
        issues.push({ severity: "error", scope: "sku", field: `sku[${i}].sku_price`, code: "SKU_PRICE_INVALID", message: `SKU #${i + 1} 价格未填或无效` });
      }
      if (row.sku_stock === null || row.sku_stock === undefined || row.sku_stock === "") {
        blankStockCount += 1;
      } else if (!Number.isSafeInteger(Number(row.sku_stock)) || Number(row.sku_stock) < 0) {
        issues.push({ severity: "error", scope: "sku", field: `sku[${i}].sku_stock`, code: "SKU_STOCK_INVALID", message: `SKU #${i+1} 库存必须为非负整数` });
      }
      if (!row.sku_image_url) {
        missingImgCount += 1;
      }
    }
    if (blankStockCount > 0) {
      issues.push({ severity: "warn", scope: "sku", field: "sku", code: "SKU_STOCK_UNVERIFIED", message: `${blankStockCount} 个 SKU 库存留空（未确认，零库存请显式填 0）` });
    }
    if (missingImgCount > 0) {
      issues.push({ severity: "warn", scope: "sku", field: "sku", code: "SKU_IMAGE_MISSING", message: `${missingImgCount} 个 SKU 尚未绑定规格图` });
    }
  }

  // Product facts
  const unverifiedFacts = [];
  if (product.sku?.some(row=>!row.sku_id?.trim())) unverifiedFacts.push("SKU 货号");
  if (!product.unit) unverifiedFacts.push("销售单位");
  if (!product.min_order) unverifiedFacts.push("起订量");
  if (unverifiedFacts.length) {
    issues.push({
      severity: "info",
      scope: "facts",
      field: "facts",
      code: "FACTS_UNVERIFIED",
      missing: unverifiedFacts,
      message: `待核实基础资料：${unverifiedFacts.join("、")}`
    });
  }

  const errors = issues.filter(i => i.severity === "error");
  const warnings = issues.filter(i => i.severity === "warn");
  return {
    ready_for_upload: errors.length === 0,
    error_count: errors.length,
    warning_count: warnings.length,
    issues
  };
}

function inferPipelineFromProduct(product, savedPipeline) {
  const stages = JSON.parse(JSON.stringify(savedPipeline.stages));
  const hasGallery = Array.isArray(product.gallery_image_urls) && product.gallery_image_urls.length > 0;
  const hasSku = Array.isArray(product.sku) && product.sku.length > 0;
  const hasListing = Boolean(product.product_name) && (
    (Array.isArray(product.attributes_json) && product.attributes_json.length > 0)
    || Boolean(product.listing_json?.description)
    || (Array.isArray(product.listing_json?.bullet_points) && product.listing_json.bullet_points.length > 0)
  );
  const hasDetail = Array.isArray(product.detail_image_urls) && product.detail_image_urls.length > 0;
  const hasCompose = Boolean(product._scene_assembly || Object.keys(savedPipeline.compose_options || {}).length);

  if (stages.images.status === "idle" && hasGallery) stages.images.status = "pending_review";
  if (stages.sku.status === "idle" && hasSku) stages.sku.status = "pending_review";
  if (stages.listing.status === "idle" && hasListing) stages.listing.status = "pending_review";
  if (stages.detail.status === "idle" && hasDetail) stages.detail.status = "pending_review";
  if (stages.compose.status === "idle" && hasCompose) stages.compose.status = "pending_review";

  return {
    ...savedPipeline,
    stages
  };
}

function normalizeStepName(step) {
  const clean = String(step || "").trim().toLowerCase();
  if (!STUDIO_STEPS.includes(clean)) {
    throw appError(`不支持的流水线步骤：${step}（允许：${STUDIO_STEPS.join(", ")}）`, 400, "STUDIO_INVALID_STEP");
  }
  return clean;
}

function pagination(query, defaultLimit) {
  const offset = Number(query.offset ?? 0);
  const limit = Number(query.limit ?? defaultLimit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    invalid("分页参数无效，limit 为 1 至 100，offset 为非负整数。");
  }
  return { offset, limit };
}

function isProductNote(items) {
  return items.length === 1 && items[0].target === "product" && items[0].kind === "product";
}

function reworkSteps(items, submittedStep) {
  const steps = new Set();
  // A whole-product note does not assign blame to an image or any other specific stage.
  if (isProductNote(items)) {
    if (submittedStep && submittedStep !== "upload") steps.add(submittedStep);
    return steps;
  }
  for (const item of items) {
    if (["gallery", "image"].includes(item.kind)) steps.add("images");
    else if (item.kind === "attribute") steps.add("listing");
    else if (STUDIO_STEPS.includes(item.kind)) steps.add(item.kind);
  }
  if (!steps.size) steps.add("images");
  return steps;
}

function revisionTargets(rev, step, revisionId) {
  if (revisionId !== undefined && rev.id !== revisionId) return null;
  if (isProductNote(rev.items) && rev.id !== revisionId) return null;
  const targets = rev.step === "all" ? reworkSteps(rev.items, step) : new Set([rev.step]);
  return targets.has(step) ? targets : null;
}

function stageContent(product, step) {
  const keys = step === "compose" ? ["sku", ...stageKeys.images, ...stageKeys.detail] : stageKeys[step];
  const content = {};
  for (const key of keys) {
    const value = product[key];
    if (key === "main_image_url" || key==="white_image_url") content[key] = mediaKey(value);
    else if (key === "gallery_image_urls" || key === "detail_image_urls") {
      content[key] = (value || []).map(url => mediaKey(url));
    } else if (key === "sku") {
      content.sku = (value || []).map(row => ({
        ...row, sku_image_url: mediaKey(row.sku_image_url),
        sku_image_urls: (row.sku_image_urls || []).map(url => mediaKey(url))
      }));
    } else content[key] = value;
  }
  return content;
}

function studioStatus(stages, openCount) {
  if (openCount || Object.values(stages).some(s => s.status === "changes_requested")) return "rework";
  return stages.upload.status === "approved" ? "approved" : "pending";
}

/** Unified Studio pipeline orchestration: 6-step product editing, 0-credit compose, structured revisions & live Agent wait loop. */
class StudioService {
  constructor({ db, products, images, imageProduction, toolbox, events, categoryTemplates }) {
    this.categoryTemplates = categoryTemplates;
    this.repository = new StudioRepository(db);
    this.products = products;
    this.images = images;
    this.imageProduction = imageProduction || null;
    this.toolbox = toolbox || null;
    this.events = events;
    // Live CLI `review wait` subscribers keyed by `${tenantId}:${platform}:${platformId}`.
    this._waiters = new Map();
  }

  _assertVersion(product, expected, required = false) {
    const current = product ? Number(product.version || 1) : 0;
    if (expected === undefined && !required) return;
    if (!Number.isSafeInteger(expected) || expected !== current) {
      throw appError("请核对当前商品和版本再提交。", 409, "PRODUCT_VERSION_CONFLICT", {
        expected_version: expected ?? null, current_version: current
      });
    }
  }

  _invalidateUpload(pipeline) {
    const stage = pipeline.stages.upload;
    if (stage.status === "approved") {
      stage.status = "stale";
      stage.summary = "原定稿已失效，请核对当前版本后重新定稿";
      stage.updated_at = new Date().toISOString();
    }
  }

  _validation(product, open, pipeline, previous) {
    const issues = validateMedia(this.images, product);
    const limitIssue=this._galleryIssue(product);
    if(limitIssue)issues.push(limitIssue);
    if(product.platform==="1688" && product.category_id==="1037271" && this.categoryTemplates){
      const {styleGroups,styleIssue}=require("./listing-style");
      const groups=styleGroups(this.categoryTemplates.store.categoryTemplate(product.category_id));
      const issue=styleIssue(groups,product.attributes_json);
      if(issue)issues.push({severity:"error",scope:"listing",code:"STYLE_INVALID",field:"风格",message:issue});
    }
    const stale = refreshComposition(product, pipeline, previous);
    if (stale) issues.push(stale);
    if (open.length) issues.push({
      severity: "error", scope: "upload", field: "open_revisions", code: "STUDIO_REWORK_PENDING",
      message: `仍有 ${open.length} 条退回意见待处理`
    });
    return evaluateValidation(product, issues);
  }

  _galleryIssue(product) {
    if(product.platform!=="1688" || !product.category_id)return;
    const rules=this.categoryTemplates?.attributes({cat_id:product.category_id},requireTenantId()).rules;
    const limit=rules?.image_limit ?? (require("./ali1688-sku-categories").supportsSkuDraft(product.category_id)?5:null);
    if(!limit)return;
    const gallery=product.gallery_image_urls || [product.main_image_url].filter(Boolean);
    const white=product.white_image_url && mediaKey(product.white_image_url);
    const count=white ? gallery.filter(url=>mediaKey(url)!==white).length+1 : gallery.length;
    if(count>limit)return {severity:"error",scope:"images",field:"gallery_image_urls",code:"IMAGE_LIMIT",
      message:"主图含白底图最多 "+limit+" 张，当前 "+count+" 张。请减少 "+(count-limit)+" 张普通主图。"};
  }

  _checkGallery(fields,existing) {
    if(!["gallery_image_urls","white_image_url","category_id"].some(k=>Object.hasOwn(fields,k)))return;
    const issue=this._galleryIssue({...existing,...fields});
    if(issue)throw appError(issue.message,409,issue.code,{issues:[issue]});
  }

  _checkMedia(draft) {
    const issues = validateMedia(this.images, draft).filter(i => i.severity === "error");
    if (issues.length) throw appError(issues[0].message, 409, issues[0].code, { issues });
  }

  _requireReady(product, tenantId, previous) {
    const pipeline = this.repository.getPipeline(product.platform, product.platform_id, tenantId);
    const open = this.repository.listOpenRevisions(product.platform, product.platform_id, tenantId);
    const validation = this._validation(product, open, pipeline, previous);
    if (!validation.ready_for_upload) {
      throw appError("商品存在未通过的阻断校验项，请修正后再定稿。", 409, "STUDIO_UPLOAD_BLOCKED", { validation });
    }
  }

  _revisionGuard(platform, platformId, step, input, tenantId) {
    const checkExplicit = () => {
      const rev = this.repository.getRevision(input.revision_id, tenantId);
      if (!rev || rev.platform !== platform || rev.platform_id !== platformId) {
        throw appError("找不到此商品的修订单。", 404, "STUDIO_REVISION_NOT_FOUND");
      }
      if (rev.status !== "open" || !revisionTargets(rev, step, input.revision_id)) {
        throw appError("修订单已处理或与步骤不匹配。", 409, "STUDIO_REVISION_CONFLICT");
      }
    };
    if (input.revision_id !== undefined) checkExplicit();
    // Rendering can overlap feedback or approval. Recheck both explicit and
    // automatically matched revisions inside the product write transaction.
    return (next, previous) => {
      if (input.revision_id !== undefined) checkExplicit();
      else if (!this.repository.listOpenRevisions(platform, platformId, tenantId)
        .some(rev => revisionTargets(rev, step))) return;
      if (!previous || isDeepStrictEqual(stageContent(next, step), stageContent(previous, step))) {
        invalid("本步骤内容没有变化，修订单仍待处理。", "STUDIO_EMPTY_STAGE");
      }
    };
  }

  _resolveStageRevisions(platform, platformId, step, input, tenantId) {
    const open = this.repository.listOpenRevisions(platform, platformId, tenantId);
    if (!open.length) return;
    const { stages } = this.repository.getPipeline(platform, platformId, tenantId);
    for (const rev of open) {
      const targets = revisionTargets(rev, step, input.revision_id);
      if (!targets) continue;
      // A combined image + listing ticket stays open until all requested stages have new output.
      if ([...targets].every(key => stages[key].product_version > rev.base_version &&
          ["pending_review", "approved"].includes(stages[key].status))) {
        this.repository.resolveRevision(rev.id, input.resolution_note || `已提交新版本 (${step})`, tenantId);
      }
    }
  }

  _waitKey(tenantId, platform, platformId) {
    return tenantId + ":" + this.repository.getProductRowId(platform, platformId, tenantId);
  }

  _resign(value) {
    return this.images && typeof this.images.resignValue === "function"
      ? this.images.resignValue(value)
      : value;
  }

  _publish(event, requestId, tenantId) {
    if (this.events && typeof this.events.publish === "function") {
      this.events.publish(event, requestId, tenantId);
    }
  }

  getAgentWaitStatus(platform, platformId, tenantId) {
    const tenant = requireTenantId(tenantId);
    const set = this._waiters.size && this._waiters.get(this._waitKey(tenant, platform, platformId));
    if (!set || set.size === 0) {
      return { waiting: false, count: 0, steps: [] };
    }
    const steps = Array.from(new Set(Array.from(set).map(w => w.step).filter(Boolean)));
    return { waiting: true, count: set.size, steps };
  }

  _notifyWaiters(tenantId, platform, platformId, payload) {
    const key = this._waitKey(tenantId, platform, platformId);
    const set = this._waiters.get(key);
    if (!set || set.size === 0) return 0;
    const matched = [];
    for (const waiter of set) {
      if (!waiter.step || waiter.step === "all" || payload.step === "all" || waiter.step === payload.step) {
        matched.push(waiter);
      }
    }
    for (const waiter of matched) {
      set.delete(waiter);
      waiter.resolve(payload);
    }
    if (set.size === 0) {
      this._waiters.delete(key);
    }
    if (matched.length > 0) {
      this._publish({
        resource: "studio",
        action: "agent_status",
        ids: [String(platform), String(platformId)],
        waiting: this._waiters.has(key),
        steps: this._waiters.has(key) ? Array.from(new Set(Array.from(this._waiters.get(key)).map(w => w.step).filter(Boolean))) : []
      }, payload.request_id || "", tenantId);
    }
    return matched.length;
  }

  /** Block until the human operator approves or requests changes in the Studio UI (Mode A). */
  waitForReview({ platform, platformId, step = "all", since, timeoutMs = 300000 }, signal, requestId) {
    const tenantId = requireTenantId();
    const cleanStep = step === "all" ? "all" : normalizeStepName(step);
    const product = this.products.getProductView(platform, platformId);
    const pipeline = inferPipelineFromProduct(product, this.repository.getPipeline(platform, platformId, tenantId));

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) invalid("等待时间无效。");
    if (since && !Number.isFinite(Date.parse(since))) invalid("请提供有效的审核起始时间。");
    // Scope by step before selecting the latest decision, even when other stages have newer activity.
    const cutoff = since || (cleanStep !== "all" ? pipeline.stages[cleanStep]?.updated_at : null);
    if (cutoff) {
      const hit = this.repository.latestDecision(platform, platformId, cleanStep, tenantId);
      if (hit && Date.parse(hit.created_at) > Date.parse(cutoff)) {
        return Promise.resolve({
          woke: true,
          immediate: true,
          decision: hit.decision,
          step: hit.step,
          version: product.version,
          revision: hit,
          product_summary: {
            platform,
            platform_id: platformId,
            product_name: product.product_name,
            version: product.version
          }
        });
      }
    }

    const boundedTimeout = Math.max(1000, Math.min(600000, timeoutMs));
    const key = this._waitKey(tenantId, platform, platformId);

    return new Promise((resolve) => {
      let settled = false;
      const waiter = {
        step: cleanStep,
        createdAt: Date.now(),
        resolve: (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          resolve(result);
        }
      };

      const cleanup = (reasonPayload) => {
        if (settled) return;
        const set = this._waiters.get(key);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this._waiters.delete(key);
        }
        this._publish({
          resource: "studio",
          action: "agent_status",
          ids: [String(platform), String(platformId)],
          waiting: this._waiters.has(key),
          steps: this._waiters.has(key) ? Array.from(new Set(Array.from(this._waiters.get(key)).map(w => w.step).filter(Boolean))) : []
        }, requestId, tenantId);
        waiter.resolve(reasonPayload);
      };

      const timer = setTimeout(() => {
        cleanup({
          woke: false,
          timeout: true,
          decision: "timeout",
          step: cleanStep,
          version: this._waitKey(tenantId, platform, platformId) === key
            ? this.products.getProduct(platform, platformId)?.version : null
        });
      }, boundedTimeout);
      if (typeof timer.unref === "function") timer.unref();

      const onAbort = () => {
        cleanup({ woke: false, aborted: true, decision: "aborted", step: cleanStep });
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (!this._waiters.has(key)) this._waiters.set(key, new Set());
      this._waiters.get(key).add(waiter);
      this._publish({
        resource: "studio",
        action: "agent_status",
        ids: [String(platform), String(platformId)],
        waiting: true,
        steps: Array.from(new Set(Array.from(this._waiters.get(key)).map(w => w.step).filter(Boolean)))
      }, requestId, tenantId);
    });
  }

  /** Left sidebar product queue with 6-step completion counts and open revision flags. */
  listProducts(query = {}) {
    const tenantId = requireTenantId();
    const { limit, offset } = pagination(query, 60);
    const statusFilter = String(query.status || "all").trim().toLowerCase();
    if (!["all", "pending", "rework", "approved"].includes(statusFilter)) invalid("商品状态无效。");
    const records = this.products.getStudioCards(query);
    const pipelines = this.repository.listPipelines(tenantId, { stagesOnly: true });
    const openCounts = this.repository.countOpenRevisionsByProduct(tenantId);
    const storage = this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" };

    const enriched = records.map(rec => {
      const key = rec.platform + ":" + rec.platform_id;
      const saved = pipelines.get(key) || { stages: defaultStages() };
      if (saved.stages.upload.product_version !== rec.version) this._invalidateUpload(saved);
      const stages = saved.stages;
      if (stages.upload.status === "approved" && storage.mode === "local") {
        // Transient image references can expire or disappear on restart without a product version change.
        const raw = this.products.getProduct(rec.platform, rec.platform_id);
        if (validateMedia(this.images, raw).some(i => i.severity === "error")) this._invalidateUpload(saved);
      }
      let doneSteps = 0;
      let pendingSteps = 0;
      for (const step of STUDIO_STEPS) {
        const st = stages[step]?.status || "idle";
        if (st === "approved") doneSteps += 1;
        else if (st === "pending_review" || st === "stale") pendingSteps += 1;
      }
      const openRevisions = openCounts.get(key) || 0;
      const waiting = this._waiters.has(tenantId + ":" + rec.id);
      return {
        platform: rec.platform,
        platform_id: rec.platform_id,
        product_name: rec.product_name || "未命名商品",
        product_category: rec.product_category || "",
        cargo_number: rec.cargo_number,
        version: rec.version,
        main_image_url: rec.main_image_url || rec.gallery_image_urls?.[0] || "",
        gallery_count: rec.gallery_count,
        sku_count: rec.sku_count,
        studio_status: studioStatus(stages, openRevisions),
        done_steps: doneSteps,
        total_steps: STUDIO_STEPS.length,
        pending_steps: pendingSteps,
        open_revisions: openRevisions,
        agent_waiting: waiting,
        has_risk_words: Boolean(rec.compliance?.has_risk_words),
        stages
      };
    });

    const counts = {
      all: enriched.length,
      pending: enriched.filter(i => i.studio_status === "pending").length,
      rework: enriched.filter(i => i.studio_status === "rework").length,
      approved: enriched.filter(i => i.studio_status === "approved").length
    };
    const filtered = statusFilter === "all"
      ? enriched
      : enriched.filter(item => item.studio_status === statusFilter);
    const paged = filtered.slice(offset, offset + limit);

    return this._resign({
      items: paged,
      counts,
      total: filtered.length, limit, offset,
      next_offset: offset + limit < filtered.length ? offset + limit : null,
      image_storage: storage
    });
  }

  /** Full single-product Studio state (product, 6-step pipeline, lineage, revisions, validation, agent wait state). */
  getWorkspace(platform, platformId, includeCatalog=false) {
    const tenantId = requireTenantId();
    const product = this.products.getProductView(platform, platformId);
    const saved = this.repository.getPipeline(platform, platformId, tenantId);
    const pipeline = inferPipelineFromProduct(product, saved);
    const revisions = this.repository.listRevisions({ platform, platform_id: platformId, limit: 25 }, tenantId);
    const openRevisions = this.repository.listOpenRevisions(platform, platformId, tenantId);
    const validation = this._validation(product, openRevisions, pipeline);
    if (pipeline.stages.upload.product_version !== product.version || !validation.ready_for_upload) {
      this._invalidateUpload(pipeline);
    }
    const agent = this.getAgentWaitStatus(platform, platformId, tenantId);
    const workspace = this._resign({
      product,
      pipeline,
      studio_status: studioStatus(pipeline.stages, openRevisions.length),
      open_revisions: openRevisions,
      revisions,
      validation,
      agent,
      image_storage: this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" }
    });
    // The note is user text. A pasted image path must never be rewritten as a signed asset.
    workspace.review_note = this.repository.getReviewNote(platform, platformId, tenantId);
    const auth=getTenantContext();
    if (this.categoryTemplates && (auth?.role==="admin" || auth?.features?.allow_1688) &&
        (!auth.apiTokenId || hasScope(auth.scopes,"ali1688:read") && hasScope(auth.scopes,"products:read"))) {
      if (product.category_id) workspace.attribute_options=this.categoryTemplates.choices(product,tenantId);
      if (includeCatalog) workspace.attribute_catalog=this.categoryTemplates.catalog(tenantId);
    }
    if (this.imageProduction?.templates && typeof this.imageProduction.templates.listTemplates === "function") {
      try {
        workspace.cover_catalog = this.imageProduction.templates.listTemplates().cover_catalog || null;
      } catch {}
    }
    return workspace;
  }

  saveReviewNote(platform, platformId, input) {
    const tenantId = requireTenantId();
    const parsed = reviewNoteSchema.safeParse(input);
    if (!parsed.success) invalid("请提供商品标识、笔记版本和不超过 600 字的笔记内容。");
    assertImageMetadataOnly(parsed.data.text);
    const saved = this.repository.saveReviewNote(platform, platformId, parsed.data, tenantId);
    if (saved) return { review_note: saved };
    const current = this.repository.getReviewNote(platform, platformId, tenantId);
    if (!current) throw appError("商品不存在或已被删除。", 404, "PRODUCT_NOT_FOUND");
    const message = current.product_id === parsed.data.product_id
      ? "笔记已被修改，请重新读取并核对后再保存。"
      : "商品已变更，请重新打开当前商品后再保存笔记。";
    throw appError(message, 409, "STUDIO_NOTE_VERSION_CONFLICT", {
      expected_version: parsed.data.version, current_version: current.version
    });
  }

  /** Create or initialize a product in Studio (typically called by `starspace init`). */
  async initProduct(input, requestId) {
    const tenantId = requireTenantId();
    const platform = String(input.platform || "1688").trim().toLowerCase();
    const platformId = String(input.platform_id ?? ("stu_" + randomUUID())).trim();
    if (!platformId || platformId.length > 120 || !["1688", "temu", "tiktok", "shein"].includes(platform)) {
      invalid("商品平台或编号无效。");
    }
    const existing = this.products.getProduct(platform, platformId);
    this._assertVersion(existing, input.version, !!existing);
    const draft = { ...productFields(input), platform, platform_id: platformId, version: input.version ?? 0 };
    this._checkMedia(draft);
    this._checkGallery(draft,existing);
    if (!existing) draft.product_name ||= platformId;
    const gallery = draft.gallery_image_urls || (draft.main_image_url ? [draft.main_image_url] : []);
    const details = draft.detail_image_urls || [];
    const attributes = draft.attributes_json || [];
    const sku = draft.sku;
    const saved = await this.products.upsertCanvasProduct(draft, requestId);
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const now = new Date().toISOString();
    this._invalidateUpload(pipeline);
    refreshComposition(saved.product, pipeline, existing);
    if (gallery.length) {
      pipeline.stages.images = { status: "pending_review", updated_at: now, product_version: saved.product.version, summary: `已导入 ${gallery.length} 张原图` };
      for (const url of gallery) {
        if (!pipeline.media_lineage[url]) {
          pipeline.media_lineage[url] = { original_url: url, versions: [{ url, label: "原图", status: "active", created_at: now }] };
        }
      }
    }
    if (sku?.length) pipeline.stages.sku = { status: "pending_review", updated_at: now, product_version: saved.product.version, summary: `已初始化 ${sku.length} 个 SKU` };
    if (attributes.length || input.listing_json) pipeline.stages.listing = { status: "pending_review", updated_at: now, product_version: saved.product.version, summary: `已初始化文案与 ${attributes.length} 条属性` };
    if (details.length) pipeline.stages.detail = { status: "pending_review", updated_at: now, product_version: saved.product.version, summary: `已导入 ${details.length} 张详情图` };
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);

    this._publish({
      resource: "studio",
      action: "product_initialized",
      ids: [platform, platformId],
      version: saved.product.version
    }, requestId, tenantId);

    return this.getWorkspace(platform, platformId);
  }

  /** Unified human save from the Studio UI (updates title, facts, images, SKUs, attributes_json, listing_json atomically). */
  async saveProduct(platform, platformId, input, requestId, { finalizing = false } = {}) {
    const tenantId = requireTenantId();
    const existing = this.products.getProduct(platform, platformId);
    if (!existing) throw appError("商品不存在或已被删除。", 404, "PRODUCT_NOT_FOUND");
    this._assertVersion(existing, input.version, true);
    const fields = productFields(input);
    if (!Object.keys(fields).length && !input.compose_options) invalid("没有可保存的商品字段。");
    this._checkMedia(fields);
    const draft = { ...fields, platform, platform_id: platformId, version: input.version };
    this._checkGallery(draft,existing);

    const saved = await this.products.upsertCanvasProduct(draft, requestId, {
      validateBeforeSave: finalizing ? (product, previous) => this._requireReady(product, tenantId, previous) : undefined
    });
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    this._invalidateUpload(pipeline);
    refreshComposition(saved.product, pipeline, existing);
    if (input.compose_options && typeof input.compose_options === "object") {
      pipeline.compose_options = { ...pipeline.compose_options, ...input.compose_options };
    }
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);

    this._publish({
      resource: "studio",
      action: "product_saved",
      ids: [platform, platformId],
      version: saved.product.version
    }, requestId, tenantId);

    return this.getWorkspace(platform, platformId);
  }

  /** CLI commits output for one specific stage (images | sku | listing | detail | compose | upload) without clobbering unrelated human edits. */
  async recordStageOutput(platform, platformId, stepName, input, requestId) {
    const tenantId = requireTenantId();
    let step = normalizeStepName(stepName);
    // Legacy image commands may address a detail slot. Never close an unrelated gallery ticket.
    if (step === "images" && Array.isArray(input.replace_slots) && input.replace_slots.some(r => r?.group === "detail")) {
      if (input.gallery_image_urls || input.main_image_url || input.replace_slots.some(r => r?.group !== "detail")) {
        invalid("请分开提交主图和详情图替换。");
      }
      step = "detail";
    }
    if (step === "compose") return this.composeProduct(platform, platformId, input, requestId);
    const existing = this.products.getProduct(platform, platformId);
    if (!existing) throw appError("商品不存在，请先运行 starspace init。", 404, "PRODUCT_NOT_FOUND");
    this._assertVersion(existing, input.version);
    const validateBeforeSave = this._revisionGuard(platform, platformId, step, input, tenantId);
    const currentVersion = Number(existing.version || 1);
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const now = new Date().toISOString();
    let stageSummary = String(input.summary || "").trim();

    if (step === "upload") {
      this._requireReady(this.products.getProductView(platform, platformId), tenantId);
      pipeline.stages.upload = {
        status: "approved", updated_at: now, product_version: currentVersion,
        summary: stageSummary || `已校验通过并锁定服务器版本 v${currentVersion}`
      };
      this.repository.savePipeline(platform, platformId, pipeline, tenantId);
      this._publish({
        resource: "studio", action: "stage_ready", ids: [platform, platformId], step, version: currentVersion
      }, requestId, tenantId);
      return this.getWorkspace(platform, platformId);
    }

    const draft = productFields(input, step);
    if (step === "images" || step === "detail") {
      applyImageChanges(draft, input, existing, pipeline, step, now);
      if (input.replace_slots) stageSummary ||= `已重做替换 ${input.replace_slots.length} 张图片`;
      else if (step === "detail") stageSummary ||= `已生成 ${draft.detail_image_urls.length} 张详情图`;
      else stageSummary ||= `已生成 ${draft.gallery_image_urls?.length || 1} 张主图`;
    } else if (step === "sku") {
      if (!draft.sku?.length) invalid("请提交 SKU 行，清空规格请使用商品编辑。", "STUDIO_EMPTY_STAGE");
      stageSummary ||= `已生成 ${draft.sku.length} 个 SKU`;
    } else if (step === "listing") {
      if (input.auto_generate && this.toolbox && typeof this.toolbox.generateListing === "function") {
        const generated = await this.toolbox.generateListing({
          platform,
          platform_id: platformId,
          language: String(input.language || "中文"),
          target_platform: String(input.target_platform || "1688"),
          brief: String(input.brief || "")
        }, requestId);
        const l = generated.listing || generated;
        if (l.title) draft.product_name = String(l.title);
        const attrs = normalizeAttributes(l.attributes || input.attributes_json || existing.attributes_json);
        draft.attributes_json = attrs;
        draft.listing_json = {
          title: l.title || existing.product_name || "",
          language: l.language || String(input.language || "中文"),
          bullet_points: Array.isArray(l.bullet_points) ? l.bullet_points : [],
          description: String(l.description || ""),
          keywords: Array.isArray(l.keywords) ? l.keywords.join(", ") : String(l.keywords || ""),
          highlights: Array.isArray(l.highlights) ? l.highlights : [],
          attributes: attrs
        };
        stageSummary ||= `AI 已生成标题、文案与 ${attrs.length} 条属性`;
      } else {
        const attrCount = (draft.attributes_json || existing.attributes_json || []).length;
        stageSummary ||= `已更新 Listing 与 ${attrCount} 条属性键值对`;
      }
    }

    if (!Object.keys(draft).length) invalid("没有提交有效的步骤产物。", "STUDIO_EMPTY_STAGE");
    this._checkMedia(draft);
    this._checkGallery({...draft,platform},existing);
    const saved = await this.products.upsertCanvasProduct({
      ...draft, platform, platform_id: platformId, version: currentVersion
    }, requestId, { validateBeforeSave });
    const nextVersion = saved.product.version;
    if (step === "listing" && (draft.listing_json || draft.product_name)) {
      // Version numbers belong to persisted products, independent of the history window.
      const listing = pipeline.stages.listing;
      const history = Array.isArray(listing.candidates) ? listing.candidates.slice(-4) : [];
      const { product_name, listing_json: content, attributes_json } = saved.product;
      history.push({
        label: `v${nextVersion}`, title: product_name, attributes_json,
        bullet_points: content?.bullet_points || [], keywords: content?.keywords || "",
        description: content?.description || "", created_at: now
      });
      listing.candidates = history;
    }
    this._invalidateUpload(pipeline);
    pipeline.stages[step] = {
      ...pipeline.stages[step],
      status: "pending_review",
      updated_at: now,
      product_version: nextVersion,
      summary: stageSummary || "已生成待核对"
    };
    refreshComposition(saved.product, pipeline, existing);
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);

    this._resolveStageRevisions(platform, platformId, step, input, tenantId);

    this._publish({
      resource: "studio",
      action: "stage_ready",
      ids: [platform, platformId],
      step,
      version: nextVersion,
      summary: pipeline.stages[step].summary
    }, requestId, tenantId);

    return this.getWorkspace(platform, platformId);
  }

  /** 0-credit server-side Canvas template composition (main + sku + detail + optional vector dimension ring). */
  async composeProduct(platform, platformId, input = {}, requestId) {
    const validateBeforeSave = this._revisionGuard(platform, platformId, "compose", input, requireTenantId());
    return composeProduct.call(this, platform, platformId, input, requestId, validateBeforeSave);
  }

  /** Human operator approves current step / submits to server, OR requests Agent rework with structured items (no credit cap box). */
  async submitDecision(platform, platformId, input, userId, requestId) {
    const tenantId = requireTenantId();
    const decision = String(input.decision || "").trim();
    if (!["approved", "changes_requested"].includes(decision)) {
      throw appError("审核决定只能是 approved 或 changes_requested。", 400, "STUDIO_INVALID_DECISION");
    }
    const step = input.step && input.step !== "all" ? normalizeStepName(input.step) : "all";

    const original = this.products.getProductView(platform, platformId);
    this._assertVersion(original, input.version, true);
    const items = Array.isArray(input.items) ? input.items.slice(0, 50).map(item => ({
      target: String(item.target || "").trim().slice(0, 120),
      kind: String(item.kind || "general").trim().slice(0, 40),
      label: String(item.label || item.target || "").trim().slice(0, 160),
      tags: Array.isArray(item.tags) ? item.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 10) : [],
      note: String(item.note || "").trim().slice(0, 600),
      candidate_id: item.candidate_id ? String(item.candidate_id).trim().slice(0, 120) : undefined,
      asset_url: item.asset_url ? stripLocalQuery(item.asset_url) : undefined,
      bbox: Array.isArray(item.bbox) && item.bbox.length === 4 ? item.bbox.map(Number) : undefined
    })) : [];

    if (isProductNote(items) && step !== "all") invalid("商品笔记需按整款提交。");
    if (decision === "changes_requested" && !String(input.summary || "").trim() &&
        (!items.length || (isProductNote(items) && !items[0].note))) {
      throw appError("退回给 Agent 重做时，请至少标出 1 处问题或填写一句说明。", 400, "STUDIO_FEEDBACK_REQUIRED");
    }

    const finalizing = decision === "approved" && step === "upload";
    let product = original;
    if (input.product_patch && typeof input.product_patch === "object") {
      const saved = await this.saveProduct(platform, platformId, { ...input.product_patch, version: input.version }, requestId, { finalizing });
      product = this.products.getProductView(platform, platformId);
      this._assertVersion(product, saved.product.version);
    }
    const pipeline = inferPipelineFromProduct(product, this.repository.getPipeline(platform, platformId, tenantId));
    if (decision === "changes_requested") this._invalidateUpload(pipeline);
    const now = new Date().toISOString();
    const affectedSteps = new Set();
    const confirmingNote = step === "all" && decision === "approved" &&
      this.repository.listOpenRevisions(platform, platformId, tenantId).some(rev => isProductNote(rev.items));
    if (step !== "all") {
      affectedSteps.add(step);
    } else if (decision === "changes_requested") {
      for (const name of reworkSteps(items)) affectedSteps.add(name);
    } else {
      for (const s of STUDIO_STEPS) {
        if (s === "upload") continue;
        if (["pending_review", "changes_requested", "stale"].includes(pipeline.stages[s]?.status)) {
          affectedSteps.add(s);
        }
      }
      if (!affectedSteps.size && !confirmingNote) affectedSteps.add("images");
    }

    for (const s of affectedSteps) {
      pipeline.stages[s] = {
        ...pipeline.stages[s],
        status: decision === "approved" ? "approved" : "changes_requested",
        updated_at: now,
        product_version: product.version,
        summary: decision === "approved"
          ? `已确认提交服务器 (v${product.version})`
          : `已退回 ${items.length || 1} 项待 Agent 重做`
      };
    }

    // An inline edit was already checked against the candidate version inside its write transaction.
    if (finalizing && !input.product_patch) this._requireReady(product, tenantId);

    if (decision === "approved") {
      this.repository.resolveOpenForStep(platform, platformId, step, "人工确认通过", tenantId);
    }

    const revision = this.repository.createRevision({
      platform,
      platform_id: platformId,
      step: step === "all" && !confirmingNote && affectedSteps.size === 1 ? Array.from(affectedSteps)[0] : step,
      base_version: product.version,
      decision,
      summary: String(input.summary || (decision === "approved" ? `已确认提交 v${product.version}` : `退回 ${items.length} 项重做`)).trim(),
      items,
      actor_user_id: userId
    }, tenantId);

    refreshComposition(product, pipeline);
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);

    const nextStep = STUDIO_STEPS.find(s => pipeline.stages[s]?.status !== "approved") || null;
    const wakePayload = {
      woke: true,
      request_id: requestId,
      decision,
      step: revision.step,
      next_step: nextStep,
      version: product.version,
      revision,
      product_summary: {
        platform,
        platform_id: platformId,
        product_name: product.product_name,
        version: product.version
      }
    };
    const wokeAgents = this._notifyWaiters(tenantId, platform, platformId, wakePayload);

    this._publish({
      resource: "studio",
      action: "decision_submitted",
      ids: [platform, platformId],
      decision,
      step: revision.step,
      revision_id: revision.id,
      version: product.version,
      woke_agents: wokeAgents
    }, requestId, tenantId);

    const workspace = this.getWorkspace(platform, platformId);
    return {
      ...workspace,
      revision,
      woke_agents: wokeAgents,
      next_step: nextStep
    };
  }

  listRevisions(filter = {}) {
    const tenantId = requireTenantId();
    if (filter.platform_id && filter.platform && !this.products.getProduct(filter.platform, filter.platform_id)) {
      throw appError("商品不存在或已被删除。", 404, "PRODUCT_NOT_FOUND");
    }
    const { limit, offset } = pagination(filter, 100);
    const total = this.repository.countRevisions(filter, tenantId);
    return {
      revisions: this.repository.listRevisions({ ...filter, limit, offset }, tenantId),
      total, offset, limit, next_offset: offset + limit < total ? offset + limit : null
    };
  }

  getRevision(revisionId) {
    const tenantId = requireTenantId();
    const rev = this.repository.getRevision(revisionId, tenantId);
    if (!rev) throw appError("找不到该修订单。", 404, "STUDIO_REVISION_NOT_FOUND");
    return { revision: rev };
  }

  resolveRevision(revisionId, note, requestId) {
    const tenantId = requireTenantId();
    const rev = this.repository.resolveRevision(revisionId, note, tenantId);
    if (!rev) throw appError("修订单不存在或已处理。", 404, "STUDIO_REVISION_NOT_FOUND");
    this._publish({
      resource: "studio",
      action: "revision_resolved",
      ids: [rev.platform, rev.platform_id],
      revision_id: rev.id
    }, requestId, tenantId);
    return { revision: rev };
  }
}

module.exports = { StudioService, evaluateValidation, normalizeAttributes, STUDIO_STEPS };
