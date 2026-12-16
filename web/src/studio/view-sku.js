/** SKU Spec Groups & Price/Stock/Dimensions/Weight Table (exact finnal design & interactions). */
import { esc } from "../shared-app/bootstrap.js";
import { CLOSE_X_SVG, parseSpecPair } from "./state.js";
import {salesMarkup} from "./trade-terms.js";

export function renderSkuSection(container, state) {
  const skus = state.draft.sku || [];
  const dims = state.skuDims || [];
  const currency = state.draft.price_currency || "CNY";
  const sym = currency === "USD" ? "$" : "¥";

  const dimBoxes = dims.map((dim, dIdx) => `
    <div class="spec-group-box" data-dim-index="${dIdx}">
      <div class="spec-group-head">
        <span class="sec-sub">规格 ${dIdx + 1}</span>
        <input class="spec-name-input" type="text" data-sku-dim-name="${dIdx}" value="${esc(dim.name)}" placeholder="规格名">
        <span class="badge neutral">${dim.values.length} 项</span>
        ${dims.length > 1 || dIdx > 0
          ? `<button class="mini-btn danger" style="margin-left:auto;" type="button" data-act="sku-del-dim" data-dim="${dIdx}">删除规格</button>`
          : ""}
      </div>
      <div class="spec-chips">
        ${dim.values.map((val, vIdx) => `
          <span class="spec-chip">
            <input type="text" size="${Math.max(4, Math.ceil(String(val || "").length * 1.75))}" data-sku-opt-dim="${dIdx}" data-sku-opt-idx="${vIdx}" value="${esc(val)}">
            <button type="button" data-act="sku-del-val" data-dim="${dIdx}" data-val="${vIdx}" title="移除选项">${CLOSE_X_SVG}</button>
          </span>
        `).join("")}
        <div class="spec-add-inline">
          <input type="text" data-dim-new-val="${dIdx}" placeholder="+ 新选项">
          <button class="mini-btn" type="button" data-act="sku-add-val" data-dim="${dIdx}">添加</button>
        </div>
      </div>
    </div>
  `).join("");

  const specCols = dims.length
    ? dims.map(d => `<th>${esc(d.name || "规格")}</th>`).join("")
    : `<th>规格</th>`;

  const rowsHtml = skus.length
    ? skus.map((row, idx) => {
        const s1 = parseSpecPair(row.SubSku1, dims[0]?.name || "颜色").value;
        const s2 = parseSpecPair(row.SubSku2, dims[1]?.name || "尺寸").value;
        const stockVal = row.sku_stock === null || row.sku_stock === undefined ? "" : String(row.sku_stock);
        const pic = row.sku_image_url || row.sku_image_urls?.[0] || "";
        const specCells = dims.length
          ? dims.map((d, gi) => `<td><input class="sku-cell-input text" type="text" data-sku-spec-col="${gi}" data-index="${idx}" value="${esc(gi === 0 ? s1 : s2)}" placeholder="${esc(d.name)}"></td>`).join("")
          : `<td><input class="sku-cell-input text" type="text" data-sku-spec-col="0" data-index="${idx}" value="${esc(s1 || row.SubSku1 || "")}" placeholder="款式"></td>`;

        return `<tr data-sku-row="${idx}">
          <td style="color:var(--text-3);font-family:var(--font-mono);">${idx + 1}</td>
          <td>
            ${pic
              ? `<div class="sku-thumb-box has-img" data-act="open-sku-lightbox" data-index="${idx}" title="单击放大预览">
                  <img src="${esc(pic)}" alt="SKU ${idx + 1}">
                  <button class="sku-thumb-del" type="button" data-act="sku-clear-pic" data-index="${idx}" title="删除此 SKU 预览图">${CLOSE_X_SVG}</button>
                </div>`
              : `<div class="sku-thumb-box is-empty" data-act="sku-pick-pic" data-index="${idx}" title="点击选择 SKU 预览图">+</div>`}
          </td>
          <td><input class="sku-cell-input code" type="text" data-sku-field="sku_id" data-index="${idx}" value="${esc(row.sku_id || "")}" placeholder="填写货号" aria-label="第 ${idx+1} 行 SKU 货号" maxlength="120"></td>
          ${specCells}
          <td data-sku-col="price"><input class="sku-cell-input" type="text" data-sku-field="sku_price" data-index="${idx}" value="${esc(row.sku_price ?? "")}" placeholder="0.00"></td>
          <td data-sku-col="stock"><input class="sku-cell-input" type="text" data-sku-field="sku_stock" data-index="${idx}" value="${esc(stockVal)}" placeholder="未确认"></td>
          <td data-sku-col="dims">
            <div class="dim-group">
              <input class="sku-cell-input" type="text" data-sku-field="sku_length" data-index="${idx}" value="${esc(row.sku_length ?? "")}" placeholder="长">
              <span>:</span>
              <input class="sku-cell-input" type="text" data-sku-field="sku_width" data-index="${idx}" value="${esc(row.sku_width ?? "")}" placeholder="宽">
              <span>:</span>
              <input class="sku-cell-input" type="text" data-sku-field="sku_height" data-index="${idx}" value="${esc(row.sku_height ?? "")}" placeholder="高">
            </div>
          </td>
          <td data-sku-col="weight"><input class="sku-cell-input" type="text" data-sku-field="sku_weight" data-index="${idx}" value="${esc(row.sku_weight ?? 0)}" placeholder="0"></td>
          <td>
            <button class="mini-btn danger icon-x" type="button" data-act="sku-del-row" data-index="${idx}" title="移除此 SKU">${CLOSE_X_SVG}</button>
          </td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="${8 + Math.max(1, dims.length)}" style="text-align:center;color:var(--text-3);padding:18px;">暂无 SKU，可在上方添加规格选项或点右上「+ 加一行」</td></tr>`;

  container.innerHTML = `
    <div class="sec-head">
      <div class="sec-title">
        SKU 规格与价格表
        <span class="badge neutral">${skus.length} 个组合</span>
        <span class="sec-sub">库存留空 = 未确认，填 0 保留零库存</span>
      </div>
      <div class="sec-actions">
        ${dims.length < 2
          ? `<div class="spec-add-inline">
              <input id="stNewDimName" type="text" placeholder="新规格名（如 尺码）">
              <button class="mini-btn accent" type="button" data-act="sku-add-dim">+ 添加规格</button>
            </div>`
          : ""}
        <button class="mini-btn" type="button" data-act="sku-add-row">+ 加一行</button>
      </div>
    </div>

    ${dims.length ? `<div class="spec-groups">${dimBoxes}</div>` : ""}

    ${state.draft.sale_terms?salesMarkup(state.draft):`<div class="sku-terms">
      <label>销售单位<input data-field="unit" maxlength="20" placeholder="如 对、件" value="${esc(state.draft.unit || "")}"></label>
      <label>起订量<input data-field="min_order" inputmode="numeric" placeholder="填写数量" value="${esc(state.draft.min_order ?? "")}"></label>
    </div>`}
    <div class="sku-table-wrap">
      <table class="sku-table">
        <thead>
          <tr>
            <th>#</th>
            <th>预览图</th>
            <th>SKU 货号</th>
            ${specCols}
            <th><span class="sku-th-inline"><span>价格 (${sym})</span><button class="copy-first-pill" type="button" data-act="sku-copy-first" data-field="price">↓ 同首行</button></span></th>
            <th><span class="sku-th-inline"><span>库存</span><button class="copy-first-pill" type="button" data-act="sku-copy-first" data-field="stock">↓ 同首行</button></span></th>
            <th data-sku-col="dims"><div class="dim-head"><div class="dim-labels"><span>长</span><i>:</i><span>宽</span><i>:</i><span>高</span></div><button class="copy-first-pill" type="button" data-act="sku-copy-first" data-field="dims">↓ 同首行</button></div></th>
            <th><span class="sku-th-inline"><span>重量 (g)</span><button class="copy-first-pill" type="button" data-act="sku-copy-first" data-field="weight">↓ 同首行</button></span></th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}
