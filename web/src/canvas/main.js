import {
  activeBoard, activeGraph, esc, hideHoverPreview, on, setTheme, showHoverPreview, store, toast
} from "./store.js";
import { api } from "./api.js";
import { disposeAssets, safeUrl } from "./assets.js";
import {
  createNewBoard, deleteBoardById, exportImagesAsZip, listRunningNodeItems,
  loadBoardsList, needsSave, openBoard, refreshAccountCredits, renameActiveBoard,
  saveBoard, stopAllPolling
} from "./runner.js";
import {
  addNode, applyTemplateToCanvas, cancelLinkingOrSelection, closePlanDebugModal,
  copySelection, deleteSelection, disposeStageInteractions,
  duplicateSelection, fitCanvasView, focusNodeInView, groupSelection, ingestFiles,
  installStageInteractions, isPointerDragging, pasteCopiedNodes, redoCanvas, renderCanvas,
  resetZoom, selectAllNodes, setCtrlMode, setDraggingScenePayload, setDraggingTemplatePayload,
  setSpacePan, spawnImageUrlToCanvas, spawnSceneImageNode, undoCanvas, zoomCanvas
} from "./canvas-engine.js";
import {
  configureProductDrawer, installProductDrawerInteractions, installProductSidebarInteractions,
  openProductIntoDrawer, refreshProductList, renderProductDrawer, renderProductSidebar, renderTopProductPill,
  syncDraftFromActiveGraph, toggleFloatingIsland
} from "./product-drawer.js";
import {
  closeAli1688ShopPopover,
  configureAli1688,
  installAli1688Interactions,
  loadAli1688Initial,
  openPublishForProduct,
  refreshAli1688PublishTasks,
  refreshAli1688Traffic,
  renderAli1688Popout,
  renderAli1688PublishPopout,
  renderAli1688TrafficPopout,
  stopAli1688Polling,
  syncPopPanelWidth
} from "./ali1688-drawer.js";
import { closeTemplateDrawer, configureTemplateDrawer, loadTemplateCatalog, openTemplateDrawer } from "./templates.js";
import { closeLightbox, isLightboxOpen, stepLightbox } from "./lightbox.js";
import { closeMaskEditor } from "./mask-editor.js";
import { disposeDev3dWorkspace, initDev3dWorkspace } from "../dev3d/main.js";

const CLOSE_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';

let sceneSearch = "";
let sceneCategory = "全部";
let popTplKind = "cover";
let popTplShop = "恒光";
const saveTimers = new Map();

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("脚本加载失败：" + src));
    document.body.appendChild(s);
  });
}

function renderTopbarMeta() {
  const b = activeBoard();
  const titleEl = document.getElementById("boardTitleText");
  if (titleEl) titleEl.textContent = b?.title || "默认创作画布";

  const syncEl = document.getElementById("boardSyncBadge");
  const st = store.syncStates[store.activeBoardId] || "saved";
  if (syncEl) {
    syncEl.className = "fc-sync-dot" + (st === "saving" ? " is-dirty" : (st === "error" || st === "conflict" ? " is-err" : ""));
    syncEl.title = st === "saving" ? "自动保存中" : st === "conflict" ? "版本冲突" : st === "error" ? "保存失败" : "已同步";
  }

  const credEl = document.getElementById("topCreditsVal");
  if (credEl) credEl.textContent = store.credits != null ? String(store.credits) : "—";

  const user = store.profile?.user;
  const pill = document.getElementById("topUserPill");
  const avatar = document.getElementById("topAvatar");
  if (pill && user?.username) pill.title = user.username;
  if (avatar && user?.username) avatar.textContent = String(user.username).slice(0, 1).toUpperCase();
  renderTopProductPill();
}

function renderConcurrencyHud() {
  const pill = document.getElementById("btnConcurrencyPill");
  const text = document.getElementById("concurrencyText");
  const pop = document.getElementById("concurrencyPopover");
  const qs = store.queueStatus || { active: 0, per_account_limit: 10, pending: 0 };
  const runningItems = listRunningNodeItems();
  const activeCount = Math.max(Number(qs.active || 0), runningItems.length);
  const limit = Number(qs.per_account_limit || 10);
  if (pill) pill.classList.toggle("is-active", activeCount > 0 || Number(qs.pending || 0) > 0);
  if (text) text.textContent = `${activeCount} / ${limit}${qs.pending > 0 ? ` (+${qs.pending})` : ""}`;

  if (pop && pop.classList.contains("open")) {
    pop.innerHTML = runningItems.length
      ? runningItems.map(it => `
          <div class="fc-conc-item">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.title)}</div>
              <small style="color:var(--text-3);">${esc(it.boardTitle)} · ${it.percent}%</small>
            </div>
            <button class="fc-mini-btn accent" data-jump-board="${esc(it.boardId)}" data-jump-node="${esc(it.nodeId)}" type="button">定位</button>
          </div>
        `).join("")
      : '<div style="font-size:11.5px;color:var(--text-3);text-align:center;padding:6px 0;">空闲</div>';
    pop.querySelectorAll("[data-jump-node]").forEach(btn => {
      btn.addEventListener("click", async () => {
        pop.classList.remove("open");
        const bid = btn.dataset.jumpBoard;
        const nid = btn.dataset.jumpNode;
        if (bid && bid !== store.activeBoardId) await openBoard(bid);
        focusNodeInView(nid);
      });
    });
  }
}

function renderBoardsPopout() {
  const list = document.getElementById("boardsList");
  if (!list) return;
  list.innerHTML = store.boards.map(b => {
    const isAct = b.id === store.activeBoardId;
    return `
      <div class="fc-pop-board-row ${isAct ? "active" : ""}" data-board-id="${esc(b.id)}">
        <span class="fc-pop-board-title">${esc(b.title)}</span>
        <span class="fc-pop-board-cnt">${Number(b.node_count || 0)}</span>
        ${store.boards.length > 1 ? `<button class="fc-island-row-del" data-del-board="${esc(b.id)}" type="button" title="删除">${CLOSE_SVG}</button>` : ""}
      </div>
    `;
  }).join("");
}

function renderTemplatesPopout() {
  const shopsEl = document.getElementById("popTplShops");
  const gridEl = document.getElementById("popTplGrid");
  if (!shopsEl || !gridEl) return;
  const cat = store.coverCatalog || {};
  const pool = popTplKind === "sku" ? (cat.sku_templates || []) : (cat.main_templates || []);
  const stores = [...new Set([...(cat.stores || []), ...pool.map(t => t.shop)].filter(Boolean))];
  if (!stores.includes(popTplShop) && stores[0]) popTplShop = stores[0];

  document.querySelectorAll("[data-pop-tpl-kind]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.popTplKind === popTplKind);
  });
  shopsEl.innerHTML = stores.map(s =>
    `<button type="button" class="${popTplShop === s ? "active" : ""}" data-pop-tpl-shop="${esc(s)}">${esc(s)}</button>`
  ).join("");

  const list = pool.filter(t => !popTplShop || t.shop === popTplShop);
  gridEl.innerHTML = list.length ? list.map(t => {
    const thumb = safeUrl(t.example || t.blank || "");
    return `
      <div class="fc-pop-grid-card" data-pop-apply-tpl="${esc(t.id)}" draggable="true" data-hover-src="${esc(thumb)}" data-hover-label="${esc(t.name || t.material)}">
        <div class="fc-pop-grid-thumb">
          ${thumb ? `<img src="${thumb}" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer">` : ""}
        </div>
        <div class="fc-pop-grid-name">${esc(t.material || t.name)}</div>
      </div>
    `;
  }).join("") : '<div class="fc-pop-empty" style="grid-column:1/-1;">暂无套版</div>';
}

function renderScenePopout() {
  const chipsEl = document.getElementById("sceneFilterChips");
  const gridEl = document.getElementById("sceneAssetGrid");
  if (!chipsEl || !gridEl) return;
  const cats = ["全部", ...new Set(store.scenes.map(s => s.category).filter(Boolean))];
  chipsEl.innerHTML = cats.map(c => `<button class="${sceneCategory === c ? "active" : ""}" data-sc-cat="${esc(c)}" type="button">${esc(c)}</button>`).join("");
  const q = sceneSearch.trim().toLowerCase();
  const filtered = store.scenes.filter(s => (sceneCategory === "全部" || s.category === sceneCategory) && (!q || (s.name + " " + s.category + " " + s.usage).toLowerCase().includes(q)));
  gridEl.innerHTML = filtered.length ? filtered.map(sc => {
    const thumb = safeUrl(sc.reference_image);
    return `
      <div class="fc-pop-grid-card" data-spawn-scene="${esc(sc.id)}" draggable="true" data-hover-src="${esc(thumb)}" data-hover-label="${esc(sc.name)}">
        <div class="fc-pop-grid-thumb">
          <img src="${thumb}" loading="lazy" referrerpolicy="no-referrer" alt="${esc(sc.name)}" draggable="false">
        </div>
        <div class="fc-pop-grid-name">${esc(sc.name)}</div>
      </div>
    `;
  }).join("") : '<div class="fc-pop-empty" style="grid-column:1/-1;">暂无场景</div>';
}

function syncPopoutDom() {
  const panel = document.getElementById("fcPopPanel");
  const tab = store.popTab || "";
  if (panel) panel.hidden = !tab;
  document.querySelectorAll("[data-pop-tab]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.popTab === tab);
  });
  const pinBtn = document.getElementById("btnPinPopout");
  if (pinBtn) pinBtn.classList.toggle("is-pinned", Boolean(store.popPinned));

  const views = {
    products: document.getElementById("sidePanelProducts"),
    templates: document.getElementById("sidePanelTemplates"),
    scenes: document.getElementById("sidePanelScenes"),
    boards: document.getElementById("sidePanelBoards"),
    ali1688: document.getElementById("sidePanelAli1688"),
    ali1688_publish: document.getElementById("sidePanelAli1688Publish"),
    ali1688_traffic: document.getElementById("sidePanelAli1688Traffic")
  };
  for (const [k, el] of Object.entries(views)) {
    if (el) el.hidden = tab !== k;
  }
  syncPopPanelWidth();
  if (tab === "templates") renderTemplatesPopout();
  else if (tab === "scenes") renderScenePopout();
  else if (tab === "boards") renderBoardsPopout();
  else if (tab === "products") renderProductSidebar();
  else if (tab === "ali1688") renderAli1688Popout();
  else if (tab === "ali1688_publish") { renderAli1688PublishPopout(); refreshAli1688PublishTasks(); }
  else if (tab === "ali1688_traffic") { renderAli1688TrafficPopout(); refreshAli1688Traffic(); }
}

function closePopout() {
  hideHoverPreview();
  store.popTab = "";
  syncPopoutDom();
}

function scheduleBoardSave(boardId) {
  if (store.disposed || !boardId || store.conflicts[boardId]) return;
  clearTimeout(saveTimers.get(boardId));
  if (isPointerDragging()) {
    saveTimers.set(boardId, setTimeout(() => scheduleBoardSave(boardId), 220));
    return;
  }
  const delay = Number(store.apiPolicy?.canvas_save_ms || 1200);
  saveTimers.set(boardId, setTimeout(() => {
    saveTimers.delete(boardId);
    if (!store.disposed && !isPointerDragging() && needsSave(boardId)) {
      saveBoard(boardId).catch(err => toast(err.message || "自动保存失败", "err"));
    }
  }, delay));
}

function bindHoverOnContainer(el) {
  if (!el) return;
  el.addEventListener("mouseover", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && t.dataset.hoverSrc) showHoverPreview(t.dataset.hoverSrc, t.dataset.hoverLabel || "", t.getBoundingClientRect());
  });
  el.addEventListener("mouseout", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) hideHoverPreview();
  });
}

function bindShellControls() {
  // Top bar
  document.getElementById("btnBoardTitle")?.addEventListener("click", async () => {
    const b = activeBoard();
    const next = prompt("重命名画布", b?.title || "");
    if (next && next.trim() && next.trim() !== b?.title) {
      try { await renameActiveBoard(next.trim()); }
      catch (err) { toast(err.message || "重命名失败", "err"); }
    }
  });
  document.getElementById("btnToggleProductIsland")?.addEventListener("click", () => toggleFloatingIsland());

  document.getElementById("inputUploadImages")?.addEventListener("change", async e => {
    if (e.target.files?.length) {
      await ingestFiles(e.target.files);
      e.target.value = "";
    }
  });
  document.getElementById("btnExportZip")?.addEventListener("click", () => {
    const g = activeGraph();
    if (!g) return;
    const sel = (g.selectedNodeIds || []).map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image");
    const gen = g.nodes.filter(n => n.type === "image" && n.generated);
    const list = sel.length ? sel : (gen.length ? gen : g.nodes.filter(n => n.type === "image"));
    exportImagesAsZip(list);
  });
  document.getElementById("btnToggleTheme")?.addEventListener("click", () => {
    setTheme(store.theme === "obsidian" ? "alabaster" : "obsidian");
  });
  document.getElementById("btnTopCredits")?.addEventListener("click", () => {
    window.FashionClipAuth?.openBillingModal?.();
  });
  document.getElementById("topUserPill")?.addEventListener("click", () => {
    window.FashionClipAuth?.openSelfAccountModal?.();
  });

  // 48px FLORA Left Rail pop-out toggles
  document.querySelectorAll("[data-pop-tab]").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      hideHoverPreview();
      const target = btn.dataset.popTab;
      store.popTab = store.popTab === target ? "" : target;
      syncPopoutDom();
    });
  });
  document.getElementById("btnPinPopout")?.addEventListener("click", () => {
    store.popPinned = !store.popPinned;
    syncPopoutDom();
  });
  document.querySelectorAll("[data-close-pop]").forEach(btn => {
    btn.addEventListener("click", closePopout);
  });
  document.getElementById("fcPopPanel")?.addEventListener("mousedown", e => e.stopPropagation());

  // Templates pop-out
  document.querySelectorAll("[data-pop-tpl-kind]").forEach(btn => {
    btn.addEventListener("click", () => {
      popTplKind = btn.dataset.popTplKind;
      renderTemplatesPopout();
    });
  });
  document.getElementById("popTplShops")?.addEventListener("click", e => {
    const b = e.target.closest("[data-pop-tpl-shop]");
    if (b) { popTplShop = b.dataset.popTplShop; renderTemplatesPopout(); }
  });
  const tplGrid = document.getElementById("popTplGrid");
  bindHoverOnContainer(tplGrid);
  tplGrid?.addEventListener("click", e => {
    const card = e.target.closest("[data-pop-apply-tpl]");
    if (!card) return;
    hideHoverPreview();
    const pool = popTplKind === "sku" ? (store.coverCatalog?.sku_templates || []) : (store.coverCatalog?.main_templates || []);
    const tpl = pool.find(t => t.id === card.dataset.popApplyTpl);
    if (tpl) {
      applyTemplateToCanvas({ kind: popTplKind, templateId: tpl.id });
      if (!store.popPinned) closePopout();
    }
  });
  tplGrid?.addEventListener("dragstart", e => {
    const card = e.target.closest("[data-pop-apply-tpl]");
    if (!card) return;
    hideHoverPreview();
    const pool = popTplKind === "sku" ? (store.coverCatalog?.sku_templates || []) : (store.coverCatalog?.main_templates || []);
    const tpl = pool.find(t => t.id === card.dataset.popApplyTpl);
    if (tpl) {
      const payload = { kind: popTplKind, templateId: tpl.id };
      setDraggingTemplatePayload(payload);
      e.dataTransfer?.setData("application/x-starspace-template", JSON.stringify(payload));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
    }
  });
  tplGrid?.addEventListener("dragend", () => setDraggingTemplatePayload(null));
  document.getElementById("btnOpenTemplates")?.addEventListener("click", () => {
    hideHoverPreview();
    openTemplateDrawer(popTplKind);
  });

  // Scenes pop-out
  document.getElementById("sceneSearchInput")?.addEventListener("input", e => {
    sceneSearch = e.target.value;
    renderScenePopout();
  });
  document.getElementById("sceneFilterChips")?.addEventListener("click", e => {
    const chip = e.target.closest("[data-sc-cat]");
    if (chip) { sceneCategory = chip.dataset.scCat; renderScenePopout(); }
  });
  const sceneGrid = document.getElementById("sceneAssetGrid");
  bindHoverOnContainer(sceneGrid);
  sceneGrid?.addEventListener("click", e => {
    const tile = e.target.closest("[data-spawn-scene]");
    if (!tile) return;
    hideHoverPreview();
    const sc = store.scenes.find(x => x.id === tile.dataset.spawnScene);
    if (sc) {
      spawnSceneImageNode(sc);
      if (!store.popPinned) closePopout();
    }
  });
  sceneGrid?.addEventListener("dragstart", e => {
    const tile = e.target.closest("[data-spawn-scene]");
    if (!tile) return;
    hideHoverPreview();
    const sc = store.scenes.find(x => x.id === tile.dataset.spawnScene);
    if (sc) setDraggingScenePayload(sc);
  });

  // Boards pop-out
  document.getElementById("btnNewBoard")?.addEventListener("click", async () => {
    try {
      await createNewBoard();
      if (!store.popPinned) closePopout();
    } catch (err) { toast(err.message || "创建失败", "err"); }
  });
  document.getElementById("boardsList")?.addEventListener("click", async e => {
    const delBtn = e.target.closest("[data-del-board]");
    if (delBtn) {
      e.stopPropagation();
      if (!confirm("确认删除此画布？")) return;
      try { await deleteBoardById(delBtn.dataset.delBoard); }
      catch (err) { toast(err.message || "删除失败", "err"); }
      return;
    }
    const item = e.target.closest("[data-board-id]");
    if (item && item.dataset.boardId !== store.activeBoardId) {
      try {
        if (needsSave(store.activeBoardId)) await saveBoard(store.activeBoardId).catch(() => {});
        await openBoard(item.dataset.boardId);
        if (!store.popPinned) closePopout();
      } catch (err) { toast(err.message || "切换失败", "err"); }
    }
  });

  // Concurrency popover
  document.getElementById("btnConcurrencyPill")?.addEventListener("click", e => {
    e.stopPropagation();
    const pop = document.getElementById("concurrencyPopover");
    if (pop) {
      pop.classList.toggle("open");
      renderConcurrencyHud();
    }
  });

  // Drawers & modals backdrop close
  document.querySelectorAll("[data-close-drawer]").forEach(btn => btn.addEventListener("click", closeTemplateDrawer));
  document.getElementById("templateDrawer")?.addEventListener("click", e => {
    if (e.target.id === "templateDrawer") closeTemplateDrawer();
  });
  document.getElementById("lightboxModal")?.addEventListener("click", e => {
    if (e.target.id === "lightboxModal") closeLightbox();
  });

  // Node add buttons (left rail + bottom dock)
  document.querySelectorAll("[data-add-node]").forEach(btn => {
    btn.addEventListener("click", () => addNode(btn.dataset.addNode));
  });
  document.getElementById("btnZoomOut")?.addEventListener("click", () => zoomCanvas(-0.12));
  document.getElementById("btnZoomIn")?.addEventListener("click", () => zoomCanvas(0.12));
  document.getElementById("btnZoomReset")?.addEventListener("click", resetZoom);
  document.getElementById("btnFitView")?.addEventListener("click", fitCanvasView);
  document.getElementById("btnCanvasUndo")?.addEventListener("click", undoCanvas);
  document.getElementById("btnCanvasRedo")?.addEventListener("click", redoCanvas);

  // Global keyboard & clipboard
  const onKeyDown = e => {
    const key = String(e.key || "");
    const lower = key.toLowerCase();
    const typing = Boolean(e.target?.matches?.("input, textarea, select, [contenteditable=true]"));
    if (key === "Escape") {
      hideHoverPreview();
      if (closeAli1688ShopPopover()) return;
      if (!document.getElementById("planDebugModal")?.hidden) { closePlanDebugModal(); return; }
      if (isLightboxOpen()) { closeLightbox(); return; }
      if (!document.getElementById("maskModal")?.hidden) { closeMaskEditor(); return; }
      if (!document.getElementById("templateDrawer")?.hidden) { closeTemplateDrawer(); return; }
      if (store.popTab && !store.popPinned) { closePopout(); return; }
      cancelLinkingOrSelection();
      return;
    }
    if (isLightboxOpen()) {
      if (key === "ArrowLeft") { e.preventDefault(); stepLightbox(-1); return; }
      if (key === "ArrowRight") { e.preventDefault(); stepLightbox(1); return; }
      return;
    }
    if (!document.getElementById("planDebugModal")?.hidden || !document.getElementById("maskModal")?.hidden || !document.getElementById("templateDrawer")?.hidden) return;
    if (!typing && (key === "Control" || key === "Meta") && !e.repeat) { setCtrlMode(true); return; }
    if (!typing && key === " " && !e.repeat) { e.preventDefault(); setSpacePan(true); return; }
    if (!typing && (key === "Delete" || key === "Backspace")) { if (deleteSelection()) e.preventDefault(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "z") { e.preventDefault(); if (e.shiftKey) redoCanvas(); else undoCanvas(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "y") { e.preventDefault(); redoCanvas(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "c") { if (!window.getSelection?.()?.toString()) copySelection(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "d") { e.preventDefault(); duplicateSelection(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "g") { e.preventDefault(); groupSelection(); return; }
    if (!typing && (e.ctrlKey || e.metaKey) && lower === "a") { e.preventDefault(); selectAllNodes(); return; }
    if (!typing && key === "0") { e.preventDefault(); fitCanvasView(); }
  };
  const onKeyUp = e => {
    if (e.key === " ") setSpacePan(false);
    if (e.key === "Control" || e.key === "Meta") setCtrlMode(false);
  };
  const onPaste = async e => {
    if (e.target?.matches?.("input, textarea, select, [contenteditable=true]")) return;
    if (!document.getElementById("maskModal")?.hidden || !document.getElementById("templateDrawer")?.hidden) return;
    const files = [];
    for (const item of (e.clipboardData?.items || [])) {
      if (item.kind === "file" && /^image\//.test(item.type)) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      await ingestFiles(files);
      return;
    }
    if (pasteCopiedNodes()) e.preventDefault();
  };

  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);
  document.addEventListener("paste", onPaste);
  window.addEventListener("blur", () => { setSpacePan(false); setCtrlMode(false); hideHoverPreview(); });
}

async function boot() {
  document.documentElement.dataset.theme = store.theme;
  const bootText = document.getElementById("canvasBootText");
  const resp = await fetch("/config.json", { cache: "no-store" });
  window.APP_CONFIG = resp.ok ? await resp.json() : { apiBaseUrl: "/api/v1" };
  window.APP_CONFIG.studioUi = true;

  await loadClassicScript("/shared/http-client.js");
  await loadClassicScript("/shared/image-transfer.js?v=transfer-4");
  await loadClassicScript("/src/auth-bootstrap.js?v=cloud-auth-9");

  let profile = await window.FashionClipAuth.tryRestoreSession();
  if (!profile) {
    if (bootText) bootText.textContent = "请先登录星绘账号…";
    profile = await window.FashionClipAuth.openLoginModal("", { dismissible: false });
  }
  if (!profile) throw new Error("未登录账号");
  store.profile = profile;
  store.credits = Number(profile.credit_balance ?? profile.credits?.balance ?? profile.user?.credits ?? 0);

  window.addEventListener("fc-profile-updated", ev => {
    const next = ev?.detail;
    if (!next?.user) return;
    store.profile = next;
    store.credits = Number(next.credit_balance ?? next.credits?.balance ?? next.user?.credits ?? store.credits ?? 0);
    renderTopbarMeta();
  });

  configureTemplateDrawer({
    onApplyTemplate: payload => applyTemplateToCanvas(payload),
    onSpawnSceneNode: sc => spawnSceneImageNode(sc)
  });
  configureProductDrawer({
    onClosePopout: closePopout,
    onPublishProduct: (plat, pid) => openPublishForProduct(plat, pid)
  });
  configureAli1688({
    onClosePopout: closePopout
  });

  bindShellControls();
  installStageInteractions();
  installProductSidebarInteractions();
  installProductDrawerInteractions();
  installAli1688Interactions();
  initDev3dWorkspace();
  syncPopoutDom();

  on("close-popout", closePopout);
  on("boards-change", () => { renderBoardsPopout(); renderTopbarMeta(); });
  on("sync-change", () => renderTopbarMeta());
  on("account-change", () => renderTopbarMeta());
  on("queue-change", () => { renderConcurrencyHud(); renderBoardsPopout(); });
  on("render-canvas", () => { renderCanvas(); renderConcurrencyHud(); renderBoardsPopout(); });
  on("product-draft-change", () => { renderProductDrawer(); renderProductSidebar(); renderTopProductPill(); });
  on("board-loaded", () => {
    syncDraftFromActiveGraph();
    renderTopbarMeta();
    renderBoardsPopout();
    renderProductDrawer();
    renderProductSidebar();
    renderCanvas();
  });
  on("graph-mutated", e => scheduleBoardSave(e.detail || store.activeBoardId));

  await Promise.all([
    refreshAccountCredits(),
    loadTemplateCatalog(),
    loadBoardsList(),
    refreshProductList(),
    loadAli1688Initial()
  ]);
  renderTemplatesPopout();
  renderScenePopout();
  renderProductDrawer();
  renderProductSidebar();
  const urlParams = new URLSearchParams(window.location.search);
  const reqBoardId = urlParams.get("board");
  const targetBoard = (reqBoardId && store.boards.find(b => b.id === reqBoardId)) || store.boards[0];
  if (targetBoard) {
    await openBoard(targetBoard.id);
  }

  document.getElementById("canvasBoot").hidden = true;
  document.getElementById("canvasApp").hidden = false;
  fitCanvasView();

  const reqProd = urlParams.get("product");
  if (reqProd && reqProd.includes(":")) {
    const sepIdx = reqProd.indexOf(":");
    const plat = reqProd.slice(0, sepIdx);
    const pid = reqProd.slice(sepIdx + 1);
    if (plat && pid) await openProductIntoDrawer(plat, pid, { openIsland: true });
  }
  const reqSpawn = urlParams.get("spawn");
  if (reqSpawn) {
    const spawnTitle = urlParams.get("title") || "工作台来图";
    spawnImageUrlToCanvas(reqSpawn, spawnTitle, "总览来图");
  }
  const reqPop = urlParams.get("pop");
  if (reqPop) {
    store.popTab = reqPop;
    syncPopoutDom();
  }
  if (urlParams.get("mode") === "dev3d") {
    document.querySelector('[data-ws-mode="dev3d"]')?.click();
  }

  window.addEventListener("pagehide", () => {
    store.disposed = true;
    for (const t of saveTimers.values()) clearTimeout(t);
    saveTimers.clear();
    stopAllPolling();
    stopAli1688Polling();
    disposeStageInteractions();
    disposeDev3dWorkspace();
    disposeAssets();
  }, { once: true });
}

boot().catch(error => {
  const bootText = document.getElementById("canvasBootText");
  if (bootText) bootText.textContent = error.message || "初始化失败";
});
