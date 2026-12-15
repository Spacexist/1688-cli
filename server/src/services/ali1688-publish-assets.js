const { createHash } = require("node:crypto");
const { requireTenantId } = require("../db/tenant-context");
const { productImageRefs, withoutImageSignature, assetRef } = require("../storage/image-metadata");
const { MAX_IMAGE_BYTES } = require("./image-content");

function imageLocation(product, ref) {
  const name = product.cargo_number ? "货号 " + product.cargo_number : product.title || "商品";
  const usage = ref.usage === "sku" ? "SKU " + (ref.sku_id || "#" + ref.sku_index) + " 规格图"
    : ref.usage === "detail" ? "详情图" : "主图";
  return name + "，" + usage + "第 " + ref.position + " 张";
}

// Resolve every reference against the authenticated workspace before reading any bytes.
function assetRefs(product) {
  const tenant = requireTenantId();
  const refs = new Map();
  for (const ref of productImageRefs(product)) {
    const { url } = ref;
    if (!String(url).startsWith("/api/v1/cache/image/")) continue;
    const m = assetRef.exec(withoutImageSignature(url));
    const location = imageLocation(product, ref);
    if (!m || Number(m[1]) !== tenant) throw Object.assign(new Error(location + "引用无效或不属于当前工作区，请重新上传。"), {
      code: "ALI1688_IMAGE_INVALID", statusCode: 400
    });
    const sha = m[3];
    if (!refs.has(sha)) refs.set(sha, { input: "/api/v1/cache/image/" + tenant + "/ephemeral/input-" + sha, location });
  }
  return refs;
}

// Reattached browser inputs still need their transient buffers retained while queued.
function inputRefs(product) {
  return new Map(Array.from(assetRefs(product), ([sha, ref]) => [sha, ref.input]));
}

function corruptImage(location) {
  return Object.assign(new Error(location + "的原图摘要校验失败，请重新上传原图。"), {
    code: "IMAGE_INTEGRITY_MISMATCH", statusCode: 409
  });
}

async function publishAssets(product, images) {
  const parts = new Map();
  let total = 0;
  for (const [sha, { input, location }] of assetRefs(product)) {
    let image;
    try {
      image = images?.readAssetById ? await images.readAssetById(sha) : images?.readLocalImage(input);
    } catch (error) {
      if (error.code === "IMAGE_INTEGRITY_MISMATCH") throw corruptImage(location);
      throw error;
    }
    if (!image?.buffer?.length) {
      throw Object.assign(new Error(location + "缺少原图，请重新附加素材。"), {
        code: "ALI1688_IMAGE_MISSING", statusCode: 409
      });
    }
    total += image.buffer.length;
    if (image.buffer.length > MAX_IMAGE_BYTES || total > 48 * 1024 * 1024) {
      throw Object.assign(new Error(location + "超出限制。单图上限 12 MB，单款图片总量上限 48 MB。"), {
        code: "ALI1688_IMAGES_TOO_LARGE", statusCode: 413
      });
    }
    if (image.sha256 !== sha || createHash("sha256").update(image.buffer).digest("hex") !== sha) throw corruptImage(location);
    parts.set(sha, image);
  }
  return parts;
}
module.exports = { inputRefs, publishAssets };
