import { apiBase } from "../shared-app/http.js";
import { extractEphemeralSha, idbAssetOp } from "../shared-app/local-assets.js";

// Read the complete selected version, since the gallery in a summary is only a thumbnail.
export async function preparePublishAssets(api, profile, items) {
  const tenant = String(profile?.user?.tenant_id || profile?.tenant_id || "");
  const seen = new Set();
  for (const item of items) {
    const path = "/products/" + encodeURIComponent(item.product_platform) + "/" + encodeURIComponent(item.product_platform_id);
    const { product } = await api.get(path, { skipHydrate: true });
    if (item.version && product.version !== item.version) throw new Error("商品已修改，请刷新后重新选择。");
    item.version = product.version;
    const refs = [product.main_image_url, ...product.gallery_image_urls, ...product.detail_image_urls,
      ...product.sku.flatMap(s => [s.sku_image_url, ...(s.sku_image_urls || [])])];
    for (const ref of refs) {
      const sha = extractEphemeralSha(ref, tenant);
      if (!sha || seen.has(sha)) continue;
      const key = apiBase() + ":" + tenant + ":" + sha;
      const row = await idbAssetOp("readonly", st => st.get(key));
      if (!row?.blob) throw new Error("本机找不到商品素材，请在原浏览器打开或重新上传。");
      const resp = await window.FashionClipAuth.fetch(apiBase() + "/cache/assets", {
        method: "POST",
        headers: { "Content-Type": row.mime, "X-Image-Sha256": sha, "X-Image-Bytes": String(row.blob.size) },
        body: row.blob
      });
      const result = await resp.json().catch(() => null);
      if (!resp.ok || !result?.ok || extractEphemeralSha(result.data?.image_url, tenant) !== sha) {
        throw new Error(result?.error?.message || "重新附加商品图片失败。");
      }
      seen.add(sha);
    }
  }
}
