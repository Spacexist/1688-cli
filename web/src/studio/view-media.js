/** Main Image Stage (dark dot grid, drag-slider compare, trio compare, floating v-dock, filmstrip) & Detail Grid. */
import { esc } from "../shared-app/bootstrap.js";
import { CLOSE_X_SVG, findLineage, stripQuery } from "./state.js";

function isTargetFlagged(state, target) {
  return state.reworkItems.some(item => item.target === target);
}

export function renderMainStage(container, state) {
  const gallery = state.draft.gallery_image_urls || [];
  if (state.stageIndex >= gallery.length) state.stageIndex = Math.max(0, gallery.length - 1);
  const currentUrl = gallery[state.stageIndex] || "";
  const currentTarget = `gallery[${state.stageIndex}]`;
  const flagged = currentUrl ? isTargetFlagged(state, currentTarget) : false;
  const lineage = findLineage(state.workspace, currentUrl);
  const origUrl = lineage?.original_url || "";
  const refUrl = lineage?.reference_url || "";
  const canCompare = Boolean(origUrl && stripQuery(origUrl) !== stripQuery(currentUrl));
  const hasTrio = Boolean(origUrl || refUrl);
  const versions = Array.isArray(lineage?.versions) && lineage.versions.length > 1 ? lineage.versions : [];

  if (!canCompare && state.compareEnabled) state.compareEnabled = false;
  if (!hasTrio && state.stageMode === "trio") state.stageMode = "single";

  const versionHud = versions.length
    ? `<div class="stage-hud-group" title="切换该图位候选版本">
        <div class="hud-seg">
          ${versions.map((v, idx) => {
            const on = stripQuery(v.url) === stripQuery(currentUrl);
            return `<button type="button" class="${on ? "active" : ""}" data-act="switch-image-version" data-url="${esc(v.url)}">${esc(v.label || `v${idx + 1}`)}</button>`;
          }).join("")}
        </div>
      </div>`
    : "";

  let centerMediaHtml = "";
  if (!currentUrl) {
    centerMediaHtml = `<div style="text-align:center;color:var(--text-3);font-size:12.5px;padding:24px;">
      暂无主图，点击下方「上传主图」或运行 <code>starspace gen images</code>
    </div>`;
  } else if (state.stageMode === "trio") {
    const cells = [
      { label: "商品原图", url: origUrl, cls: "" },
      { label: "场景参考图", url: refUrl, cls: "" },
      { label: lineage?.composed ? "套版成品" : "当前成图", url: currentUrl, cls: "is-result" }
    ];
    centerMediaHtml = `<div class="trio-grid">
      ${cells.map((c, idx) => `<div class="trio-cell ${c.cls}">
        <div class="trio-cap"><span>${esc(c.label)}</span>${c.url ? `<span style="color:var(--text-3);">单击放大</span>` : ""}</div>
        <div class="trio-frame" ${c.url ? `data-act="open-trio-lightbox" data-trio-index="${idx}"` : ""}>
          ${c.url ? `<img src="${esc(c.url)}" alt="${esc(c.label)}" draggable="false">` : `<span class="trio-empty">未提供</span>`}
        </div>
      </div>`).join("")}
    </div>`;
  } else {
    centerMediaHtml = `
      ${gallery.length > 1 ? `<button class="stage-nav-btn prev" type="button" data-act="stage-prev" title="上一张主图 (←)">‹</button><button class="stage-nav-btn next" type="button" data-act="stage-next" title="下一张主图 (→)">›</button>` : ""}
      <div class="compare-wrap ${state.compareEnabled ? "" : "no-compare"} ${flagged ? "is-flagged" : ""}" id="compareWrap" ${state.compareEnabled ? "" : `data-act="open-gallery-lightbox" data-index="${state.stageIndex}" title="单击放大预览"`}>
        <img class="compare-img" src="${esc(state.compareEnabled ? origUrl : currentUrl)}" alt="主图预览" draggable="false">
        ${state.compareEnabled ? `
          <div class="compare-after-clip" id="compareAfter" style="clip-path: inset(0 0 0 ${state.comparePct}%);">
            <img class="compare-img" src="${esc(currentUrl)}" alt="当前成图" draggable="false">
          </div>
          <div class="compare-divider" id="compareDivider" style="left:${state.comparePct}%;">
            <div class="compare-handle">⇄</div>
          </div>
          <span class="compare-tag left">原图</span>
          <span class="compare-tag right">当前成图</span>
        ` : ""}
      </div>
    `;
  }

  const vDockHtml = currentUrl
    ? `<div class="v-dock">
        <button class="v-dock-btn ${flagged ? "is-flagged" : "primary"}" type="button" data-act="flag-current-image" title="标错退回给 Agent 重做 (R)">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
          ${flagged ? "已标待重做" : "标错重做"}
        </button>
        ${canCompare ? `<button class="v-dock-btn ${state.compareEnabled ? "active" : ""}" type="button" data-act="toggle-compare">${state.compareEnabled ? "关闭对比" : "对比原图"}</button>` : ""}
        ${hasTrio ? `<button class="v-dock-btn ${state.stageMode === "trio" ? "active" : ""}" type="button" data-act="stage-mode" data-mode="${state.stageMode === "trio" ? "single" : "trio"}">${state.stageMode === "trio" ? "回单图" : "三图对照"}</button>` : ""}
        ${state.stageIndex > 0 ? `<button class="v-dock-btn" type="button" data-act="stage-set-cover">设为首图</button>` : ""}
        <span class="v-dock-sep"></span>
        <button class="v-dock-btn" type="button" data-act="open-gallery-lightbox" data-index="${state.stageIndex}" title="放大预览">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
        </button>
        <button class="v-dock-btn danger" type="button" data-act="gallery-remove" data-index="${state.stageIndex}" title="删除当前主图">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>`
    : "";

  container.innerHTML = `
    <div class="studio-viewport">
      <div class="stage-top-hud">
        <div class="stage-hud-group">
          <span>主图 ${gallery.length ? state.stageIndex + 1 : 0} / ${gallery.length}</span>
          <span style="color:var(--text-3);">·</span>
          <span style="color:var(--accent-copper-2);">${state.compareEnabled ? "拖动滑块对比原图" : "单击大图放大预览"}</span>
          ${flagged ? `<span class="badge danger">待重做</span>` : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px;pointer-events:none;">
          ${versionHud}
        </div>
      </div>

      ${centerMediaHtml}
      ${vDockHtml}
    </div>

    <div class="filmstrip-bar" data-strip="gallery">
      ${gallery.map((url, idx) => {
        const isFlag = isTargetFlagged(state, `gallery[${idx}]`);
        return `<div class="film-item ${idx === state.stageIndex ? "active" : ""} ${isFlag ? "is-flagged" : ""}"
          draggable="true" data-drag-group="gallery" data-drag-index="${idx}" data-act="stage-pick" data-index="${idx}" title="点击切换 · 拖拽排序">
          <img src="${esc(url)}" alt="主图 ${idx + 1}">
          <span class="film-idx">${idx + 1}</span>
          ${isFlag ? `<span class="film-flag" title="已标待重做">!</span>` : ""}
          <button class="film-del" type="button" data-act="gallery-remove" data-index="${idx}" title="删除此主图">${CLOSE_X_SVG}</button>
        </div>`;
      }).join("")}
      <button class="film-upload" type="button" data-act="upload-images" data-target="gallery">
        <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
        <span>上传主图</span>
      </button>
      <button class="film-upload film-sku-pick" type="button" data-act="pick-sku-to-gallery" title="从 SKU 预览图中选图加入主图">
        <svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
        <span>选 SKU 图</span>
      </button>
    </div>
  `;

  bindCompareSlider(state);
}

export function bindCompareSlider(state) {
  const wrap = document.getElementById("compareWrap");
  if (!wrap || !state.compareEnabled) return;
  let dragging = false;
  const upd = (x) => {
    const r = wrap.getBoundingClientRect();
    const pct = Math.max(4, Math.min(96, ((x - r.left) / r.width) * 100));
    state.comparePct = pct;
    const after = document.getElementById("compareAfter");
    const div = document.getElementById("compareDivider");
    if (after) after.style.clipPath = `inset(0 0 0 ${pct}%)`;
    if (div) div.style.left = pct + "%";
  };
  wrap.onpointerdown = (e) => {
    dragging = true;
    wrap.setPointerCapture(e.pointerId);
    upd(e.clientX);
  };
  wrap.onpointermove = (e) => { if (dragging) upd(e.clientX); };
  wrap.onpointerup = () => { dragging = false; };
  wrap.onpointercancel = () => { dragging = false; };
}

export function renderDetailSection(container, state) {
  const details = state.draft.detail_image_urls || [];
  container.innerHTML = `
    <div class="sec-head">
      <div class="sec-title">
        商品详情图
        <span class="badge neutral">${details.length} 张</span>
        <span class="sec-sub">单击放大 · 拖拽排序</span>
      </div>
      <div class="sec-actions">
        <button class="mini-btn accent" type="button" data-act="detail-copy-gallery">使用主图一键覆盖</button>
        <button class="mini-btn" type="button" data-act="upload-images" data-target="detail">+ 上传详情图</button>
      </div>
    </div>
    <div class="detail-grid" data-strip="detail">
      ${details.length
        ? details.map((url, idx) => {
            const isFlag = isTargetFlagged(state, `detail[${idx}]`);
            return `<div class="detail-tile ${isFlag ? "is-flagged" : ""}"
              draggable="true" data-drag-group="detail" data-drag-index="${idx}"
              data-act="open-detail-lightbox" data-index="${idx}" title="单击放大预览 · 拖拽排序">
              <img src="${esc(url)}" alt="详情图 ${idx + 1}" loading="lazy">
              <span class="detail-idx">${idx + 1}</span>
              ${isFlag ? `<span class="detail-flag" title="已标待重做">!</span>` : ""}
              <div class="tile-actions">
                <button class="tile-mini-btn ${isFlag ? "is-flagged" : ""}" type="button" data-act="flag-detail-image" data-index="${idx}" title="标错退回给 Agent">${isFlag ? "已标" : "标错"}</button>
                <button class="tile-mini-btn del" type="button" data-act="detail-remove" data-index="${idx}" title="删除详情图">删</button>
              </div>
            </div>`;
          }).join("")
        : `<div style="grid-column:1/-1;color:var(--text-3);font-size:12px;padding:6px 2px;">暂无详情图，可点击「使用主图一键覆盖」或「+ 上传详情图」</div>`}
    </div>
  `;
}
