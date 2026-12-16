const { asArray, readImageUrls } = require("../../../shared/product-contract");

const localPrefix = "/api/v1/cache/image/";
const assetRef = /^\/api\/v1\/cache\/image\/([1-9]\d*)\/ephemeral\/(input|result)-([a-f0-9]{64})$/;

/** Keep application paths stable in product and undo records. External URLs are unchanged. */
function withoutImageSignature(value) {
  return typeof value === "string" && value.startsWith(localPrefix) ? value.split("?")[0] : value;
}

function serializeProductMetadata(record) {
  return JSON.stringify(record, (_, value) => withoutImageSignature(value));
}

/** Use 1-based image and SKU positions. A repeated primary field is an alias, not an extra slot. */
function* productImageRefs(product) {
  function* slots(usage, list, primary, sku_id = "", sku_index = 0) {
    const urls = readImageUrls(list);
    const first = readImageUrls([primary])[0];
    if (first && !urls.some(url => withoutImageSignature(url) === withoutImageSignature(first))) urls.unshift(first);
    for (const [index, url] of urls.entries()) yield { url, usage, position: index + 1, sku_id, sku_index };
  }
  const gallery=readImageUrls(product.gallery_image_urls).slice();
  if(product.white_image_url && !gallery.includes(product.white_image_url))gallery.push(product.white_image_url);
  yield* slots("gallery", gallery, product.main_image_url);
  yield* slots("detail", product.detail_image_urls);
  for (const [index, sku] of asArray(product.sku).entries()) {
    if (sku) yield* slots("sku", sku.sku_image_urls, sku.sku_image_url, String(sku.sku_id || ""), index + 1);
  }
}

/** Persistent JSON only contains image references and metadata. */
function assertImageMetadataOnly(value, depth = 0) {
  if (depth > 80) throw Object.assign(new Error("JSON 层级过深。"), { code: "JSON_DEPTH_LIMIT", statusCode: 400 });
  if ((typeof value === "string" && /^data:image\//i.test(value)) || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    throw Object.assign(new Error("记录中不能直接写入图片二进制或 Base64，请先上传图片取得素材引用。"), { code: "PERSISTENT_IMAGE_CONTENT_FORBIDDEN", statusCode: 400 });
  }
  if (Array.isArray(value)) for (const item of value) assertImageMetadataOnly(item, depth + 1);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
    if (/^(?:image_base64|b64_json|image_bytes|images_base64)$/i.test(key) && item) throw Object.assign(new Error("不能持久保存图片二进制内容。"), { code: "PERSISTENT_IMAGE_CONTENT_FORBIDDEN", statusCode: 400 });
    assertImageMetadataOnly(item, depth + 1);
  }
}
module.exports = { assertImageMetadataOnly, productImageRefs, withoutImageSignature, serializeProductMetadata, assetRef };
