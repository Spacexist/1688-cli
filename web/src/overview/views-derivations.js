/** Standalone Hot-Product Derivation Comparison & Picking Table (21st.dev Monochrome Zinc). */
import { safeUrl } from "./api.js";
import { esc, fmtNum, store } from "./store.js";

function renderSlotCell(item, slotNum, rowId) {
  if (!item) {
    return `<div class="drv-slot is-empty"><span>${slotNum}</span></div>`;
  }
  const img = safeUrl(item.image_url);
  const picked = Boolean(item.picked);
  const st = item.status || "succeeded";
  const failed = st === "failed";
  const pending = st === "queued" || st === "running";
  return `
    <div class="drv-slot ${picked ? "is-picked" : ""} ${failed ? "is-failed" : ""} ${pending ? "is-pending" : ""}"
         ${img ? `data-drv-zoom="${esc(img)}"` : ""} title="${failed ? esc(item.error_message || "生成失败") : img ? "点图片放大查看 · 点右上角 ✓ 选图" : "生成中"}">
      ${img ? `<img src="${esc(img)}" alt="衍生 #${slotNum}" loading="lazy">`
        : `<span class="drv-slot-state">${pending ? "image2.6 生图中…" : failed ? "失败" : "待图"}</span>`}
      ${img ? `<button type="button" class="drv-check ${picked ? "on" : ""}" data-drv-pick="${esc(item.id)}" data-drv-picked="${picked ? "1" : "0"}" aria-label="${picked ? "取消选图" : "选用此图"}" title="${picked ? "取消选图" : "选用此图"}">${picked ? "✓" : ""}</button>` : ""}
      ${failed ? `<button type="button" class="sw-retry-btn" data-drv-retry-item="${esc(item.id)}" data-drv-row-id="${esc(rowId)}">重画</button>` : ""}
    </div>
  `;
}

export function renderDerivationsView() {
  const st = store.derivations || { rows: [], summary: { rows: 0, items: 0, picked: 0 }, pickedOnly: false, q: "" };
  const rows = Array.isArray(st.rows) ? st.rows : [];
  const sum = st.summary || { rows: rows.length, items: 0, picked: 0 };
  const activeRunning = rows.some(r => ["queued", "running"].includes(r.status));

  return `
    <section class="drv-head-bar">
      <div class="drv-head-left">
        <div class="ov-seg" role="group" aria-label="筛选衍生行">
          <button type="button" class="${!st.pickedOnly ? "active" : ""}" data-drv-filter="all">全部 (${fmtNum(sum.rows)})</button>
          <button type="button" class="${st.pickedOnly ? "active" : ""}" data-drv-filter="picked">仅看已选 (${fmtNum(sum.picked)})</button>
        </div>
        <span class="drv-stat-meta">共 ${fmtNum(sum.items)} 张衍生图${activeRunning ? " · 正在调 image2.6 生成中（自动刷新）" : ""}</span>
      </div>
      <div class="drv-head-right">
        <button type="button" class="ov-btn-primary ov-btn-sm" data-drv-new>+ 传原图 · image2.6 生成 5 张</button>
        <button type="button" class="ov-btn-soft" data-drv-refresh>刷新</button>
      </div>
    </section>

    ${rows.length ? `
      <div class="drv-table-wrap">
        <table class="drv-table">
          <thead>
            <tr>
              <th style="width:72px;">序号</th>
              <th style="width:148px;">原图</th>
              <th>衍生图（默认 5 格 · 点图放大 · 点右上角 ✓ 选图）</th>
              <th style="width:108px;">统计</th>
              <th style="width:220px;">提示词</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(row => {
              const items = Array.isArray(row.items) ? row.items : [];
              const slotCount = Math.max(5, items.length);
              const srcImg = safeUrl(row.source_image_url);
              const stats = row.stats || {
                total: items.length,
                succeeded: items.filter(i => i.status === "succeeded" && i.image_url).length,
                picked: items.filter(i => i.picked).length
              };
              const slots = Array.from({ length: slotCount }, (_, idx) => renderSlotCell(items[idx] || null, idx + 1, row.id)).join("");
              const isRowRunning = ["queued", "running"].includes(row.status);
              const failedCount = items.filter(i => i.status === "failed").length;
              return `
                <tr data-drv-row="${esc(row.id)}">
                  <td class="drv-code-cell">
                    <span class="drv-code">${esc(row.row_code || String(row.id).padStart(4, "0"))}</span>
                    <button type="button" class="drv-del-btn" data-drv-del="${esc(row.id)}" title="删除此行">×</button>
                  </td>
                  <td class="drv-src-cell">
                    <div class="drv-src-box" data-drv-zoom="${esc(srcImg)}" title="点击放大原图">
                      ${srcImg ? `<img src="${esc(srcImg)}" alt="${esc(row.source_title || "原图")}" loading="lazy">` : `<span>无原图</span>`}
                    </div>
                    <div class="drv-src-title" title="${esc(row.source_title || "")}">${esc(row.source_title || (row.source_offer_id ? `#${row.source_offer_id}` : "未命名原图"))}</div>
                  </td>
                  <td class="drv-slots-cell">
                    <div class="drv-slots-grid" style="--cols:${slotCount};">${slots}</div>
                  </td>
                  <td class="drv-count-cell">
                    <div>总数 <strong>${stats.total}</strong> · 已选 <strong class="pick">${stats.picked}</strong></div>
                    <button type="button" class="ov-btn-primary ov-btn-sm drv-studio-btn" data-drv-gen="${esc(row.id)}" ${isRowRunning ? "disabled" : ""}>
                      ${isRowRunning ? "生图中…" : stats.total ? "+ 再生成 5 张" : "image2.6 生成 5 张"}
                    </button>
                    ${failedCount ? `<button type="button" class="ov-btn-secondary ov-btn-sm drv-studio-btn" data-drv-retry-row="${esc(row.id)}">重跑失败 (${failedCount})</button>` : ""}
                    ${(stats.picked > 0 || stats.succeeded > 0) ? `<button type="button" class="ov-btn-secondary ov-btn-sm drv-studio-btn" data-drv-to-swap="${esc(row.id)}">送去换场景 →</button>` : ""}
                    ${(stats.picked > 0 || stats.succeeded > 0 || srcImg) ? `<button type="button" class="ov-btn-soft ov-btn-sm drv-studio-btn" data-drv-to-studio="${esc(row.id)}">直接去精编 →</button>` : ""}
                  </td>
                  <td class="drv-prompt-cell">
                    <div class="drv-prompt-box">${esc(row.prompt || "默认饰品爆款元素衍生")}</div>
                  </td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    ` : `
      <section class="ov-card drv-empty">
        <strong>还没有爆款衍生记录</strong>
        <p>点右上角「+ 传原图 · image2.6 生成 5 张」传一张饰品图，或去「竞品库」挑一款点「送入爆款衍生」，立刻自动生成 5 款爆款变体供勾选。</p>
      </section>
    `}
  `;
}
