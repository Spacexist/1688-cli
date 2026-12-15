const z = require("zod");
const { appError } = require("../kernel/errors");
const { productDraftSchema } = require("../schemas/product-draft.schema");
const { parameterDigest } = require("./billable-operation");
const { renderLayout } = require("./scene-layout");

const label = max => z.string().trim().min(1).max(max);
const selected = z.strictObject({
  asset_id: z.string().regex(/^[a-f0-9]{64}$/),
  frame: z.number().min(0.25).max(1).default(1)
});
const style = z.strictObject({
  sku_id: label(120), name: label(8), size: label(10),
  price: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/).refine(value => Number(value) > 0),
  main: selected, sku: selected, detail: selected
});
const assemblySchema = z.strictObject({
  platform: z.literal("1688"), platform_id: label(120), version: z.number().int().nonnegative(),
  template_id: z.literal("jewelry-v1"), series: label(8), cargo_number: label(80),
  title: label(500), description: z.string().max(12000).default(""), keywords: z.string().max(2000).default(""),
  styles: z.array(style).min(1).max(40)
}).refine(input => new Set(input.styles.map(s => s.sku_id)).size === input.styles.length,
  { message: "SKU 编码重复" });

function conflict() {
  return appError("商品已修改或方案已变化，请核对商品版本和款式后再组装。", 409, "PRODUCT_VERSION_CONFLICT");
}

// The receipt is part of the same product row as the image mapping. A crash
// between committing the product and exporting its files cannot create a second revision.
async function assembleScenes({ products, images }, input, requestId) {
  if (images.storageStatus().mode !== "server") {
    throw appError("请先启用私有图片目录。", 409, "IMAGE_STORE_REQUIRED");
  }
  const { platform, platform_id, version, styles, template_id } = input;
  const digest = parameterDigest(input);
  const current = () => products.getProduct(platform, platform_id);
  const replay = record => {
    const receipt = record?._scene_assembly;
    if (receipt?.digest === digest && record.version === receipt.version) return { ...receipt, reused: true };
  };
  const previous = current();
  const prior = replay(previous);
  if (prior) return prior;
  if ((previous?.version ?? 0) !== version) throw conflict();

  // On an explicit re-layout keep the user's listing, price, stock and attributes.
  // Confirm that the text printed on each new card still matches that SKU.
  const byId = new Map(styles.map(s => [s.sku_id, s]));
  if (previous && (previous.cargo_number !== input.cargo_number || previous.sku?.length !== styles.length ||
      previous.sku.some(row => {
        const s = byId.get(row.sku_id);
        return !s || row.SubSku1 !== "款式:" + s.name || row.SubSku2 !== "尺寸:" + s.size;
      }))) throw conflict();

  const outputs = [];
  const cards = new Map();
  const gallery = [], details = [];
  for (const [index, s] of styles.entries()) {
    for (const kind of ["main", "sku", "detail"]) {
      const { asset_id, frame } = s[kind];
      const asset = await images.readAssetById(asset_id);
      if (!asset) throw appError("当前工作区缺少已选场景图。", 409, "IMAGE_SOURCE_MISSING");
      const buffer = await renderLayout({ kind, photo: asset.buffer, frame, title: input.series,
        name: s.name, size: s.size.replace(/(\d)cm$/i, "$1 cm"), number: String(index + 1).padStart(2, "0") });
      const output = await images.forTenant().put(buffer, {}, true);
      const url = output.image_url.split("?")[0];
      if (kind === "main") gallery.push(url);
      if (kind === "detail") details.push(url);
      if (kind === "sku") cards.set(s.sku_id, url);
      outputs.push({ sku_id: s.sku_id, kind, source_sha256: asset_id, frame, sha256: output.sha256 });
    }
  }
  const sku = (previous?.sku || styles).map(row => {
    const s = byId.get(row.sku_id), url = cards.get(row.sku_id);
    return { sku_id: s.sku_id, sku_image_url: url, sku_image_urls: [url],
      ...(!previous && { SubSku1: "款式:" + s.name, SubSku2: "尺寸:" + s.size, sku_price: s.price, sku_stock: null }) };
  });
  const draft = productDraftSchema.parse({ platform, platform_id, version, sku,
    main_image_url: gallery[0], gallery_image_urls: gallery, detail_image_urls: details,
    ...(!previous && { product_name: input.title, cargo_number: input.cargo_number, attributes_json: [],
      price_currency: "CNY", listing_json: { title: input.title, description: input.description, keywords: input.keywords, language: "中文" } }) });
  const receipt = { template_id, digest, version: version + 1, layouts: outputs, credits: 0 };
  try {
    await products.upsertCanvasProduct(draft, requestId, { assemblyReceipt: receipt });
  } catch (err) {
    const raced = err.code === "PRODUCT_VERSION_CONFLICT" && replay(current());
    if (raced) return raced;
    throw err;
  }
  return { ...receipt, reused: false };
}

module.exports = { assemblySchema, assembleScenes };
