import {categoryLabel} from "./categories.js";

// The editor stays untouched. Only this preview holds shop-specific selling terms.
export function renderComparison(plan, esc) {
  const rows = plan.report.items;
  return `<section class="matrix-review">
    <div class="pub-head"><strong>核对分店草稿 · ${rows.length} 行</strong>
      <button type="button" data-pub-back>返回选择</button></div>
    <p>价格和库存仅作用于对应店铺。保存后停在草稿核验。</p>
    <div class="matrix-rows">${rows.map((r,i) => `<article>
      <strong>${esc(r.shop_name || "店铺不可用")} · ${esc(r.cargo_number || r.title)} · v${r.version}</strong>
      <div>${esc(r.template || "未选模板")}　类目 ${esc(categoryLabel(r.cat_id) || "未设置")}　起订 ${r.min_order ?? "待补"}
        <br>运费 ${esc(r.freight || "未设置")}　主图 ${r.main_images} · 详情 ${r.detail_images} · 规格图 ${r.sku_image_count}</div>
      ${r.freight_options?.length?`<label>本店运费 <select data-rate-row="${i}"><option value="">请选择</option>
        ${r.freight_options.map(f=>`<option value="${esc(f.id)}" ${f.id===r.freight?"selected":""}>${esc(f.name)} · #${esc(f.id)}${f.weight?" · 计重":""}</option>`).join("")}
        </select></label>`:""}
      ${r.listing_modules?`<label>白底图 <select data-white-row="${i}"><option value="">未标记</option>
        ${Array.from({length:r.main_images},(_,j)=>`<option value="${j}" ${r.listing_choice?.white_index===j?"selected":""}>第 ${j+1} 张排最后</option>`).join("")}
        </select></label>`:""}
      <details><summary>素材与顺序</summary>${(r.images || []).map(ref =>
        `<div>${esc(({gallery:"主图",detail:"详情",sku:"规格图"})[ref.usage])} ${esc(ref.sku_id)} #${ref.position} · ${esc(ref.digest.slice(0,12))}</div>`).join("")}</details>
      ${(r.skus || []).map((s,j) => `<div class="matrix-sku">
        <span>${esc(s.code || "未编码")} ${esc(s.spec)}</span>
        ${["price","stock"].map(k => `<label>${k === "price" ? "售价" : "库存"}<input type="text"
          inputmode="${k === "price" ? "decimal" : "numeric"}" data-term="${i}:${j}:${k}"
          value="${esc(String(plan.changes.get(i+":"+j+":"+k) ?? s[k] ?? ""))}" ${s.code ? "" : "disabled"}></label>`).join("")}</div>`).join("")}
      ${!r.bound ? '<div class="matrix-alert">未绑定独立浏览器，该店将暂停</div>' : ""}
      ${r.existing_draft_id ? `<div>只回查已有草稿 ${esc(r.existing_draft_id)}</div>` : ""}
      ${r.blockers.map(b => `<div class="matrix-alert">${esc(b.message)}</div>`).join("")}
    </article>`).join("")}</div>
    <div class="pub-foot"><button class="pub-run" type="button" data-pub-confirm
      ${rows.some(r => r.blockers.length) ? "disabled" : ""}>确认保存 · ${rows.length} 行</button></div>
  </section>`;
}

export function previewPlan(items, report) {
  const result = structuredClone(items);
  for (const item of result) {
    const rows = report.items.filter(r => r.platform === item.product_platform && r.platform_id === item.product_platform_id);
    item.config_versions = Object.fromEntries(rows.map(r => [r.shop_id, r.config_version]));
  }
  return { items: result, report, key: crypto.randomUUID(), changes: new Map() };
}

export function applyTerms(plan) {
  const items = structuredClone(plan.items);
  for (const [key, value] of plan.changes) {
    const [i,j,k] = key.split(":");
    const row = plan.report.items[i], sku = row.skus[j];
    if (value === String(sku[k])) continue;
    if (k === "stock" ? !/^\d+$/.test(value) || Number(value) > 2147483647 :
      !/^\d{1,9}(\.\d{1,2})?$/.test(value) || Number(value) <= 0) throw new Error("请核对价格和库存，空值不能当作零。");
    const item = items.find(p => p.product_platform === row.platform && p.product_platform_id === row.platform_id);
    item.shop_terms ||= [];
    let term = item.shop_terms.find(t => t.shop_id === row.shop_id && t.sku_id === sku.code);
    if (!term) {
      term = { shop_id: row.shop_id, sku_id: sku.code };
      item.shop_terms.push(term);
    }
    term[k] = k === "stock" ? Number(value) : value;
  }
  return items;
}
