/** Product header and category-specific attribute editor. */
import { esc } from "../shared-app/bootstrap.js";
import { categoryId,categoryLabel } from "../ali1688/categories.js";
import { renderAttributeFields } from "./attribute-choices.js";
import { categoryPicker,bindCategory } from "./field-picker.js";

export function renderHeaderSection(container, state) {
  const d = state.draft;
  const title = String(d.product_name || "");
  const validation = state.workspace?.validation;
  const titleRisk = (validation?.issues || []).filter(i => i.field === "product_name" && i.code === "RISK_WORD");
  const plat = String(d.platform || "1688");
  const path=String(d.product_category || "").trim();
  const selected=d.category_id || categoryId(path.split(/[>›/]/).pop().trim());
  const platLabel = plat === "tiktok" ? "TikTok" : plat === "temu" ? "Temu" : plat.toUpperCase();

  container.innerHTML = `
    <div class="prod-title-row">
      <span class="plat-pill ${plat === "tiktok" ? "tt" : ""}">${esc(platLabel)}</span>
      <input class="title-edit-input" type="text" data-field="product_name" value="${esc(title)}" placeholder="输入商品标题（建议 30~60 字）">
      <span class="badge warn" id="stTitleCharCount" ${title.length > 60 ? "" : "hidden"}>${title.length} 字</span>
    </div>
    ${titleRisk.length ? `<div class="alert-strip">⚠ ${esc(titleRisk.map(i => i.message).join("；"))}</div>` : ""}
    <div class="cat-edit-row">
      <label for="stProductCategory">类目</label>
      ${categoryPicker("stProductCategory",selected)}
      ${(!selected || categoryLabel(selected)==="待确认类目") && path && !/\d{4,}|^\d+$/.test(path)?`<small>${esc(path)}</small>`:""}
    </div>
  `;
  const button=container.querySelector("#stProductCategory");
  bindCategory(button,()=>button.dispatchEvent(new Event("change",{bubbles:true})));
}

export function renderListingAndAttributes(container, state) {
  const validation = state.workspace?.validation;
  const conflictIssue = (validation?.issues || []).find(i => i.code === "MATERIAL_GRADE_CONFLICT");
  const conflictGrades = conflictIssue?.grades || [];
  const candidates = state.workspace?.pipeline?.stages?.listing?.candidates || [];

  container.innerHTML = `
    <div class="sec-head">
      <div class="sec-title">
        商品属性
        ${candidates.length > 1
          ? `<div class="hud-seg" style="margin-left:4px;background:var(--bg-input);padding:2px;border-radius:99px;border:1px solid var(--border);">
              ${candidates.map((c, idx) => `<button type="button" data-act="apply-listing-candidate" data-index="${idx}">${esc(c.label || `候选 v${idx + 1}`)}</button>`).join("")}
            </div>`
          : ""}
      </div>
      <div class="sec-actions">
        <button class="mini-btn" type="button" data-act="attr-paste-modal">批量粘贴</button>
      </div>
    </div>

    ${conflictIssue ? `<div class="alert-strip">⚠ ${esc(conflictIssue.message)}</div>` : ""}

    <div class="prop-form"></div>
  `;
  renderAttributeFields(container.querySelector(".prop-form"),state,conflictGrades);
}
