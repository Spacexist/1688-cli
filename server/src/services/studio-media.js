"use strict";

const { createHash } = require("node:crypto");
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const { appError } = require("../kernel/errors");
const { requireTenantId } = require("../db/tenant-context");
const { productDraftSchema } = require("../schemas/product-draft.schema");
const { withSceneRenderer } = require("./scene-layout");
const { inspectImage } = require("./image-content");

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

// Compare identities within a single product. Keep the actual URL for reads:
// a re-upload and an earlier result have separate lifetimes in transient storage.
function mediaKey(url, tenantId = requireTenantId()) {
  const value = stripLocalQuery(url);
  const prefix = "/api/v1/cache/image/" + tenantId + "/ephemeral/";
  if (!value.startsWith(prefix)) return value;
  return prefix + value.slice(prefix.length).replace(/^input-([a-f0-9]{64})$/, "result-$1");
}

function skuLabel(row, i) {
  const name = String(row.SubSku1 || "").replace(/^[^:：]+[:：]\s*/, "").trim() || "款式" + (i + 1);
  const size = String(row.SubSku2 || "").replace(/^[^:：]+[:：]\s*/, "").trim()
    || (row.sku_length ? row.sku_length + "cm" : "标准");
  const number = String(i + 1).padStart(2, "0");
  return { sku_id: row.sku_id, name, size, number };
}

function formatRingInches(text) {
  const match = /^(\d+(?:\.\d+)?)\s*(cm|mm|厘米|毫米)?(?:\s*([+×x])\s*(\d+(?:\.\d+)?)\s*(cm|mm|厘米|毫米)?)?$/i.exec(text);
  if (!match) return "";
  const [, first, unit1, join, second, unit2] = match;
  const inches = (value, unit) => (Number(value) / (/^(?:mm|毫米)$/i.test(unit) ? 25.4 : 2.54)).toFixed(2) + "inch";
  return inches(first, unit1 || unit2) + (join ? join + inches(second, unit2 || unit1) : "");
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

  const inchLine = ringOptions.auto_inch === false ? "" : formatRingInches(text);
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

// Read through the workspace's existing cache and private-store adapter. Never fetch a URL here.
function readStudioImage(images, url) {
  // readSync in the private store checks the object key, size and SHA-256 itself.
  const digest = /\/ephemeral\/(?:input|result)-([a-f0-9]{64})$/.exec(url)?.[1];
  if (digest && images.storageStatus?.().mode === "server") {
    const stored = images.forTenant().readLocalImage(url);
    if (stored?.buffer?.length && stored.sha256 === digest) return stored.buffer;
  }
  const file = url.startsWith("/api/v1/cache/image/") && images.readLocalImage(url);
  if (!file?.buffer?.length) {
    throw appError("图片不存在或已过期，请重新上传。", 409, "IMAGE_SOURCE_MISSING");
  }
  // Server uploads have already passed image inspection. Bind the bytes to the requested digest,
  // including in-memory and legacy disk fallbacks. Old path-based images have no such digest.
  if (digest) {
    if (createHash("sha256").update(file.buffer).digest("hex") !== digest) {
      throw appError("图片内容与素材摘要不符，请重新上传。", 409, "IMAGE_INTEGRITY_MISMATCH");
    }
  } else {
    inspectImage(file.buffer);
  }
  return file.buffer;
}

function validateMedia(images, product) {
  const issues = [];
  const checked = new Map();
  function check(rawUrl, scope, field, label) {
    const url = stripLocalQuery(rawUrl);
    if (!url) return;
    if (!checked.has(url)) {
      let problem = null;
      if (/^https?:\/\//i.test(url)) {
        problem = { severity: "warn", code: "IMAGE_EXTERNAL_UNVERIFIED", message: "为外部图片，未核验可用性。" };
      } else {
        try {
          readStudioImage(images, url);
        } catch (error) {
          const invalid = ["IMAGE_INTEGRITY_MISMATCH", "IMAGE_CONTENT_INVALID", "IMAGE_SIZE_INVALID"].includes(error.code);
          problem = {
            severity: "error",
            code: invalid ? "IMAGE_INTEGRITY_MISMATCH" : "IMAGE_SOURCE_MISSING",
            message: invalid ? "内容校验失败，请重新上传。" : "无法读取，请检查存储或重新上传。"
          };
        }
      }
      checked.set(url, problem);
    }
    const issue = checked.get(url);
    if (issue) issues.push({ ...issue, scope, field, message: label + issue.message });
  }
  const gallery = product.gallery_image_urls || [];
  const main = stripLocalQuery(product.main_image_url);
  if (main && !gallery.some(url => stripLocalQuery(url) === main)) {
    check(main, "images", "main_image_url", "商品首图");
  }
  gallery.forEach((url, i) => check(url, "images", "gallery_image_urls[" + i + "]", "主图 #" + (i + 1)));
  if(product.white_image_url){
    const url=stripLocalQuery(product.white_image_url);
    check(url,"images","white_image_url","白底图");
    if(!checked.get(url)){
      const info=inspectImage(readStudioImage(images,url));
      if(info.width!==info.height || info.width<800 || info.bytes>=5*1024*1024 || !["image/png","image/jpeg"].includes(info.mime))
        issues.push({scope:"images",severity:"error",field:"white_image_url",code:"WHITE_IMAGE_INVALID",
          message:"白底图需为正方形 PNG 或 JPG，边长至少 800 像素且小于 5 MB。"});
    }
  }
  (product.detail_image_urls || []).forEach((url, i) => check(url, "detail", "detail_image_urls[" + i + "]", "详情图 #" + (i + 1)));
  (product.sku || []).forEach((row, i) => {
    const field = "sku[" + i + "]";
    const label = "SKU #" + (i + 1);
    const primary = stripLocalQuery(row.sku_image_url);
    check(primary, "sku", field + ".sku_image_url", label + " 的规格图");
    (row.sku_image_urls || []).forEach((url, j) => {
      if (stripLocalQuery(url) !== primary) check(url, "sku", field + ".sku_image_urls[" + j + "]", label + " 的规格图 #" + (j + 1));
    });
  });
  return issues;
}

function selectSource(row, fallback, lineage, key) {
  // SKU order can change between runs. Only an unambiguous single SKU can inherit the cover.
  const selected = stripLocalQuery(row.sku_image_url) || cleanUrlList(row.sku_image_urls)[0] || fallback;
  if (!selected) {
    throw appError("请为 SKU " + row.sku_id + " 绑定可套版的图片。", 409, "STUDIO_COMPOSE_SOURCE_MISSING", { sku_id: row.sku_id });
  }
  // Unwrap only templates recorded on this product. Historical re-uploads may
  // already contain multiple frames. An ordinary generated photo remains selected.
  const seen = new Set();
  let source = selected;
  let prior;
  for (;;) {
    const identity = key(source);
    if (!source || seen.has(identity)) {
      throw appError("套版缺少干净母版，请重新选择成图。", 409, "IMAGE_SOURCE_MISSING");
    }
    seen.add(identity);
    const record = lineage[identity]?.composed ? lineage[identity] : lineage[source];
    if (!record?.composed) break;
    prior = record;
    source = stripLocalQuery(record.source_url || record.versions?.find(v => v.status === "source")?.url || record.original_url);
  }
  // Provenance may have been attached to either URL before the first composition.
  const identity = key(source);
  const input = identity.replace(/\/result-([a-f0-9]{64})$/, "/input-$1");
  const traces = [lineage[source], lineage[identity], key(input) === identity && lineage[input], prior, lineage[selected]];
  const original = traces.map(t => t?.original_url).find(url => url && key(url) !== identity) || source;
  const reference = traces.find(t => t?.reference_url)?.reference_url || "";
  const supplemental = cleanUrlList(row.sku_image_urls).filter(url => !seen.has(key(url)));
  return { source, original, reference, supplemental };
}

function checkCompositionSize(inputs, gallery, details) {
  // Validate the planned slot counts before rendering or writing any files. The output
  // replaces one clean input per SKU in each group. Never trim extra customer images.
  const sources = inputs.map(item => item.source);
  const parsed = productDraftSchema.safeParse({
    gallery_image_urls: [...sources, ...gallery],
    detail_image_urls: [...sources, ...details],
    sku: inputs.map(({ source, supplemental }) => ({ sku_image_urls: [source, ...supplemental] }))
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const label = { gallery_image_urls: "主图", detail_image_urls: "详情图", sku: "单款规格图" }[issue.path[0]];
    throw appError("套版后" + label + "超过上限 " + issue.maximum + "，请先调整图组或规格数量。",
      409, "STUDIO_COMPOSE_MEDIA_LIMIT", { field: issue.path.join("."), maximum: issue.maximum });
  }
}

/** Render one set per SKU, preserving any custom media outside those sets. */
async function composeProduct(platform, platformId, input = {}, requestId, validateBeforeSave) {
  const tenantId = requireTenantId();
  const product = this.products.getProductView(platform, platformId);
  this._assertVersion(product, input.version);
  const { compose_options: options, media_lineage: lineage } = this.repository.getPipeline(platform, platformId, tenantId);
  const templateId = String(input.template_id || options.template_id || "jewelry-v1").trim();
  const series = String(input.series || options.series || product.cargo_number || product.product_name || "精选").trim().slice(0, 8) || "精选";
  const frame = Number.isFinite(Number(input.frame)) ? Math.max(0.25, Math.min(1, Number(input.frame))) : Number(options.frame || 1);
  const showRing = Boolean(input.dimension_ring ?? options.dimension_ring ?? false);
  const ringSizeText = String(input.ring_size_text ?? options.ring_size_text ?? "").trim();
  const skus = product.sku?.length ? product.sku : [{ sku_id: "SKU-01", SubSku1: "款式:主推款", SubSku2: "尺寸:标准" }];
  const gallery = cleanUrlList(product.gallery_image_urls);
  const fallback = skus.length === 1 ? stripLocalQuery(product.main_image_url) || gallery[0] : "";
  const key = url => mediaKey(url, tenantId);
  const inputs = skus.map(row => selectSource(row, fallback, lineage, key));
  const bases = new Set(inputs.map(item => key(item.source)));
  const extras = urls => urls.filter(url => {
    const identity = key(url);
    return !bases.has(identity) && !lineage[identity]?.composed && !lineage[url]?.composed;
  });
  const extraGallery = extras(gallery);
  const extraDetails = extras(cleanUrlList(product.detail_image_urls));
  checkCompositionSize(inputs, extraGallery, extraDetails);
  const nextGallery = [];
  const nextDetails = [];
  const nextSkus = [];
  const outputs = {};
  const now = new Date().toISOString();
  const ensureOpen = () => {
    if (this.images.closed) throw appError("图片服务已关闭。", 503, "IMAGE_CPU_CLOSED");
  };
  for (let i = 0; i < skus.length; i += 1) {
    const row = skus[i];
    const { source, original, reference, supplemental } = inputs[i];
    const { name, size, number } = skuLabel(row, i);
    // Queue one SKU at a time. Pin the original version before enqueueing and
    // recheck on admission. The final database write also enforces that version.
    const buffers = await withSceneRenderer(async draw => {
      ensureOpen();
      this._assertVersion(this.products.getProduct(platform, platformId), product.version);
      const photo = await normalizeSquarePhoto(readStudioImage(this.images, source));
      const result = {};
      for (const kind of ["main", "sku", "detail"]) {
        const png = await draw({ kind, photo, title: series, name: name.slice(0, 8), number, size: size.slice(0, 10), frame });
        result[kind] = showRing && kind !== "detail"
          ? await overlayDimensionRing(png, ringSizeText || size, input.ring_options || {})
          : png;
      }
      return result;
    });
    const rendered = {};
    for (const [kind, png] of Object.entries(buffers)) {
      ensureOpen();
      const stored = await this.images.forTenant().put(png, {}, true);
      const url = stripLocalQuery(stored.image_url);
      rendered[kind] = url;
      outputs[url] = {
        source_url: source,
        original_url: original,
        reference_url: reference,
        result_url: url,
        composed: true,
        printed: {
          sku_id: row.sku_id, name: name.slice(0, 8), number, size: size.slice(0, 10),
          ...(showRing && !ringSizeText && kind !== "detail" && { ring_size: size })
        },
        template_id: templateId,
        frame,
        versions: [
          { url: source, label: "干净母版", status: "source", created_at: now },
          { url, label: "套版 " + templateId, status: "active", created_at: now }
        ]
      };
    }
    nextGallery.push(rendered.main);
    nextDetails.push(rendered.detail);
    nextSkus.push({
      ...row, sku_image_url: rendered.sku,
      sku_image_urls: [rendered.sku, ...supplemental.filter(url => key(url) !== key(rendered.sku))]
    });
  }
  nextGallery.push(...extraGallery);
  nextDetails.push(...extraDetails);

  ensureOpen();
  if (input.apply !== false) {
    const saved = await this.products.upsertCanvasProduct({
      platform,
      platform_id: platformId,
      version: product.version,
      main_image_url: nextGallery[0],
      gallery_image_urls: nextGallery,
      detail_image_urls: nextDetails,
      sku: nextSkus
    }, requestId, { validateBeforeSave });
    const version = saved.product.version;
    // Decisions can arrive while the renderer is running. Only update the composition fields.
    const pipeline = this.repository.getPipeline(platform, platformId, tenantId);
    Object.assign(pipeline.media_lineage, outputs);
    pipeline.compose_options = {
      template_id: templateId, series, frame, dimension_ring: showRing, ring_size_text: ringSizeText
    };
    pipeline.stages.compose = {
      status: "pending_review",
      updated_at: new Date().toISOString(),
      product_version: version,
      summary: "0 积分套版完成（" + templateId + " · " + skus.length + " 组 · frame " + frame + "）"
    };
    this._invalidateUpload(pipeline);
    this.repository.savePipeline(platform, platformId, pipeline, tenantId);
    this._resolveStageRevisions(platform, platformId, "compose", input, tenantId);
    this._publish({
      resource: "studio",
      action: "stage_ready",
      ids: [platform, platformId],
      step: "compose",
      version,
      summary: pipeline.stages.compose.summary
    }, requestId, tenantId);
  }

  const workspace = this.getWorkspace(platform, platformId);
  if (input.apply === false) this._assertVersion(workspace.product, product.version);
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

module.exports = { composeProduct, validateMedia, stripLocalQuery, cleanUrlList, mediaKey, skuLabel, formatRingInches };
