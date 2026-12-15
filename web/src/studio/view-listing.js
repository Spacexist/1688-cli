/** Clean Top Header (Title + Category only) & Bottom Attributes KV + Basic Facts card (no bullets/keywords/description). */
import { esc } from "../shared-app/bootstrap.js";
import { CLOSE_X_SVG } from "./state.js";

function isFlagged(state, target) {
  return state.reworkItems.some(item => item.target === target);
}

export function renderHeaderSection(container, state) {
  const d = state.draft;
  const title = String(d.product_name || "");
  const validation = state.workspace?.validation;
  const titleRisk = (validation?.issues || []).filter(i => i.field === "product_name" && i.code === "RISK_WORD");
  const plat = String(d.platform || "1688");
  const platLabel = plat === "tiktok" ? "TikTok" : plat === "temu" ? "Temu" : plat.toUpperCase();

  container.innerHTML = `
    <div class="prod-title-row">
      <span class="plat-pill ${plat === "tiktok" ? "tt" : ""}">${esc(platLabel)}</span>
      <input class="title-edit-input" type="text" data-field="product_name" value="${esc(title)}" placeholder="输入商品标题（建议 30~60 字）">
      <span class="badge ${title.length > 60 ? "warn" : "neutral"}" id="stTitleCharCount">${title.length} 字</span>
      <span class="badge neutral">v${esc(state.workspace.product.version || 1)}</span>
      <button class="mini-btn icon-x ${isFlagged(state, "listing.title") ? "is-flagged" : ""}" type="button" data-act="flag-listing-field" data-target="listing.title" data-label="商品标题" title="标错标题让 Agent 重写">⚑</button>
    </div>
    ${titleRisk.length ? `<div class="alert-strip">⚠ ${esc(titleRisk.map(i => i.message).join("；"))}</div>` : ""}
    <div class="cat-edit-row">
      <input class="cat-edit-input" type="text" data-field="product_category" value="${esc(d.product_category || "")}" placeholder="未提供商品分类（如：饰品 > 耳饰 > 耳骨钉）">
      <span class="prod-id-mono">${esc(d.platform_id)}</span>
    </div>
  `;
}

export function renderListingAndAttributes(container, state) {
  const d = state.draft;
  const attrs = d.attributes_json || [];
  const validation = state.workspace?.validation;
  const conflictIssue = (validation?.issues || []).find(i => i.code === "MATERIAL_GRADE_CONFLICT");
  const conflictGrades = conflictIssue?.grades || [];
  const candidates = state.workspace?.pipeline?.stages?.listing?.candidates || [];

  const facts = [
    { key: "cargo_number", label: "货号", placeholder: "如 F-00221", val: d.cargo_number ?? "" },
    { key: "category_id", label: "类目 ID", placeholder: "如 1037275", val: d.category_id ?? "" },
    { key: "unit", label: "销售单位", placeholder: "只 / 件 / 对", val: d.unit ?? "" },
    { key: "min_order", label: "起订量", placeholder: "如 2", val: d.min_order ?? "" },
    { key: "packed_weight_g", label: "包装重量(g)", placeholder: "待核实", val: d.packed_weight_g ?? "" },
    { key: "process", label: "工艺", placeholder: "如 电镀 / 抛光", val: d.process ?? "" }
  ];

  const kvRows = attrs.length
    ? attrs.map((attr, idx) => {
        const keyStr = String(attr.name || "");
        const valStr = String(attr.value || "");
        const upper = (keyStr + " " + valStr).toUpperCase();
        const isConflict = conflictGrades.length > 1 && conflictGrades.some(g => upper.includes(g));
        const target = `attributes[${keyStr || idx}]`;
        const flagged = isFlagged(state, target);
        return `<div class="kv-row ${isConflict ? "is-conflict" : ""} ${flagged ? "is-flagged" : ""}">
          <input class="kv-key" type="text" data-attr-index="${idx}" data-attr-part="name" value="${esc(keyStr)}" placeholder="属性名（如 材质）">
          <span class="kv-sep">:</span>
          <input type="text" data-attr-index="${idx}" data-attr-part="value" value="${esc(valStr)}" placeholder="属性值（如 ASTM F136 钛钢）">
          <button class="mini-btn icon-x ${flagged ? "is-flagged" : ""}" type="button" data-act="flag-attr" data-index="${idx}" title="标错此属性退回给 Agent">⚑</button>
          <button class="mini-btn danger icon-x" type="button" data-act="attr-del" data-index="${idx}" title="删除属性">${CLOSE_X_SVG}</button>
        </div>`;
      }).join("")
    : `<div style="grid-column:1/-1;color:var(--text-3);font-size:12px;padding:4px 2px;">暂无属性键值对，点击右上角「+ 添加属性」或「粘贴解析 KV」。</div>`;

  container.innerHTML = `
    <div class="sec-head">
      <div class="sec-title">
        商品属性键值对
        <span class="badge neutral">${attrs.length} 条</span>
        ${candidates.length > 1
          ? `<div class="hud-seg" style="margin-left:4px;background:var(--bg-input);padding:2px;border-radius:99px;border:1px solid var(--border);">
              ${candidates.map((c, idx) => `<button type="button" data-act="apply-listing-candidate" data-index="${idx}">${esc(c.label || `候选 v${idx + 1}`)}</button>`).join("")}
            </div>`
          : ""}
      </div>
      <div class="sec-actions">
        <button class="mini-btn" type="button" data-act="attr-paste-modal">粘贴解析 KV</button>
        <button class="mini-btn accent" type="button" data-act="attr-add">+ 添加属性</button>
      </div>
    </div>

    ${conflictIssue ? `<div class="alert-strip">⚠ ${esc(conflictIssue.message)}</div>` : ""}

    <div class="kv-grid">${kvRows}</div>

    <div class="facts-divider"></div>
    <div class="facts-subhead">
      <span>基础资料</span>
      <span class="sec-sub">货号 · 类目 ID · 单位 · 起订量 · 包装重量 · 工艺</span>
    </div>
    <div class="facts-grid">
      ${facts.map(f => `<div class="fact-cell ${!String(f.val).trim() ? "is-empty" : ""}">
        <label>${esc(f.label)}</label>
        <input type="text" data-field="${esc(f.key)}" value="${esc(f.val)}" placeholder="${esc(f.placeholder)}">
      </div>`).join("")}
    </div>
  `;
}
