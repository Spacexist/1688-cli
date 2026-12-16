const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

const importTool = {
  name: "local_prepare_product",
  description: "Import 商品资料.json and its original images from the configured single-product directory, save a versioned product, and preflight the selected shops. Does not write to 1688. Supply expected_version to edit an existing local product.",
  inputSchema: { type: "object", properties: {
    shop_ids: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: { type: "integer", minimum: 1 } },
    expected_version: { type: "integer", minimum: 0 }
  }, required: ["shop_ids"], additionalProperties: false },
  annotations: { title: "读取商品目录并逐店预检", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
};

async function prepareProduct(dir, input, attach, invoke) {
  const { shop_ids, expected_version = 0 } = input;
  if (!Array.isArray(shop_ids) || !shop_ids.length || shop_ids.length > 20 || new Set(shop_ids).size !== shop_ids.length ||
      !shop_ids.every(id => Number.isSafeInteger(id) && id > 0) || !Number.isSafeInteger(expected_version) || expected_version < 0) {
    throw Error("invalid targets");
  }
  const root = await fs.realpath(dir);
  const file = path.join(root, "商品资料.json");
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error("invalid metadata");
  const d = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  const cargo = d.cargo_number?.trim();
  if (!cargo || cargo.length > 80 || !d.product_name?.trim() || !/^\d{1,20}$/.test(d.category_id) ||
      !Array.isArray(d.gallery) || !d.gallery.length || d.gallery.length > 40 ||
      (d.details !== undefined && (!Array.isArray(d.details) || d.details.length > 60)) ||
      !Array.isArray(d.sku) || !d.sku.length || d.sku.length > 200 ||
      (d.min_order != null && (!Number.isSafeInteger(d.min_order) || d.min_order < 1 || d.min_order > 2147483647))) {
    throw Error("invalid product");
  }
  const id = "local-" + createHash("sha256").update(cargo).digest("hex").slice(0, 32);
  require("./studio-input.cjs").checkGallery(d.category_id,d.gallery,d.white_image);
  const uploads = new Map();
  async function image(file) {
    if (!uploads.has(file)) uploads.set(file, (await attach(file)).image_url);
    return uploads.get(file);
  }
  const gallery = [], details = [], sku = [];
  for (const file of d.gallery) gallery.push(await image(file));
  for (const file of d.details ?? []) details.push(await image(file));
  for (const { sku_id, SubSku1, SubSku2, sku_price, sku_stock, sku_image, sku_weight, sku_length, sku_width, sku_height } of d.sku) {
    sku.push({ sku_id, SubSku1, SubSku2, sku_price, sku_stock, sku_weight, sku_length, sku_width, sku_height,
      ...(sku_image ? { sku_image_url: await image(sku_image) } : {}) });
  }
  const saved = await invoke("canvas_save_product_draft", {
    platform: "1688", platform_id: id, version: expected_version, product_name: d.product_name,
    cargo_number: cargo, category_id: String(d.category_id), min_order: d.min_order ?? undefined, unit: d.unit,
    process: d.process, packed_weight_g: d.packed_weight_g, sale_terms:d.sale_terms,
    product_category: d.product_category, gallery_image_urls: gallery, main_image_url: gallery[0], sku,
    ...(d.white_image ? {white_image_url:await image(d.white_image)} : {}),
    ...(d.details !== undefined ? { detail_image_urls: details } : {}),
    attributes_json: d.attributes_json, listing_json: d.listing_json, price_currency: "CNY"
  });
  if (saved.isError) return { ...saved.structuredContent, platform_id: id, saved: false };
  const p = saved.structuredContent.product;
  const targets = { shop_ids, products: [{ platform: "1688", platform_id: p.platform_id, version: p.version,
    cat_id: p.category_id ?? String(d.category_id), cargo_number: p.cargo_number ?? cargo,
    min_order: p.min_order ?? d.min_order ?? undefined }] };
  const result = { saved: true, targets, attached: uploads.size, source_shop: d.shop,
    existing_draft_id: d.draft_id, unverified: p.unverified ?? ["process", "packed_weight_g"].filter(k => d[k] == null) };
  try {
    const check = await invoke("ali1688_prepare_publish", targets);
    return { ...result, [check.isError ? "preflight_error" : "preflight"]: check.structuredContent };
  } catch {
    return { ...result, preflight_error: { code: "PREFLIGHT_UNAVAILABLE" } };
  }
}
module.exports = { importTool, prepareProduct };
