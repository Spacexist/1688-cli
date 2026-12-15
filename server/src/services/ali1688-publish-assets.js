const { requireTenantId } = require("../db/tenant-context");

function mediaRefs(product) {
  return [...(product.gallery_image_urls || []), ...(product.detail_image_urls || []),
    ...(product.sku || []).flatMap(s => [s.sku_image_url, ...(s.sku_image_urls || [])])].filter(Boolean);
}

// Results are ACKed by the browser. Reattached bytes always use the input namespace.
function inputRefs(product) {
  const tenant = requireTenantId();
  const refs = new Map();
  for (const url of mediaRefs(product)) {
    if (!String(url).startsWith("/api/v1/cache/image/")) continue;
    const m = /^\/api\/v1\/cache\/image\/(\d+)\/ephemeral\/(?:input|result)-([a-f0-9]{64})(?:\?|$)/.exec(url);
    if (!m || Number(m[1]) !== tenant) throw Object.assign(new Error("商品图片不属于当前工作区，请重新上传。"), {
      code: "ALI1688_IMAGE_INVALID", statusCode: 400
    });
    refs.set(m[2], "/api/v1/cache/image/" + tenant + "/ephemeral/input-" + m[2]);
  }
  return refs;
}

function publishAssets(product, images) {
  const parts = new Map();
  let total = 0;
  for (const [sha, ref] of inputRefs(product)) {
    const image = images?.readLocalImage(ref);
    if (!image?.buffer || image.sha256 !== sha) {
      throw Object.assign(new Error("本机图片未附加或已过期，请在保存素材的浏览器重新提交。"), {
        code: "ALI1688_IMAGE_MISSING", statusCode: 409
      });
    }
    total += image.buffer.length;
    if (image.buffer.length > 12 * 1024 * 1024 || total > 48 * 1024 * 1024) {
      throw Object.assign(new Error("单图上限 12 MB，单款图片总量上限 48 MB。"), {
        code: "ALI1688_IMAGES_TOO_LARGE", statusCode: 413
      });
    }
    parts.set(sha, image);
  }
  return parts;
}
module.exports = { inputRefs, publishAssets };
