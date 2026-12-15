"use strict";
const { prepare, readSource } = require("./plan.cjs");
const { withBackend } = require("./local-backend.cjs");
const { exportProduct } = require("./export.cjs");

async function plan(options) {
  return (await prepare(options)).summary;
}

async function finish(options) {
  const batch = await prepare(options);
  return withBackend(options.workspace, async request => {
    for (const [sha, file] of batch.sources) {
      const image = await readSource(batch.root, file, sha);
      const upload = await request("/api/v1/cache/assets", {image});
      if (upload.asset_id !== sha || upload.image_storage.mode !== "server") throw Error("原图未正确保存");
    }
    const receipt = await request("/api/v1/production/images/assemble", {json:batch.body});
    const {product} = await request("/api/v1/products/1688/" + encodeURIComponent(batch.body.platform_id));
    const styles = batch.body.styles;
    const byId = new Map(product.sku.map(s => [s.sku_id,s]));
    if (receipt.credits !== 0 || receipt.digest !== batch.summary.digest || receipt.version !== product.version ||
        receipt.layouts.length !== styles.length * 3 || byId.size !== styles.length ||
        product.gallery_image_urls.length !== styles.length || product.detail_image_urls.length !== styles.length ||
        product.main_image_url.split("?")[0] !== product.gallery_image_urls[0].split("?")[0] ||
        styles.some(style => !byId.has(style.sku_id))) throw Error("商品组装回读不一致");
    if (!batch.body.version && (product.product_name !== batch.body.title || product.listing_json.title !== batch.body.title ||
        product.cargo_number !== batch.body.cargo_number || product.attributes_json.length ||
        styles.some(s => {
          const row = byId.get(s.sku_id);
          return row.SubSku1 !== "款式:"+s.name || row.SubSku2 !== "尺寸:"+s.size ||
            row.sku_price !== s.price || row.sku_stock !== null;
        }))) throw Error("商品文字、规格或价格回读不一致");
    const output = await exportProduct({out:options.out,plan:batch,receipt,product,request});
    return {...batch.summary, ...output, version:product.version, reused:receipt.reused,
      counts:{main:styles.length,sku:styles.length,detail:styles.length}, verified:true};
  });
}
module.exports = { plan, finish };
