/** Standalone Hot-Product Derivation Comparison & Picking Table (21st.dev Monochrome Zinc). */
import { safeUrl } from "./api.js";
import { esc, fmtNum, store } from "./store.js";
import { pageHead } from "./page-head.js";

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
  const succeeded = rows.reduce((acc, row) => acc + Number(row.stats?.succeeded ?? (row.items || []).filter(i => i.status === "succeeded" && i.image_url).length), 0);
  const failed = rows.reduce((acc, row) => acc + Number(row.stats?.failed ?? (row.items || []).filter(i => i.status === "failed").length), 0);
  const briefing = !sum.rows
    ? "还没有衍生记录。传一张饰品原图，或从盯竞品送入一款，即可对照 5 张变体再勾选。"
    : `当前 <b>${fmtNum(sum.rows)}</b> 行、衍生图 <b>${fmtNum(sum.items)}</b> 张，已选 <b>${fmtNum(sum.picked)}</b> 张。${failed ? `另有 <b>${fmtNum(failed)}</b> 张失败，可重跑后再选。` : "点图放大，点右上角 ✓ 选图。"}${activeRunning ? " 正在生成中，页面会自动刷新。" : ""}`;

  return `
    ${pageHead("03", "DERIVE", "爆款衍生", `共 ${fmtNum(sum.rows)} 行、${fmtNum(sum.items)} 张衍生图。点图放大，点右上角 ✓ 选图。`, `<div class="ov-row" style="gap:8px;">
        <button type="button" class="ov-btn-secondary ov-btn-sm" data-drv-new>+ 传原图衍生</button>
        <button type="button" class="ov-btn-soft" data-drv-refresh>刷新</button>
      </div>`)}
    <section class="drv-hero" aria-label="爆款衍生概况">
      <div class="drv-hero-l">
        <div class="ov-hero-lab"><i class="ov-live-dot"></i>衍生看板</div>
        <div class="drv-hero-num ov-spectrum">${fmtNum(sum.rows)}<small>行</small></div>
        <div class="ov-hero-meta">
          <span><small>衍生图</small><b>${fmtNum(sum.items)}</b></span>
          <span><small>已选</small><b>${fmtNum(sum.picked)}</b></span>
          <span><small>成功</small><b>${fmtNum(succeeded)}</b></span>
          <span><small>失败</small><b>${fmtNum(failed)}</b></span>
        </div>
      </div>
      <div class="drv-hero-r">
        <div class="ov-ai-badge">选图提示</div>
        <p class="ov-ai-text">${briefing}</p>
        <div class="ov-ai-actions">
          <button type="button" class="ov-btn-primary" data-drv-new>+ 传原图衍生</button>
          <button type="button" class="ov-btn-secondary" data-go-nav="sourcing">去盯竞品挑款</button>
        </div>
      </div>
    </section>
    <section class="drv-health" aria-label="衍生进度">
      <div><span>衍生行</span><strong>${fmtNum(sum.rows)}</strong><em>${activeRunning ? "有任务生成中" : "当前列表"}</em></div>
      <div><span>衍生图</span><strong>${fmtNum(sum.items)}</strong><em>默认每行 5 张</em></div>
      <div><span>已选图</span><strong>${fmtNum(sum.picked)}</strong><em>可送去换场景或精编</em></div>
      <div><span>失败图</span><strong>${fmtNum(failed)}</strong><em>${failed ? "可重跑失败项" : "暂无失败"}</em></div>
    </section>
    <section class="drv-head-bar">
      <div class="drv-head-left">
        <div class="ov-seg" role="group" aria-label="筛选衍生行">
          <button type="button" class="${!st.pickedOnly ? "active" : ""}" data-drv-filter="all">全部 (${fmtNum(sum.rows)})</button>
          <button type="button" class="${st.pickedOnly ? "active" : ""}" data-drv-filter="picked">仅看已选 (${fmtNum(sum.picked)})</button>
        </div>
        <span class="drv-stat-meta">共 ${fmtNum(sum.items)} 张衍生图${activeRunning ? " · 正在调 image2.6 生成中（自动刷新）" : ""}</span>
      </div>
    </section>

    ${rows.length ? `
      <div class="drv-board">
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
            <article class="drv-board-card" data-drv-row="${esc(row.id)}">
              <header class="drv-board-head">
                <div class="drv-board-id">
                  <span class="drv-code">${esc(row.row_code || String(row.id).padStart(4, "0"))}</span>
                  <div>
                    <strong title="${esc(row.source_title || "")}">${esc(row.source_title || (row.source_offer_id ? `#${row.source_offer_id}` : "未命名原图"))}</strong>
                    <small>总数 ${stats.total} · 成功 ${stats.succeeded || 0} · 已选 ${stats.picked}</small>
                  </div>
                </div>
                <button type="button" class="drv-del-btn" data-drv-del="${esc(row.id)}" title="删除此行">×</button>
              </header>
              <div class="drv-board-main">
                <div class="drv-src-cell">
                  <div class="drv-src-box" data-drv-zoom="${esc(srcImg)}" title="点击放大原图">
                    ${srcImg ? `<img src="${esc(srcImg)}" alt="${esc(row.source_title || "原图")}" loading="lazy">` : `<span>无原图</span>`}
                  </div>
                  <div class="drv-src-title">原图</div>
                </div>
                <div class="drv-slots-cell">
                  <div class="drv-slots-lab">衍生图 · 点图放大 · 点右上角 ✓ 选图</div>
                  <div class="drv-slots-grid" style="--cols:${slotCount};">${slots}</div>
                </div>
              </div>
              <footer class="drv-board-foot">
                <div class="drv-prompt-box">${esc(row.prompt || "默认饰品爆款元素衍生")}</div>
                <div class="drv-board-ops">
                  <button type="button" class="ov-btn-secondary ov-btn-sm" data-drv-gen="${esc(row.id)}" ${isRowRunning ? "disabled" : ""}>
                    ${isRowRunning ? "生成中…" : stats.total ? "追加 5 张" : "生成 5 张"}
                  </button>
                  ${failedCount ? `<button type="button" class="ov-btn-secondary ov-btn-sm" data-drv-retry-row="${esc(row.id)}">重跑失败 (${failedCount})</button>` : ""}
                  ${(stats.picked > 0 || stats.succeeded > 0) ? `<button type="button" class="ov-btn-secondary ov-btn-sm" data-drv-to-swap="${esc(row.id)}">送去换场景 →</button>` : ""}
                  ${(stats.picked > 0 || stats.succeeded > 0 || srcImg) ? `<button type="button" class="ov-btn-soft ov-btn-sm" data-drv-to-studio="${esc(row.id)}">去精编 →</button>` : ""}
                </div>
              </footer>
            </article>
          `;
        }).join("")}
      </div>
    ` : `
      <section class="ov-card drv-empty">
        <strong>${st.pickedOnly ? "当前没有已选衍生图" : "还没有爆款衍生记录"}</strong>
        <p>${st.pickedOnly ? "切回全部，或先在衍生图右上角勾选。" : "点右上角「+ 传原图衍生」传一张饰品图，或去「盯竞品」挑一款点「送入爆款衍生」，自动出 5 款变体供勾选。"}</p>
      </section>
    `}
  `;
}
