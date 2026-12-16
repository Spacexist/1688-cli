const { createHash } = require("node:crypto");
const { shopBinding } = require("./ali1688-draft.service");

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");
}

function skuIssues(skus) {
  if (!skus.length) return [{code:"NO_SKU",message:"缺少规格、单价和库存"}];
  const issues = [], ids = new Set(), specs = new Set();
  const axes = s => [s.SubSku1,s.SubSku2].map(v => v ? v.match(/^([^:：]+)[:：]/)?.[1]?.trim() || "*" : "");
  const expected = axes(skus[0]);
  for (const [i, s] of skus.entries()) {
    const id = s.sku_id?.trim(), label = id || "#" + (i + 1);
    const values = [s.SubSku1,s.SubSku2].map(v => String(v || "").replace(/^[^:：]+[:：]/, "").trim());
    const spec = JSON.stringify(values);
    const issue = (code, msg) => issues.push({code, message: "SKU " + label + " " + msg});
    if (id && ids.has(id)) issue("SKU_DUPLICATE_CODE", "商家编码重复");
    if (skus.length > 1 && (!values[0] || /^款式:默认款 \d+$/.test(s.SubSku1))) issue("SKU_SPEC_REQUIRED", "缺少销售属性");
    else if (axes(s).some((name,index)=>name!==expected[index]) || expected[0] && expected[0]!=="*" && expected[0]===expected[1])
      issue("SKU_AMBIGUOUS_SPEC","销售属性名称或维度不一致");
    else if (specs.has(spec)) issue("SKU_DUPLICATE_SPEC", "规格组合重复");
    if (!/^\d+(\.\d{1,2})?$/.test(String(s.sku_price)) || !(Number(s.sku_price) > 0)
        || !/^\d+$/.test(String(s.sku_stock)) || Number(s.sku_stock) > 2147483647)
      issue("INVALID_SKU", "请核对规格单价与库存");
    ids.add(id);
    specs.add(spec);
  }
  return issues;
}

function preview(product, shop, catId, selected) {
  const { album_used, album_capacity, accent_color, ...config } = shop.publish_config;
  const template = selected?.snapshot;
  const suggestions = template?.fields || {};
  const p = structuredClone(product);
  p.cat_id = catId;
  p.cargo_number = String(p.cargo_number || "").trim();
  const attrs = new Map(p.attributes_json.map(a => [a.name ?? a.Name, a.value ?? a.Value]));
  const values = {
    title:p.title, unit:p.unit, process:p.process, description:p.listing_json.description,
    send_address:config.send_address, freight_template:config.freight_template, album_name:config.album_name,
    gallery_image_urls:p.gallery_image_urls, detail_image_urls:p.detail_image_urls,
    ...Object.fromEntries([...attrs].map(([key,v]) => ["attr." + key, v]))
  };
  const grades = new Set(JSON.stringify([values,suggestions]).toUpperCase().match(/F136|G23|316L/g) || []);
  const differences = [], blockers = [];
  const required = new Set(template?.required || []);
  for (const key of new Set([...Object.keys(values), ...Object.keys(suggestions), ...required])) {
    const original = values[key] ?? "", suggestion = suggestions[key] ?? "";
    const isShop = ["send_address","freight_template","album_name"].includes(key);
    const has = Array.isArray(original) ? original.length > 0 : Boolean(original);
    let reason = "";
    if (suggestion) {
      if (grades.size > 1 && /F136|G23|316L/i.test(suggestion)) reason = "材质牌号冲突";
      else if (/image_urls|关联商品|related_offers|螺纹|销售单位|工艺|^unit$|^process$/.test(key) && original !== suggestion)
        reason = "需核对本款资料";
      else if (has && original !== suggestion) reason = "保留已确认值";
    }
    const apply = suggestion && !reason && !has;
    const final = apply ? suggestion : original;
    if (required.has(key) && !has && !apply) blockers.push({code:"TEMPLATE_REQUIRED", message:"模板必填项待核实：" + key});
    differences.push({field:key, original, suggestion, final, source:apply ? "离线模板" : has ? isShop ? "店铺配置" : "商品" : "未填写", reason});
    if (!apply) continue;
    if (key.startsWith("attr.")) {
      const name = key.slice(5);
      const prior = p.attributes_json.find(a => (a.name ?? a.Name) === name);
      if (prior) prior.value = final;
      else p.attributes_json.push({name,value:final});
    }
    else if (isShop) config[key] = final;
    else if (key === "description") p.listing_json.description = final;
  }
  const template_version = selected?.event_id ?? null;
  const shop_binding = shopBinding(shop);
  const final_digest = digest([shop.tenant_id, shop.id, shop_binding, p, config, template_version]);
  return {blockers, differences, payload:{...p, shop_config:{...shop.publish_config,...config},
    shop_binding, template_version, template_id:template?.id, final_digest,
    template_diff:differences.filter(d => d.suggestion), asset_digest:digest([p.gallery_image_urls,p.detail_image_urls,
      p.sku.map(s => [s.sku_image_url,s.sku_image_urls])])}};
}
module.exports = { digest, preview, skuIssues };
