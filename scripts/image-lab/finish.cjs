"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { requireAuthContext } = require("../../server/src/db/tenant-context");
const { createExecutionContext } = require("../../server/src/kernel/execution-context");
const { appError } = require("../../server/src/kernel/errors");
const { assetRef, withoutImageSignature } = require("../../server/src/storage/image-metadata");

const panels = { main: "主图", sku: "规格图", detail: "详情图" };
const pending = new Set();

function assetId(url, tenantId) {
  const ref = assetRef.exec(withoutImageSignature(url));
  if (!ref || ref[1] !== String(tenantId)) throw appError("请选择当前工作区的场景图。", 403, "IMAGE_ACCESS_DENIED");
  return ref[3];
}

// The lab seeds version 1. Never substitute a newer, manually edited version on retry.
function selection(recipe, tasks, tenantId, identity) {
  const styles = recipe.styles.map(style => ({ ...style }));
  const slots = [];
  if (tasks.length !== recipe.shots.length) throw appError("场景图数量与制图方案不符。", 409, "IMAGE_SOURCE_MISSING");
  for (const [kind, label] of Object.entries(panels)) {
    const scene = recipe.scenes.findIndex(s => s.kind === kind);
    for (const [sku, style] of styles.entries()) {
      const shot = recipe.shots.find(s => s.sku === sku + 1 && s.scene === scene + 1);
      const task = tasks.find(t => t.scene === scene && t.request_body?.target?.sku_id === style.sku_id);
      const job = task?.job;
      const candidate = job?.candidates?.[0];
      if (!shot || job?.status !== "succeeded" || candidate?.status !== "succeeded" || !candidate.image_url ||
          !candidate.candidate_id || job.target?.sku_id !== style.sku_id || job.version !== 1 ||
          job.platform !== identity.platform || job.platform_id !== identity.platform_id) {
        throw appError(style.name + " · " + label + " 未就绪，请核对原任务，本次不会重新生图。", 409, "IMAGE_CANDIDATE_PENDING");
      }
      style[kind] = { asset_id: assetId(candidate.image_url, tenantId), frame: shot.frame };
      slots.push({ sku, kind, label: style.name + " · " + label, candidate_id: candidate.candidate_id, source: task.id });
    }
  }
  return { styles, slots };
}

function readLayouts(product, receipt, styles, slots, tenantId) {
  const cards = new Map(product.sku.map(row => [row.sku_id, row.sku_image_url]));
  const mismatch = () => appError("商品版本或图片回读不一致，请核对商品。", 409, "PRODUCT_VERSION_CONFLICT");
  if (product.version !== receipt.version || receipt.layouts.length !== slots.length ||
      [product.gallery_image_urls, product.detail_image_urls, product.sku].some(list => list.length !== styles.length)) {
    throw mismatch();
  }
  return slots.map(slot => {
    const { sku, kind } = slot;
    const style = styles[sku];
    const output = receipt.layouts.find(row => row.sku_id === style.sku_id && row.kind === kind);
    const url = withoutImageSignature(kind === "sku" ? cards.get(style.sku_id)
      : kind === "main" ? product.gallery_image_urls[sku] : product.detail_image_urls[sku]);
    if (!output || output.source_sha256 !== style[kind].asset_id || output.sha256 !== assetId(url, tenantId)) throw mismatch();
    return { ...slot, url, sha256: output.sha256, frame: output.frame };
  });
}

// Make the complete UI manifest visible in one step, without replacing an existing file.
function saveManifest(file, data) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx", flush: true });
    fs.linkSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

module.exports = async function finish({ capabilityRegistry, products }, state, storage, { identity, recipe }) {
  const file = path.join(storage, "assembled.json");
  const ctx = createExecutionContext(requireAuthContext());
  const operation = capabilityRegistry.get("production.images.assemble");
  ctx.assertFeature(operation.feature);
  ctx.assertScope(operation.scope);
  if (!operation.discoverySchema(ctx)) throw appError("当前凭证缺少商品组装权限。", 403, "SCOPE_INSUFFICIENT");
  if (pending.has(file)) throw appError("正在组装，请稍候。", 409, "ASSEMBLY_IN_PROGRESS");
  const { product, tasks, assembled } = state();
  if (assembled || fs.existsSync(file)) return { version: product.version, reused: true };
  pending.add(file);
  try {
    const { styles, slots } = selection(recipe, tasks, ctx.tenantId, identity);
    const { series, cargo_number, title, description, keywords } = recipe;
    // The registered operation owns assemblySchema, rendering, version checks and the durable receipt.
    const input = capabilityRegistry.validateInput(operation, {
      ...identity, version: 1, template_id: "jewelry-v1", series, cargo_number, title, description, keywords, styles
    });
    const receipt = await operation.handler(input, ctx);
    const saved = products.getProductView(identity.platform, identity.platform_id);
    const layouts = readLayouts(saved, receipt, input.styles, slots, ctx.tenantId);
    const { version, reused } = receipt;
    saveManifest(file, { version, layouts });
    if (reused) return { version, reused };
    return { version, main: styles.length, sku: styles.length, detail: styles.length, paid: false };
  } finally {
    pending.delete(file);
  }
};
