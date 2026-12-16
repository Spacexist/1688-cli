/** Main Image Stage (dark dot grid, drag-slider compare, trio compare, floating v-dock, filmstrip) & Detail Grid. */
import { esc } from "../shared-app/bootstrap.js";
import { CLOSE_X_SVG, findLineage, stripQuery } from "./state.js";
import { stageUrls } from "./media-library.js";

export function renderMainStage(container, state) {
  const review = state.mediaMode === "review";
  const gallery = stageUrls(state);
  if (state.stageIndex >= gallery.length) state.stageIndex = Math.max(0, gallery.length - 1);
  const currentUrl = gallery[state.stageIndex] || "";
  const lineage = findLineage(state.workspace, currentUrl);
  const origUrl = lineage?.original_url || "";
  const refUrl = lineage?.reference_url || "";
  const canCompare = Boolean(origUrl && stripQuery(origUrl) !== stripQuery(currentUrl));
  const showTrioToggle = state.stageMode === "trio" || Boolean(canCompare || refUrl);
  const inGallery = review && state.draft.gallery_image_urls.some(u => stripQuery(u) === stripQuery(currentUrl));
  const versions = !review && Array.isArray(lineage?.versions) && lineage.versions.length > 1 ? lineage.versions : [];

  if (!canCompare && state.compareEnabled) state.compareEnabled = false;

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

  const previewTpl = !review && state.previewTemplate ? state.previewTemplate : null;
  const fallbackOrig = origUrl || (state.scenes || []).find(s => s?.original_url)?.original_url || "";
  let centerMediaHtml = "";
  if (review && !currentUrl) {
    centerMediaHtml = '<div class="media-blank"><strong>还没有对照图</strong><p>添加一组商品原图、场景参考图和成图，即可并排查看。</p><button type="button" class="pill-btn primary" data-media-tool="attach">添加对照图</button></div>';
  } else if (!currentUrl) {
    centerMediaHtml = `<div style="text-align:center;color:var(--text-3);font-size:12.5px;padding:24px;">
      暂无主图，点击下方「上传主图」
    </div>`;
  } else if (state.stageMode === "trio") {
    const cells = [
      { label: "商品原图", url: fallbackOrig, cls: "" },
      { label: "场景参考图", url: refUrl, cls: "" },
      { label: lineage?.composed ? "套版成品" : "当前成图", url: currentUrl, cls: "is-result" }
    ];
    centerMediaHtml = `<div class="trio-grid">
      ${cells.map((c, idx) => `<div class="trio-cell ${c.cls}">
        <div class="trio-cap"><span>${esc(c.label)}</span>${c.url ? `<span style="color:var(--text-3);">单击放大</span>` : ""}</div>
        <button type="button" class="trio-frame" ${c.url ? `data-act="open-trio-lightbox" data-trio-index="${idx}"` : "disabled"}>
          ${c.url ? `<img src="${esc(c.url)}" alt="${esc(c.label)}" draggable="false">` : `<span class="trio-empty">未提供</span>`}
        </button>
      </div>`).join("")}
    </div>`;
  } else {
    centerMediaHtml = `
      ${gallery.length > 1 ? `<button class="stage-nav-btn prev" type="button" data-act="stage-prev" title="上一张主图 (←)">‹</button><button class="stage-nav-btn next" type="button" data-act="stage-next" title="下一张主图 (→)">›</button>` : ""}
      <div class="stage-dual">
        ${fallbackOrig && !state.compareEnabled ? `
          <div class="orig-pin-card" data-orig-url="${esc(fallbackOrig)}" title="双击放大原图">
            <div class="orig-pin-head"><span>常驻原图</span></div>
            <img src="${esc(fallbackOrig)}" alt="商品原图" draggable="false">
            <div class="orig-pin-foot">双击放大</div>
          </div>
        ` : ""}
        <div class="compare-wrap ${state.compareEnabled ? "" : "no-compare"}" id="compareWrap" ${state.compareEnabled ? "" : `data-act="open-gallery-lightbox" data-index="${state.stageIndex}" title="单击放大预览"`}>
          <img class="compare-img" src="${esc(state.compareEnabled ? origUrl : currentUrl)}" alt="主图预览" draggable="false">
          ${previewTpl && !state.compareEnabled && previewTpl.blank ? `<img class="stage-tpl-overlay" src="${esc(previewTpl.blank)}" alt="" draggable="false">` : ""}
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
      </div>
    `;
  }

  const vDockHtml = currentUrl
    ? `<div class="v-dock">
        ${canCompare ? `<button class="v-dock-btn ${state.compareEnabled ? "active" : ""}" type="button" data-act="toggle-compare">${state.compareEnabled ? "关闭对比" : "对比原图"}</button>` : ""}
        ${showTrioToggle ? `<button class="v-dock-btn ${state.stageMode === "trio" ? "active" : ""}" type="button" data-act="stage-mode" data-mode="${state.stageMode === "trio" ? "single" : "trio"}">${state.stageMode === "trio" ? "回单图" : "三图对照"}</button>` : ""}
        ${review ? `<button class="v-dock-btn" type="button" data-act="use-scene" ${inGallery ? "disabled" : ""}>${inGallery ? "已在主图" : "加入主图"}</button>` :
          state.stageIndex > 0 ? `<button class="v-dock-btn" type="button" data-act="stage-set-cover">设为首图</button>` : ""}
        ${showTrioToggle || state.stageIndex > 0 ? `<span class="v-dock-sep"></span>` : ""}
        <button class="v-dock-btn" type="button" data-act="open-gallery-lightbox" data-index="${state.stageIndex}" title="放大预览">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
        </button>
        <button class="v-dock-btn danger" type="button" data-act="gallery-remove" data-index="${state.stageIndex}" title="删除当前主图" ${review ? "hidden" : ""}>
          <svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>`
    : "";

  container.innerHTML = `
    <div class="studio-viewport">
      <div class="stage-top-hud">
        <div class="stage-hud-group">
          <span>${gallery.length ? `${state.stageIndex + 1} / ${gallery.length}` : "0 / 0"}</span>
          ${review && currentUrl ? `<span class="scene-title">${esc(state.scenes[state.stageIndex]?.title)}</span>` : ""}
          ${state.compareEnabled ? `<span style="color:var(--text-3);">·</span><span style="color:var(--accent-copper-2);">拖动滑块对比原图</span>` : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px;pointer-events:none;">
          ${versionHud}
        </div>
      </div>

      ${centerMediaHtml}
      ${vDockHtml}
    </div>

    ${review ? `<div class="filmstrip-bar review-film">
      ${state.scenes.map(({url,title},i) => `<button class="film-item ${i === state.stageIndex ? "active" : ""}" type="button"
        data-act="stage-pick" data-index="${i}" aria-pressed="${i === state.stageIndex}" title="${esc(title)}">
        <img src="${esc(url)}" alt="${esc(title)}"><span class="film-idx">${i + 1}</span>
      </button>`).join("")}
    </div>` : `<div class="filmstrip-bar" data-strip="gallery">
      ${gallery.map((url, idx) => `<div class="film-item ${idx === state.stageIndex ? "active" : ""}"
          draggable="true" data-drag-group="gallery" data-drag-index="${idx}" data-act="stage-pick" data-index="${idx}" title="点击切换 · 拖拽排序">
          <img src="${esc(url)}" alt="主图 ${idx + 1}">
          <span class="film-idx">${idx + 1}</span>
          <button class="film-del" type="button" data-act="gallery-remove" data-index="${idx}" title="删除此主图">${CLOSE_X_SVG}</button>
        </div>`).join("")}
      <button class="film-upload" type="button" data-act="upload-images" data-target="gallery">
        <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
        <span>上传主图</span>
      </button>
      ${state.draft.white_image_url ? `<div class="film-item film-white">
        <button type="button" class="white-preview" data-act="white-preview" title="查看白底图"><img src="${esc(state.draft.white_image_url)}" alt="白底图"></button>
        <button class="film-del" type="button" data-act="white-remove" aria-label="移除白底图">${CLOSE_X_SVG}</button>
        <button class="white-replace" type="button" data-act="upload-images" data-target="white">更换白底图</button>
      </div>` : `<button class="film-upload film-white-add" type="button" data-act="upload-images" data-target="white" title="上传白底图 · 1:1 正方形，至少 800 像素，小于 5 MB">
        <svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
        <span>白底图</span>
      </button>`}
    </div>`}
  `;

  bindCompareSlider(state);
  const active = container.querySelector(".film-item.active");
  if (active) active.parentElement.scrollLeft = active.offsetLeft - active.parentElement.offsetLeft -
    (active.parentElement.clientWidth - active.clientWidth) / 2;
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
        ? details.map((url, idx) => `<div class="detail-tile"
              draggable="true" data-drag-group="detail" data-drag-index="${idx}"
              data-act="open-detail-lightbox" data-index="${idx}" title="单击放大预览 · 拖拽排序">
              <img src="${esc(url)}" alt="详情图 ${idx + 1}" loading="lazy">
              <span class="detail-idx">${idx + 1}</span>
              <div class="tile-actions">
                <button class="tile-mini-btn del" type="button" data-act="detail-remove" data-index="${idx}" title="删除详情图">删</button>
              </div>
            </div>`).join("")
        : `<div style="grid-column:1/-1;color:var(--text-3);font-size:12px;padding:6px 2px;">暂无详情图，可点击「使用主图一键覆盖」或「+ 上传详情图」</div>`}
    </div>
  `;
}
