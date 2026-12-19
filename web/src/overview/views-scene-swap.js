/** Foolproof Dual-Folder Product × Scene Batch Swap Matrix UI (21st.dev Monochrome Zinc). */
import { safeUrl } from "./api.js";
import { esc, fmtNum, fmtTime, store } from "./store.js";
import { pageHead } from "./page-head.js";

function renderThumbStrip(list, kind) {
  if (!list.length) {
    return `<div class="sw-drop-empty">把图片拖到这里，或点上方「选文件夹 / 选图片」</div>`;
  }
  return `<div class="sw-thumb-strip">
    ${list.map((it, idx) => {
      const url = safeUrl(it.preview_url || it.image_url);
      return `<div class="sw-thumb-chip" title="${esc(it.name)}">
        ${url ? `<img src="${esc(url)}" alt="${esc(it.name)}">` : `<span>图</span>`}
        <em class="ov-ellipsis">${esc(it.name)}</em>
        <button type="button" class="sw-thumb-rm" data-sw-rm="${kind}" data-idx="${idx}" aria-label="移除">×</button>
      </div>`;
    }).join("")}
  </div>`;
}

function renderMatrixCell(cell, scene) {
  if (!cell) {
    return `<div class="sw-board-cell is-empty"><div class="sw-tile is-empty"><span>—</span></div><small>${esc(scene?.name || "空位")}</small></div>`;
  }
  const outUrl = safeUrl(cell.output_image_url);
  const st = cell.status || "queued";
  const picked = Boolean(cell.picked);
  const pending = st === "queued" || st === "running";
  const failed = st === "failed";
  return `<div class="sw-board-cell">
    <div class="sw-tile ${picked ? "is-picked" : ""} ${failed ? "is-failed" : ""} ${pending ? "is-pending" : ""}"
         data-sw-trio="${cell.id}" title="${failed ? esc(cell.error_message || "生成失败，点右下角重画") : outUrl ? "点图片看三图大图对照 · 点右上角 ✓ 选图" : "生成中"}">
      ${outUrl ? `<img src="${esc(outUrl)}" alt="${esc(cell.product_name)} × ${esc(cell.scene_name)}" loading="lazy">`
        : `<div class="sw-tile-state">${pending ? `<span class="sw-spin"></span><span>${st === "running" ? "换场景中…" : "排队中…"}</span>` : `<span>生成失败</span>`}</div>`}
      ${outUrl ? `<button type="button" class="drv-check ${picked ? "on" : ""}" data-sw-pick="${cell.id}" data-sw-picked="${picked ? "1" : "0"}" aria-label="${picked ? "取消选图" : "选用此图"}" title="${picked ? "取消选图" : "选用此图"}">${picked ? "✓" : ""}</button>` : ""}
      ${(outUrl || failed) ? `<button type="button" class="sw-retry-btn" data-sw-retry="${cell.id}" title="不满意，单格重画">重画</button>` : ""}
    </div>
    <small title="${esc(cell.scene_name || scene?.name || "")}">${esc(cell.scene_name || scene?.name || "场景")}</small>
  </div>`;
}

export function renderSceneSwapView() {
  const sw = store.sceneSwap;
  const prodDraft = sw.draftProducts || [];
  const sceneDraft = sw.draftScenes || [];
  const mode = sw.draftMode === "pair" ? "pair" : "matrix";
  const pairCount = mode === "pair" ? Math.min(prodDraft.length, sceneDraft.length) : prodDraft.length * sceneDraft.length;
  const batches = sw.batches || [];
  const active = batches.find(b => b.id === sw.activeBatchId) || batches[0] || null;
  const canStart = Boolean(!sw.submitting && prodDraft.length > 0 && sceneDraft.length > 0 && pairCount > 0 && pairCount <= 60);
  const openLauncher = !batches.length || prodDraft.length > 0 || sceneDraft.length > 0 || sw.uploading || sw.submitting || Boolean(sw.launcherOpen);
  const stats = active?.stats || { total: 0, succeeded: 0, failed: 0, picked: 0, pending: 0 };
  const productCount = active?.products?.length || 0;
  const sceneCount = active?.scenes?.length || 0;
  const briefing = !batches.length
    ? "还没有换场景批次。选产品图和场景图，交叉或按序出图后，即可对照挑选再送入精编。"
    : `当前批次 <b>${esc(active?.batch_code || "")}</b>：${fmtNum(productCount)} 款 × ${fmtNum(sceneCount)} 场景，成功 <b>${fmtNum(stats.succeeded)}</b> / ${fmtNum(stats.total)}，已选 <b>${fmtNum(stats.picked)}</b>。${stats.failed ? `另有 <b>${fmtNum(stats.failed)}</b> 格失败，可单格重画。` : "点成图看三图对照，勾选后送入精编。"}${stats.pending ? ` 还有 ${fmtNum(stats.pending)} 张生成中，页面会自动刷新。` : ""}`;

  return `
    ${pageHead("04", "SCENE", "批量换场景", batches.length ? `共 ${fmtNum(batches.length)} 个批次。点成图看三图对照，勾选后送入精编。` : "选商品图和场景图，交叉或按序出图。生成后可对照挑选。", `<div class="ov-row" style="gap:8px;">
        <button type="button" class="ov-btn-secondary ov-btn-sm" data-sw-open>+ 新建换场景批次</button>
        <button type="button" class="ov-btn-soft" data-sw-refresh>刷新</button>
      </div>`)}
    <section class="sw-hero" aria-label="批量换场景概况">
      <div class="sw-hero-l">
        <div class="ov-hero-lab"><i class="ov-live-dot"></i>换场景看板</div>
        <div class="sw-hero-num ov-spectrum">${fmtNum(batches.length)}<small>批</small></div>
        <div class="ov-hero-meta">
          <span><small>产品</small><b>${fmtNum(productCount)}</b></span>
          <span><small>场景</small><b>${fmtNum(sceneCount)}</b></span>
          <span><small>成功</small><b>${fmtNum(stats.succeeded)}</b></span>
          <span><small>已选</small><b>${fmtNum(stats.picked)}</b></span>
        </div>
      </div>
      <div class="sw-hero-r">
        <div class="ov-ai-badge">对照提示</div>
        <p class="ov-ai-text">${briefing}</p>
        <div class="ov-ai-actions">
          <button type="button" class="ov-btn-primary" data-sw-open>+ 新建换场景批次</button>
          <button type="button" class="ov-btn-secondary" data-go-nav="derivations">去爆款衍生</button>
        </div>
      </div>
    </section>
    <section class="sw-health" aria-label="换场景进度">
      <div><span>批次</span><strong>${fmtNum(batches.length)}</strong><em>${stats.pending ? "有任务生成中" : "当前工作区"}</em></div>
      <div><span>成图</span><strong>${fmtNum(stats.succeeded)}</strong><em>${active ? `共 ${fmtNum(stats.total)} 格` : "等待新建批次"}</em></div>
      <div><span>已选图</span><strong>${fmtNum(stats.picked)}</strong><em>可送入商品精编</em></div>
      <div><span>失败格</span><strong>${fmtNum(stats.failed || 0)}</strong><em>${stats.failed ? "可单格重画" : "暂无失败"}</em></div>
    </section>
    <!-- Step 1-2-3 Foolproof Dual-Folder Launcher (auto-folds once results exist so matrix fills screen) -->
    <details class="ov-card sw-launcher-fold" ${openLauncher ? "open" : ""}>
      <summary class="sw-fold-head">
        <div>
          <h2 class="ov-card-title" style="margin:0;">新建批量换场景 · 选两个文件夹一键出图</h2>
        </div>
        <span class="ov-btn-secondary ov-btn-sm">${openLauncher ? "收起新建区" : "+ 新建换场景批次"}</span>
      </summary>
      <div class="sw-launcher">
        <div class="ov-row between wrap" style="gap:8px;">
          <div class="ov-seg" role="group" aria-label="配对模式">
            <button type="button" class="${mode === "matrix" ? "active" : ""}" data-sw-mode="matrix">全部交叉 (${prodDraft.length}×${sceneDraft.length})</button>
            <button type="button" class="${mode === "pair" ? "active" : ""}" data-sw-mode="pair">1对1按序 (${Math.min(prodDraft.length, sceneDraft.length)})</button>
          </div>
          ${(prodDraft.length || sceneDraft.length) ? `<button type="button" class="ov-btn-soft" data-sw-clear-draft>清空已选</button>` : ""}
        </div>

        <div class="sw-dual-grid">
          <div class="sw-pick-box" data-sw-drop="products">
            <div class="sw-pick-head">
              <strong>① 产品原图（${prodDraft.length} 款）</strong>
              <div class="ov-row" style="gap:6px;">
                <label class="ov-btn-secondary ov-btn-sm sw-file-btn">选文件夹<input type="file" webkitdirectory directory multiple accept="image/*" data-sw-upload="products" hidden></label>
                <label class="ov-btn-soft ov-btn-sm sw-file-btn">选图片<input type="file" multiple accept="image/png,image/jpeg,image/webp" data-sw-upload="products" hidden></label>
              </div>
            </div>
            ${renderThumbStrip(prodDraft, "products")}
          </div>

          <div class="sw-pick-box" data-sw-drop="scenes">
            <div class="sw-pick-head">
              <strong>② 场景底图（${sceneDraft.length} 张）</strong>
              <div class="ov-row" style="gap:6px;">
                <label class="ov-btn-secondary ov-btn-sm sw-file-btn">选文件夹<input type="file" webkitdirectory directory multiple accept="image/*" data-sw-upload="scenes" hidden></label>
                <label class="ov-btn-soft ov-btn-sm sw-file-btn">选图片<input type="file" multiple accept="image/png,image/jpeg,image/webp" data-sw-upload="scenes" hidden></label>
              </div>
            </div>
            ${renderThumbStrip(sceneDraft, "scenes")}
          </div>
        </div>

        <details class="sw-prompt-fold">
          <summary>换场景指令（已默认内置“背景不变换饰品”，一般不用改）</summary>
          <textarea id="swPromptInput" class="ov-textarea" rows="3">${esc(sw.draftPrompt || sw.defaultPrompt || "")}</textarea>
        </details>

        <div class="sw-launch-foot">
          <span class="sw-launch-hint">
            ${sw.uploading ? "正在上传本地图片到工作区…"
              : pairCount > 60 ? "单次最多支持 60 张组合，请减少产品或场景数量"
              : pairCount > 0 ? `预计生成 ${pairCount} 张（保留场景背景不变，仅替换主体产品）`
              : "① 选产品图文件夹 → ② 选场景图文件夹 → ③ 点右侧按钮开跑"}
          </span>
          <button type="button" class="ov-btn-primary" data-sw-start ${canStart ? "" : "disabled"}>
            ${sw.submitting ? "正在提交批量任务…" : `一键开始批量换场景${pairCount > 0 ? `（${pairCount} 张）` : ""}`}
          </button>
        </div>
      </div>
    </details>

    <!-- Matrix Results Table -->
    ${batches.length ? `
      <section class="sw-results-bar">
        <div class="ov-row wrap" style="gap:8px;">
          <h2 class="ov-card-title">换场景矩阵对照</h2>
          <select class="ov-select sw-batch-sel" data-sw-batch-select aria-label="切换换场景批次">
            ${batches.map(b => `<option value="${b.id}" ${b.id === active?.id ? "selected" : ""}>${esc(b.batch_code)} · ${esc(b.title)}（成功 ${b.stats.succeeded}/${b.stats.total}）</option>`).join("")}
          </select>
          ${active?.stats?.pending > 0 ? `<span class="ov-badge info">生成中 · 剩余 ${active.stats.pending} 张（自动刷新）</span>` : active ? `<span class="ov-badge ok">已完成 · 已选 ${active.stats.picked}/${active.stats.total}</span>` : ""}
        </div>
        <div class="ov-row" style="gap:6px;">
          <button type="button" class="ov-btn-soft" data-sw-refresh>刷新</button>
          ${active ? `<button type="button" class="ov-btn-secondary ov-btn-sm ov-btn-danger" data-sw-del="${active.id}">删除批次</button>` : ""}
        </div>
      </section>
      ${active ? `
        <div class="sw-scene-strip" aria-label="本批次场景底图">
          ${active.scenes.map((sc, sIdx) => {
            const scUrl = safeUrl(sc.image_url);
            return `<div class="sw-scene-chip">
              ${scUrl ? `<img src="${esc(scUrl)}" alt="${esc(sc.name)}" loading="lazy">` : `<span>无图</span>`}
              <div><small>S${String(sIdx + 1).padStart(2, "0")}</small><strong title="${esc(sc.name)}">${esc(sc.name)}</strong></div>
            </div>`;
          }).join("")}
        </div>
        <div class="sw-board">
          ${active.products.map((prod, pIdx) => {
            const pUrl = safeUrl(prod.image_url);
            const rowCells = active.cells.filter(c => Number(c.product_index) === pIdx);
            const rowOk = rowCells.filter(c => c.status === "succeeded" && c.output_image_url).length;
            const rowPicked = rowCells.filter(c => c.picked && c.output_image_url).length;
            const allPicked = rowOk > 0 && rowPicked >= rowOk;
            return `
              <article class="sw-board-card" data-sw-product="${pIdx}">
                <header class="sw-board-head">
                  <div class="sw-board-id">
                    <span class="drv-code">P${String(pIdx + 1).padStart(2, "0")}</span>
                    <div>
                      <strong title="${esc(prod.name)}">${esc(prod.name)}</strong>
                      <small>成功 ${rowOk} · 已选 ${rowPicked} · ${active.scenes.length} 个场景</small>
                    </div>
                  </div>
                </header>
                <div class="sw-board-main">
                  <div class="sw-src-cell">
                    <div class="drv-src-box" data-drv-zoom="${esc(pUrl)}" title="点击放大原图">
                      ${pUrl ? `<img src="${esc(pUrl)}" alt="${esc(prod.name)}" loading="lazy">` : `<span>无图</span>`}
                    </div>
                    <div class="drv-src-title">产品原图</div>
                  </div>
                  <div class="sw-board-scenes">
                    <div class="drv-slots-lab">成图 · 点图看三图对照 · 点右上角 ✓ 选图</div>
                    <div class="sw-board-grid">
                      ${active.scenes.map((sc, sIdx) => {
                        const cell = rowCells.find(c => Number(c.scene_index) === sIdx) || null;
                        return renderMatrixCell(cell, sc);
                      }).join("")}
                    </div>
                  </div>
                </div>
                <footer class="sw-board-foot">
                  <div class="sw-matrix-foot">操作：点图片看「原图 | 场景图 | 成图」大图对比，点右上角 ✓ 选图，选好后点「送入精编」直接带三图进入商品精编。 · 创建于 ${fmtTime(active.created_at)}</div>
                  <div class="sw-board-ops">
                    ${rowOk ? `<button type="button" class="ov-btn-soft ov-btn-sm" data-sw-pick-row="${active.id}" data-pidx="${pIdx}" data-all-picked="${allPicked ? "1" : "0"}">${allPicked ? "取消全选" : "全选本行"}</button>` : ""}
                    <button type="button" class="ov-btn-primary ov-btn-sm sw-promote-btn" data-sw-promote="${active.id}" data-pidx="${pIdx}" ${rowOk ? "" : "disabled"}>
                      ${rowPicked ? `送入精编 (${rowPicked}张) →` : `送入精编 →`}
                    </button>
                  </div>
                </footer>
              </article>
            `;
          }).join("")}
        </div>
      ` : ""}
    ` : `
      <section class="ov-card sw-empty">
        <strong>还没有换场景批次</strong>
        <p>打开上方新建区，选产品图和场景图后即可出图对照。</p>
      </section>
    `}
  `;
}
