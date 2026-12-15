"use strict";

const { mediaKey, skuLabel } = require("./studio-media");

const staleMessage = "套图与当前 SKU 的名称、尺寸、顺序或底图不一致，请重新套版或移除旧套图。";

// Older renders have no printed fields. Remember the last known labels before a
// Studio edit, only on active assets that can be linked to the same clean source.
function rememberLabels(previous, record) {
  const groups = [previous.gallery_image_urls, previous.detail_image_urls];
  for (const [index, row] of (previous.sku || []).entries()) {
    const primary = record(row.sku_image_url);
    if (!primary?.composed || primary.printed) continue;
    const { sku_id, name, size, number } = skuLabel(row, index);
    const printed = { sku_id, name: name.slice(0, 8), size: size.slice(0, 10), number };
    primary.printed = printed;
    for (const group of groups) {
      const related = record(group?.[index]);
      if (related?.composed && !related.printed && mediaKey(related.source_url) === mediaKey(primary.source_url)) {
        related.printed = printed;
      }
    }
  }
}

function outdated(product, pipeline, previous) {
  const history = pipeline.media_lineage;
  const record = url => history[mediaKey(url)];
  if (!Object.keys(history).length) return false;
  if (previous) rememberLabels(previous, record);
  const rows = new Map();
  for (const [index, row] of (product.sku || []).entries()) {
    const primary = record(row.sku_image_url);
    const source = primary?.composed ? primary.source_url : row.sku_image_url;
    rows.set(row.sku_id, { ...skuLabel(row, index), source: mediaKey(source) });
  }

  function mismatch(url, owner) {
    const image = record(url);
    if (!image?.composed || !image.printed) return false;
    const label = image.printed;
    const current = rows.get(label.sku_id);
    return !current || (owner !== undefined && owner !== label.sku_id) ||
      current.name.slice(0, 8) !== label.name || current.size.slice(0, 10) !== label.size ||
      (label.ring_size !== undefined && current.size !== label.ring_size) ||
      current.number !== label.number || current.source !== mediaKey(image.source_url);
  }

  // Historical outputs that are no longer attached cannot block approval.
  return [product.main_image_url, ...(product.gallery_image_urls || []), ...(product.detail_image_urls || [])]
    .some(url => mismatch(url)) || (product.sku || []).some(row =>
      [row.sku_image_url, ...(row.sku_image_urls || [])].some(url => mismatch(url, row.sku_id)));
}

function refreshComposition(product, pipeline, previous) {
  const stage = pipeline.stages.compose;
  if (!outdated(product, pipeline, previous)) {
    if (stage.status === "stale" && stage.stale_code === "STUDIO_COMPOSE_STALE") {
      delete stage.stale_code;
      Object.assign(stage, { status: "pending_review", summary: "旧套图冲突已解除，请重新核对" });
    }
    return null;
  }
  if (stage.status !== "stale" && stage.status !== "changes_requested") {
    Object.assign(stage, {
      status: "stale", stale_code: "STUDIO_COMPOSE_STALE", updated_at: new Date().toISOString(), summary: staleMessage
    });
  }
  return { severity: "error", scope: "compose", field: "sku", code: "STUDIO_COMPOSE_STALE", message: staleMessage };
}

module.exports = { refreshComposition };
