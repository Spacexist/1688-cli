import { activeGraph, emit, esc, store, toast } from "./store.js";
import { api } from "./api.js";
import { safeUrl, saveBlob } from "./assets.js";
import { displayGraph, exportImagesAsZip, markSettledRunLocal, resolveBoardConflict, runCanvasNode, runDirectRetouch, snapshotGraph } from "./runner.js";
import { downloadCanvasImage, openLightbox } from "./lightbox.js";
import { openMaskEditor } from "./mask-editor.js";
import { findCoverTemplateById, matchCoverTemplate, openTemplateDrawer } from "./templates.js";
import { getSkuLayout } from "./cover-engine.js";
import { applyCopywritingToProductDraft, bindImageToSkuRow, getImageHarvestTags, harvestImageToProduct } from "./product-drawer.js";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.0;
const GRID_STEP = 22;
const HISTORY_LIMIT = 40;
const GROUP_COLORS = ["iris", "copper", "emerald", "slate"];
const ACTION_TYPES = new Set(["prompt", "mask", "template", "copywriting"]);
const CLOSE_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const COPY_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CTX_ICONS = {
  sparkle: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>',
  brush: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  eye: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  plus: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  check: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>',
  tag: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 2H2v10l9.3 9.3a2 2 0 0 0 2.8 0l7.2-7.2a2 2 0 0 0 0-2.8L12 2Z"/><circle cx="7" cy="7" r="1.5"/></svg>',
  grid: '<svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/></svg>',
  text: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M4 6h16M4 12h11M4 18h8"/><path d="m16 15 2 2 4-4"/></svg>',
  group: '<svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
  align: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M4 6h16M4 12h10M4 18h14"/></svg>',
  copy: '<svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  download: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  trash: '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m-9 0h10l-1 14a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1L7 6Z"/></svg>'
};

const historyMap = new Map();
const redoMap = new Map();
const activeCleanups = new Set();
let idCounter = 0;
let spacePanHeld = false;
let ctrlHeld = false;
let clipboard = null;
let pasteCascade = 0;
let lastWorldPt = null;
let ctxActions = [];
let draggingScene = null;
let draggingTemplate = null;

function nextId(prefix) {
  idCounter = (idCounter + 1) % 1000000;
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 7);
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${rand}`;
}

function isAction(node) {
  return Boolean(node && ACTION_TYPES.has(node.type));
}

function nodeW(node) {
  if (!node) return 216;
  if (node.type === "prompt" || node.type === "mask") return 396;
  if (node.type === "template") return 416;
  if (node.type === "copywriting") return 404;
  if (node.type === "text") return 388;
  return 216;
}

function nodeH(node) {
  if (!node) return 216;
  if (node.type === "prompt" || node.type === "mask") return 196;
  if (node.type === "template") return 320;
  if (node.type === "copywriting") return 216;
  if (node.type === "text") return 340;
  return 216;
}

export function isPointerDragging() {
  return activeCleanups.size > 0;
}

export function setSpacePan(held) {
  spacePanHeld = Boolean(held);
  document.getElementById("canvasStageWrap")?.classList.toggle("is-space-pan", spacePanHeld);
}

export function setCtrlMode(held) {
  const next = Boolean(held);
  if (ctrlHeld === next) return;
  ctrlHeld = next;
  syncHintText();
}

export function setDraggingScenePayload(scene) {
  draggingScene = scene;
}

export function setDraggingTemplatePayload(payload) {
  draggingTemplate = payload;
}

function getSelectedIds(g) {
  if (!g) return [];
  if (Array.isArray(g.selectedNodeIds) && g.selectedNodeIds.length) return g.selectedNodeIds;
  return g.selectedNodeId ? [g.selectedNodeId] : [];
}

function setSelection(g, ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  g.selectedNodeIds = unique;
  g.selectedNodeId = unique.length ? unique[unique.length - 1] : null;
}

function getUpstreamImgs(g, nodeId) {
  return (g.edges || [])
    .filter(e => e.to === nodeId)
    .map(e => g.nodes.find(n => n.id === e.from))
    .filter(n => n && n.type === "image");
}

function notifyMutated() {
  emit("graph-mutated", store.activeBoardId);
}

function recordHistory() {
  const bid = store.activeBoardId;
  const g = activeGraph();
  if (!bid || !g) return;
  const list = historyMap.get(bid) || [];
  const snap = snapshotGraph(g);
  const sig = JSON.stringify(snap);
  if (list.length && JSON.stringify(list[list.length - 1]) === sig) return;
  list.push(snap);
  if (list.length > HISTORY_LIMIT) list.shift();
  historyMap.set(bid, list);
  redoMap.set(bid, []);
  updateHistoryButtons();
}

function updateHistoryButtons() {
  const bid = store.activeBoardId;
  const u = document.getElementById("btnCanvasUndo");
  const r = document.getElementById("btnCanvasRedo");
  if (u) u.disabled = !(historyMap.get(bid)?.length > 0);
  if (r) r.disabled = !(redoMap.get(bid)?.length > 0);
}

export function undoCanvas() {
  const bid = store.activeBoardId;
  const g = activeGraph();
  const stack = historyMap.get(bid);
  if (!g || !stack?.length) return;
  const redo = redoMap.get(bid) || [];
  redo.push(snapshotGraph(g));
  if (redo.length > HISTORY_LIMIT) redo.shift();
  redoMap.set(bid, redo);
  store.graphs[bid] = displayGraph(stack.pop());
  renderCanvas();
  notifyMutated();
  toast("已撤销");
}

export function redoCanvas() {
  const bid = store.activeBoardId;
  const g = activeGraph();
  const redo = redoMap.get(bid);
  if (!g || !redo?.length) return;
  const stack = historyMap.get(bid) || [];
  stack.push(snapshotGraph(g));
  if (stack.length > HISTORY_LIMIT) stack.shift();
  historyMap.set(bid, stack);
  store.graphs[bid] = displayGraph(redo.pop());
  renderCanvas();
  notifyMutated();
  toast("已重做");
}

function toWorld(clientX, clientY, g) {
  const wrap = document.getElementById("canvasStageWrap");
  const rect = wrap?.getBoundingClientRect() || { left: 0, top: 0 };
  const zoom = Number(g?.zoom || 1);
  return {
    x: Math.round((clientX - rect.left - Number(g?.panX || 0)) / zoom),
    y: Math.round((clientY - rect.top - Number(g?.panY || 0)) / zoom)
  };
}

function syncWorldTransform(g) {
  const world = document.getElementById("canvasWorld");
  if (world) world.style.transform = `translate(${g.panX}px, ${g.panY}px) scale(${g.zoom})`;
  const stage = document.getElementById("canvasStageWrap");
  if (stage) {
    const step = Math.max(8, GRID_STEP * g.zoom);
    const dotR = Math.max(1, Math.min(2.2, 1.35 * Math.sqrt(g.zoom)));
    stage.style.backgroundSize = `${step.toFixed(2)}px ${step.toFixed(2)}px`;
    stage.style.backgroundPosition = `${g.panX.toFixed(1)}px ${g.panY.toFixed(1)}px`;
    stage.style.setProperty("--canvas-dot-r", `${dotR.toFixed(2)}px`);
  }
  const zoomBtn = document.getElementById("btnZoomReset");
  if (zoomBtn) zoomBtn.textContent = Math.round(g.zoom * 100) + "%";
  renderMinimap();
}

export function zoomCanvas(delta, clientX, clientY) {
  const g = activeGraph();
  const wrap = document.getElementById("canvasStageWrap");
  if (!g || !wrap) return;
  const z0 = Number(g.zoom || 1);
  const z1 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((z0 + delta).toFixed(2))));
  if (z1 === z0) return;
  const rect = wrap.getBoundingClientRect();
  const mx = Number.isFinite(clientX) ? (clientX - rect.left) : rect.width / 2;
  const my = Number.isFinite(clientY) ? (clientY - rect.top) : rect.height / 2;
  const ratio = z1 / z0;
  g.panX = Math.round(mx - (mx - g.panX) * ratio);
  g.panY = Math.round(my - (my - g.panY) * ratio);
  g.zoom = z1;
  syncWorldTransform(g);
}

export function resetZoom() {
  const g = activeGraph();
  if (!g) return;
  g.panX = 80;
  g.panY = 64;
  g.zoom = 1;
  syncWorldTransform(g);
}

export function focusNodeInView(nodeId) {
  const g = activeGraph();
  const wrap = document.getElementById("canvasStageWrap");
  const node = g?.nodes?.find(n => n.id === nodeId);
  if (!g || !wrap || !node) return;
  setSelection(g, [nodeId]);
  const cx = node.x + nodeW(node) / 2;
  const cy = node.y + nodeH(node) / 2;
  g.panX = Math.round(wrap.clientWidth / 2 - cx * g.zoom);
  g.panY = Math.round(wrap.clientHeight / 2 - cy * g.zoom);
  renderCanvas();
}

export function fitCanvasView() {
  const g = activeGraph();
  const wrap = document.getElementById("canvasStageWrap");
  if (!g || !wrap) return;
  const { pendingNodes } = computeVirtualPending(g);
  const all = [...g.nodes, ...pendingNodes];
  if (!all.length) { resetZoom(); return; }
  const minX = Math.min(...all.map(n => n.x));
  const minY = Math.min(...all.map(n => n.y));
  const maxX = Math.max(...all.map(n => n.x + nodeW(n)));
  const maxY = Math.max(...all.map(n => n.y + nodeH(n)));
  const availW = Math.max(240, wrap.clientWidth - 150);
  const availH = Math.max(220, wrap.clientHeight - 170);
  const nextZoom = Math.max(MIN_ZOOM, Math.min(1.05, Number(Math.min(availW / Math.max(120, maxX - minX), availH / Math.max(120, maxY - minY)).toFixed(2))));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  g.zoom = nextZoom;
  g.panX = Math.round(wrap.clientWidth / 2 - cx * nextZoom);
  g.panY = Math.round((wrap.clientHeight - 20) / 2 - cy * nextZoom);
  syncWorldTransform(g);
}

/** Clean frosted SVG circular progress ring aligned with ExistSpace (helpers.js). */
function renderProgressRingSvg(percent, size = 44) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent || 0))));
  const stroke = size >= 44 ? 3 : 2.6;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct / 100);
  const cx = size / 2;
  return `<svg class="ai-prog-ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <circle class="ai-prog-track" cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" stroke-width="${stroke}"/>
    <circle class="ai-prog-arc" cx="${cx}" cy="${cx}" r="${r.toFixed(2)}" stroke-width="${stroke}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/>
    <text class="ai-prog-num" x="50%" y="50%" dy="0.34em" text-anchor="middle">${pct}%</text>
  </svg>`;
}

function computeVirtualPending(g) {
  const pendingNodes = [];
  const pendingEdges = [];
  for (const src of g.nodes || []) {
    if (!src.running || !Array.isArray(src.pendingPages) || !src.pendingPages.length) continue;
    const existing = (g.edges || [])
      .filter(e => e.from === src.id)
      .map(e => g.nodes.find(n => n.id === e.to))
      .filter(n => n
        && (src.type !== "image" || (n.type === "image" && n.generated))
        && (!src.run_id || !String(n.id).startsWith("output-" + src.run_id + "-")));
    const rows = Math.min(3, Math.max(1, src.pendingPages.length));
    const baseY = existing.length ? Math.max(...existing.map(n => n.y)) + 260 : (src.y - Math.round(((rows - 1) * 248) / 2));
    const xOffset = src.type === "image" ? 272 : 424;
    for (const pg of src.pendingPages) {
      if (pg.done) continue;
      if (pg.runId && g.nodes.some(n => n.id === `output-${pg.runId}-${pg.index}`)) continue;
      const vid = `pending-${src.id}-${pg.index}`;
      const col = Math.floor(pg.index / 3);
      const row = pg.index % 3;
      const pr = pg.progress || src.progress || { stageLabel: "排队中", percent: 18 };
      const failed = Boolean(pg.failed || pr.isFailed);
      const rawStage = String(pg.progress?.stageLabel || pr.stageLabel || (failed ? "生成失败" : "生图中")).replace(/\s*\(\d+\/\d+\)/, "").trim();
      pendingNodes.push({
        id: vid,
        type: "pending",
        title: pg.title || (failed ? "生成失败" : "生成中…"),
        x: src.x + xOffset + col * 248,
        y: baseY + row * 248,
        percent: failed ? 0 : Math.max(8, Math.min(99, Math.round(Number(pr.percent || 18)))),
        stageLabel: rawStage || (failed ? "生成失败" : "生图中"),
        subText: failed ? String(pr.error || "").slice(0, 36) : String(pr.downloadText || ""),
        failed
      });
      pendingEdges.push({ from: src.id, to: vid });
    }
  }
  return { pendingNodes, pendingEdges };
}

function syncHintText() {
  const g = activeGraph();
  const hint = document.getElementById("canvasHintText");
  const pill = document.getElementById("canvasHintPill");
  if (!hint || !g) return;
  const ids = getSelectedIds(g);
  const imgCount = ids.filter(id => g.nodes.find(n => n.id === id)?.type === "image").length;
  let visible = true;
  if (store.conflicts[store.activeBoardId]) {
    hint.classList.remove("is-empty");
    hint.innerHTML = '远端版本已更新 <button class="fc-mini-btn" data-conflict="server" type="button">加载远端</button><button class="fc-mini-btn accent" data-conflict="local" type="button">覆盖远端</button>';
    hint.querySelectorAll("[data-conflict]").forEach(btn => {
      btn.addEventListener("click", () => resolveBoardConflict(btn.dataset.conflict));
    });
  } else if (g.linkingFromId) {
    hint.classList.remove("is-empty");
    hint.textContent = "点击目标端口连线 · ESC 取消";
  } else if (ctrlHeld) {
    hint.classList.remove("is-empty");
    hint.textContent = imgCount ? `已选 ${imgCount} 图 · 点击目标卡连入` : "按住 Ctrl 点图再点卡连线";
  } else if (ids.length > 1) {
    hint.classList.remove("is-empty");
    hint.textContent = `已选 ${ids.length} 项`;
  } else {
    hint.classList.add("is-empty");
    hint.textContent = "";
    visible = false;
  }
  if (pill) pill.classList.toggle("is-hidden", !visible);
}

function renderMultiBar(g) {
  const bar = document.getElementById("canvasMultiBar");
  if (!bar) return;
  const ids = getSelectedIds(g);
  if (ids.length < 2) {
    bar.classList.remove("open");
    bar.innerHTML = "";
    return;
  }
  const nodes = ids.map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  const imgs = nodes.filter(n => n.type === "image");
  bar.classList.add("open");
  bar.innerHTML = `
    <span class="fc-stat-chip">已选 ${nodes.length} 项</span>
    ${imgs.length ? `<button class="fc-mini-btn accent" data-multi="merge-prompt" type="button">合流提示词 (${Math.min(6, imgs.length)}图)</button>` : ""}
    ${imgs.length ? `<button class="fc-mini-btn accent" data-multi="merge-template" type="button">批量套版</button>` : ""}
    ${imgs.length ? `<button class="fc-mini-btn" data-multi="merge-copywriting" type="button">合流写文案</button>` : ""}
    ${imgs.length ? `<button class="fc-mini-btn" data-multi="harvest-main" type="button">+批量入主图</button>` : ""}
    ${imgs.length ? `<button class="fc-mini-btn" data-multi="zip" type="button">打包 ZIP</button>` : ""}
    <button class="fc-mini-btn" data-multi="group" type="button">成组</button>
    <button class="fc-mini-btn" data-multi="align" type="button">对齐</button>
    <button class="fc-mini-btn danger" data-multi="delete" type="button">删除</button>
  `;
}

function renderGroups(g) {
  const layer = document.getElementById("canvasGroupsLayer");
  if (!layer) return;
  layer.innerHTML = (g.groups || []).map(gr => `
    <div class="c-group color-${esc(gr.color || "iris")}" data-gid="${esc(gr.id)}" style="left:${gr.x}px;top:${gr.y}px;width:${gr.w}px;height:${gr.h}px;">
      <div class="c-group-head" data-group-drag="${esc(gr.id)}">
        <div class="c-group-pill">
          ${gr._editing
            ? `<input class="c-group-rename-input" data-group-input="${esc(gr.id)}" value="${esc(gr.title)}">`
            : `<span data-group-rename="${esc(gr.id)}" title="双击重命名">${esc(gr.title || "未命名分组")}</span>`}
        </div>
        <div class="c-group-actions">
          <button class="c-group-color-btn" data-group-color="${esc(gr.id)}" type="button" title="切换颜色"></button>
          <button class="c-card-icon-btn danger" data-group-del="${esc(gr.id)}" type="button" title="解散分组">${CLOSE_SVG}</button>
        </div>
      </div>
    </div>
  `).join("");
  if ((g.groups || []).some(gr => gr._editing)) {
    const inp = layer.querySelector(".c-group-rename-input");
    if (inp) { inp.focus(); inp.select(); }
  }
}

function defaultCoverTemplate(kind = "cover") {
  const cat = store.coverCatalog || {};
  const pool = kind === "sku" ? (cat.sku_templates || []) : (cat.main_templates || []);
  return pool.find(t => t.shop === "芙宁娜1" && t.material === "铜+钛内螺纹正常牙") || pool[0] || null;
}

function coverShopsFor(kind) {
  const cat = store.coverCatalog || {};
  const pool = kind === "sku" ? (cat.sku_templates || []) : (cat.main_templates || []);
  return [...new Set([...(cat.stores || []), ...pool.map(t => t.shop)].filter(Boolean))];
}

function coverMaterialsFor(kind, shop) {
  const cat = store.coverCatalog || {};
  const pool = kind === "sku" ? (cat.sku_templates || []) : (cat.main_templates || []);
  const configured = pool.filter(t => t.shop === shop).map(t => t.material);
  return [...new Set(configured.filter(Boolean))];
}

function resolveTemplate(templateId) {
  const exact = store.templates.find(t => t.id === templateId);
  if (exact) return exact;
  const sc = store.scenes.find(s => s.id === templateId);
  if (sc) {
    return {
      id: sc.id,
      name: sc.name,
      source: "builtin-scene",
      pages: [{ id: sc.id, purpose: sc.name, reference_image: sc.reference_image, prompt: sc.prompt }]
    };
  }
  return store.templates[0] || null;
}

function renderUpstreamChips(upImgs, targetId, emptyHint) {
  if (!upImgs.length) return `<span class="c-ref-empty">${esc(emptyHint)}</span>`;
  return `<div class="c-ref-strip">${upImgs.map((u, idx) => `
    <div class="c-ref-chip" title="图${idx + 1} · ${esc(u.title)}">
      <img src="${safeUrl(u.img)}" referrerpolicy="no-referrer" alt="">
      <span class="c-ref-ord">${idx + 1}</span>
      <button class="c-ref-cut" type="button" data-cut-from="${esc(u.id)}" data-cut-to="${esc(targetId)}" title="断开图${idx + 1}">${CLOSE_SVG}</button>
    </div>
  `).join("")}</div>`;
}

function preserveFocus() {
  const active = document.activeElement;
  if (!active || !active.closest?.("#canvasNodesLayer")) return () => {};
  const nid = active.closest(".c-node[data-nid]")?.dataset?.nid;
  const cls = active.className;
  const start = active.selectionStart;
  const end = active.selectionEnd;
  return () => {
    if (!nid) return;
    const nodeEl = document.querySelector(`.c-node[data-nid="${CSS.escape(nid)}"]`);
    const target = nodeEl?.querySelector(active.tagName.toLowerCase() + (cls ? "." + cls.split(" ")[0] : ""));
    if (target) {
      target.focus({ preventScroll: true });
      if (typeof start === "number" && typeof target.setSelectionRange === "function") {
        try { target.setSelectionRange(start, end); } catch (_) {}
      }
    }
  };
}

export function renderCanvas() {
  if (store.disposed) return;
  const g = activeGraph();
  const layer = document.getElementById("canvasNodesLayer");
  if (!g || !layer) return;

  const restore = preserveFocus();
  const selectedIds = getSelectedIds(g);
  const stats = document.getElementById("canvasStatsChip");
  if (stats) stats.textContent = `${g.nodes.length} 节点`;
  updateHistoryButtons();
  syncHintText();
  syncWorldTransform(g);
  renderGroups(g);
  renderMultiBar(g);

  const { pendingNodes, pendingEdges } = computeVirtualPending(g);
  const imgCost = Number(store.rates.image_cost || 4);
  const planCost = Number(store.rates.canvas_plan_cost || 2);
  const listingCost = Number(store.rates.listing_cost || 3);

  const realHtml = g.nodes.map(n => {
    const sel = selectedIds.includes(n.id);

    if (n.type === "image") {
      const cls = n.generated ? "type-output" : "type-source";
      const harvest = getImageHarvestTags(n.img);
      return `
        <div class="c-node type-image-art ${cls} ${sel ? "selected" : ""} ${n.running ? "is-running" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
          ${n.generated ? '<span class="port in is-passive"></span>' : ""}
          <span class="port out ${g.linkingFromId === n.id ? "linking" : ""}" data-port-out="${esc(n.id)}" title="向右拖出连线，松手衍生新分支"></span>
          <div class="c-ext-label">
            <span class="c-ext-dot"></span>
            <span class="c-ext-name">${esc(n.title || "图片")}</span>
            ${harvest.main ? '<span class="c-harvest-pill is-main">已入主图</span>' : ""}
            ${harvest.sku ? '<span class="c-harvest-pill is-sku">已绑SKU</span>' : ""}
            ${harvest.detail ? '<span class="c-harvest-pill is-detail">已入详情</span>' : ""}
          </div>
          <div class="c-art-frame" data-drag-node="${esc(n.id)}" data-dbl-retouch="${esc(n.id)}">
            <img class="c-node-img" src="${safeUrl(n.img)}" referrerpolicy="no-referrer" alt="" draggable="false">
          </div>
          ${n.progress && !n.running && n.progress.isFailed ? `
            <div class="c-img-retouch-err">
              <span class="c-node-err-msg" title="${esc(n.progress.error || "精修失败")}">${esc(n.progress.error || "精修失败")}${n.progress.refunded ? " · 已退分" : ""}</span>
              <button class="c-card-icon-btn" data-dismiss-err="${esc(n.id)}" type="button" title="关闭提示">${CLOSE_SVG}</button>
            </div>
          ` : ""}
        </div>
      `;
    }

    if (n.type === "copywriting") {
      const upImgs = getUpstreamImgs(g, n.id);
      const mode = n.copyMode === "social" ? "social" : "listing";
      if (n.copyMode !== mode) n.copyMode = mode;
      const lang = n.copyLanguage || "中文";
      const canRun = !n.running && (upImgs.length > 0 || Boolean(String(n.prompt || "").trim()) || Boolean(String(store.productDraft?.product_name || "").trim()));
      const langs = ["中文", "English", "Deutsch", "Français", "Español", "日本語"];
      return `
        <div class="c-node type-card type-copywriting ${sel ? "selected" : ""} ${n.running ? "is-running" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
          <span class="port in" data-port-in="${esc(n.id)}" title="连入商品图"></span>
          <span class="port out is-passive" title="输出至右侧文字节点"></span>
          <div class="c-card-top" data-drag-node="${esc(n.id)}">
            <span class="c-card-kind">文案</span>
            ${renderUpstreamChips(upImgs, n.id, "拖入参考图")}
            <div class="c-card-actions">
              <button class="c-card-icon-btn" data-node-dup="${esc(n.id)}" type="button" title="复制">${COPY_SVG}</button>
              <button class="c-card-icon-btn danger" data-node-del="${esc(n.id)}" type="button" title="删除">${CLOSE_SVG}</button>
            </div>
          </div>
          <div class="c-tpl-seg">
            <button class="c-tpl-seg-btn ${mode === "listing" ? "active" : ""}" data-cw-mode="listing" data-nid="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>Listing</button>
            <button class="c-tpl-seg-btn ${mode === "social" ? "active" : ""}" data-cw-mode="social" data-nid="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>种草</button>
          </div>
          <textarea class="c-prompt-area" data-node-prompt="${esc(n.id)}" rows="2" ${n.running ? "readonly" : ""} placeholder="补充材质、卖点或人群（可选，Ctrl+Enter 生成）…">${esc(n.prompt || "")}</textarea>
          ${n.progress && !n.running && n.progress.isFailed ? `
            <div class="c-node-err">
              <span class="c-node-err-msg" title="${esc(n.progress.error)}">${esc(n.progress.error)}${n.progress.refunded ? " · 已退分" : ""}</span>
              <button class="fc-mini-btn accent" data-node-run="${esc(n.id)}" type="button">重试</button>
              <button class="c-card-icon-btn" data-dismiss-err="${esc(n.id)}" type="button">${CLOSE_SVG}</button>
            </div>
          ` : ""}
          <div class="c-prompt-bar">
            <div class="c-bar-left">
              <select class="c-select" data-node-field="copyLanguage" data-nid="${esc(n.id)}" ${n.running ? "disabled" : ""}>
                ${langs.map(l => `<option value="${esc(l)}" ${l === lang ? "selected" : ""}>${esc(l)}</option>`).join("")}
              </select>
            </div>
            <button class="c-send-btn is-emerald" data-node-run="${esc(n.id)}" type="button" ${canRun ? "" : "disabled"}>
              ${n.running
                ? `<span class="fc-spinner"></span><span>撰写中</span>`
                : `<span>${listingCost}分</span><span>↑</span>`}
            </button>
          </div>
        </div>
      `;
    }

    if (n.type === "text") {
      const res = n.copyResult && typeof n.copyResult === "object" ? n.copyResult : {};
      const attrs = Array.isArray(res.attributes) ? res.attributes.filter(a => a && (a.name || a.value)) : [];
      return `
        <div class="c-node type-card type-text ${sel ? "selected" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
          <span class="port in is-passive" title="文案输出（终点节点，不可继续向后连线）"></span>
          <div class="c-card-top" data-drag-node="${esc(n.id)}">
            <span class="c-card-kind">文字</span>
            <span class="c-text-meta">${esc(n.copyMode === "social" ? "种草" : "Listing")}${n.copyLanguage ? " · " + esc(n.copyLanguage) : ""}</span>
            <span class="c-text-leaf-tag" title="终点节点，不支持继续向后连线">终点</span>
            <div class="c-card-actions">
              <button class="c-card-icon-btn" data-node-dup="${esc(n.id)}" type="button" title="复制">${COPY_SVG}</button>
              <button class="c-card-icon-btn danger" data-node-del="${esc(n.id)}" type="button" title="删除">${CLOSE_SVG}</button>
            </div>
          </div>
          <div class="c-text-body">
            ${res.category_suggestion ? `<div class="c-cw-cat">${esc(res.category_suggestion)}</div>` : ""}
            ${res.title ? `<div class="c-cw-title">${esc(res.title)}</div>` : ""}
            ${Array.isArray(res.bullet_points) && res.bullet_points.length ? `
              <ol class="c-cw-bullets">${res.bullet_points.slice(0, 8).map(bp => `<li>${esc(bp)}</li>`).join("")}</ol>
            ` : ""}
            ${res.description ? `<div class="c-cw-desc is-full">${esc(res.description)}</div>` : ""}
            ${Array.isArray(res.keywords) && res.keywords.length ? `
              <div class="c-cw-kws">${res.keywords.slice(0, 12).map(k => `<span>${esc(k)}</span>`).join("")}</div>
            ` : ""}
            ${attrs.length ? `
              <div class="c-cw-attrs">${attrs.slice(0, 8).map(a => `<span><b>${esc(a.name)}</b>：${esc(a.value)}</span>`).join(" · ")}</div>
            ` : ""}
            ${!res.title && !res.description && !(res.bullet_points?.length) ? '<div class="c-ref-empty">暂无文案内容</div>' : ""}
          </div>
          <div class="c-text-foot">
            <button class="c-cw-apply-btn" data-cw-apply="${esc(n.id)}" type="button">写入产品配置</button>
            <button class="fc-mini-btn" data-cw-copy="${esc(n.id)}" type="button">复制</button>
          </div>
        </div>
      `;
    }

    if (n.type === "prompt") {
      const upImgs = getUpstreamImgs(g, n.id);
      const alwaysPlan = store.rates.canvas_plan_always !== false;
      const variants = Math.max(1, Math.min(10, Number(n.variants || 1)));
      const whiteBg = Boolean(n.whiteBg);
      const oneToOne = Boolean(n.oneToOne);
      const willPlan = alwaysPlan || (variants > 1 && !oneToOne);
      const costText = alwaysPlan ? `${planCost}+${imgCost}/张` : `${(willPlan ? planCost : 0) + variants * imgCost}分`;
      const cleanStage = String(n.progress?.stageLabel || "生成中").replace(/\s*\(\d+\/\d+\)/, "").trim();
      const showAdminDebug = store.profile?.user?.role === "admin" && Boolean(n.planDebug || (n.run_id && willPlan));
      return `
        <div class="c-node type-card type-prompt ${sel ? "selected" : ""} ${n.running ? "is-running" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
          <span class="port in" data-port-in="${esc(n.id)}" title="连入参考图"></span>
          <span class="port out is-passive"></span>
          <div class="c-card-top" data-drag-node="${esc(n.id)}">
            ${upImgs.length ? renderUpstreamChips(upImgs, n.id, "") : '<div class="c-ref-empty-box" title="连入参考图">!</div>'}
            ${showAdminDebug ? `<button class="c-admin-debug-chip" data-plan-debug="${esc(n.id)}" type="button" title="管理员查看：本次推理过程与规划 JSON">{} 推理JSON</button>` : ""}
            <div class="c-card-actions">
              <button class="c-card-icon-btn" data-node-dup="${esc(n.id)}" type="button" title="复制">${COPY_SVG}</button>
              <button class="c-card-icon-btn danger" data-node-del="${esc(n.id)}" type="button" title="删除">${CLOSE_SVG}</button>
            </div>
          </div>
          <textarea class="c-prompt-area" data-node-prompt="${esc(n.id)}" rows="3" ${n.running ? "readonly" : ""} placeholder="描述想要的画面与张数（Ctrl+Enter 生成）…">${esc(n.prompt || "")}</textarea>
          ${n.progress && !n.running && n.progress.isFailed ? `
            <div class="c-node-err">
              <span class="c-node-err-msg" title="${esc(n.progress.error)}">${esc(n.progress.error)}${n.progress.refunded ? " · 已退分" : ""}</span>
              <button class="fc-mini-btn accent" data-node-run="${esc(n.id)}" type="button">重试</button>
              <button class="c-card-icon-btn" data-dismiss-err="${esc(n.id)}" type="button">${CLOSE_SVG}</button>
            </div>
          ` : ""}
          <div class="c-prompt-bar">
            <div class="c-bar-left">
              <select class="c-select" data-node-field="ratio" data-nid="${esc(n.id)}" ${n.running ? "disabled" : ""}>
                ${["1:1", "3:4", "4:3", "9:16", "16:9"].map(r => `<option value="${r}" ${r === (n.ratio || "1:1") ? "selected" : ""}>${r}</option>`).join("")}
              </select>
              ${alwaysPlan ? "" : `
                <div class="c-stepper" title="张数">
                  <button data-var-step="-1" data-nid="${esc(n.id)}" type="button" ${n.running || variants <= 1 ? "disabled" : ""}>−</button>
                  <span>${variants}</span>
                  <button data-var-step="1" data-nid="${esc(n.id)}" type="button" ${n.running || variants >= 10 ? "disabled" : ""}>+</button>
                </div>
              `}
              <button class="c-chip-toggle ${whiteBg ? "active" : ""}" data-toggle-white="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>白底</button>
              ${alwaysPlan ? "" : `<button class="c-chip-toggle ${oneToOne ? "active" : ""}" data-toggle-1to1="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>1对1</button>`}
            </div>
            <button class="c-send-btn" data-node-run="${esc(n.id)}" type="button" ${n.running || !upImgs.length ? "disabled" : ""}>
              ${n.running
                ? `<span class="fc-spinner"></span><span>${esc(cleanStage)} ${Math.round(Number(n.progress?.percent || 0))}%</span>`
                : `<span>${costText}</span><span>↑</span>`}
            </button>
          </div>
        </div>
      `;
    }

    if (n.type === "mask") {
      const upImgs = getUpstreamImgs(g, n.id);
      const useWhite = Boolean(n.whiteBg) || n.maskSubMode === "white_bg";
      const hasMask = Boolean(n.maskAssetUrl || n.maskPins?.length);
      const canRun = !n.running && upImgs.length === 1 && (useWhite || Boolean(String(n.prompt || "").trim()) || Boolean(n.maskAssetUrl) || (n.maskSubMode === "resize" && Boolean(n.ratio)));
      return `
        <div class="c-node type-card type-mask ${sel ? "selected" : ""} ${n.running ? "is-running" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
          <span class="port in" data-port-in="${esc(n.id)}" title="连入 1 张图片"></span>
          <span class="port out is-passive"></span>
          <div class="c-card-top" data-drag-node="${esc(n.id)}">
            <span class="c-card-kind">精修</span>
            ${renderUpstreamChips(upImgs, n.id, "连入 1 张图")}
            ${n.maskAssetUrl ? `<span class="c-mask-badge"><img src="${safeUrl(n.maskAssetUrl)}" alt="">已标<button data-clear-mask="${esc(n.id)}" type="button">${CLOSE_SVG}</button></span>` : ""}
            <div class="c-card-actions">
              <button class="c-card-icon-btn" data-node-dup="${esc(n.id)}" type="button" title="复制">${COPY_SVG}</button>
              <button class="c-card-icon-btn danger" data-node-del="${esc(n.id)}" type="button" title="删除">${CLOSE_SVG}</button>
            </div>
          </div>
          <textarea class="c-prompt-area" data-node-prompt="${esc(n.id)}" rows="3" ${n.running ? "readonly" : ""} placeholder="描述修改内容，或点「画板」局部涂抹…">${esc(n.prompt || "")}</textarea>
          ${n.progress && !n.running && n.progress.isFailed ? `
            <div class="c-node-err">
              <span class="c-node-err-msg" title="${esc(n.progress.error)}">${esc(n.progress.error)}${n.progress.refunded ? " · 已退分" : ""}</span>
              <button class="fc-mini-btn accent" data-node-run="${esc(n.id)}" type="button">重试</button>
              <button class="c-card-icon-btn" data-dismiss-err="${esc(n.id)}" type="button">${CLOSE_SVG}</button>
            </div>
          ` : ""}
          <div class="c-prompt-bar">
            <div class="c-bar-left">
              <select class="c-select" data-mask-ratio="${esc(n.id)}" ${n.running ? "disabled" : ""}>
                <option value="" ${!n.ratio ? "selected" : ""}>原比例</option>
                ${["1:1", "3:4", "4:3", "9:16", "16:9"].map(r => `<option value="${r}" ${r === n.ratio ? "selected" : ""}>${r}</option>`).join("")}
              </select>
              <button class="c-chip-toggle ${useWhite ? "active" : ""}" data-mask-white="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>白底</button>
              <button class="c-chip-toggle ${hasMask ? "annotated" : ""}" data-open-mask="${esc(n.id)}" type="button" ${n.running || upImgs.length !== 1 ? "disabled" : ""}>画板</button>
            </div>
            <button class="c-send-btn" data-node-run="${esc(n.id)}" type="button" ${canRun ? "" : "disabled"}>
              ${n.running
                ? `<span class="fc-spinner"></span><span>${esc(String(n.progress?.stageLabel || "精修中").replace(/\s*\(\d+\/\d+\)/, "").trim())} ${Math.round(Number(n.progress?.percent || 0))}%</span>`
                : `<span>${imgCost}分</span><span>↑</span>`}
            </button>
          </div>
        </div>
      `;
    }

    // Template Node: Main Cover | SKU | Storyboard
    const upImgs = getUpstreamImgs(g, n.id);
    const kind = n.templateKind === "sku" || findCoverTemplateById(n.templateId)?.kind === "sku" ? "sku" : "cover";
    if (n.templateKind !== kind) n.templateKind = kind;

    const segHtml = `
      <div class="c-tpl-seg">
        <button class="c-tpl-seg-btn ${kind === "cover" ? "active" : ""}" data-tpl-kind="cover" data-nid="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>主图</button>
        <button class="c-tpl-seg-btn ${kind === "sku" ? "active" : ""}" data-tpl-kind="sku" data-nid="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""}>SKU</button>
      </div>
    `;

    let matched = findCoverTemplateById(n.templateId);
    if (!matched || matched.kind !== kind) {
      matched = (n.coverShop && n.coverMaterial && matchCoverTemplate(kind, n.coverShop, n.coverMaterial)) || defaultCoverTemplate(kind);
      if (matched) {
        n.templateId = matched.id;
        n.coverShop = matched.shop;
        n.coverMaterial = matched.material;
        n.title = matched.name;
      }
    }
    const shops = coverShopsFor(kind);
    const curShop = n.coverShop || matched?.shop || shops[0] || "";
    const mats = coverMaterialsFor(kind, curShop);
    const curMat = n.coverMaterial || matched?.material || mats[0] || "";
    const skuLayout = kind === "sku" && matched?.skuLayout ? getSkuLayout(matched.skuLayout) : null;
    const curSize = n.coverSize || "1440×1440";
    const curFit = n.coverFit || matched?.photoLayout?.fit || "cover";
    const useAi = kind === "cover" && Boolean(n.coverUseAi);
    const previewImg = matched?.example || matched?.blank || "";
    const countTxt = upImgs.length > 1 ? ` ×${upImgs.length}` : "";
    const runLabel = kind === "sku"
      ? `生成 SKU 套版${countTxt} · 0分`
      : (useAi ? `AI 融合套版${countTxt} · ${Math.max(1, upImgs.length) * imgCost}分` : `生成主图套版${countTxt} · 0分`);

    return `
      <div class="c-node type-card type-template ${sel ? "selected" : ""} ${n.running ? "is-running" : ""}" data-nid="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px;">
        <span class="port in" data-port-in="${esc(n.id)}" title="连入商品图"></span>
        <span class="port out is-passive"></span>
        <div class="c-card-top" data-drag-node="${esc(n.id)}">
          <span class="c-card-kind">套版</span>
          ${renderUpstreamChips(upImgs, n.id, "连入商品图")}
          <div class="c-card-actions">
            <button class="c-card-icon-btn" data-node-dup="${esc(n.id)}" type="button" title="复制">${COPY_SVG}</button>
            <button class="c-card-icon-btn danger" data-node-del="${esc(n.id)}" type="button" title="删除">${CLOSE_SVG}</button>
          </div>
        </div>
        ${segHtml}
        <div class="c-cover-body">
          <div class="c-cover-top-grid">
            <button class="c-cover-thumb" data-open-tpl-for="${esc(n.id)}" type="button" title="预览并选择套版">
              ${previewImg ? `<img src="${safeUrl(previewImg)}" referrerpolicy="no-referrer" alt="">` : `<span>选版</span>`}
            </button>
            <div class="c-cover-selectors">
              <div class="c-cover-sel-row">
                <select class="c-select" data-cv-node-shop="${esc(n.id)}" ${n.running ? "disabled" : ""} title="店铺">
                  ${shops.map(s => `<option value="${esc(s)}" ${s === curShop ? "selected" : ""}>${esc(s)}</option>`).join("")}
                </select>
                <button class="fc-mini-btn" data-open-tpl-for="${esc(n.id)}" type="button">预览</button>
              </div>
              <select class="c-select" data-cv-node-mat="${esc(n.id)}" ${n.running ? "disabled" : ""} title="材质">
                ${mats.length
                  ? mats.map(m => `<option value="${esc(m)}" ${m === curMat ? "selected" : ""}>${esc(m)}</option>`).join("")
                  : `<option value="">未配置模板</option>`}
              </select>
            </div>
          </div>

          ${kind === "sku" ? `
            <div class="c-cover-sku-inputs">
              <label class="c-sku-field"><span>货号</span><input data-sku-input="skuStyle" data-nid="${esc(n.id)}" value="${esc(n.skuStyle ?? matched?.skuExample?.style ?? "")}" placeholder="T001002"></label>
              <label class="c-sku-field"><span>颜色</span><input data-sku-input="skuColor" data-nid="${esc(n.id)}" value="${esc(n.skuColor ?? matched?.skuExample?.color ?? "")}" placeholder="代白金"></label>
              <label class="c-sku-field"><span>${esc(skuLayout?.measurement?.label || "尺寸")}</span><input data-sku-input="skuSize" data-nid="${esc(n.id)}" value="${esc(n.skuSize ?? matched?.skuExample?.size ?? "")}" placeholder="9*12.4"></label>
              ${skuLayout?.hasCharmSize
                ? `<label class="c-sku-field"><span>吊坠</span><input data-sku-input="skuCharmSize" data-nid="${esc(n.id)}" value="${esc(n.skuCharmSize ?? matched?.skuExample?.charmSize ?? "")}" placeholder="7.6*7.6"></label>`
                : ""}
            </div>
          ` : ""}

          <div class="c-cover-opts">
            <select class="c-select" data-cv-node-size="${esc(n.id)}" ${n.running ? "disabled" : ""} title="尺寸">
              ${["1440×1440", "1200×1200", "800×800", "1600×1600"].map(sz => `<option value="${sz}" ${sz === curSize ? "selected" : ""}>${sz}</option>`).join("")}
            </select>
            <select class="c-select" data-cv-node-fit="${esc(n.id)}" ${n.running ? "disabled" : ""} title="铺满方式">
              <option value="cover" ${curFit === "cover" ? "selected" : ""}>铺满</option>
              <option value="contain" ${curFit === "contain" ? "selected" : ""}>留白</option>
            </select>
            ${kind === "cover" ? `
              <button class="c-chip-toggle ${useAi ? "active" : ""}" data-cv-toggle-ai="${esc(n.id)}" type="button" ${n.running ? "disabled" : ""} title="开启后先由 AI 融合背景留白再套版">
                ${useAi ? "AI 融合" : "直出"}
              </button>
            ` : ""}
          </div>
        </div>
        ${n.progress && !n.running && n.progress.isFailed ? `
          <div class="c-node-err">
            <span class="c-node-err-msg" title="${esc(n.progress.error)}">${esc(n.progress.error)}${n.progress.refunded ? " · 已退分" : ""}</span>
            <button class="fc-mini-btn accent" data-node-run="${esc(n.id)}" type="button">重试</button>
            <button class="c-card-icon-btn" data-dismiss-err="${esc(n.id)}" type="button">${CLOSE_SVG}</button>
          </div>
        ` : ""}
        <button class="c-tpl-run-btn" data-node-run="${esc(n.id)}" type="button" ${n.running || !upImgs.length || !matched?.blank ? "disabled" : ""}>
          ${n.running
            ? `<span class="fc-spinner"></span><span>${esc(String(n.progress?.stageLabel || "生图中").replace(/\s*\(\d+\/\d+\)/, "").trim())} ${Math.round(Number(n.progress?.percent || 0))}%</span>`
            : runLabel}
        </button>
      </div>
    `;
  }).join("");

  const pendingHtml = pendingNodes.map(vn => `
    <div class="c-node type-image-art type-output is-pending ${vn.failed ? "is-failed" : ""}" data-nid="${esc(vn.id)}" style="left:${vn.x}px;top:${vn.y}px;pointer-events:none;">
      <span class="port in is-virtual"></span>
      <div class="c-ext-label"><span class="c-ext-dot"></span><span class="c-ext-name">${esc(vn.title)}</span></div>
      <div class="c-pending-box ${vn.failed ? "is-failed" : "aurora"}">
        ${vn.failed ? '<span class="sc-err-ico">!</span>' : renderProgressRingSvg(vn.percent, 44)}
        <span class="c-pending-stage">${esc(vn.stageLabel)}</span>
        ${vn.subText ? `<span class="c-pending-sub">${esc(vn.subText)}</span>` : ""}
      </div>
    </div>
  `).join("");

  layer.innerHTML = realHtml + pendingHtml;
  restore();
  drawWires(null, pendingNodes, pendingEdges);
  renderMinimap(pendingNodes);
}

function portCoords(node, side) {
  const el = document.querySelector(`.c-node[data-nid="${CSS.escape(String(node.id))}"]`);
  const port = el?.querySelector(`.port.${side}`);
  const w = el ? el.offsetWidth : nodeW(node);
  const h = el ? el.offsetHeight : nodeH(node);
  const yOff = port && port.offsetTop > 0 ? port.offsetTop : Math.round(h / 2);
  return { x: side === "out" ? node.x + w : node.x, y: node.y + yOff };
}

function bezier(x1, y1, x2, y2) {
  const dx = Math.max(54, Math.abs(x2 - x1) * 0.48);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function drawWires(previewLine = null, pendingNodes = [], pendingEdges = []) {
  const g = activeGraph();
  const svg = document.getElementById("canvasWires");
  if (!g || !svg) return;
  const vMap = new Map(pendingNodes.map(n => [n.id, n]));
  const grads = [];

  const realSvg = (g.edges || []).map((e, idx) => {
    const a = g.nodes.find(n => n.id === e.from);
    const b = g.nodes.find(n => n.id === e.to);
    if (!a || !b) return "";
    const p1 = portCoords(a, "out");
    const p2 = portCoords(b, "in");
    const isRun = Boolean(a.running || b.running);
    const key = `${e.from}:${e.to}`;
    const isSel = g.selectedEdgeKey === key;
    const gid = `wg-${idx}`;
    const gx2 = p1.x === p2.x && p1.y === p2.y ? p2.x + 1 : p2.x;
    grads.push(`<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${p1.x}" y1="${p1.y}" x2="${gx2}" y2="${p2.y}"><stop offset="0%" stop-color="#635bff"/><stop offset="100%" stop-color="#e57947"/></linearGradient>`);
    const d = bezier(p1.x, p1.y, p2.x, p2.y);
    const mx = Math.round((p1.x + p2.x) / 2);
    const my = Math.round((p1.y + p2.y) / 2);
    return `
      <g class="wire-group ${isRun ? "running" : ""} ${isSel ? "selected" : ""}">
        <path class="wire-hit" d="${d}" data-edge-sel="${esc(key)}"/>
        <path class="wire-path ${isRun ? "running" : ""} ${isSel ? "selected" : ""}" style="stroke:url(#${gid});" d="${d}"/>
        <g class="wire-cut" transform="translate(${mx},${my})" data-cut-from="${esc(e.from)}" data-cut-to="${esc(e.to)}">
          <circle r="9"/><path d="M-3 -3 L3 3 M3 -3 L-3 3"/>
        </g>
      </g>
    `;
  }).join("");

  const pendSvg = pendingEdges.map((e, idx) => {
    const a = g.nodes.find(n => n.id === e.from);
    const b = vMap.get(e.to);
    if (!a || !b) return "";
    const p1 = portCoords(a, "out");
    const p2 = portCoords(b, "in");
    const gid = `wgp-${idx}`;
    grads.push(`<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${p1.x}" y1="${p1.y}" x2="${p2.x + 1}" y2="${p2.y}"><stop offset="0%" stop-color="#635bff"/><stop offset="100%" stop-color="#e57947"/></linearGradient>`);
    return `<path class="wire-path running" style="stroke:url(#${gid});" d="${bezier(p1.x, p1.y, p2.x, p2.y)}"/>`;
  }).join("");

  let prevSvg = "";
  if (previewLine) {
    grads.push(`<linearGradient id="wg-prev" gradientUnits="userSpaceOnUse" x1="${previewLine.x1}" y1="${previewLine.y1}" x2="${previewLine.x2 + 1}" y2="${previewLine.y2}"><stop offset="0%" stop-color="#e57947"/><stop offset="100%" stop-color="#635bff"/></linearGradient>`);
    prevSvg = `<path class="wire-path preview" style="stroke:url(#wg-prev);" d="${bezier(previewLine.x1, previewLine.y1, previewLine.x2, previewLine.y2)}"/>`;
  }
  svg.innerHTML = `<defs>${grads.join("")}</defs>${realSvg}${pendSvg}${prevSvg}`;
}

function renderMinimap(extraPending = []) {
  const mm = document.getElementById("canvasMinimap");
  const wrap = document.getElementById("canvasStageWrap");
  const g = activeGraph();
  if (!mm || !wrap || !g) return;
  const all = [...g.nodes, ...extraPending];
  if (all.length <= 2) { mm.classList.add("is-hidden"); return; }
  mm.classList.remove("is-hidden");
  const mmW = 136, mmH = 88;
  const minX = Math.min(...all.map(n => n.x)) - 120;
  const minY = Math.min(...all.map(n => n.y)) - 120;
  const maxX = Math.max(...all.map(n => n.x + nodeW(n))) + 120;
  const maxY = Math.max(...all.map(n => n.y + nodeH(n))) + 120;
  const spanX = Math.max(400, maxX - minX);
  const spanY = Math.max(300, maxY - minY);
  const s = Math.min(mmW / spanX, mmH / spanY);
  const ox = (mmW - spanX * s) / 2;
  const oy = (mmH - spanY * s) / 2;

  const rects = all.map(n => {
    const rx = ox + (n.x - minX) * s;
    const ry = oy + (n.y - minY) * s;
    const rw = Math.max(4, nodeW(n) * s);
    const rh = Math.max(3, nodeH(n) * s);
    const cls = n.type === "image" ? (n.generated ? "out" : "src") : (n.type === "template" ? "tpl" : (n.type === "copywriting" || n.type === "text") ? "cw" : "prm");
    return `<i class="mm-node ${cls}" style="left:${rx.toFixed(1)}px;top:${ry.toFixed(1)}px;width:${rw.toFixed(1)}px;height:${rh.toFixed(1)}px;"></i>`;
  }).join("");

  const viewW = wrap.clientWidth / Math.max(0.1, g.zoom);
  const viewH = wrap.clientHeight / Math.max(0.1, g.zoom);
  const vx = ox + (-g.panX / Math.max(0.1, g.zoom) - minX) * s;
  const vy = oy + (-g.panY / Math.max(0.1, g.zoom) - minY) * s;
  mm.innerHTML = `${rects}<div class="mm-view" style="left:${vx.toFixed(1)}px;top:${vy.toFixed(1)}px;width:${Math.max(10, viewW * s).toFixed(1)}px;height:${Math.max(8, viewH * s).toFixed(1)}px;"></div>`;

  mm.onmousedown = e => {
    e.stopPropagation();
    const rect = mm.getBoundingClientRect();
    const moveTo = (cx, cy) => {
      const wx = minX + (cx - rect.left - ox) / s;
      const wy = minY + (cy - rect.top - oy) / s;
      g.panX = Math.round(wrap.clientWidth / 2 - wx * g.zoom);
      g.panY = Math.round(wrap.clientHeight / 2 - wy * g.zoom);
      syncWorldTransform(g);
    };
    moveTo(e.clientX, e.clientY);
    const onMove = ev => moveTo(ev.clientX, ev.clientY);
    const onUp = () => { activeCleanups.delete(onUp); window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
    activeCleanups.add(onUp);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
}

function connectImgsToTarget(g, imgNodes, target) {
  if (!g || !isAction(target)) return 0;
  if (target.type === "mask") {
    const picked = imgNodes[0];
    if (!picked) return 0;
    const prev = g.edges.find(e => e.to === target.id);
    if (prev?.from === picked.id) return 0;
    recordHistory();
    g.edges = g.edges.filter(e => e.to !== target.id);
    g.edges.push({ from: picked.id, to: target.id });
    if (prev && prev.from !== picked.id) {
      delete target.maskAssetUrl;
      delete target.maskPins;
    }
    notifyMutated();
    toast(prev ? "已更换精修原图" : "已连入精修原图");
    return 1;
  }
  const existing = g.edges.filter(e => e.to === target.id).length;
  let slots = Math.max(0, 6 - existing);
  if (!slots) { toast("单个节点最多连接 6 张参考图", "warn"); return 0; }
  const toAdd = [];
  for (const img of imgNodes) {
    if (slots <= 0) break;
    if (!g.edges.some(e => e.from === img.id && e.to === target.id)) {
      toAdd.push(img);
      slots--;
    }
  }
  if (!toAdd.length) return 0;
  recordHistory();
  for (const img of toAdd) g.edges.push({ from: img.id, to: target.id });
  notifyMutated();
  toast(`已连入 ${toAdd.length} 张参考图`);
  return toAdd.length;
}

export function addNode(type, worldPt = null, extra = {}) {
  const g = activeGraph();
  const wrap = document.getElementById("canvasStageWrap");
  if (!g) return null;
  const center = worldPt && Number.isFinite(worldPt.x)
    ? worldPt
    : (wrap ? toWorld(wrap.getBoundingClientRect().left + wrap.clientWidth * 0.5, wrap.getBoundingClientRect().top + wrap.clientHeight * 0.45, g) : { x: 420, y: 200 });
  recordHistory();
  const id = nextId("n-" + type);
  let node;
  if (type === "prompt") {
    node = {
      id, type: "prompt", title: "衍生生图",
      x: Math.round(center.x - 190), y: Math.round(center.y - 90),
      prompt: "", planMode: store.rates.canvas_plan_always ? "auto" : "direct",
      ratio: "1:1", variants: 1, whiteBg: false, ...extra
    };
  } else if (type === "mask") {
    node = {
      id, type: "mask", title: "局部精修",
      x: Math.round(center.x - 190), y: Math.round(center.y - 95),
      prompt: "", whiteBg: false, maskSubMode: "auto", ...extra
    };
  } else if (type === "copywriting") {
    node = {
      id, type: "copywriting", title: "AI 文案生成",
      x: Math.round(center.x - 202), y: Math.round(center.y - 108),
      prompt: "", copyMode: "listing", copyLanguage: "中文", copyResult: null, ...extra
    };
  } else {
    const kind = extra.templateKind === "sku" ? "sku" : "cover";
    const cv = (extra.templateId && findCoverTemplateById(extra.templateId)) || defaultCoverTemplate(kind);
    node = {
      id, type: "template", title: cv?.name || (kind === "sku" ? "SKU 套版" : "主图套版"),
      x: Math.round(center.x - 208), y: Math.round(center.y - 150),
      templateKind: kind,
      templateId: cv?.id || "",
      coverPlatform: cv?.platform || "1688",
      coverShop: cv?.shop || "芙宁娜1",
      coverMaterial: cv?.material || "",
      coverSize: "1440×1440",
      coverFit: cv?.photoLayout?.fit || "cover",
      coverUseAi: false,
      ...(kind === "sku" && cv?.skuExample ? {
        skuStyle: cv.skuExample.style || "",
        skuColor: cv.skuExample.color || "",
        skuSize: cv.skuExample.size || "",
        skuCharmSize: cv.skuExample.charmSize || ""
      } : {}),
      ratio: "1:1",
      ...extra
    };
  }
  g.nodes.push(node);
  setSelection(g, [id]);
  renderCanvas();
  notifyMutated();
  if (type === "prompt" || type === "mask" || type === "copywriting") {
    queueMicrotask(() => document.querySelector(`.c-node[data-nid="${CSS.escape(id)}"] .c-prompt-area`)?.focus());
  }
  return node;
}

function buildImageCanvasNode(imgUrl, title = "商品图", tag = "商品原图", pt = { x: 110, y: 110 }) {
  const clean = safeUrl(imgUrl);
  if (!clean) return null;
  return {
    id: nextId("n-img"),
    type: "image",
    title: String(title || "商品图").slice(0, 36),
    tag: String(tag || "商品原图"),
    generated: false,
    x: Math.round(pt.x),
    y: Math.round(pt.y),
    img: clean,
  };
}

export function spawnImageUrlToCanvas(imgUrl, title = "商品图", tag = "商品原图", worldPt = null) {
  const g = activeGraph();
  const pt = worldPt || (g ? { x: 110 + (g.nodes.length % 5) * 34, y: 110 + (g.nodes.length % 5) * 42 } : { x: 110, y: 110 });
  const node = buildImageCanvasNode(imgUrl, title, tag, pt);
  if (!g || !node) { toast("无效的图片地址。", "warn"); return null; }
  recordHistory();
  g.nodes.push(node);
  setSelection(g, [node.id]);
  renderCanvas();
  notifyMutated();
  toast(`已将「${node.title}」发送到画布`);
  return node;
}

/**
 * Batch-spawn multiple image URLs onto the active canvas as a single undo step.
 */
export function spawnBatchImageUrlsToCanvas(items = [], options = {}) {
  const g = activeGraph();
  if (!g || !Array.isArray(items) || !items.length) return [];
  const cols = Math.max(1, Number(options.columns) || 3);
  const gapX = Number(options.gapX) || 260;
  const gapY = Number(options.gapY) || 290;
  const baseIdx = g.nodes.length % 4;
  const origin = options.startPt || options.worldPt || { x: 110 + baseIdx * 40, y: 110 + baseIdx * 36 };
  const built = [];
  items.forEach((entry, idx) => {
    const raw = typeof entry === "string"
      ? { url: entry, title: `3D 视图 ${idx + 1}`, tag: options.tag || "3D 渲染" }
      : (entry || {});
    const pt = {
      x: origin.x + (idx % cols) * gapX,
      y: origin.y + Math.floor(idx / cols) * gapY,
    };
    const node = buildImageCanvasNode(raw.url || raw.img, raw.title || `3D 视图 ${idx + 1}`, raw.tag || options.tag || "3D 渲染", pt);
    if (node) built.push(node);
  });
  if (!built.length) {
    toast("没有可发送的有效图片。", "warn");
    return [];
  }
  recordHistory();
  g.nodes.push(...built);
  setSelection(g, built.map((n) => n.id));
  renderCanvas();
  notifyMutated();
  toast(options.toastText || `已将 ${built.length} 张图片发送到创作画布`);
  return built;
}

export function applyTemplateToCanvas(payload, targetNodeId = "") {
  const g = activeGraph();
  if (!g) return;
  const spec = typeof payload === "string"
    ? { kind: findCoverTemplateById(payload)?.kind || "cover", templateId: payload }
    : (payload || {});
  const tplId = spec.templateId || spec.template?.id || "";
  const cv = findCoverTemplateById(tplId) || (spec.template?.blank ? spec.template : null);
  if (!cv) return;
  const kind = (spec.kind === "sku" || cv.kind === "sku") ? "sku" : "cover";

  const patch = {
    templateKind: kind,
    templateId: cv.id,
    title: cv.name,
    coverPlatform: cv.platform || "1688",
    coverShop: cv.shop,
    coverMaterial: cv.material,
    coverFit: cv.photoLayout?.fit || "cover",
    ...(kind === "sku" && cv.skuExample ? {
      skuStyle: cv.skuExample.style || "",
      skuColor: cv.skuExample.color || "",
      skuSize: cv.skuExample.size || "",
      skuCharmSize: cv.skuExample.charmSize || ""
    } : {})
  };

  const dropPos = spec.position && Number.isFinite(spec.position.x) && Number.isFinite(spec.position.y)
    ? spec.position
    : null;
  const target = !dropPos
    ? (targetNodeId
        ? g.nodes.find(n => n.id === targetNodeId && n.type === "template")
        : g.nodes.find(n => n.id === g.selectedNodeId && n.type === "template"))
    : null;
  if (target && !target.running) {
    recordHistory();
    Object.assign(target, patch);
    delete target.selectedPages;
    renderCanvas();
    notifyMutated();
    toast(`已切换为「${cv.name}」`);
    return;
  }
  const selectedImgs = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image").slice(0, 6);
  const pos = dropPos || (selectedImgs.length
    ? { x: Math.max(...selectedImgs.map(n => n.x + nodeW(n))) + 270, y: selectedImgs[0].y + 120 }
    : null);
  const created = addNode("template", pos, patch);
  if (created && selectedImgs.length) {
    for (const img of selectedImgs) g.edges.push({ from: img.id, to: created.id });
    renderCanvas();
    notifyMutated();
  }
  toast(`已添加套版节点「${cv.name}」`);
}

export function spawnProductWithShopTemplate(imgUrl, title = "商品图", tag = "流量优化", templateShop = "") {
  const g = activeGraph();
  if (!g) return null;
  const imgNode = spawnImageUrlToCanvas(imgUrl, title, tag);
  if (!imgNode) return null;
  const pool = store.coverCatalog?.main_templates || [];
  const matched = templateShop
    ? (pool.find(t => t.shop === templateShop) || null)
    : null;
  if (matched) {
    const tplNode = addNode("template", { x: imgNode.x + 280, y: imgNode.y }, {
      templateKind: "cover",
      templateId: matched.id,
      title: matched.name,
      coverPlatform: matched.platform || "1688",
      coverShop: matched.shop,
      coverMaterial: matched.material,
      coverFit: matched.photoLayout?.fit || "cover"
    });
    if (tplNode) {
      g.edges.push({ from: imgNode.id, to: tplNode.id });
      renderCanvas();
      notifyMutated();
      toast(`已入画并挂载「${matched.shop}」主图套版`, "ok");
    }
  }
  return imgNode;
}

export function spawnSceneImageNode(scene, worldPt = null) {
  const g = activeGraph();
  if (!g || !scene?.reference_image) return;
  recordHistory();
  const pt = worldPt || { x: 110 + (g.nodes.length % 4) * 32, y: 120 + (g.nodes.length % 4) * 44 };
  const id = nextId("n-img");
  g.nodes.push({
    id, type: "image", title: scene.name || "场景参考图", tag: "场景参考", generated: false,
    x: Math.round(pt.x), y: Math.round(pt.y), img: safeUrl(scene.reference_image)
  });
  setSelection(g, [id]);
  renderCanvas();
  notifyMutated();
  toast(`已将「${scene.name}」作为参考图放入画布`);
}

export async function ingestFiles(files, clientX = null, clientY = null) {
  const g = activeGraph();
  if (!g) return;
  const imgs = [...(files || [])].filter(f => f && /^image\//.test(f.type));
  if (!imgs.length) return;
  recordHistory();
  const pt = (clientX != null && clientY != null) ? toWorld(clientX, clientY, g) : { x: 120, y: 130 };
  let added = 0;
  for (let i = 0; i < imgs.length; i++) {
    try {
      const ref = await saveBlob(imgs[i]);
      const id = nextId("n-img");
      const rawName = (imgs[i].name || "").replace(/\.[^.]+$/, "").trim();
      const title = rawName && rawName.length <= 28 ? rawName : `本地图片 #${i + 1}`;
      g.nodes.push({
        id, type: "image", title, tag: "本地上传", generated: false,
        x: pt.x + (i % 3) * 246, y: pt.y + Math.floor(i / 3) * 256, img: safeUrl(ref)
      });
      setSelection(g, [id]);
      added++;
    } catch (err) {
      toast(err.message || "图片导入失败", "err");
    }
  }
  if (added) {
    renderCanvas();
    notifyMutated();
    toast(`已导入 ${added} 张图片`);
  }
}

function spawnFromImage(imgId, type) {
  const g = activeGraph();
  const src = g?.nodes?.find(n => n.id === imgId);
  if (!g || !src) return;
  const siblings = g.edges.filter(e => e.from === imgId).length;
  const created = addNode(type, { x: src.x + 480, y: src.y + siblings * 230 + 90 });
  if (created) {
    g.edges.push({ from: imgId, to: created.id });
    renderCanvas();
    notifyMutated();
  }
}

function openNodeLightbox(nodeId) {
  const g = activeGraph();
  const target = g?.nodes?.find(n => n.id === nodeId && n.type === "image");
  if (!target?.img) return;
  const parentEdge = g.edges.find(e => e.to === target.id);
  const siblings = parentEdge
    ? g.edges.filter(e => e.from === parentEdge.from).map(e => g.nodes.find(n => n.id === e.to)).filter(n => n?.type === "image" && n.img)
    : [target];
  const list = siblings.length > 1 ? siblings : [target];
  const items = list.map(n => {
    let compareUrl = n.sourceImg || "";
    if (!compareUrl && parentEdge) {
      const parentNode = g.nodes.find(x => x.id === parentEdge.from);
      if (parentNode) compareUrl = getUpstreamImgs(g, parentNode.id)[0]?.img || "";
    }
    return { url: n.img, title: n.title || "画布图片", compareUrl };
  });
  const idx = Math.max(0, list.findIndex(n => n.id === target.id));
  openLightbox(items, idx);
}

function cloneNodes(g, sources, posResolver, skipHistory = false) {
  if (!sources.length) return [];
  if (!skipHistory) recordHistory();
  const oldToNew = new Map();
  const created = [];
  sources.forEach((src, idx) => {
    const copyId = nextId("n-dup");
    const cloned = JSON.parse(JSON.stringify(src));
    const pos = posResolver(src, idx);
    cloned.id = copyId;
    cloned.x = Math.round(pos.x);
    cloned.y = Math.round(pos.y);
    delete cloned.run_id;
    delete cloned.settled_run_id;
    delete cloned.running;
    delete cloned.progress;
    delete cloned.pendingPages;
    delete cloned.planDebug;
    delete cloned.replySummary;
    g.nodes.push(cloned);
    oldToNew.set(src.id, copyId);
    created.push(cloned);
  });
  const existing = new Set(g.nodes.map(n => n.id));
  for (const edge of [...g.edges]) {
    const toNew = oldToNew.get(edge.to);
    if (!toNew) continue;
    const fromNew = oldToNew.get(edge.from);
    if (fromNew) g.edges.push({ from: fromNew, to: toNew });
    else if (isAction(created.find(n => n.id === toNew)) && existing.has(edge.from)) {
      g.edges.push({ from: edge.from, to: toNew });
    }
  }
  setSelection(g, created.map(n => n.id));
  return created;
}

export function duplicateSelection() {
  const g = activeGraph();
  if (!g) return;
  const sources = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  if (!sources.length) return;
  cloneNodes(g, sources, s => ({ x: s.x + 42, y: s.y + 42 }));
  renderCanvas();
  notifyMutated();
  toast(`已复制 ${sources.length} 个节点`);
}

export function copySelection() {
  const g = activeGraph();
  if (!g) return false;
  const ids = getSelectedIds(g);
  const sources = ids.map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  if (!sources.length) return false;
  const idSet = new Set(ids);
  clipboard = {
    nodes: sources.map(s => JSON.parse(JSON.stringify(s))),
    edges: g.edges.filter(e => idSet.has(e.from) && idSet.has(e.to)).map(e => ({ ...e })),
    inbound: g.edges.filter(e => idSet.has(e.to) && !idSet.has(e.from)).map(e => ({ ...e }))
  };
  pasteCascade = 0;
  toast(`已复制 ${sources.length} 个节点`);
  return true;
}

export function pasteCopiedNodes(explicitPt = null) {
  const g = activeGraph();
  if (!g || !clipboard?.nodes?.length) return false;
  pasteCascade++;
  recordHistory();
  const minX = Math.min(...clipboard.nodes.map(n => n.x));
  const minY = Math.min(...clipboard.nodes.map(n => n.y));
  const anchor = explicitPt || lastWorldPt;
  const oldToNew = new Map();
  const created = [];
  for (const src of clipboard.nodes) {
    const id = nextId("n-dup");
    const cloned = JSON.parse(JSON.stringify(src));
    cloned.id = id;
    cloned.x = Math.round(anchor ? (anchor.x + (src.x - minX) + (pasteCascade - 1) * 22) : (src.x + 42 * pasteCascade));
    cloned.y = Math.round(anchor ? (anchor.y + (src.y - minY) + (pasteCascade - 1) * 22) : (src.y + 42 * pasteCascade));
    delete cloned.run_id; delete cloned.settled_run_id; delete cloned.running; delete cloned.progress; delete cloned.pendingPages;
    g.nodes.push(cloned);
    oldToNew.set(src.id, id);
    created.push(cloned);
  }
  const existing = new Set(g.nodes.map(n => n.id));
  for (const e of clipboard.edges || []) {
    const f = oldToNew.get(e.from), t = oldToNew.get(e.to);
    if (f && t) g.edges.push({ from: f, to: t });
  }
  for (const e of clipboard.inbound || []) {
    const t = oldToNew.get(e.to);
    if (t && isAction(created.find(n => n.id === t)) && existing.has(e.from)) g.edges.push({ from: e.from, to: t });
  }
  setSelection(g, created.map(n => n.id));
  renderCanvas();
  notifyMutated();
  toast(`已粘贴 ${created.length} 个节点`);
  return true;
}

export function deleteSelection() {
  const g = activeGraph();
  if (!g) return false;
  const ids = getSelectedIds(g);
  if (ids.length) {
    recordHistory();
    g.nodes = g.nodes.filter(n => !ids.includes(n.id));
    g.edges = g.edges.filter(e => !ids.includes(e.from) && !ids.includes(e.to));
    setSelection(g, []);
    renderCanvas();
    notifyMutated();
    return true;
  }
  if (g.selectedEdgeKey) {
    const [from, to] = g.selectedEdgeKey.split(":");
    recordHistory();
    g.edges = g.edges.filter(e => !(e.from === from && e.to === to));
    g.selectedEdgeKey = "";
    renderCanvas();
    notifyMutated();
    return true;
  }
  return false;
}

export function selectAllNodes() {
  const g = activeGraph();
  if (!g?.nodes?.length) return;
  setSelection(g, g.nodes.map(n => n.id));
  renderCanvas();
}

export function groupSelection() {
  const g = activeGraph();
  if (!g) return;
  const targets = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  if (!targets.length) { toast("请先选中需要成组的节点", "warn"); return; }
  recordHistory();
  g.groups ||= [];
  const minX = Math.min(...targets.map(n => n.x));
  const minY = Math.min(...targets.map(n => n.y));
  const maxX = Math.max(...targets.map(n => n.x + nodeW(n)));
  const maxY = Math.max(...targets.map(n => n.y + nodeH(n)));
  g.groups.push({
    id: nextId("grp"),
    title: `思路分组 ${g.groups.length + 1}`,
    x: minX - 28, y: minY - 46,
    w: Math.max(200, maxX - minX + 56),
    h: Math.max(150, maxY - minY + 72),
    color: GROUP_COLORS[g.groups.length % GROUP_COLORS.length]
  });
  renderCanvas();
  notifyMutated();
}

export function alignSelection() {
  const g = activeGraph();
  if (!g) return;
  const nodes = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  if (nodes.length < 2) return;
  recordHistory();
  const spanX = Math.max(...nodes.map(n => n.x)) - Math.min(...nodes.map(n => n.x));
  const spanY = Math.max(...nodes.map(n => n.y)) - Math.min(...nodes.map(n => n.y));
  if (spanX > spanY) {
    const baseY = Math.min(...nodes.map(n => n.y));
    nodes.sort((a, b) => a.x - b.x);
    let curX = nodes[0].x;
    for (const n of nodes) { n.x = curX; n.y = baseY; curX += nodeW(n) + 28; }
  } else {
    const baseX = Math.min(...nodes.map(n => n.x));
    nodes.sort((a, b) => a.y - b.y);
    let curY = nodes[0].y;
    for (const n of nodes) { n.x = baseX; n.y = curY; curY += nodeH(n) + 28; }
  }
  renderCanvas();
  notifyMutated();
}

function mergeSelectionTo(type) {
  const g = activeGraph();
  if (!g) return;
  const imgs = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image").sort((a, b) => a.y - b.y).slice(0, 6);
  if (!imgs.length) return;
  const maxX = Math.max(...imgs.map(n => n.x + nodeW(n)));
  const avgY = imgs.reduce((s, n) => s + n.y, 0) / imgs.length;
  const created = addNode(type, { x: maxX + 260, y: avgY + 90 });
  if (created) {
    for (const img of imgs) g.edges.push({ from: img.id, to: created.id });
    renderCanvas();
    notifyMutated();
  }
}

export function autoLayout() {
  const g = activeGraph();
  if (!g?.nodes?.length) return;
  recordHistory();
  const START_X = 96, START_Y = 96, H_GAP = 112, V_GAP = 56;
  const nodeMap = new Map(g.nodes.map(n => [n.id, n]));
  const sizeMap = new Map(g.nodes.map(n => {
    const el = document.querySelector(`.c-node[data-nid="${CSS.escape(String(n.id))}"]`);
    return [n.id, { w: Math.max(nodeW(n), el?.offsetWidth || 0), h: Math.max(nodeH(n), el?.offsetHeight || 0) }];
  }));
  const groupMembers = (g.groups || []).map(gr => ({
    group: gr,
    memberIds: g.nodes.filter(n => {
      const sz = sizeMap.get(n.id);
      const cx = n.x + sz.w / 2, cy = n.y + sz.h / 2;
      return cx >= gr.x && cx <= gr.x + gr.w && cy >= gr.y && cy <= gr.y + gr.h;
    }).map(n => n.id)
  }));

  const parents = new Map(g.nodes.map(n => [n.id, []]));
  const children = new Map(g.nodes.map(n => [n.id, []]));
  for (const e of g.edges || []) {
    if (e.from !== e.to && nodeMap.has(e.from) && nodeMap.has(e.to)) {
      parents.get(e.to).push(e.from);
      children.get(e.from).push(e.to);
    }
  }
  const inDeg = new Map(g.nodes.map(n => [n.id, parents.get(n.id).length]));
  const rankMap = new Map(g.nodes.map(n => [n.id, 0]));
  const q = g.nodes.filter(n => inDeg.get(n.id) === 0).map(n => n.id);
  while (q.length) {
    const id = q.shift();
    const nextR = rankMap.get(id) + 1;
    for (const cid of children.get(id)) {
      if (nextR > rankMap.get(cid)) rankMap.set(cid, nextR);
      inDeg.set(cid, inDeg.get(cid) - 1);
      if (inDeg.get(cid) === 0) q.push(cid);
    }
  }
  const hasRootImg = g.nodes.some(n => n.type === "image" && rankMap.get(n.id) === 0);
  if (hasRootImg) {
    for (const n of g.nodes) {
      if (isAction(n) && parents.get(n.id).length === 0 && children.get(n.id).length === 0) rankMap.set(n.id, 1);
    }
  }
  const cols = new Map();
  let maxR = 0;
  for (const n of g.nodes) {
    const r = rankMap.get(n.id) || 0;
    if (r > maxR) maxR = r;
    if (!cols.has(r)) cols.set(r, []);
    cols.get(r).push(n);
  }
  let curX = START_X;
  for (let r = 0; r <= maxR; r++) {
    const col = cols.get(r) || [];
    if (!col.length) continue;
    col.sort((a, b) => a.y - b.y);
    let curY = START_Y;
    let maxW = 0;
    for (const n of col) {
      const sz = sizeMap.get(n.id);
      n.x = curX;
      n.y = curY;
      curY += sz.h + V_GAP;
      if (sz.w > maxW) maxW = sz.w;
    }
    curX += maxW + H_GAP;
  }
  for (const item of groupMembers) {
    const members = item.memberIds.map(id => nodeMap.get(id)).filter(Boolean);
    if (!members.length) continue;
    const minX = Math.min(...members.map(n => n.x));
    const minY = Math.min(...members.map(n => n.y));
    const maxX = Math.max(...members.map(n => n.x + sizeMap.get(n.id).w));
    const maxY = Math.max(...members.map(n => n.y + sizeMap.get(n.id).h));
    item.group.x = minX - 28; item.group.y = minY - 46;
    item.group.w = Math.max(200, maxX - minX + 56);
    item.group.h = Math.max(150, maxY - minY + 72);
  }
  fitCanvasView();
  renderCanvas();
  notifyMutated();
  toast("已自动整理布局");
}

export function clearCurrentCanvas(onResetChat) {
  const g = activeGraph();
  if (!g || (!g.nodes.length && !g.groups.length)) { toast("画布已是空的"); return; }
  if (!confirm("确认清空当前画布？（节点布局可按 Ctrl+Z 撤销）")) return;
  recordHistory();
  g.nodes = [];
  g.edges = [];
  g.groups = [];
  setSelection(g, []);
  onResetChat?.();
  renderCanvas();
  notifyMutated();
}

export function cancelLinkingOrSelection() {
  const g = activeGraph();
  if (!g) return;
  closeContextMenu();
  if (g.linkingFromId || g.selectedEdgeKey) {
    g.linkingFromId = null;
    g.selectedEdgeKey = "";
    renderCanvas();
    return;
  }
  if (getSelectedIds(g).length) {
    setSelection(g, []);
    renderCanvas();
  }
}

export function closeContextMenu() {
  const menu = document.getElementById("canvasContextMenu");
  if (menu) { menu.classList.remove("open"); menu.innerHTML = ""; }
  const skuPop = document.getElementById("canvasSkuPicker");
  if (skuPop) { skuPop.classList.remove("open"); skuPop.innerHTML = ""; }
  ctxActions = [];
}

function openInlineSkuPicker(anchorEl, imgUrl) {
  const pop = document.getElementById("canvasSkuPicker");
  const skus = store.productDraft?.sku || [];
  if (!pop || !skus.length) { toast("当前商品暂无 SKU", "warn"); return; }
  const rect = anchorEl.getBoundingClientRect();
  const px = rect.right + 8 + 230 > window.innerWidth ? Math.max(8, rect.left - 238) : rect.right + 8;
  const py = Math.min(window.innerHeight - 240, Math.max(12, rect.top - 8));
  pop.style.left = px + "px";
  pop.style.top = py + "px";
  pop.innerHTML = `
    <div class="fc-ctx-head"><span>绑定到 SKU 规格图</span></div>
    <div class="fc-sku-pick-list">
      ${skus.map((row, idx) => {
        const lbl = [row.spec0, row.spec1].filter(Boolean).join(" / ") || `规格 #${idx + 1}`;
        const thumb = safeUrl(row.sku_image_url);
        return `
          <button class="fc-ctx-item" data-pick-sku-idx="${idx}" type="button">
            <span class="fc-sku-pick-thumb">${thumb ? `<img src="${thumb}" alt="" draggable="false" referrerpolicy="no-referrer">` : ""}</span>
            <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(lbl)}</span>
          </button>
        `;
      }).join("")}
    </div>
  `;
  pop.querySelectorAll("[data-pick-sku-idx]").forEach(btn => {
    btn.addEventListener("click", ev => {
      ev.stopPropagation();
      bindImageToSkuRow(imgUrl, Number(btn.dataset.pickSkuIdx));
      closeContextMenu();
    });
  });
  pop.classList.add("open");
}

let activePlanDebugPayload = null;

export function closePlanDebugModal() {
  const modal = document.getElementById("planDebugModal");
  if (modal) modal.hidden = true;
}

async function openPlanDebugModal(nodeId) {
  if (store.profile?.user?.role !== "admin") return;
  const g = activeGraph();
  const node = g?.nodes?.find(n => n.id === nodeId);
  if (!node) return;
  const modal = document.getElementById("planDebugModal");
  const subEl = document.getElementById("planDebugSub");
  const bodyEl = document.getElementById("planDebugBody");
  if (!modal || !bodyEl) return;

  let debug = node.planDebug || null;
  if (!debug && node.run_id) {
    if (subEl) subEl.textContent = "加载推理记录中…";
    bodyEl.innerHTML = '<div class="fc-plan-debug-empty">正在获取管理员推理详情…</div>';
    modal.hidden = false;
    try {
      const res = await api.get("/toolbox/batches/" + encodeURIComponent(node.run_id));
      debug = res?.task?.plan_debug || null;
      if (debug) node.planDebug = debug;
    } catch (_) {}
  }
  activePlanDebugPayload = debug;
  if (!debug) {
    if (subEl) subEl.textContent = node.run_id ? `批次 ${node.run_id}` : "当前节点尚未生成";
    bodyEl.innerHTML = '<div class="fc-plan-debug-empty">当前批次暂无推理快照（开启智能规划的生图任务会自动保存完整思维链与规划 JSON）。</div>';
    modal.hidden = false;
    return;
  }

  const usage = debug.usage || {};
  const promptTokens = Number(usage.prompt_tokens || 0);
  const cachedTokens = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0);
  const hitPct = promptTokens > 0 && cachedTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0;
  const prettyJson = debug.parsed_json ? JSON.stringify(debug.parsed_json, null, 2) : String(debug.raw_text || "{}");
  const reasoningText = String(debug.reasoning || debug.raw_reasoning || debug.summary || "").trim();
  if (subEl) {
    subEl.textContent = [
      debug.model || "推理模型",
      debug.channel_name ? ("渠道 " + debug.channel_name) : "",
      debug.first_token_ms ? `TTFT ${debug.first_token_ms}ms` : "",
      debug.duration_ms ? `总耗时 ${debug.duration_ms}ms` : "",
      debug.request_id ? `Req ${debug.request_id}` : ""
    ].filter(Boolean).join(" · ");
  }
  const visionCount = Number(debug.vision_images || 0);
  const newImgCount = Number(debug.new_vision_images ?? visionCount);
  const reusedImgCount = Number(debug.hit_existing_images || 0);
  const hasVision = visionCount > 0 || newImgCount > 0 || reusedImgCount > 0;
  bodyEl.innerHTML = `
    <div class="fc-plan-debug-meta">
      ${debug.model ? `<span class="fc-pd-badge is-info">模型：${esc(debug.model)}</span>` : ""}
      ${debug.channel_name ? `<span class="fc-pd-badge">渠道：${esc(debug.channel_name)}</span>` : ""}
      ${debug.chat_epoch ? `<span class="fc-pd-badge is-info">会话：Epoch ${Number(debug.chat_epoch)} · 第 ${Number(debug.chat_turn || 1)} 轮</span>` : ""}
      <span class="fc-pd-badge ${hasVision ? "is-ok" : "is-warn"}">${hasVision ? `VLM 识图：本轮新传 ${newImgCount} 张 / 复用记忆 ${reusedImgCount} 张` : "纯文本规划"}</span>
      ${usage.total_tokens ? `<span class="fc-pd-badge is-ok">Tokens：${Number(usage.total_tokens)}（入 ${promptTokens} / 出 ${Number(usage.completion_tokens || 0)}${cachedTokens ? ` · 命中 ${cachedTokens} (${hitPct}%)` : ""}）</span>` : ""}
      ${debug.first_token_ms ? `<span class="fc-pd-badge">TTFT ${Number(debug.first_token_ms)}ms</span>` : ""}
      ${debug.duration_ms ? `<span class="fc-pd-badge">耗时 ${Number(debug.duration_ms)}ms</span>` : ""}
    </div>
    <div class="fc-plan-debug-sec">
      <div class="fc-plan-debug-head">
        <strong>1. 推理思考过程（仅管理员可见）</strong>
        <button class="fc-mini-btn" data-copy-plan-debug="reasoning" type="button" ${reasoningText ? "" : "disabled"}>复制推理</button>
      </div>
      <pre class="fc-plan-debug-pre">${esc(reasoningText || "本次渠道未返回独立思考过程。")}</pre>
    </div>
    <div class="fc-plan-debug-sec">
      <div class="fc-plan-debug-head">
        <strong>2. 模型返回结构化 JSON</strong>
        <button class="fc-mini-btn accent" data-copy-plan-debug="json" type="button">复制 JSON</button>
      </div>
      <pre class="fc-plan-debug-pre">${esc(prettyJson)}</pre>
    </div>
  `;
  modal.hidden = false;
}

function copyTextNodeResult(r) {
  if (!r || typeof r !== "object") return;
  const text = [
    r.title ? `标题：\n${r.title}` : "",
    r.category_suggestion ? `类目：${r.category_suggestion}` : "",
    Array.isArray(r.bullet_points) && r.bullet_points.length ? `核心卖点：\n${r.bullet_points.map((b, i) => `${i + 1}. ${b}`).join("\n")}` : "",
    r.description ? `详情描述：\n${r.description}` : "",
    Array.isArray(r.keywords) && r.keywords.length ? `关键词：${r.keywords.join(", ")}` : ""
  ].filter(Boolean).join("\n\n");
  navigator.clipboard?.writeText?.(text)
    .then(() => toast("已复制全部文案", "ok"))
    .catch(() => toast("复制失败，请手动选中复制", "warn"));
}

function openDirectRetouch(imageNodeId) {
  const g = activeGraph();
  const node = g?.nodes?.find(n => n.id === imageNodeId && n.type === "image");
  if (!node?.img) return;
  openMaskEditor({
    imageUrl: node.img,
    label: node.title || "图片",
    direct: true,
    onApply: async payload => {
      await runDirectRetouch(node.id, payload);
    }
  });
}

function openContextMenu(e) {
  if (e.target?.closest?.("textarea, input, select")) return;
  e.preventDefault();
  e.stopPropagation();
  const g = activeGraph();
  const menu = document.getElementById("canvasContextMenu");
  if (!g || !menu) return;
  document.getElementById("canvasSkuPicker")?.classList.remove("open");
  const nid = e.target?.closest?.(".c-node[data-nid]")?.dataset?.nid || "";
  if (nid && !getSelectedIds(g).includes(nid)) {
    setSelection(g, [nid]);
    renderCanvas();
  }
  const selNodes = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
  const items = [];
  if (nid && selNodes.length >= 2) {
    const imgs = selNodes.filter(n => n.type === "image");
    items.push({ head: `已选 ${selNodes.length} 项节点` });
    if (imgs.length) items.push({ icon: "sparkle", label: `合流衍生生图 (${Math.min(6, imgs.length)} 张)`, accent: true, kbd: "→", run: () => mergeSelectionTo("prompt") });
    if (imgs.length) items.push({ icon: "grid", label: "合流套用模板", run: () => mergeSelectionTo("template") });
    if (imgs.length) items.push({ icon: "text", label: `合流生成文案 (${Math.min(6, imgs.length)} 张)`, run: () => mergeSelectionTo("copywriting") });
    if (imgs.length) items.push({ icon: "plus", label: `批量加入主图 (${imgs.length} 张)`, run: () => imgs.forEach(im => harvestImageToProduct(im.img, "main")) });
    if (imgs.length) items.push({ icon: "download", label: `打包下载 ZIP (${imgs.length} 张)`, run: () => exportImagesAsZip(imgs) });
    items.push({ sep: true });
    items.push({ icon: "group", label: "框选成组", kbd: "Ctrl+G", run: groupSelection });
    items.push({ icon: "align", label: "整齐对齐", run: alignSelection });
    items.push({ icon: "copy", label: "复制所选", kbd: "Ctrl+C / D", run: duplicateSelection });
    items.push({ sep: true });
    items.push({ icon: "trash", label: `移除所选 (${selNodes.length})`, danger: true, kbd: "Del", run: deleteSelection });
  } else if (nid) {
    const n = g.nodes.find(x => x.id === nid);
    if (n?.type === "image") {
      const h = getImageHarvestTags(n.img);
      items.push({ icon: "sparkle", label: "衍生生图", accent: true, kbd: "→", run: () => spawnFromImage(n.id, "prompt") });
      items.push({ icon: "brush", label: "局部精修 / 白底", kbd: "双击", run: () => openDirectRetouch(n.id) });
      items.push({ icon: "eye", label: "查看大图 / 原图对比", run: () => openNodeLightbox(n.id) });
      items.push({ icon: "grid", label: "套用主图 / SKU 套版", run: () => spawnFromImage(n.id, "template") });
      items.push({ icon: "text", label: "衍生 AI 文案", run: () => spawnFromImage(n.id, "copywriting") });
      items.push({ sep: true });
      items.push({ icon: h.main ? "check" : "plus", label: h.main ? "已设为商品主图" : "+ 设为商品主图", done: h.main, run: () => harvestImageToProduct(n.img, "main") });
      items.push({ icon: h.detail ? "check" : "plus", label: h.detail ? "已加入详情图" : "+ 加入商品详情图", done: h.detail, run: () => harvestImageToProduct(n.img, "detail") });
      items.push({
        icon: h.sku ? "check" : "tag",
        label: h.sku ? "已绑 SKU · 更换绑定" : "+ 绑定到 SKU 规格图",
        done: h.sku,
        kbd: "›",
        keepOpen: true,
        run: ev => openInlineSkuPicker(ev.currentTarget, n.img)
      });
      items.push({ sep: true });
      items.push({ icon: "download", label: "下载高清原图", run: () => downloadCanvasImage(n.img, n.title) });
      items.push({ icon: "copy", label: "复制图片节点", kbd: "Ctrl+C / D", run: duplicateSelection });
      items.push({ icon: "trash", label: "移除图片", danger: true, kbd: "Del", run: deleteSelection });
    } else if (n?.type === "text") {
      if (n.copyResult) {
        items.push({ icon: "check", label: "写入产品配置", accent: true, run: () => applyCopywritingToProductDraft(n.copyResult) });
        items.push({ icon: "copy", label: "复制全部文案", run: () => copyTextNodeResult(n.copyResult) });
      }
      items.push({ icon: "copy", label: "复制文字节点", kbd: "Ctrl+C / D", run: duplicateSelection });
      items.push({ sep: true });
      items.push({ icon: "trash", label: "删除文字节点", danger: true, kbd: "Del", run: deleteSelection });
    } else if (n) {
      items.push({ icon: "sparkle", label: n.running ? "生成中…" : (n.type === "copywriting" ? "立即生成文案" : "立即开始生成"), accent: true, disabled: Boolean(n.running), kbd: n.type === "prompt" ? "Ctrl+Enter" : "", run: () => runCanvasNode(n.id) });
      if (n.type === "mask") {
        items.push({ icon: "brush", label: "打开暗房画板", disabled: Boolean(n.running), run: () => openMaskForNode(n.id) });
      }
      if (n.type === "template") {
        items.push({ icon: "grid", label: "从套版模板库选择", run: () => openTemplateDrawer(n.templateKind || "cover") });
      }
      items.push({ icon: "copy", label: "复制卡片", kbd: "Ctrl+C / D", run: duplicateSelection });
      items.push({ sep: true });
      items.push({ icon: "trash", label: "删除卡片", danger: true, kbd: "Del", run: deleteSelection });
    }
  } else {
    const pt = toWorld(e.clientX, e.clientY, g);
    items.push({ icon: "sparkle", label: "在此处新建提示词生图", accent: true, kbd: "双击", run: () => addNode("prompt", pt) });
    items.push({ icon: "grid", label: "在此处新建分镜 / 套版", run: () => addNode("template", pt) });
    items.push({ icon: "text", label: "在此处新建文案节点", run: () => addNode("copywriting", pt) });
    if (clipboard?.nodes?.length) items.push({ icon: "copy", label: "粘贴节点到此处", kbd: "Ctrl+V", run: () => pasteCopiedNodes(pt) });
    items.push({ sep: true });
    items.push({ icon: "align", label: "自动整理排布", run: autoLayout });
    items.push({ icon: "eye", label: "适配全部视野", kbd: "0", run: fitCanvasView });
    if (g.nodes.length) items.push({ icon: "check", label: "全选节点", kbd: "Ctrl+A", run: selectAllNodes });
  }
  ctxActions = items;
  menu.innerHTML = items.map((it, idx) => {
    if (it.sep) return '<div class="fc-ctx-sep"></div>';
    if (it.head) return `<div class="fc-ctx-head"><span>${esc(it.head)}</span></div>`;
    const cls = ["fc-ctx-item", it.accent ? "accent" : "", it.done ? "is-done" : "", it.danger ? "danger" : ""].filter(Boolean).join(" ");
    return `<button class="${cls}" data-ctx-idx="${idx}" ${it.disabled ? "disabled" : ""} type="button">${CTX_ICONS[it.icon] || ""}<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.label)}</span>${it.kbd ? `<span class="fc-ctx-kbd">${esc(it.kbd)}</span>` : ""}</button>`;
  }).join("");
  menu.classList.add("open");
  const w = Math.max(222, menu.offsetWidth || 236);
  const h = Math.max(100, menu.offsetHeight || items.length * 32);
  menu.style.left = Math.min(Math.max(8, window.innerWidth - w - 12), Math.max(8, e.clientX)) + "px";
  menu.style.top = Math.min(Math.max(8, window.innerHeight - h - 12), Math.max(8, e.clientY)) + "px";
}

function openMaskForNode(nodeId) {
  const g = activeGraph();
  const node = g?.nodes?.find(n => n.id === nodeId && n.type === "mask");
  if (!node) return;
  const upImg = getUpstreamImgs(g, nodeId)[0];
  if (!upImg?.img) { toast("请先给精修节点连入 1 张图片。", "warn"); return; }
  openMaskEditor({
    imageUrl: upImg.img,
    label: upImg.title || node.title,
    node,
    onApply: async payload => {
      recordHistory();
      node.maskSubMode = payload.maskSubMode;
      node.whiteBg = Boolean(payload.whiteBg);
      node.maskResizeStrategy = payload.maskResizeStrategy;
      node.prompt = payload.prompt;
      if (payload.ratio) node.ratio = payload.ratio; else delete node.ratio;
      if (payload.maskPins?.length) node.maskPins = payload.maskPins; else delete node.maskPins;
      if (payload.maskAssetUrl) node.maskAssetUrl = safeUrl(payload.maskAssetUrl); else delete node.maskAssetUrl;
      delete node.progress;
      renderCanvas();
      notifyMutated();
      if (payload.runNow) await runCanvasNode(node.id);
      else toast("已保存画板标注到精修节点", "ok");
    }
  });
}

function startNodeDrag(e, id) {
  const g = activeGraph();
  const node = g?.nodes?.find(n => n.id === id);
  if (!g || !node) return;
  const cur = getSelectedIds(g);
  if (!cur.includes(id)) {
    setSelection(g, [id]);
    renderCanvas();
  }
  const active = getSelectedIds(g);
  const targets = active.map(sid => g.nodes.find(n => n.id === sid)).filter(Boolean);
  const altClone = Boolean(e.altKey);
  let altCloned = false;
  let orig = targets.map(t => ({ node: t, x: t.x, y: t.y }));
  let preSnap = null;
  const sx = e.clientX, sy = e.clientY;
  let moved = false;
  const { pendingNodes, pendingEdges } = computeVirtualPending(g);

  const onMove = ev => {
    const dx = Math.round((ev.clientX - sx) / g.zoom);
    const dy = Math.round((ev.clientY - sy) / g.zoom);
    if (!moved && Math.abs(dx) <= 2 && Math.abs(dy) <= 2) return;
    moved = true;
    if (altClone && !altCloned) {
      altCloned = true;
      preSnap = snapshotGraph(g);
      const clones = cloneNodes(g, targets, s => ({ x: s.x, y: s.y }), true);
      orig = clones.map(t => ({ node: t, x: t.x, y: t.y }));
      renderCanvas();
    }
    for (const item of orig) {
      item.node.x = item.x + dx;
      item.node.y = item.y + dy;
      const el = document.querySelector(`.c-node[data-nid="${CSS.escape(String(item.node.id))}"]`);
      if (el) { el.style.left = item.node.x + "px"; el.style.top = item.node.y + "px"; }
    }
    drawWires(null, pendingNodes, pendingEdges);
    renderMinimap(pendingNodes);
  };
  const onUp = () => {
    activeCleanups.delete(onUp);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (moved) {
      const bid = store.activeBoardId;
      const before = preSnap || snapshotGraph({
        ...g,
        nodes: g.nodes.map(n => {
          const prev = orig.find(o => o.node === n);
          return prev ? { ...n, x: prev.x, y: prev.y } : n;
        })
      });
      const list = historyMap.get(bid) || [];
      list.push(before);
      if (list.length > HISTORY_LIMIT) list.shift();
      historyMap.set(bid, list);
      redoMap.set(bid, []);
      updateHistoryButtons();
      notifyMutated();
    }
  };
  activeCleanups.add(onUp);
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

function startGroupDrag(e, gid) {
  const g = activeGraph();
  const gr = g?.groups?.find(x => x.id === gid);
  if (!g || !gr) return;
  const members = g.nodes.filter(n => {
    const cx = n.x + nodeW(n) / 2, cy = n.y + nodeH(n) / 2;
    return cx >= gr.x && cx <= gr.x + gr.w && cy >= gr.y && cy <= gr.y + gr.h;
  });
  const origGr = { x: gr.x, y: gr.y };
  const origNodes = members.map(n => ({ node: n, x: n.x, y: n.y }));
  const sx = e.clientX, sy = e.clientY;
  let moved = false;
  const { pendingNodes, pendingEdges } = computeVirtualPending(g);
  const onMove = ev => {
    const dx = Math.round((ev.clientX - sx) / g.zoom);
    const dy = Math.round((ev.clientY - sy) / g.zoom);
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
    gr.x = origGr.x + dx; gr.y = origGr.y + dy;
    const gel = document.querySelector(`.c-group[data-gid="${CSS.escape(gid)}"]`);
    if (gel) { gel.style.left = gr.x + "px"; gel.style.top = gr.y + "px"; }
    for (const it of origNodes) {
      it.node.x = it.x + dx; it.node.y = it.y + dy;
      const el = document.querySelector(`.c-node[data-nid="${CSS.escape(String(it.node.id))}"]`);
      if (el) { el.style.left = it.node.x + "px"; el.style.top = it.node.y + "px"; }
    }
    drawWires(null, pendingNodes, pendingEdges);
    renderMinimap(pendingNodes);
  };
  const onUp = () => {
    activeCleanups.delete(onUp);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (moved) { recordHistory(); notifyMutated(); }
  };
  activeCleanups.add(onUp);
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

function startPortLinkDrag(e, fromId) {
  const g = activeGraph();
  const fromN = g?.nodes?.find(n => n.id === fromId);
  if (!g || !fromN || fromN.type !== "image") return;
  const p1 = portCoords(fromN, "out");
  const sx = e.clientX, sy = e.clientY;
  let dragged = false, hoverId = null;
  const { pendingNodes, pendingEdges } = computeVirtualPending(g);

  const clearHover = () => {
    document.querySelectorAll(".c-node.link-target-hover").forEach(el => el.classList.remove("link-target-hover"));
    hoverId = null;
  };
  const resolveTarget = (cx, cy) => {
    const card = document.elementFromPoint(cx, cy)?.closest?.(".c-node[data-nid]");
    const tid = card?.dataset?.nid;
    if (!tid || tid === fromId) return null;
    const targetN = g.nodes.find(n => n.id === tid);
    return isAction(targetN) ? { node: targetN, el: card } : null;
  };
  const onMove = ev => {
    if (!dragged && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
    dragged = true;
    const hit = resolveTarget(ev.clientX, ev.clientY);
    clearHover();
    if (hit) {
      hoverId = hit.node.id;
      hit.el.classList.add("link-target-hover");
      const p2 = portCoords(hit.node, "in");
      drawWires({ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }, pendingNodes, pendingEdges);
    } else {
      const pt = toWorld(ev.clientX, ev.clientY, g);
      drawWires({ x1: p1.x, y1: p1.y, x2: pt.x, y2: pt.y }, pendingNodes, pendingEdges);
    }
  };
  const onUp = ev => {
    activeCleanups.delete(onUp);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    const drop = dragged ? (resolveTarget(ev.clientX, ev.clientY)?.node || (hoverId ? g.nodes.find(n => n.id === hoverId) : null)) : null;
    clearHover();
    if (!dragged) {
      g.linkingFromId = g.linkingFromId === fromId ? null : fromId;
      renderCanvas();
      return;
    }
    if (drop) {
      connectImgsToTarget(g, [fromN], drop);
      g.linkingFromId = null;
      renderCanvas();
    } else {
      const pt = toWorld(ev.clientX, ev.clientY, g);
      const created = addNode("prompt", { x: pt.x + 190, y: pt.y });
      if (created) {
        g.edges.push({ from: fromId, to: created.id });
        g.linkingFromId = null;
        renderCanvas();
        notifyMutated();
      }
    }
  };
  activeCleanups.add(onUp);
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

/** Install all delegated DOM interactions on #canvasStageWrap (zero inline onclick attributes). */
export function installStageInteractions() {
  const stage = document.getElementById("canvasStageWrap");
  if (!stage) return;

  stage.addEventListener("contextmenu", openContextMenu);

  stage.addEventListener("mousemove", e => {
    const g = activeGraph();
    if (g) lastWorldPt = toWorld(e.clientX, e.clientY, g);
  });

  stage.addEventListener("wheel", e => {
    if (e.target.closest(".fc-popover, .c-tpl-pages, .c-prompt-area, .c-cw-result, .c-text-body, #productDrawerWrap")) return;
    closeContextMenu();
    e.preventDefault();
    const factor = e.ctrlKey ? (e.deltaY < 0 ? 0.06 : -0.06) : (e.deltaY < 0 ? 0.1 : -0.1);
    zoomCanvas(factor, e.clientX, e.clientY);
  }, { passive: false });

  stage.addEventListener("dblclick", e => {
    const g = activeGraph();
    if (!g) return;
    if (e.target.closest("#productDrawerWrap")) return;
    const retouchEl = e.target.closest("[data-dbl-retouch]");
    if (retouchEl) { openDirectRetouch(retouchEl.dataset.dblRetouch); return; }
    const grpRename = e.target.closest("[data-group-rename]");
    if (grpRename) {
      const gr = g.groups?.find(x => x.id === grpRename.dataset.groupRename);
      if (gr) { gr._editing = true; renderGroups(g); }
      return;
    }
    if (e.target.closest(".c-node, .c-group-head, .fc-bottom-dock, .fc-hud-br, .fc-multi-bar, .fc-minimap, .fc-popover, .wire-group")) return;
    addNode("prompt", toWorld(e.clientX, e.clientY, g));
  });

  stage.addEventListener("mousedown", e => {
    if (!e.target.closest("#canvasContextMenu") && !e.target.closest("#canvasSkuPicker")) closeContextMenu();
    if (!e.target.closest("#concurrencyPopover") && !e.target.closest("#btnConcurrencyPill")) {
      document.getElementById("concurrencyPopover")?.classList.remove("open");
    }
    if (store.popTab && !store.popPinned && !e.target.closest("#fcPopPanel") && !e.target.closest(".fc-flora-rail")) {
      emit("close-popout");
    }
    if (e.button !== 0) return;
    const g = activeGraph();
    if (!g) return;

    // Output port drag-to-link
    const outPort = e.target.closest("[data-port-out]");
    if (outPort) {
      e.preventDefault(); e.stopPropagation();
      startPortLinkDrag(e, outPort.dataset.portOut);
      return;
    }

    // Group drag
    const grpHead = e.target.closest("[data-group-drag]");
    if (grpHead && !e.target.closest("button, input") && !spacePanHeld) {
      e.stopPropagation();
      startGroupDrag(e, grpHead.dataset.groupDrag);
      return;
    }

    // Ctrl+Click quick-link or multi-select on node
    const cardEl = e.target.closest(".c-node[data-nid]");
    if (cardEl && !spacePanHeld) {
      const nid = cardEl.dataset.nid;
      const clicked = g.nodes.find(n => n.id === nid);
      if (clicked && (e.ctrlKey || e.metaKey) && !e.target.closest("input, textarea, select, button")) {
        e.preventDefault(); e.stopPropagation();
        const cur = getSelectedIds(g);
        if (isAction(clicked)) {
          const imgs = cur.map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image");
          if (imgs.length) {
            connectImgsToTarget(g, imgs, clicked);
            setSelection(g, [clicked.id]);
            renderCanvas();
            return;
          }
          setSelection(g, [clicked.id]);
        } else if (clicked.type === "image") {
          const curImgs = cur.filter(id => g.nodes.find(n => n.id === id)?.type === "image");
          setSelection(g, curImgs.includes(nid) ? curImgs.filter(x => x !== nid) : [...curImgs, nid]);
        } else {
          setSelection(g, [clicked.id]);
        }
        renderCanvas();
        return;
      }
      if (clicked && e.shiftKey && !e.target.closest("input, textarea, select, button")) {
        e.preventDefault(); e.stopPropagation();
        const cur = getSelectedIds(g);
        setSelection(g, cur.includes(nid) ? cur.filter(x => x !== nid) : [...cur, nid]);
        renderCanvas();
        return;
      }
      const dragHandle = e.target.closest("[data-drag-node]");
      if (dragHandle && !e.target.closest("button, input, textarea, select")) {
        e.stopPropagation();
        startNodeDrag(e, dragHandle.dataset.dragNode);
        return;
      }
      if (!getSelectedIds(g).includes(nid)) {
        setSelection(g, [nid]);
        document.querySelectorAll(".c-node").forEach(el => el.classList.toggle("selected", el.dataset.nid === nid));
        renderMultiBar(g);
        syncHintText();
      }
      return;
    }

    if (e.target.closest(".fc-bottom-dock, .fc-stage-hud, .fc-multi-bar, .fc-minimap, .fc-popover, .fc-ctx-menu, .wire-group, #productDrawerWrap")) return;

    // Shift marquee selection
    if (e.shiftKey && !spacePanHeld) {
      const marquee = document.getElementById("canvasMarquee");
      const wrapRect = stage.getBoundingClientRect();
      const sx = e.clientX, sy = e.clientY;
      const onMove = ev => {
        if (!marquee) return;
        marquee.style.display = "block";
        marquee.style.left = (Math.min(sx, ev.clientX) - wrapRect.left) + "px";
        marquee.style.top = (Math.min(sy, ev.clientY) - wrapRect.top) + "px";
        marquee.style.width = Math.abs(ev.clientX - sx) + "px";
        marquee.style.height = Math.abs(ev.clientY - sy) + "px";
        const w0 = toWorld(Math.min(sx, ev.clientX), Math.min(sy, ev.clientY), g);
        const w1 = toWorld(Math.max(sx, ev.clientX), Math.max(sy, ev.clientY), g);
        const hits = g.nodes.filter(n => n.x + nodeW(n) >= w0.x && n.x <= w1.x && n.y + nodeH(n) >= w0.y && n.y <= w1.y).map(n => n.id);
        setSelection(g, hits);
        document.querySelectorAll(".c-node").forEach(el => el.classList.toggle("selected", hits.includes(el.dataset.nid)));
        renderMultiBar(g);
        syncHintText();
      };
      const onUp = () => {
        activeCleanups.delete(onUp);
        if (marquee) marquee.style.display = "none";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      activeCleanups.add(onUp);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return;
    }

    // Deselect & pan canvas
    if (getSelectedIds(g).length || g.selectedEdgeKey) {
      setSelection(g, []);
      g.selectedEdgeKey = "";
      document.querySelectorAll(".c-node.selected, .wire-group.selected").forEach(el => el.classList.remove("selected"));
      renderMultiBar(g);
      syncHintText();
    }
    stage.classList.add("is-panning");
    const sx = e.clientX, sy = e.clientY, ox = g.panX, oy = g.panY;
    const onMove = ev => {
      g.panX = Math.round(ox + (ev.clientX - sx));
      g.panY = Math.round(oy + (ev.clientY - sy));
      syncWorldTransform(g);
    };
    const onUp = () => {
      activeCleanups.delete(onUp);
      stage.classList.remove("is-panning");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    activeCleanups.add(onUp);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  // Delegated click handlers inside stage
  stage.addEventListener("click", e => {
    const g = activeGraph();
    if (!g) return;

    const ctxBtn = e.target.closest("[data-ctx-idx]");
    if (ctxBtn) {
      e.stopPropagation();
      const item = ctxActions[Number(ctxBtn.dataset.ctxIdx)];
      if (!item || item.disabled) return;
      if (!item.keepOpen) closeContextMenu();
      item.run?.({ currentTarget: ctxBtn, originalEvent: e });
      return;
    }

    const inPort = e.target.closest("[data-port-in]");
    if (inPort && g.linkingFromId) {
      const fromN = g.nodes.find(n => n.id === g.linkingFromId);
      const toN = g.nodes.find(n => n.id === inPort.dataset.portIn);
      if (fromN && toN) connectImgsToTarget(g, [fromN], toN);
      g.linkingFromId = null;
      renderCanvas();
      return;
    }

    const cutBtn = e.target.closest("[data-cut-from]");
    if (cutBtn) {
      e.stopPropagation();
      const { cutFrom, cutTo } = cutBtn.dataset;
      recordHistory();
      g.edges = g.edges.filter(edge => !(edge.from === cutFrom && edge.to === cutTo));
      if (g.selectedEdgeKey === `${cutFrom}:${cutTo}`) g.selectedEdgeKey = "";
      renderCanvas();
      notifyMutated();
      return;
    }

    const edgeHit = e.target.closest("[data-edge-sel]");
    if (edgeHit) {
      e.stopPropagation();
      g.selectedEdgeKey = g.selectedEdgeKey === edgeHit.dataset.edgeSel ? "" : edgeHit.dataset.edgeSel;
      setSelection(g, []);
      renderCanvas();
      return;
    }

    const imgAct = e.target.closest("[data-img-act]");
    if (imgAct) {
      e.stopPropagation();
      const act = imgAct.dataset.imgAct;
      const nid = imgAct.dataset.nid;
      const node = g.nodes.find(n => n.id === nid);
      if (!node) return;
      if (act === "download") downloadCanvasImage(node.img, node.title);
      else spawnFromImage(nid, act);
      return;
    }

    const imgHarvest = e.target.closest("[data-img-harvest]");
    if (imgHarvest) {
      e.stopPropagation();
      const node = g.nodes.find(n => n.id === imgHarvest.dataset.nid);
      if (node?.img) harvestImageToProduct(node.img, imgHarvest.dataset.imgHarvest, node.title);
      return;
    }

    const cwModeBtn = e.target.closest("[data-cw-mode]");
    if (cwModeBtn) {
      const n = g.nodes.find(x => x.id === cwModeBtn.dataset.nid);
      const nextMode = cwModeBtn.dataset.cwMode === "social" ? "social" : "listing";
      if (n && !n.running && n.copyMode !== nextMode) {
        recordHistory();
        n.copyMode = nextMode;
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const cwApply = e.target.closest("[data-cw-apply]");
    if (cwApply) {
      const n = g.nodes.find(x => x.id === cwApply.dataset.cwApply);
      if (n?.copyResult) applyCopywritingToProductDraft(n.copyResult);
      return;
    }

    const cwCopy = e.target.closest("[data-cw-copy]");
    if (cwCopy) {
      const n = g.nodes.find(x => x.id === cwCopy.dataset.cwCopy);
      if (n?.copyResult) copyTextNodeResult(n.copyResult);
      return;
    }

    const cwClear = e.target.closest("[data-cw-clear]");
    if (cwClear) {
      const n = g.nodes.find(x => x.id === cwClear.dataset.cwClear);
      if (n && !n.running) {
        recordHistory();
        n.copyResult = null;
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const planDbgBtn = e.target.closest("[data-plan-debug]");
    if (planDbgBtn) {
      e.stopPropagation();
      openPlanDebugModal(planDbgBtn.dataset.planDebug);
      return;
    }

    const runBtn = e.target.closest("[data-node-run]");
    if (runBtn) { e.stopPropagation(); runCanvasNode(runBtn.dataset.nodeRun); return; }

    const dupBtn = e.target.closest("[data-node-dup]");
    if (dupBtn) {
      e.stopPropagation();
      const src = g.nodes.find(n => n.id === dupBtn.dataset.nodeDup);
      if (src) { cloneNodes(g, [src], s => ({ x: s.x + 42, y: s.y + 42 })); renderCanvas(); notifyMutated(); }
      return;
    }

    const delBtn = e.target.closest("[data-node-del]");
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.nodeDel;
      recordHistory();
      g.nodes = g.nodes.filter(n => n.id !== id);
      g.edges = g.edges.filter(edge => edge.from !== id && edge.to !== id);
      setSelection(g, getSelectedIds(g).filter(sid => sid !== id));
      renderCanvas();
      notifyMutated();
      return;
    }

    const dismissErr = e.target.closest("[data-dismiss-err]");
    if (dismissErr) {
      const n = g.nodes.find(x => x.id === dismissErr.dataset.dismissErr);
      if (n) {
        delete n.progress;
        if (n.run_id) { n.settled_run_id = n.run_id; markSettledRunLocal(store.activeBoardId, n.run_id); }
        renderCanvas();
      }
      return;
    }

    const togglePlan = e.target.closest("[data-toggle-plan]");
    if (togglePlan) {
      const n = g.nodes.find(x => x.id === togglePlan.dataset.togglePlan);
      if (n && !n.running) {
        recordHistory();
        const cur = n.planMode || (store.rates.canvas_plan_always ? "auto" : "direct");
        n.planMode = cur === "auto" ? "direct" : "auto";
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const varStep = e.target.closest("[data-var-step]");
    if (varStep) {
      const n = g.nodes.find(x => x.id === varStep.dataset.nid);
      if (n && !n.running) {
        recordHistory();
        n.variants = Math.max(1, Math.min(10, Number(n.variants || 1) + Number(varStep.dataset.varStep)));
        n.variantsManual = true;
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const toggle1 = e.target.closest("[data-toggle-1to1]");
    if (toggle1) {
      const n = g.nodes.find(x => x.id === toggle1.dataset.toggle1to1);
      if (n && !n.running) { recordHistory(); n.oneToOne = !n.oneToOne; renderCanvas(); notifyMutated(); }
      return;
    }

    const toggleWhite = e.target.closest("[data-toggle-white]");
    if (toggleWhite) {
      const n = g.nodes.find(x => x.id === toggleWhite.dataset.toggleWhite);
      if (n && !n.running) { recordHistory(); n.whiteBg = !n.whiteBg; renderCanvas(); notifyMutated(); }
      return;
    }

    const maskWhite = e.target.closest("[data-mask-white]");
    if (maskWhite) {
      const n = g.nodes.find(x => x.id === maskWhite.dataset.maskWhite);
      if (n && !n.running) {
        recordHistory();
        n.whiteBg = !n.whiteBg;
        n.maskSubMode = n.whiteBg ? "white_bg" : (n.maskAssetUrl ? "annotate" : "auto");
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const clearMask = e.target.closest("[data-clear-mask]");
    if (clearMask) {
      const n = g.nodes.find(x => x.id === clearMask.dataset.clearMask);
      if (n && !n.running) {
        recordHistory();
        delete n.maskAssetUrl; delete n.maskPins; delete n.maskResizeStrategy;
        n.maskSubMode = n.whiteBg ? "white_bg" : "auto";
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const openMask = e.target.closest("[data-open-mask]");
    if (openMask) { openMaskForNode(openMask.dataset.openMask); return; }

    const openTplFor = e.target.closest("[data-open-tpl-for]");
    if (openTplFor) {
      const nid = openTplFor.dataset.openTplFor;
      const n = g.nodes.find(x => x.id === nid);
      setSelection(g, [nid]);
      openTemplateDrawer(n?.templateKind || "cover", { shop: n?.coverShop, material: n?.coverMaterial });
      return;
    }

    const tplKindBtn = e.target.closest("[data-tpl-kind]");
    if (tplKindBtn) {
      const n = g.nodes.find(x => x.id === tplKindBtn.dataset.nid);
      const nextKind = tplKindBtn.dataset.tplKind === "sku" ? "sku" : "cover";
      if (n && !n.running && n.templateKind !== nextKind) {
        recordHistory();
        n.templateKind = nextKind;
        const hit = (n.coverShop && n.coverMaterial && matchCoverTemplate(nextKind, n.coverShop, n.coverMaterial))
          || defaultCoverTemplate(nextKind);
        if (hit) {
          n.templateId = hit.id;
          n.coverShop = hit.shop;
          n.coverMaterial = hit.material;
          n.title = hit.name;
          n.coverFit = hit.photoLayout?.fit || "cover";
          if (nextKind === "sku" && hit.skuExample) {
            n.skuStyle = n.skuStyle || hit.skuExample.style || "";
            n.skuColor = n.skuColor || hit.skuExample.color || "";
            n.skuSize = n.skuSize || hit.skuExample.size || "";
            n.skuCharmSize = n.skuCharmSize || hit.skuExample.charmSize || "";
          }
        }
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const cvAiToggle = e.target.closest("[data-cv-toggle-ai]");
    if (cvAiToggle) {
      const n = g.nodes.find(x => x.id === cvAiToggle.dataset.cvToggleAi);
      if (n && !n.running) {
        recordHistory();
        n.coverUseAi = !n.coverUseAi;
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const tplPageBtn = e.target.closest("[data-tpl-page]");
    if (tplPageBtn) {
      const n = g.nodes.find(x => x.id === tplPageBtn.dataset.nid);
      if (n && !n.running) {
        const tpl = resolveTemplate(n.templateId);
        const allKeys = (tpl?.pages || []).map((pg, idx) => String(pg.id || idx));
        const set = new Set(Array.isArray(n.selectedPages) ? n.selectedPages.map(String) : allKeys);
        const k = String(tplPageBtn.dataset.tplPage);
        if (set.has(k)) set.delete(k); else set.add(k);
        recordHistory();
        n.selectedPages = [...set];
        renderCanvas();
        notifyMutated();
      }
      return;
    }

    const grpColor = e.target.closest("[data-group-color]");
    if (grpColor) {
      const gr = g.groups?.find(x => x.id === grpColor.dataset.groupColor);
      if (gr) {
        recordHistory();
        gr.color = GROUP_COLORS[(GROUP_COLORS.indexOf(gr.color || "iris") + 1) % GROUP_COLORS.length];
        renderGroups(g);
        notifyMutated();
      }
      return;
    }

    const grpDel = e.target.closest("[data-group-del]");
    if (grpDel) {
      recordHistory();
      g.groups = (g.groups || []).filter(x => x.id !== grpDel.dataset.groupDel);
      renderGroups(g);
      notifyMutated();
      return;
    }

    const multiBtn = e.target.closest("[data-multi]");
    if (multiBtn) {
      const act = multiBtn.dataset.multi;
      if (act === "merge-prompt") mergeSelectionTo("prompt");
      else if (act === "merge-template") mergeSelectionTo("template");
      else if (act === "merge-copywriting") mergeSelectionTo("copywriting");
      else if (act === "harvest-main") {
        const imgs = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image" && n.img);
        imgs.forEach(im => harvestImageToProduct(im.img, "main", im.title));
      } else if (act === "zip") {
        const imgs = getSelectedIds(g).map(id => g.nodes.find(n => n.id === id)).filter(n => n?.type === "image");
        exportImagesAsZip(imgs);
      } else if (act === "group") groupSelection();
      else if (act === "align") alignSelection();
      else if (act === "delete") deleteSelection();
    }
  });

  // Delegated input & change handlers
  stage.addEventListener("input", e => {
    const g = activeGraph();
    if (!g) return;
    const prm = e.target.closest("[data-node-prompt]");
    if (prm) {
      const n = g.nodes.find(x => x.id === prm.dataset.nodePrompt);
      if (n) {
        n.prompt = prm.value;
        if (n.progress?.isFailed) delete n.progress;
        notifyMutated();
        if (n.type === "mask") {
          const btn = prm.closest(".c-node")?.querySelector(".c-send-btn");
          if (btn) {
            const up = getUpstreamImgs(g, n.id).length;
            const useW = Boolean(n.whiteBg) || n.maskSubMode === "white_bg";
            btn.disabled = n.running || up !== 1 || !(useW || Boolean(n.prompt.trim()) || Boolean(n.maskAssetUrl) || (n.maskSubMode === "resize" && Boolean(n.ratio)));
          }
        } else if (n.type === "copywriting") {
          const btn = prm.closest(".c-node")?.querySelector(".c-send-btn");
          if (btn) {
            const up = getUpstreamImgs(g, n.id).length;
            btn.disabled = n.running || !(up > 0 || Boolean(n.prompt.trim()) || Boolean(String(store.productDraft?.product_name || "").trim()));
          }
        }
      }
      return;
    }
    const skuInp = e.target.closest("[data-sku-input]");
    if (skuInp) {
      const n = g.nodes.find(x => x.id === skuInp.dataset.nid);
      if (n) {
        n[skuInp.dataset.skuInput] = skuInp.value;
        notifyMutated();
      }
    }
  });

  stage.addEventListener("keydown", e => {
    const prm = e.target.closest("[data-node-prompt]");
    if (prm && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      runCanvasNode(prm.dataset.nodePrompt);
      return;
    }
    const grpInp = e.target.closest("[data-group-input]");
    if (grpInp) {
      if (e.key === "Enter") grpInp.blur();
      else if (e.key === "Escape") {
        const g = activeGraph();
        const gr = g?.groups?.find(x => x.id === grpInp.dataset.groupInput);
        if (gr) { delete gr._editing; renderGroups(g); }
      }
    }
  });

  stage.addEventListener("focusout", e => {
    const grpInp = e.target.closest("[data-group-input]");
    if (!grpInp) return;
    const g = activeGraph();
    const gr = g?.groups?.find(x => x.id === grpInp.dataset.groupInput);
    if (!gr) return;
    delete gr._editing;
    const clean = grpInp.value.trim();
    if (clean && clean !== gr.title) { recordHistory(); gr.title = clean.slice(0, 60); notifyMutated(); }
    renderGroups(g);
  });

  stage.addEventListener("change", e => {
    const g = activeGraph();
    if (!g) return;
    const fieldSel = e.target.closest("[data-node-field]");
    if (fieldSel) {
      const n = g.nodes.find(x => x.id === fieldSel.dataset.nid);
      if (n && !n.running) { recordHistory(); n[fieldSel.dataset.nodeField] = fieldSel.value; renderCanvas(); notifyMutated(); }
      return;
    }
    const maskRatio = e.target.closest("[data-mask-ratio]");
    if (maskRatio) {
      const n = g.nodes.find(x => x.id === maskRatio.dataset.maskRatio);
      if (n && !n.running) {
        recordHistory();
        if (maskRatio.value) { n.ratio = maskRatio.value; if (!n.whiteBg && !n.maskAssetUrl) n.maskSubMode = "resize"; }
        else { delete n.ratio; if (n.maskSubMode === "resize") n.maskSubMode = n.whiteBg ? "white_bg" : "auto"; }
        renderCanvas();
        notifyMutated();
      }
      return;
    }
    const cvShop = e.target.closest("[data-cv-node-shop]");
    if (cvShop) {
      const n = g.nodes.find(x => x.id === cvShop.dataset.cvNodeShop);
      if (n && !n.running) {
        const kind = n.templateKind === "sku" ? "sku" : "cover";
        const shop = cvShop.value;
        const mats = coverMaterialsFor(kind, shop);
        const nextMat = mats.includes(n.coverMaterial) ? n.coverMaterial : (mats[0] || "");
        const hit = matchCoverTemplate(kind, shop, nextMat);
        recordHistory();
        n.coverShop = shop;
        n.coverMaterial = nextMat;
        n.templateId = hit?.id || "";
        n.title = hit?.name || `${shop} · 套版`;
        if (hit?.photoLayout?.fit) n.coverFit = hit.photoLayout.fit;
        renderCanvas();
        notifyMutated();
      }
      return;
    }
    const cvMat = e.target.closest("[data-cv-node-mat]");
    if (cvMat) {
      const n = g.nodes.find(x => x.id === cvMat.dataset.cvNodeMat);
      if (n && !n.running) {
        const kind = n.templateKind === "sku" ? "sku" : "cover";
        const hit = matchCoverTemplate(kind, n.coverShop, cvMat.value);
        recordHistory();
        n.coverMaterial = cvMat.value;
        if (hit) {
          n.templateId = hit.id;
          n.title = hit.name;
          if (hit.photoLayout?.fit) n.coverFit = hit.photoLayout.fit;
          if (kind === "sku" && hit.skuExample) {
            n.skuStyle = hit.skuExample.style || "";
            n.skuColor = hit.skuExample.color || "";
            n.skuSize = hit.skuExample.size || "";
            n.skuCharmSize = hit.skuExample.charmSize || "";
          }
        }
        renderCanvas();
        notifyMutated();
      }
      return;
    }
    const cvSize = e.target.closest("[data-cv-node-size]");
    if (cvSize) {
      const n = g.nodes.find(x => x.id === cvSize.dataset.cvNodeSize);
      if (n && !n.running) { recordHistory(); n.coverSize = cvSize.value; renderCanvas(); notifyMutated(); }
      return;
    }
    const cvFit = e.target.closest("[data-cv-node-fit]");
    if (cvFit) {
      const n = g.nodes.find(x => x.id === cvFit.dataset.cvNodeFit);
      if (n && !n.running) { recordHistory(); n.coverFit = cvFit.value; renderCanvas(); notifyMutated(); }
      return;
    }
    const tplSel = e.target.closest("[data-tpl-select]");
    if (tplSel) {
      const n = g.nodes.find(x => x.id === tplSel.dataset.tplSelect);
      const tpl = resolveTemplate(tplSel.value);
      if (n && tpl && !n.running) {
        recordHistory();
        n.templateId = tpl.id;
        n.title = tpl.name;
        delete n.selectedPages;
        renderCanvas();
        notifyMutated();
      }
    }
  });

  const planDebugModal = document.getElementById("planDebugModal");
  if (planDebugModal && !planDebugModal.dataset.bound) {
    planDebugModal.dataset.bound = "1";
    planDebugModal.addEventListener("click", ev => {
      if (ev.target === planDebugModal || ev.target.closest("#btnClosePlanDebug")) {
        closePlanDebugModal();
        return;
      }
      const copyBtn = ev.target.closest("[data-copy-plan-debug]");
      if (copyBtn && activePlanDebugPayload) {
        const kind = copyBtn.dataset.copyPlanDebug;
        const text = kind === "reasoning"
          ? String(activePlanDebugPayload.reasoning || activePlanDebugPayload.raw_reasoning || activePlanDebugPayload.summary || "").trim()
          : (activePlanDebugPayload.parsed_json ? JSON.stringify(activePlanDebugPayload.parsed_json, null, 2) : String(activePlanDebugPayload.raw_text || "{}"));
        if (text) {
          navigator.clipboard?.writeText?.(text)
            .then(() => toast(kind === "reasoning" ? "已复制推理过程" : "已复制规划 JSON", "ok"))
            .catch(() => toast("复制失败", "warn"));
        }
      }
    });
  }

  // Drag & drop files, product assets, templates, or scene tiles onto stage
  stage.addEventListener("dragover", e => { e.preventDefault(); stage.classList.add("is-drop-active"); });
  stage.addEventListener("dragleave", e => { if (!stage.contains(e.relatedTarget)) stage.classList.remove("is-drop-active"); });
  stage.addEventListener("drop", async e => {
    e.preventDefault();
    stage.classList.remove("is-drop-active");
    const g = activeGraph();
    const rawTpl = e.dataTransfer?.getData("application/x-starspace-template");
    const tplPayload = draggingTemplate || (rawTpl ? (() => { try { return JSON.parse(rawTpl); } catch (_) { return null; } })() : null);
    draggingTemplate = null;
    if (tplPayload?.templateId && g) {
      draggingScene = null;
      applyTemplateToCanvas({ ...tplPayload, position: toWorld(e.clientX, e.clientY, g) });
      return;
    }
    const rawAsset = e.dataTransfer?.getData("application/x-starspace-asset");
    if (rawAsset && g) {
      draggingScene = null;
      try {
        const parsed = JSON.parse(rawAsset);
        if (parsed?.src) {
          const pt = toWorld(e.clientX, e.clientY, g);
          spawnImageUrlToCanvas(parsed.src, parsed.title || "图片", parsed.tag || "", { x: pt.x - 108, y: pt.y - 108 });
          return;
        }
      } catch (_) {}
    }
    if (e.dataTransfer?.files?.length) {
      draggingScene = null;
      await ingestFiles(e.dataTransfer.files, e.clientX, e.clientY);
      return;
    }
    const sc = draggingScene;
    draggingScene = null;
    if (sc?.reference_image && g) {
      spawnSceneImageNode(sc, toWorld(e.clientX, e.clientY, g));
    }
  });
}

export function disposeStageInteractions() {
  for (const fn of activeCleanups) fn();
  activeCleanups.clear();
  closeContextMenu();
}
