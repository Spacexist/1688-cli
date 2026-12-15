"use strict";

const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const { appError } = require("../kernel/errors");
const { requireTenantId } = require("../db/tenant-context");
const { StudioRepository, STUDIO_STEPS } = require("../repositories/studio.repository");
const { renderLayout } = require("./scene-layout");
const { inspectImage } = require("./image-content");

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

const RING_FONT = ["Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", "PingFang SC", "Arial"]
  .find(font => GlobalFonts.has(font)) || "sans-serif";

function stripLocalQuery(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  if (raw.startsWith("/api/v1/cache/image/")) return raw.split("?")[0];
  return raw;
}

function cleanUrlList(list) {
  if (!Array.isArray(list)) return [];
  return list.map(stripLocalQuery).filter(url => /^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(url));
}

function normalizeAttributes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? item.key ?? item.label ?? "").trim().slice(0, 120);
    const value = String(item.value ?? item.val ?? "").trim().slice(0, 500);
    if (!name && !value) continue;
    out.push({ name, value });
  }
  return out.slice(0, 60);
}

function extractGrades(text) {
  const upper = String(text || "").toUpperCase();
  const found = new Set();
  for (const grade of MATERIAL_GRADES) {
    const re = new RegExp(`(?:^|[^A-Z0-9])${grade}(?:$|[^A-Z0-9])`);
    if (re.test(upper)) found.add(grade);
  }
  return Array.from(found);
}

function formatInchesFromCmText(sizeText) {
  const raw = String(sizeText || "").trim();
  if (!raw) return "";
  const matches = raw.match(/\d+(?:\.\d+)?/g);
  if (!matches || !matches.length) return "";
  const converted = matches.map(n => (Number(n) / 2.54).toFixed(2) + "inch");
  if (raw.includes("+") && converted.length >= 2) {
    return converted.slice(0, 2).join("+");
  }
  return converted[0];
}

async function normalizeSquarePhoto(buffer) {
  const meta = inspectImage(buffer);
  if (meta.width === meta.height) return buffer;
  const img = await loadImage(buffer);
  const side = Math.min(img.width, img.height);
  const sx = Math.floor((img.width - side) / 2);
  const sy = Math.floor((img.height - side) / 2);
  const canvas = createCanvas(side, side);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, side, side, 0, 0, side, side);
  return canvas.encode("png");
}

async function overlayDimensionRing(pngBuffer, sizeLabel, ringOptions = {}) {
  const text = String(sizeLabel || "").trim();
  if (!text) return pngBuffer;
  const img = await loadImage(pngBuffer);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const cx = Math.round(img.width * (Number.isFinite(ringOptions.x) ? ringOptions.x : 0.5));
  const cy = Math.round(img.height * (Number.isFinite(ringOptions.y) ? ringOptions.y : 0.48));
  const radius = Math.round(Math.min(img.width, img.height) * (Number.isFinite(ringOptions.radius) ? ringOptions.radius : 0.145));
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(14, 16, 22, 0.78)";
  ctx.fill();
  ctx.lineWidth = Math.max(3, Math.round(radius * 0.03));
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.stroke();

  const inchLine = ringOptions.auto_inch === false ? "" : formatInchesFromCmText(text);
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const mainPx = Math.max(20, Math.round(radius * 0.27));
  ctx.font = `700 ${mainPx}px ${JSON.stringify(RING_FONT)}`;
  ctx.fillText(text, cx, inchLine ? cy - mainPx * 0.55 : cy, radius * 1.72);
  if (inchLine) {
    const subPx = Math.max(14, Math.round(radius * 0.165));
    ctx.fillStyle = "rgba(235, 238, 245, 0.9)";
    ctx.font = `500 ${subPx}px ${JSON.stringify(RING_FONT)}`;
    ctx.fillText(inchLine, cx, cy + mainPx * 0.65, radius * 1.75);
  }
  ctx.restore();
  return canvas.encode("png");
}

function cleanProductFacts(input = {}) {
  const out = {};
  if (input.cargo_number !== undefined) {
    const v = String(input.cargo_number || "").trim();
    if (v) out.cargo_number = v.slice(0, 80);
  }
  if (input.category_id !== undefined) {
    const v = String(input.category_id || "").trim();
    if (/^[1-9]\d{0,19}$/.test(v)) out.category_id = v;
  }
  if (input.min_order !== undefined && input.min_order !== null && input.min_order !== "") {
    const n = Number(input.min_order);
    if (Number.isInteger(n) && n >= 1) out.min_order = n;
  }
  if (input.unit !== undefined) {
    const v = String(input.unit || "").trim();
    if (v) out.unit = v.slice(0, 20);
  }
  if (input.process !== undefined) {
    out.process = input.process === null || String(input.process).trim() === ""
      ? null
      : String(input.process).trim().slice(0, 240);
  }
  if (input.packed_weight_g !== undefined) {
    if (input.packed_weight_g === null || input.packed_weight_g === "") {
      out.packed_weight_g = null;
    } else {
      const n = Number(input.packed_weight_g);
      if (Number.isFinite(n) && n > 0) out.packed_weight_g = n;
    }
  }
  return out;
}

function evaluateValidation(product) {
  const issues = [];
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
  if (!product.cargo_number) unverifiedFacts.push("货号");
  if (!product.unit) unverifiedFacts.push("销售单位");
  if (!product.min_order) unverifiedFacts.push("起订量");
  if (!product.packed_weight_g) unverifiedFacts.push("包装重量");
  if (!product.process) unverifiedFacts.push("工艺");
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

/** Unified Studio pipeline orchestration: 6-step product editing, 0-credit compose, structured revisions & live Agent wait loop. */
class StudioService {
  constructor({ db, products, images, imageProduction, toolbox, events }) {
    this.repository = new StudioRepository(db);
    this.products = products;
    this.images = images;
    this.imageProduction = imageProduction || null;
    this.toolbox = toolbox || null;
    this.events = events;
    // Live CLI `review wait` subscribers keyed by `${tenantId}:${platform}:${platformId}`.
    this._waiters = new Map();
  }

  _waitKey(tenantId, platform, platformId) {
    return `${tenantId}:${platform}:${platformId}`;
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
    const set = this._waiters.get(this._waitKey(tenant, platform, platformId));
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

    // Race guard: if an operator already submitted a decision after `since` (or after this stage's last CLI output), return immediately.
    const cutoff = since || (cleanStep !== "all" ? pipeline.stages[cleanStep]?.updated_at : null);
    if (cutoff) {
      const recent = this.repository.listRevisions({ platform, platform_id: platformId, limit: 5 }, tenantId);
      const hit = recent.find(rev => {
        if (cleanStep !== "all" && rev.step !== cleanStep && rev.step !== "all") return false;
        return rev.created_at > cutoff;
      });
      if (hit) {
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

    const boundedTimeout = Math.max(1000, Math.min(600000, Number(timeoutMs || 300000)));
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
          version: this.products.getProduct(platform, platformId)?.version || product.version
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
    const limit = Math.max(1, Math.min(100, Number(query.limit || 60)));
    const offset = Math.max(0, Number(query.offset || 0));
    const statusFilter = String(query.status || "all").trim().toLowerCase();
    const summary = this.products.getWorkbenchSummary({
      platform: query.platform || undefined,
      q: query.q || undefined,
      limit: 100,
      offset: 0
    });
    const pipelines = this.repository.listPipelines(tenantId);
    const openCounts = this.repository.countOpenRevisionsByProduct(tenantId);

    const enriched = summary.records.map(rec => {
      const key = rec.platform + ":" + rec.platform_id;
      const saved = pipelines.get(key) || this.repository.getPipeline(rec.platform, rec.platform_id, tenantId);
      const stages = saved.stages;
      let doneSteps = 0;
      let pendingSteps = 0;
      let reworkSteps = 0;
      for (const step of STUDIO_STEPS) {
        const st = stages[step]?.status || "idle";
        if (st === "approved") doneSteps += 1;
        else if (st === "pending_review" || st === "stale") pendingSteps += 1;
        else if (st === "changes_requested") reworkSteps += 1;
      }
      const openRevisions = openCounts.get(key) || 0;
      let studioStatus = "pending";
      if (openRevisions > 0 || reworkSteps > 0) studioStatus = "rework";
      else if (stages.upload?.status === "approved" || doneSteps === STUDIO_STEPS.length) studioStatus = "approved";
      const waitInfo = this.getAgentWaitStatus(rec.platform, rec.platform_id, tenantId);
      return {
        platform: rec.platform,
        platform_id: rec.platform_id,
        product_name: rec.product_name || "未命名商品",
        product_category: rec.product_category || "",
        version: rec.version,
        main_image_url: rec.main_image_url || rec.gallery_image_urls?.[0] || "",
        gallery_count: rec.gallery_count,
        sku_count: rec.sku_count,
        studio_status: studioStatus,
        done_steps: doneSteps,
        total_steps: STUDIO_STEPS.length,
        pending_steps: pendingSteps,
        open_revisions: openRevisions,
        agent_waiting: waitInfo.waiting,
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
      total: filtered.length,
      image_storage: this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" }
    });
  }

  /** Full single-product Studio state (product, 6-step pipeline, lineage, revisions, validation, agent wait state). */
  getWorkspace(platform, platformId) {
    const tenantId = requireTenantId();
    const product = this.products.getProductView(platform, platformId);
    const saved = this.repository.getPipeline(platform, platformId, tenantId);
    const pipeline = inferPipelineFromProduct(product, saved);
    const revisions = this.repository.listRevisions({ platform, platform_id: platformId, limit: 25 }, tenantId);
    const openRevisions = revisions.filter(r => r.status === "open" && r.decision === "changes_requested");
    const validation = evaluateValidation(product);
    const agent = this.getAgentWaitStatus(platform, platformId, tenantId);
    return this._resign({
      product,
      pipeline,
      open_revisions: openRevisions,
      revisions,
      validation,
      agent,
      image_storage: this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" }
    });
  }

  /** Create or initialize a product in Studio (typically called by `starspace init`). */
  async initProduct(input, requestId) {
    const tenantId = requireTenantId();
    const platform = String(input.platform || "1688").trim().toLowerCase();
    const platformId = String(input.platform_id || ("stu_" + Date.now().toString(36))).trim();
    const existing = this.products.getProduct(platform, platformId);
    const gallery = cleanUrlList(input.gallery_image_urls);
    const details = cleanUrlList(input.detail_image_urls);
    const mainImage = stripLocalQuery(input.main_image_url) || gallery[0] || "";
    const attributes = normalizeAttributes(input.attributes_json);
    const facts = cleanProductFacts(input);
    const sku = Array.isArray(input.sku)
      ? input.sku.map(row => ({
          ...row,
          sku_image_url: stripLocalQuery(row.sku_image_url),
          sku_image_urls: row.sku_image_urls ? cleanUrlList(row.sku_image_urls) : undefined
        }))
      : undefined;

    const draft = {
      platform,
      platform_id: platformId,
      version: existing ? Number(existing.version || 1) : 0,
      product_name: String(input.product_name || existing?.product_name || platformId).trim(),
      product_category: String(input.product_category ?? existing?.product_category ?? "").trim(),
      price_currency: String(input.price_currency || "CNY"),
      ...facts
    };
    if (mainImage) draft.main_image_url = mainImage;
    if (gallery.length) draft.gallery_image_urls = gallery;
    if (details.length) draft.detail_image_urls = details;
    if (sku) draft.sku = sku;
    if (attributes.length || !existing) draft.attributes_json = attributes;
    if (input.listing_json) draft.listing_json = input.listing_json;

    const saved = await this.products.upsertCanvasProduct(draft, requestId);
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const now = new Date().toISOString();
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
  async saveProduct(platform, platformId, input, requestId) {
    const tenantId = requireTenantId();
    const existing = this.products.getProduct(platform, platformId);
    if (!existing) throw appError("商品不存在或已被删除。", 404, "PRODUCT_NOT_FOUND");
    const expectedVersion = Number(input.version);
    if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(existing.version || 1)) {
      throw appError("商品版本已变化，请刷新工作台后重试。", 409, "PRODUCT_VERSION_CONFLICT", {
        expected_version: expectedVersion,
        current_version: Number(existing.version || 1)
      });
    }

    const facts = cleanProductFacts(input);
    const draft = {
      platform,
      platform_id: platformId,
      version: expectedVersion,
      ...facts
    };
    if (input.product_name !== undefined) draft.product_name = String(input.product_name || "").trim();
    if (input.product_category !== undefined) draft.product_category = String(input.product_category || "").trim();
    if (input.gallery_image_urls !== undefined) {
      draft.gallery_image_urls = cleanUrlList(input.gallery_image_urls);
      draft.main_image_url = stripLocalQuery(input.main_image_url) || draft.gallery_image_urls[0] || "";
    } else if (input.main_image_url !== undefined) {
      draft.main_image_url = stripLocalQuery(input.main_image_url);
    }
    if (input.detail_image_urls !== undefined) {
      draft.detail_image_urls = cleanUrlList(input.detail_image_urls);
    }
    if (input.sku !== undefined) {
      draft.sku = (Array.isArray(input.sku) ? input.sku : []).map(row => ({
        ...row,
        sku_image_url: stripLocalQuery(row.sku_image_url),
        sku_image_urls: Array.isArray(row.sku_image_urls) ? cleanUrlList(row.sku_image_urls) : undefined
      }));
    }
    if (input.attributes_json !== undefined) {
      draft.attributes_json = normalizeAttributes(input.attributes_json);
    }
    if (input.listing_json !== undefined) {
      const nextListing = { ...input.listing_json };
      if (draft.attributes_json !== undefined) nextListing.attributes = draft.attributes_json;
      draft.listing_json = nextListing;
    }

    const saved = await this.products.upsertCanvasProduct(draft, requestId);
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const now = new Date().toISOString();

    // Mark compose stale if upstream visual/SKU dimensions changed after a previous compose.
    const touchedUpstream = input.gallery_image_urls !== undefined || input.sku !== undefined || input.detail_image_urls !== undefined;
    if (touchedUpstream && pipeline.stages.compose?.status === "approved") {
      pipeline.stages.compose = {
        ...pipeline.stages.compose,
        status: "stale",
        updated_at: now,
        summary: "上游图片或规格已修改，建议 0 积分重套"
      };
    }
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
    const step = normalizeStepName(stepName);
    const existing = this.products.getProduct(platform, platformId);
    if (!existing) throw appError("商品不存在，请先运行 starspace init。", 404, "PRODUCT_NOT_FOUND");
    const currentVersion = Number(existing.version || 1);
    if (input.version !== undefined && Number(input.version) !== currentVersion) {
      throw appError("商品版本已变化，请先拉取最新商品版本。", 409, "PRODUCT_VERSION_CONFLICT", {
        expected_version: Number(input.version),
        current_version: currentVersion
      });
    }

    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const now = new Date().toISOString();
    const draft = { platform, platform_id: platformId, version: currentVersion };
    let shouldWriteProduct = false;
    let stageSummary = String(input.summary || "").trim();

    if (step === "images") {
      if (Array.isArray(input.gallery_image_urls)) {
        const cleaned = cleanUrlList(input.gallery_image_urls);
        draft.gallery_image_urls = cleaned;
        draft.main_image_url = stripLocalQuery(input.main_image_url) || cleaned[0] || "";
        shouldWriteProduct = true;
        stageSummary ||= `已生成 ${cleaned.length} 张主图`;
      }
      if (Array.isArray(input.lineage)) {
        for (const item of input.lineage) {
          const url = stripLocalQuery(item.result_url || item.url);
          if (!url) continue;
          const prev = pipeline.media_lineage[url] || { versions: [] };
          const versions = Array.isArray(prev.versions) ? prev.versions.slice() : [];
          if (item.previous_url) {
            const oldUrl = stripLocalQuery(item.previous_url);
            const oldLineage = pipeline.media_lineage[oldUrl];
            if (oldLineage?.versions) {
              for (const v of oldLineage.versions) {
                if (!versions.some(x => x.url === v.url)) versions.push({ ...v, status: "superseded" });
              }
            } else if (!versions.some(x => x.url === oldUrl)) {
              versions.push({ url: oldUrl, label: "v1", status: "superseded", created_at: prev.updated_at || now });
            }
          }
          if (!versions.some(x => x.url === url)) {
            versions.push({
              url,
              label: item.label || `v${versions.length + 1}`,
              status: "active",
              candidate_id: item.candidate_id || undefined,
              created_at: now
            });
          }
          pipeline.media_lineage[url] = {
            original_url: stripLocalQuery(item.original_url) || prev.original_url || "",
            reference_url: stripLocalQuery(item.reference_url) || prev.reference_url || "",
            result_url: url,
            slot: item.slot || prev.slot || "",
            versions
          };
        }
      }
      // Patch single slot replacement (e.g. redo gallery[2]) without touching other slots
      if (Array.isArray(input.replace_slots) && input.replace_slots.length) {
        const nextGallery = cleanUrlList(draft.gallery_image_urls || existing.gallery_image_urls);
        const nextDetails = cleanUrlList(existing.detail_image_urls);
        for (const rep of input.replace_slots) {
          const newUrl = stripLocalQuery(rep.url);
          if (!newUrl) continue;
          if (rep.group === "gallery" && Number.isInteger(rep.index) && rep.index >= 0) {
            const oldUrl = nextGallery[rep.index];
            nextGallery[rep.index] = newUrl;
            const prevVersions = (oldUrl && pipeline.media_lineage[oldUrl]?.versions)
              ? pipeline.media_lineage[oldUrl].versions.map(v => ({ ...v, status: "superseded" }))
              : (oldUrl ? [{ url: oldUrl, label: "v1", status: "superseded", created_at: now }] : []);
            prevVersions.push({ url: newUrl, label: `v${prevVersions.length + 1}`, status: "active", created_at: now });
            pipeline.media_lineage[newUrl] = {
              original_url: stripLocalQuery(rep.original_url) || pipeline.media_lineage[oldUrl]?.original_url || "",
              reference_url: stripLocalQuery(rep.reference_url) || pipeline.media_lineage[oldUrl]?.reference_url || "",
              result_url: newUrl,
              versions: prevVersions
            };
          } else if (rep.group === "detail" && Number.isInteger(rep.index) && rep.index >= 0) {
            const oldUrl = nextDetails[rep.index];
            nextDetails[rep.index] = newUrl;
            const prevVersions = (oldUrl && pipeline.media_lineage[oldUrl]?.versions)
              ? pipeline.media_lineage[oldUrl].versions.map(v => ({ ...v, status: "superseded" }))
              : (oldUrl ? [{ url: oldUrl, label: "v1", status: "superseded", created_at: now }] : []);
            prevVersions.push({ url: newUrl, label: `v${prevVersions.length + 1}`, status: "active", created_at: now });
            pipeline.media_lineage[newUrl] = {
              original_url: stripLocalQuery(rep.original_url) || pipeline.media_lineage[oldUrl]?.original_url || "",
              reference_url: stripLocalQuery(rep.reference_url) || pipeline.media_lineage[oldUrl]?.reference_url || "",
              result_url: newUrl,
              versions: prevVersions
            };
          }
        }
        draft.gallery_image_urls = nextGallery;
        draft.main_image_url = nextGallery[0] || "";
        draft.detail_image_urls = nextDetails;
        shouldWriteProduct = true;
        stageSummary ||= `已重做替换 ${input.replace_slots.length} 张图片`;
      }
    } else if (step === "sku") {
      if (Array.isArray(input.sku)) {
        draft.sku = input.sku.map(row => ({
          ...row,
          sku_image_url: stripLocalQuery(row.sku_image_url),
          sku_image_urls: Array.isArray(row.sku_image_urls) ? cleanUrlList(row.sku_image_urls) : undefined
        }));
        shouldWriteProduct = true;
        stageSummary ||= `已生成 ${draft.sku.length} 个 SKU`;
      }
      const facts = cleanProductFacts(input);
      if (Object.keys(facts).length) {
        Object.assign(draft, facts);
        shouldWriteProduct = true;
      }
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
        shouldWriteProduct = true;
        stageSummary ||= `AI 已生成标题、文案与 ${attrs.length} 条属性`;
      } else {
        if (input.product_name !== undefined) {
          draft.product_name = String(input.product_name).trim();
          shouldWriteProduct = true;
        }
        if (input.product_category !== undefined) {
          draft.product_category = String(input.product_category).trim();
          shouldWriteProduct = true;
        }
        const facts = cleanProductFacts(input);
        if (Object.keys(facts).length) {
          Object.assign(draft, facts);
          shouldWriteProduct = true;
        }
        if (input.attributes_json !== undefined) {
          draft.attributes_json = normalizeAttributes(input.attributes_json);
          shouldWriteProduct = true;
        }
        if (input.listing_json !== undefined) {
          draft.listing_json = { ...existing.listing_json, ...input.listing_json };
          if (draft.attributes_json !== undefined) draft.listing_json.attributes = draft.attributes_json;
          shouldWriteProduct = true;
        }
        const attrCount = (draft.attributes_json || existing.attributes_json || []).length;
        stageSummary ||= `已更新 Listing 与 ${attrCount} 条属性键值对`;
      }
      // Keep candidate listing history inside pipeline.stages.listing.candidates (bounded to 5)
      if (draft.listing_json || draft.product_name) {
        const prevCands = Array.isArray(pipeline.stages.listing?.candidates) ? pipeline.stages.listing.candidates.slice(-4) : [];
        prevCands.push({
          label: `v${prevCands.length + 1}`,
          title: draft.product_name || draft.listing_json?.title || existing.product_name || "",
          bullet_points: draft.listing_json?.bullet_points || existing.listing_json?.bullet_points || [],
          keywords: draft.listing_json?.keywords || existing.listing_json?.keywords || "",
          description: draft.listing_json?.description || existing.listing_json?.description || "",
          attributes_json: draft.attributes_json || existing.attributes_json || [],
          created_at: now
        });
        pipeline.stages.listing = { ...pipeline.stages.listing, candidates: prevCands };
      }
    } else if (step === "detail") {
      if (Array.isArray(input.detail_image_urls)) {
        draft.detail_image_urls = cleanUrlList(input.detail_image_urls);
        shouldWriteProduct = true;
        stageSummary ||= `已生成 ${draft.detail_image_urls.length} 张详情图`;
      }
      if (Array.isArray(input.lineage)) {
        for (const item of input.lineage) {
          const url = stripLocalQuery(item.result_url || item.url);
          if (!url) continue;
          const prev = pipeline.media_lineage[url] || { versions: [] };
          const versions = Array.isArray(prev.versions) ? prev.versions.slice() : [];
          if (!versions.some(x => x.url === url)) {
            versions.push({ url, label: item.label || `v${versions.length + 1}`, status: "active", created_at: now });
          }
          pipeline.media_lineage[url] = {
            original_url: stripLocalQuery(item.original_url) || prev.original_url || "",
            reference_url: stripLocalQuery(item.reference_url) || prev.reference_url || "",
            result_url: url,
            versions
          };
        }
      }
    } else if (step === "compose") {
      return this.composeProduct(platform, platformId, input, requestId);
    } else if (step === "upload") {
      const currentView = this.products.getProductView(platform, platformId);
      const validation = evaluateValidation(currentView);
      if (!validation.ready_for_upload && !input.force) {
        throw appError("商品存在未通过的阻断校验项，请先在工作台补齐后再定稿上传。", 409, "STUDIO_UPLOAD_BLOCKED", { validation });
      }
      pipeline.stages.upload = {
        status: "approved",
        updated_at: now,
        product_version: currentVersion,
        summary: stageSummary || `已校验通过并锁定服务器版本 v${currentVersion}`
      };
      this.repository.savePipeline(platform, platformId, pipeline, tenantId);
      this._publish({
        resource: "studio",
        action: "stage_ready",
        ids: [platform, platformId],
        step: "upload",
        version: currentVersion
      }, requestId, tenantId);
      return this.getWorkspace(platform, platformId);
    }

    let nextVersion = currentVersion;
    if (shouldWriteProduct) {
      const saved = await this.products.upsertCanvasProduct(draft, requestId);
      nextVersion = saved.product.version;
    }

    pipeline.stages[step] = {
      ...pipeline.stages[step],
      status: "pending_review",
      updated_at: now,
      product_version: nextVersion,
      summary: stageSummary || "已生成待核对"
    };
    if (["images", "sku", "detail"].includes(step) && pipeline.stages.compose?.status === "approved") {
      pipeline.stages.compose = { ...pipeline.stages.compose, status: "stale", updated_at: now, summary: "上游已更新，建议重套" };
    }
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);

    // Resolve any open revision targeting this step or explicitly specified revision_id.
    if (input.revision_id) {
      this.repository.resolveRevision(input.revision_id, input.resolution_note || `CLI 已重做 ${step}`, tenantId);
    } else {
      this.repository.resolveOpenForStep(platform, platformId, step, `CLI 已提交新版本 (${step})`, tenantId);
    }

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
    const tenantId = requireTenantId();
    const product = this.products.getProductView(platform, platformId);
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    const templateId = String(input.template_id || pipeline.compose_options?.template_id || "jewelry-v1").trim();
    const series = String(input.series || pipeline.compose_options?.series || product.cargo_number || product.product_name || "精选").trim().slice(0, 8) || "精选";
    const frame = Number.isFinite(Number(input.frame)) ? Math.max(0.25, Math.min(1, Number(input.frame))) : Number(pipeline.compose_options?.frame || 1);
    const showRing = Boolean(input.dimension_ring ?? pipeline.compose_options?.dimension_ring ?? false);
    const ringSizeText = String(input.ring_size_text ?? pipeline.compose_options?.ring_size_text ?? "").trim();
    const applyToProduct = input.apply !== false;

    const skus = Array.isArray(product.sku) && product.sku.length
      ? product.sku
      : [{ sku_id: "SKU-01", SubSku1: "款式:主推款", SubSku2: "尺寸:标准", sku_image_url: product.main_image_url || product.gallery_image_urls?.[0] || "" }];
    const cleanGallery = cleanUrlList(product.gallery_image_urls);
    const fallbackMain = cleanGallery[0] || stripLocalQuery(product.main_image_url);
    if (!fallbackMain) {
      throw appError("套图至少需要 1 张已上传到服务器的主图或 SKU 图。", 409, "STUDIO_COMPOSE_SOURCE_MISSING");
    }

    const readPhotoBuffer = async (rawUrl) => {
      const target = stripLocalQuery(rawUrl) || fallbackMain;
      const baseSource = pipeline.media_lineage[target]?.original_url || target;
      const local = this.images.readLocalImage(baseSource) || this.images.readLocalImage(target);
      if (!local?.buffer) {
        throw appError("找不到可套版的原图，请先上传原图到服务器。", 409, "IMAGE_SOURCE_MISSING", { url: target });
      }
      return { sourceUrl: baseSource, buffer: await normalizeSquarePhoto(local.buffer) };
    };

    const nextGallery = [];
    const nextDetails = [];
    const nextSkus = [];
    const now = new Date().toISOString();

    for (let i = 0; i < skus.length; i += 1) {
      const row = skus[i];
      const spec1 = String(row.SubSku1 || "").replace(/^[^:：]+[:：]\s*/, "").trim() || `款式${i + 1}`;
      const spec2 = String(row.SubSku2 || "").replace(/^[^:：]+[:：]\s*/, "").trim()
        || (row.sku_length ? `${row.sku_length}cm` : "标准");
      const number = String(i + 1).padStart(2, "0");
      const rawSkuSource = stripLocalQuery(row.sku_image_url) || cleanGallery[i] || fallbackMain;
      const { sourceUrl, buffer } = await readPhotoBuffer(rawSkuSource);

      const rendered = {};
      for (const kind of ["main", "sku", "detail"]) {
        let png = await renderLayout({
          kind,
          photo: buffer,
          title: series,
          name: spec1.slice(0, 8),
          number,
          size: spec2.slice(0, 10),
          frame
        });
        if (showRing && kind !== "detail") {
          png = await overlayDimensionRing(png, ringSizeText || spec2, input.ring_options || {});
        }
        const stored = await this.images.forTenant().put(png, {}, true);
        const url = stripLocalQuery(stored.image_url);
        rendered[kind] = url;
        pipeline.media_lineage[url] = {
          original_url: sourceUrl,
          reference_url: pipeline.media_lineage[sourceUrl]?.reference_url || "",
          result_url: url,
          composed: true,
          template_id: templateId,
          frame,
          versions: [
            { url: sourceUrl, label: "干净母版", status: "source", created_at: now },
            { url, label: `套版 ${templateId}`, status: "active", created_at: now }
          ]
        };
      }
      nextGallery.push(rendered.main);
      nextDetails.push(rendered.detail);
      nextSkus.push({
        ...row,
        sku_image_url: rendered.sku,
        sku_image_urls: [rendered.sku]
      });
    }

    pipeline.compose_options = {
      template_id: templateId,
      series,
      frame,
      dimension_ring: showRing,
      ring_size_text: ringSizeText
    };

    let nextVersion = product.version;
    if (applyToProduct) {
      const saved = await this.products.upsertCanvasProduct({
        platform,
        platform_id: platformId,
        version: product.version,
        main_image_url: nextGallery[0],
        gallery_image_urls: nextGallery,
        detail_image_urls: nextDetails,
        sku: nextSkus
      }, requestId);
      nextVersion = saved.product.version;
    }

    pipeline.stages.compose = {
      status: "pending_review",
      updated_at: now,
      product_version: nextVersion,
      summary: `0 积分套版完成（${templateId} · ${skus.length} 组 · frame ${frame}）`
    };
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);
    this.repository.resolveOpenForStep(platform, platformId, "compose", "已完成 0 积分重套", tenantId);

    this._publish({
      resource: "studio",
      action: "stage_ready",
      ids: [platform, platformId],
      step: "compose",
      version: nextVersion,
      summary: pipeline.stages.compose.summary
    }, requestId, tenantId);

    const workspace = this.getWorkspace(platform, platformId);
    return {
      ...workspace,
      compose_result: this._resign({
        credits: 0,
        template_id: templateId,
        frame,
        dimension_ring: showRing,
        gallery_image_urls: nextGallery,
        detail_image_urls: nextDetails,
        sku_count: nextSkus.length
      })
    };
  }

  /** Human operator approves current step / submits to server, OR requests Agent rework with structured items (no credit cap box). */
  async submitDecision(platform, platformId, input, userId, requestId) {
    const tenantId = requireTenantId();
    const decision = String(input.decision || "").trim();
    if (!["approved", "changes_requested"].includes(decision)) {
      throw appError("审核决定只能是 approved 或 changes_requested。", 400, "STUDIO_INVALID_DECISION");
    }
    const step = input.step && input.step !== "all" ? normalizeStepName(input.step) : "all";

    // Optional atomic save of user's inline edits before recording decision.
    if (input.product_patch && typeof input.product_patch === "object") {
      await this.saveProduct(platform, platformId, {
        ...input.product_patch,
        version: input.version
      }, requestId);
    }

    const product = this.products.getProductView(platform, platformId);
    const pipeline = inferPipelineFromProduct(product, this.repository.getPipeline(platform, platformId, tenantId));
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

    if (decision === "changes_requested" && !items.length && !String(input.summary || "").trim()) {
      throw appError("退回给 Agent 重做时，请至少标出 1 处问题或填写一句说明。", 400, "STUDIO_FEEDBACK_REQUIRED");
    }

    const now = new Date().toISOString();
    const affectedSteps = new Set();
    if (step !== "all") {
      affectedSteps.add(step);
    } else if (decision === "changes_requested") {
      for (const item of items) {
        if (item.kind === "gallery" || item.kind === "image") affectedSteps.add("images");
        else if (item.kind === "sku") affectedSteps.add("sku");
        else if (item.kind === "attribute" || item.kind === "listing") affectedSteps.add("listing");
        else if (item.kind === "detail") affectedSteps.add("detail");
        else if (item.kind === "compose") affectedSteps.add("compose");
      }
      if (!affectedSteps.size) affectedSteps.add("images");
    } else {
      for (const s of STUDIO_STEPS) {
        if (s === "upload") continue;
        if (["pending_review", "changes_requested", "stale"].includes(pipeline.stages[s]?.status)) {
          affectedSteps.add(s);
        }
      }
      if (!affectedSteps.size) affectedSteps.add("images");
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

    // If explicitly approving upload, validate hard errors first.
    if (decision === "approved" && step === "upload") {
      const validation = evaluateValidation(product);
      if (!validation.ready_for_upload) {
        throw appError("商品尚有红色阻断项未修复，请修正后再最终提交。", 409, "STUDIO_UPLOAD_BLOCKED", { validation });
      }
    }

    if (decision === "approved") {
      this.repository.resolveOpenForStep(platform, platformId, step, "人工确认通过", tenantId);
    }

    const revision = this.repository.createRevision({
      platform,
      platform_id: platformId,
      step: step === "all" && affectedSteps.size === 1 ? Array.from(affectedSteps)[0] : step,
      base_version: product.version,
      decision,
      summary: String(input.summary || (decision === "approved" ? `已确认提交 v${product.version}` : `退回 ${items.length} 项重做`)).trim(),
      items,
      actor_user_id: userId
    }, tenantId);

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
    return {
      revisions: this.repository.listRevisions(filter, tenantId)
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
