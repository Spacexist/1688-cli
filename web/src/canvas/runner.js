import { activeGraph, emit, store, toast, uid } from "./store.js";
import { api } from "./api.js";
import { canonical, getBlob, prepareForUpload, safeUrl, saveBlob } from "./assets.js";
import { renderCoverComposite, renderSkuComposite } from "./cover-engine.js";
import { findCoverTemplateById } from "./templates.js";
import { createTaskPoller } from "../shared-app/task-poller.js";
import { crc32Blob, createLocalZip } from "../shared-app/client-zip.js";

const STORED_NODE_KEYS = [
  "id", "type", "x", "y", "title", "tag", "img", "sourceImg", "prompt", "planMode",
  "copyPlatform", "copyLanguage", "copyMode", "copyResult",
  "templateId", "templateKind", "coverPlatform", "coverShop", "coverMaterial",
  "coverSize", "coverFit", "coverUseAi", "skuStyle", "skuColor", "skuSize", "skuCharmSize",
  "selectedPages", "ratio", "variants", "variantsManual", "whiteBg",
  "oneToOne", "generated", "maskSubMode", "maskAssetUrl",
  "maskResizeStrategy", "maskPins", "run_id", "settled_run_id"
];

const persistedSig = new Map();
const saveQueues = new Map();
const submittingNodes = new Set();
const activeWatchers = new Map();
const completedRuns = new Set();
const progressCache = new Map();

const MASK_SUB_LABELS = {
  auto: "局部精修",
  white_bg: "一键白底",
  annotate: "涂抹标注",
  comment: "评论标注",
  erase: "智能擦除",
  resize: "扩图/改比例"
};

function boardKey(boardId) {
  return String(store.profile?.user?.tenant_id || "") + ":" + String(boardId || "");
}

function settledStorageKey(boardId) {
  return "fc-standalone-settled:" + boardKey(boardId);
}

function readSettledLocal(boardId) {
  try {
    const raw = JSON.parse(localStorage.getItem(settledStorageKey(boardId)) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch (_) { return []; }
}

export function markSettledRunLocal(boardId, runId) {
  if (!boardId || !runId) return;
  completedRuns.add(runId);
  try {
    const list = readSettledLocal(boardId).filter(id => id !== runId);
    list.push(runId);
    if (list.length > 120) list.splice(0, list.length - 120);
    localStorage.setItem(settledStorageKey(boardId), JSON.stringify(list));
  } catch (_) {}
}

function isSettledLocal(boardId, runId) {
  return Boolean(runId && (completedRuns.has(runId) || readSettledLocal(boardId).includes(runId)));
}

function serializeProductDraftForGraph(draft) {
  if (!draft || typeof draft !== "object") return undefined;
  const gallery = (Array.isArray(draft.gallery_image_urls) ? draft.gallery_image_urls : []).map(canonical).filter(Boolean);
  const details = (Array.isArray(draft.detail_image_urls) ? draft.detail_image_urls : []).map(canonical).filter(Boolean);
  const skus = (Array.isArray(draft.sku) ? draft.sku : []).map(s => ({
    sku_id: String(s.sku_id || ""),
    SubSku1: String(s.SubSku1 || ""),
    SubSku2: String(s.SubSku2 || ""),
    sku_price: s.sku_price ?? "",
    sku_stock: s.sku_stock ?? 0,
    sku_weight: s.sku_weight ?? 0,
    sku_length: s.sku_length ?? "",
    sku_width: s.sku_width ?? "",
    sku_height: s.sku_height ?? "",
    sku_image_url: canonical(s.sku_image_url || ""),
    sku_image_urls: (Array.isArray(s.sku_image_urls) ? s.sku_image_urls : (s.sku_image_url ? [s.sku_image_url] : [])).map(canonical).filter(Boolean)
  }));
  const attrs = (Array.isArray(draft.attributes_json) ? draft.attributes_json : [])
    .map(a => ({ name: String(a?.name || ""), value: String(a?.value || "") }))
    .filter(a => a.name || a.value);
  const listing = draft.listing_json && typeof draft.listing_json === "object" ? {
    title: String(draft.listing_json.title || ""),
    language: String(draft.listing_json.language || "English"),
    bullet_points: (Array.isArray(draft.listing_json.bullet_points) ? draft.listing_json.bullet_points : []).map(String),
    description: String(draft.listing_json.description || ""),
    keywords: Array.isArray(draft.listing_json.keywords)
      ? draft.listing_json.keywords.map(String).filter(Boolean)
      : String(draft.listing_json.keywords || "").split(/[,，\n]+/).map(x => x.trim()).filter(Boolean),
    highlights: (Array.isArray(draft.listing_json.highlights) ? draft.listing_json.highlights : []).map(String)
  } : undefined;
  return {
    platform: ["1688", "temu", "tiktok", "shein"].includes(String(draft.platform || "")) ? String(draft.platform) : "1688",
    platform_id: String(draft.platform_id || ""),
    version: Number(draft.version || 0),
    product_name: String(draft.product_name || ""),
    product_category: String(draft.product_category || ""),
    main_image_url: canonical(draft.main_image_url || gallery[0] || ""),
    gallery_image_urls: gallery,
    detail_image_urls: details,
    sku: skus,
    attributes_json: attrs,
    ...(listing ? { listing_json: listing } : {})
  };
}

export function snapshotGraph(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const keepIds = new Set(nodes.map(n => n.id));
  const edges = (Array.isArray(graph?.edges) ? graph.edges : []).filter(e => e && keepIds.has(e.from) && keepIds.has(e.to));
  return {
    panX: Number(graph?.panX || 0),
    panY: Number(graph?.panY || 0),
    zoom: Number(graph?.zoom || 1),
    groups: Array.isArray(graph?.groups) ? graph.groups.map(gr => ({
      id: gr.id, title: String(gr.title || "分组"), x: gr.x, y: gr.y, w: gr.w, h: gr.h, color: gr.color || "iris"
    })) : [],
    edges: edges.map(e => ({ from: e.from, to: e.to })),
    nodes: nodes.map(n => Object.fromEntries(
      STORED_NODE_KEYS.filter(k => Object.hasOwn(n, k) && n[k] !== undefined).map(k => [
        k,
        (k === "img" || k === "sourceImg" || k === "maskAssetUrl") ? canonical(n[k]) : n[k]
      ])
    )),
    ...(graph?.productDraft ? { productDraft: serializeProductDraftForGraph(graph.productDraft) } : {})
  };
}

export function displayGraph(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  return {
    panX: Number(graph?.panX ?? 80),
    panY: Number(graph?.panY ?? 64),
    zoom: Number(graph?.zoom ?? 1),
    selectedNodeId: null,
    selectedNodeIds: [],
    selectedEdgeKey: "",
    linkingFromId: null,
    groups: Array.isArray(graph?.groups) ? graph.groups.map(gr => ({ ...gr })) : [],
    edges: Array.isArray(graph?.edges) ? graph.edges.map(e => ({ from: e.from, to: e.to })) : [],
    nodes: nodes.map(n => ({
      ...n,
      ...(n.img ? { img: safeUrl(n.img) } : {}),
      ...(n.sourceImg ? { sourceImg: safeUrl(n.sourceImg) } : {}),
      ...(n.maskAssetUrl ? { maskAssetUrl: safeUrl(n.maskAssetUrl) } : {})
    })),
    ...(graph?.productDraft ? { productDraft: graph.productDraft } : {})
  };
}

function graphSig(graph) {
  return JSON.stringify(snapshotGraph(graph));
}

export function needsSave(boardId) {
  const g = store.graphs[boardId];
  return Boolean(g && persistedSig.has(boardKey(boardId)) && persistedSig.get(boardKey(boardId)) !== graphSig(g));
}

export function listRunningNodeItems() {
  const items = [];
  for (const board of store.boards) {
    const g = store.graphs[board.id];
    if (!g) continue;
    for (const n of g.nodes || []) {
      if (!n.running) continue;
      items.push({
        boardId: board.id,
        boardTitle: board.title,
        nodeId: n.id,
        nodeType: n.type,
        title: n.title || (n.type === "mask" ? "局部精修" : n.type === "template" ? "套图模板" : n.type === "copywriting" ? "AI 文案生成" : "提示词生图"),
        stageLabel: n.progress?.stageLabel || "生成中",
        percent: Math.round(Number(n.progress?.percent || 15))
      });
    }
  }
  return items;
}

const poller = createTaskPoller({
  request: async ids => {
    const res = await api.post("/toolbox/batches/status", { ids });
    if (res?.api_policy) Object.assign(store.apiPolicy, res.api_policy);
    refreshQueueStatus().catch(() => {});
    return res;
  },
  policy: () => store.apiPolicy,
  hidden: () => typeof document !== "undefined" && Boolean(document.hidden),
  warn: msg => toast(msg, "warn")
});

export async function refreshQueueStatus() {
  try {
    const res = await api.get("/canvas/queue", { skipHydrate: true });
    if (res?.queue_status) {
      store.queueStatus = res.queue_status;
      emit("queue-change", store.queueStatus);
    }
  } catch (_) {}
}

export async function refreshAccountCredits() {
  try {
    const me = await api.get("/auth/me", { skipHydrate: true });
    if (me?.user) {
      store.profile = me;
      store.credits = Number(me.credit_balance ?? me.credits?.balance ?? me.user?.credits ?? 0);
      if (me.billing_rates) {
        store.rates = {
          image_cost: Number(me.billing_rates.tuba_image_cost ?? 4),
          brief_cost: Number(me.billing_rates.kimi_brief_cost ?? 2),
          listing_cost: Number(me.billing_rates.kimi_listing_cost ?? 3),
          canvas_plan_cost: Number(me.billing_rates.canvas_plan_cost ?? me.billing_rates.kimi_brief_cost ?? 2),
          canvas_plan_always: me.billing_rates.canvas_plan_always !== false
        };
      }
      if (me.api_policy) Object.assign(store.apiPolicy, me.api_policy);
      emit("account-change");
    }
  } catch (_) {}
}

export async function loadBoardsList() {
  const res = await api.get("/canvas/boards", { skipHydrate: true });
  store.boards = Array.isArray(res?.boards) ? res.boards : [];
  if (res?.queue_status) store.queueStatus = res.queue_status;
  emit("boards-change");
  emit("queue-change", store.queueStatus);
  return store.boards;
}

function spawnTextOutputNode(graph, sourceNode, copyResult, meta = {}) {
  const existingTexts = (graph.edges || [])
    .filter(e => e.from === sourceNode.id)
    .map(e => graph.nodes.find(n => n.id === e.to))
    .filter(n => n && n.type === "text");
  const baseY = existingTexts.length
    ? Math.max(...existingTexts.map(n => n.y)) + 364
    : sourceNode.y;
  const mode = meta.mode === "social" ? "social" : "listing";
  const language = String(meta.language || sourceNode.copyLanguage || "中文");
  const rawTitle = String(copyResult?.title || "").trim();
  const textNode = {
    id: uid("n-text"),
    type: "text",
    title: rawTitle ? rawTitle.slice(0, 32) : (mode === "social" ? "种草文案" : "商品文案"),
    tag: mode === "social" ? "种草文案" : "Listing 文案",
    generated: true,
    copyMode: mode,
    copyLanguage: language,
    copyResult: copyResult || null,
    x: Math.round(sourceNode.x + 472),
    y: Math.round(baseY)
  };
  graph.nodes.push(textNode);
  graph.edges.push({ from: sourceNode.id, to: textNode.id });
  return textNode;
}

export async function openBoard(boardId) {
  const doc = await api.get("/canvas/boards/" + encodeURIComponent(boardId));
  store.activeBoardId = doc.id;
  store.versions[doc.id] = Number(doc.version || 1);
  store.graphs[doc.id] = displayGraph(doc.graph);
  const g = store.graphs[doc.id];
  // Upgrade legacy inline copywriting results into a connected terminal text node
  let migratedLegacyText = false;
  for (const n of [...(g.nodes || [])]) {
    if (n.type === "copywriting" && n.copyResult && typeof n.copyResult === "object") {
      const hasLinkedText = (g.edges || []).some(e => e.from === n.id && g.nodes.find(x => x.id === e.to)?.type === "text");
      if (!hasLinkedText) {
        spawnTextOutputNode(g, n, n.copyResult, { mode: n.copyMode, language: n.copyLanguage });
        migratedLegacyText = true;
      }
      n.copyResult = null;
    }
  }
  persistedSig.set(boardKey(doc.id), graphSig(store.graphs[doc.id]));
  delete store.conflicts[doc.id];
  store.syncStates[doc.id] = "saved";
  if (doc.queue_status) store.queueStatus = doc.queue_status;
  for (const node of g.nodes.filter(n => n.run_id && n.settled_run_id !== n.run_id && !isSettledLocal(doc.id, n.run_id))) {
    watchNodeRun(doc.id, node).catch(() => {});
  }
  emit("board-loaded", doc.id);
  emit("queue-change", store.queueStatus);
  if (migratedLegacyText) {
    saveBoard(doc.id).catch(() => {});
  }
  return doc;
}

export async function createNewBoard(title) {
  const res = await api.post("/canvas/boards", { title: title || "" });
  await loadBoardsList();
  await openBoard(res.board.id);
  return res.board;
}

export async function renameActiveBoard(nextTitle) {
  const id = store.activeBoardId;
  if (!id || !nextTitle.trim()) return;
  const res = await api.patch("/canvas/boards/" + encodeURIComponent(id), { title: nextTitle.trim() });
  const item = store.boards.find(b => b.id === id);
  if (item) item.title = res.title;
  emit("boards-change");
}

export async function deleteBoardById(boardId) {
  await api.delete("/canvas/boards/" + encodeURIComponent(boardId));
  delete store.graphs[boardId];
  delete store.versions[boardId];
  persistedSig.delete(boardKey(boardId));
  await loadBoardsList();
  if (store.activeBoardId === boardId && store.boards[0]) {
    await openBoard(store.boards[0].id);
  }
}

export function saveBoard(boardId = store.activeBoardId) {
  if (!boardId || !store.graphs[boardId]) return Promise.resolve();
  const key = boardKey(boardId);
  const snapshot = JSON.parse(JSON.stringify(snapshotGraph(store.graphs[boardId])));
  const sig = graphSig(snapshot);
  const prev = saveQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    if (store.conflicts[boardId]) return;
    if (persistedSig.get(key) === sig) {
      store.syncStates[boardId] = "saved";
      emit("sync-change", boardId);
      return;
    }
    store.syncStates[boardId] = "saving";
    emit("sync-change", boardId);
    try {
      const saved = await api.put("/canvas/boards/" + encodeURIComponent(boardId), {
        version: Number(store.versions[boardId] || 1),
        graph: snapshot
      });
      store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), Number(saved.version || 1));
      persistedSig.set(key, graphSig(saved.graph || snapshot));
      for (const n of store.graphs[boardId]?.nodes || []) {
        const remote = saved.graph?.nodes?.find(r => r.id === n.id);
        if (remote?.run_id) n.run_id = remote.run_id;
      }
      store.syncStates[boardId] = "saved";
      const meta = store.boards.find(b => b.id === boardId);
      if (meta) meta.node_count = store.graphs[boardId]?.nodes?.length || 0;
      emit("sync-change", boardId);
      emit("boards-change");
    } catch (error) {
      if (error.status === 409 || error.code === "CANVAS_VERSION_CONFLICT") {
        try {
          const remote = await api.get("/canvas/boards/" + encodeURIComponent(boardId));
          store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), Number(remote.version || 1));
          store.conflicts[boardId] = remote;
          store.syncStates[boardId] = "conflict";
          emit("sync-change", boardId);
          emit("render-canvas");
        } catch (_) {}
      } else {
        store.syncStates[boardId] = "error";
        emit("sync-change", boardId);
      }
      throw error;
    }
  });
  saveQueues.set(key, next);
  next.finally(() => { if (saveQueues.get(key) === next) saveQueues.delete(key); }).catch(() => {});
  return next;
}

export async function resolveBoardConflict(choice) {
  const boardId = store.activeBoardId;
  const remote = store.conflicts[boardId];
  if (!boardId || !remote) return;
  store.versions[boardId] = Number(remote.version || 1);
  persistedSig.set(boardKey(boardId), graphSig(remote.graph));
  delete store.conflicts[boardId];
  if (choice === "server") {
    store.graphs[boardId] = displayGraph(remote.graph);
    persistedSig.set(boardKey(boardId), graphSig(store.graphs[boardId]));
    store.syncStates[boardId] = "saved";
  } else {
    await saveBoard(boardId);
  }
  emit("sync-change", boardId);
  emit("render-canvas");
}

function computeSlotPos(graph, sourceNode, runId, index, totalCount = 1) {
  const existingOutputs = (graph.edges || [])
    .filter(e => e.from === sourceNode.id)
    .map(e => graph.nodes.find(n => n.id === e.to))
    .filter(n => n
      && (sourceNode.type !== "image" || (n.type === "image" && n.generated))
      && (!runId || !String(n.id).startsWith("output-" + runId + "-")));
  const rowsFirstCol = Math.min(3, Math.max(1, Number(totalCount || 1)));
  const baseY = existingOutputs.length
    ? Math.max(...existingOutputs.map(n => n.y)) + 260
    : (sourceNode.y - Math.round(((rowsFirstCol - 1) * 248) / 2));
  const col = Math.floor(index / 3);
  const row = index % 3;
  const xOffset = sourceNode.type === "image" ? 272 : 424;
  return { x: sourceNode.x + xOffset + col * 248, y: baseY + row * 248 };
}

/** Monotonic 4-stage progress (提交中 -> 排队中 -> 生图中 -> 下载中) aligned with ExistSpace. */
function computePageProgress(page, prevPct = 0) {
  const rec = page && typeof page === "object" ? page : {};
  const status = String(rec.status || "queued").toLowerCase();
  const pStatus = String(rec.provider_status || "").toLowerCase();
  const prev = Math.max(0, Math.min(99, Number(prevPct || 0)));
  const serverPct = Number(rec.progress_pct);
  const serverStageIdx = Number(rec.stage_index);

  if (status === "succeeded" || Boolean(rec.image_url)) {
    return {
      status: "succeeded",
      stageIndex: 4,
      stageLabel: "已完成",
      percent: 100,
      downloadBytes: 0,
      downloadTotalBytes: 0,
      downloadSpeedBps: 0,
      downloadText: "",
      downloadSpeedText: "",
      error: "",
      refunded: false,
      isRunning: false,
      isFailed: false,
      isDone: true
    };
  }
  if (status === "failed" || status === "interrupted" || status === "cancelled") {
    let stageIndex = Number.isInteger(serverStageIdx) ? Math.max(0, Math.min(3, serverStageIdx)) : 0;
    if (!Number.isInteger(serverStageIdx)) {
      if (Number(rec.download_attempt || 0) > 0 || pStatus === "completed") stageIndex = 3;
      else if (pStatus === "running" || rec.provider_task_id) stageIndex = 2;
      else if (pStatus === "queued") stageIndex = 1;
    }
    const pct = Math.max(prev, Number.isFinite(serverPct) ? Math.min(95, Math.max(15, serverPct)) : 25);
    const label = status === "interrupted" ? "已中断" : (status === "cancelled" ? "已取消" : "生成失败");
    return {
      status,
      stageIndex,
      stageLabel: label,
      percent: pct,
      downloadBytes: 0,
      downloadTotalBytes: 0,
      downloadSpeedBps: 0,
      downloadText: "",
      downloadSpeedText: "",
      error: String(rec.error || rec.error_message || (status === "interrupted" ? "服务重启中断了任务，请重试。" : "上游生图异常，未生成成图。")),
      refunded: Boolean(rec.billing_refunded || rec.refunded),
      isRunning: false,
      isFailed: true,
      isDone: false
    };
  }

  let stageIndex = Number.isInteger(serverStageIdx) ? Math.max(0, Math.min(3, serverStageIdx)) : 0;
  let stageLabel = String(rec.stage_label || "");
  let rawPct = Number.isFinite(serverPct) ? serverPct : 18;
  const dlBytes = Math.max(0, Number(rec.download_bytes || 0));
  const dlTotal = Math.max(0, Number(rec.download_total_bytes || 0));
  const dlSpeed = Math.max(0, Number(rec.download_speed_bps || 0));
  const dlAttempt = Math.max(0, Number(rec.download_attempt || 0));

  if (!stageLabel) {
    if (dlAttempt > 0 || pStatus === "completed") {
      stageIndex = 3;
      stageLabel = "下载中";
      rawPct = dlTotal > 0 ? Math.min(99, 86 + Math.floor((dlBytes / dlTotal) * 13)) : 92;
    } else if (pStatus === "running" || status === "generating") {
      stageIndex = 2;
      stageLabel = "生图中";
      const startedTs = Date.parse(rec.provider_submitted_at || rec.started_at || rec.created_at || "");
      const sec = Number.isFinite(startedTs) ? Math.max(0, (Date.now() - startedTs) / 1000) : 0;
      rawPct = Math.min(84, 45 + Math.floor(39 * (1 - Math.exp(-sec / 28))));
    } else if (pStatus === "queued" || status === "queued") {
      stageIndex = 1;
      stageLabel = "排队中";
      rawPct = 32;
    } else {
      stageIndex = 0;
      stageLabel = "提交中";
      rawPct = 15;
    }
  }
  const percent = Math.max(prev, Math.min(99, Math.max(8, Math.round(rawPct))));
  const dlFmt = globalThis.FashionClipImageTransfer && typeof globalThis.FashionClipImageTransfer.formatDownloadProgress === "function"
    ? globalThis.FashionClipImageTransfer.formatDownloadProgress({
        download_bytes: dlBytes,
        download_total_bytes: dlTotal,
        download_speed_bps: dlSpeed,
        download_attempt: dlAttempt
      })
    : null;
  const isDownloading = stageIndex === 3 || stageLabel === "下载中";
  return {
    status: status || "generating",
    stageIndex,
    stageLabel,
    percent,
    downloadBytes: dlBytes,
    downloadTotalBytes: dlTotal,
    downloadSpeedBps: dlSpeed,
    downloadText: isDownloading ? String(rec.download_text || (dlFmt && dlFmt.text) || "") : "",
    downloadSpeedText: isDownloading ? String(rec.download_speed_text || (dlFmt && dlFmt.speed_text) || "") : "",
    error: "",
    refunded: false,
    isRunning: true,
    isFailed: false,
    isDone: false
  };
}

function computeBatchProgress(task, pageProgressList, prevPct = 0) {
  const t = task && typeof task === "object" ? task : {};
  const items = Array.isArray(pageProgressList) ? pageProgressList : [];
  if (!items.length) return computePageProgress(t, prevPct);
  const total = items.length;
  const succeeded = items.filter(x => x.isDone).length;
  const failedItems = items.filter(x => x.isFailed);
  const refundedCount = failedItems.filter(x => x.refunded).length;
  const status = String(t.status || "").toLowerCase();

  if (status === "succeeded") {
    return {
      status: "succeeded",
      stageIndex: 4,
      stageLabel: `全部完成 (${succeeded}/${total})`,
      percent: 100,
      error: "",
      refunded: false,
      isRunning: false,
      isFailed: false,
      isDone: true
    };
  }
  if (["failed", "partial", "interrupted", "cancelled"].includes(status)) {
    const firstErr = failedItems.find(x => x.error)?.error || "部分或全部图片生成失败，可点击重试。";
    const maxStage = Math.max(0, ...items.map(x => Number(x.stageIndex || 0)));
    const pct = status === "partial"
      ? Math.round((succeeded / total) * 100)
      : Math.max(Number(prevPct || 0), Math.round(items.reduce((s, x) => s + Number(x.percent || 0), 0) / total));
    return {
      status,
      stageIndex: Math.min(3, maxStage),
      stageLabel: status === "partial" ? `部分失败 (${succeeded}/${total})` : (status === "interrupted" ? "任务已中断" : "生成失败"),
      percent: Math.min(99, Math.max(15, pct)),
      error: firstErr,
      refunded: refundedCount > 0,
      isRunning: false,
      isFailed: true,
      isDone: false
    };
  }
  const avgPct = Math.round(items.reduce((sum, x) => sum + Number(x.percent || 0), 0) / total);
  const activeItems = items.filter(x => x.isRunning);
  const activeStage = activeItems.length ? Math.max(...activeItems.map(x => Number(x.stageIndex || 0))) : 3;
  const stageNames = ["提交中", "排队中", "生图中", "下载中"];
  const percent = Math.max(Math.min(99, Number(prevPct || 0)), Math.min(99, Math.max(10, avgPct)));
  return {
    status: status || "generating",
    stageIndex: Math.max(0, Math.min(3, activeStage)),
    stageLabel: `${stageNames[Math.max(0, Math.min(3, activeStage))]} (${succeeded}/${total})`,
    percent,
    error: "",
    refunded: false,
    isRunning: true,
    isFailed: false,
    isDone: false
  };
}

function isDeterministicSubmitReject(error, submitted) {
  const errCode = String(error?.code || "");
  const errDetails = error?.details && typeof error.details === "object" ? error.details : null;
  const uncertain = errDetails?.state === "unknown"
    || /UNCERTAIN|SUBMISSION_UNKNOWN|TASK_ABANDONED|OPERATION_IN_PROGRESS|IMAGE_CPU_/i.test(errCode)
    || /^PROVIDER_HTTP_(?:408|5\d\d)$/.test(errCode)
    || (!error?.status && !errCode);
  return !submitted && !uncertain && (
    (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status))
    || (error.status === 429 && errCode === "UPSTREAM_RATE_LIMITED")
    || errDetails?.state === "failed"
    || Boolean(errDetails?.refunded)
    || [
      "TOOLBOX_PLAN_INVALID",
      "TOOLBOX_WRITER_EMPTY",
      "TOOLBOX_WRITER_FAILED",
      "PAID_OPERATION_FAILED",
      "PAID_OPERATION_INTERRUPTED",
      "OPERATION_PARAMETER_CONFLICT",
      "DIRECT_IMAGE_TASK_CANCELLED",
      "PROVIDER_FAILED",
      "PROVIDER_REJECTED",
      "PROVIDER_EMPTY_IMAGE"
    ].includes(errCode)
  );
}

async function resyncNodeRunAfterError(boardId, node, error) {
  try {
    const remote = await api.get("/canvas/boards/" + encodeURIComponent(boardId));
    if (Number.isInteger(remote?.version)) {
      store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), remote.version);
    }
    const saved = remote?.graph?.nodes?.find(n => n.id === node.id);
    if (saved?.run_id && error?.code !== "DIRECT_IMAGE_TASK_CANCELLED") {
      node.run_id = saved.run_id;
    } else {
      delete node.run_id;
    }
  } catch (_) {}
}

function watchNodeRun(boardId, node) {
  const runId = node.run_id;
  const watchKey = boardKey(boardId) + ":" + runId;
  if (activeWatchers.has(watchKey)) return activeWatchers.get(watchKey);
  node.running = true;
  if (!node.progress || !node.progress.isRunning) {
    node.progress = { status: "queued", stageIndex: 1, stageLabel: "排队中", percent: 25, error: "", refunded: false, isRunning: true, isFailed: false, isDone: false };
  }
  const promise = poller.watch(runId, task => {
    const g = store.graphs[boardId];
    const current = g?.nodes?.find(n => n.id === node.id);
    if (store.disposed || !current || current.run_id !== runId) return;
    if (store.profile?.user?.role === "admin" && task.plan_debug) {
      current.planDebug = task.plan_debug;
    }
    const alreadySettled = current.settled_run_id === runId || isSettledLocal(boardId, runId);
    const pages = Array.isArray(task.pages) ? task.pages : [];
    const pageProgList = [];
    current.pendingPages = pages.map((pg, idx) => {
      const cacheKey = runId + ":" + String(pg.id || idx);
      const prevPgPct = progressCache.get(cacheKey) || 0;
      const prog = computePageProgress(pg, prevPgPct);
      progressCache.set(cacheKey, prog.isRunning ? prog.percent : (prog.isDone ? 100 : 0));
      pageProgList.push(prog);
      return {
        index: idx,
        runId,
        pageId: pg.id,
        title: pg.title || (pages.length > 1 ? `变体 #${idx + 1}` : "AI 生成图"),
        progress: prog,
        done: Boolean(pg.image_url),
        failed: prog.isFailed
      };
    });
    if (!alreadySettled) {
      const coverTplForPost = current.type === "template" && current.templateKind === "cover"
        ? findCoverTemplateById(current.templateId)
        : null;
      pages.forEach((pg, idx) => {
        if (!pg.image_url) return;
        const outId = "output-" + runId + "-" + idx;
        if (!g.nodes.some(n => n.id === outId)) {
          const pos = computeSlotPos(g, current, runId, idx, pages.length);
          const cleanSrc = current.type === "image"
            ? current.img
            : current.type === "mask"
              ? (g.edges.filter(e => e.to === current.id).map(e => g.nodes.find(x => x.id === e.from)).find(x => x?.type === "image")?.img || pg.source_image_url)
              : pg.source_image_url;
          const outNode = {
            id: outId,
            type: "image",
            title: pg.title || ((current.type === "mask" || current.type === "image") ? "局部精修图" : "AI 生成图"),
            tag: coverTplForPost ? "AI融合套版" : (current.type === "image" ? "局部精修" : "AI 生成图"),
            generated: true,
            x: pos.x,
            y: pos.y,
            img: safeUrl(pg.image_url),
            ...(cleanSrc ? { sourceImg: safeUrl(cleanSrc) } : {})
          };
          g.nodes.push(outNode);
          g.edges.push({ from: current.id, to: outId });
          if (coverTplForPost?.blank) {
            renderCoverComposite(coverTplForPost, pg.image_url, {
              size: current.coverSize || "1440×1440",
              fit: current.coverFit || coverTplForPost.photoLayout?.fit || "cover"
            }).then(blob => saveBlob(blob)).then(savedRef => {
              outNode.img = safeUrl(savedRef);
              emit("render-canvas");
              saveBoard(boardId).catch(() => {});
            }).catch(() => {});
          }
        }
      });
    }
    const prevBatchPct = progressCache.get(runId) || Number(current.progress?.percent || 20);
    const nextProgress = computeBatchProgress(task, pageProgList, prevBatchPct);
    progressCache.set(runId, nextProgress.isRunning ? nextProgress.percent : (nextProgress.isDone ? 100 : 0));
    const isRunning = ["queued", "generating"].includes(task.status);
    current.running = isRunning;
    if (!alreadySettled || isRunning) {
      current.progress = nextProgress;
    } else {
      delete current.progress;
    }
    if (!isRunning) {
      current.pendingPages = [];
      current.settled_run_id = runId;
      markSettledRunLocal(boardId, runId);
      refreshAccountCredits().catch(() => {});
      if (!alreadySettled) {
        if (nextProgress.isFailed && current.type === "image") {
          toast(`${nextProgress.error || "局部精修失败"}${nextProgress.refunded ? " · 已自动退分" : ""}`, "err");
        }
        saveBoard(boardId).catch(() => {});
      }
    }
    emit("render-canvas");
    emit("queue-change", store.queueStatus);
  }).catch(error => {
    const g = store.graphs[boardId];
    const current = g?.nodes?.find(n => n.id === node.id);
    if (current) {
      current.running = false;
      current.pendingPages = [];
      current.progress = {
        status: "failed",
        stageIndex: Number(current.progress?.stageIndex || 0),
        stageLabel: error.status === 404 ? "任务不存在" : "状态异常",
        percent: Math.max(15, Number(current.progress?.percent || 20)),
        error: error.message || "无法获取任务进度",
        refunded: false,
        isRunning: false,
        isFailed: true,
        isDone: false
      };
      if (error.status === 404) {
        current.settled_run_id = runId;
        markSettledRunLocal(boardId, runId);
      }
    }
    emit("render-canvas");
  }).finally(() => {
    activeWatchers.delete(watchKey);
    const g = store.graphs[boardId];
    const current = g?.nodes?.find(n => n.id === node.id);
    if (current && current.run_id === runId && current.running) {
      current.running = false;
      current.pendingPages = [];
      if (current.progress?.isRunning) {
        current.progress = { ...current.progress, isRunning: false };
      }
      emit("render-canvas");
    }
    refreshQueueStatus().catch(() => {});
  });
  activeWatchers.set(watchKey, promise);
  return promise;
}

/** Fire any prompt / mask / template node concurrently without locking other nodes on the board. */
export async function runCanvasNode(nodeId, boardId = store.activeBoardId) {
  const g = store.graphs[boardId];
  const node = g?.nodes?.find(n => n.id === nodeId);
  const submitKey = boardKey(boardId) + ":" + nodeId;
  if (!g || !node || node.running || submittingNodes.has(submitKey)) return;

  const upImgs = (g.edges || [])
    .filter(e => e.to === node.id)
    .map(e => g.nodes.find(n => n.id === e.from))
    .filter(n => n && n.type === "image" && n.img);

  if (node.type === "copywriting") {
    const brief = String(node.prompt || "").trim();
    const draftName = String(store.productDraft?.product_name || "").trim();
    if (!upImgs.length && !brief && !draftName) {
      toast("请至少连接 1 张商品参考图，或填写补充描述后再生成文案。", "warn");
      return;
    }
    submittingNodes.add(submitKey);
    node.running = true;
    node.progress = { status: "generating", stageLabel: "AI 识图写文案中", percent: 42, error: "", isRunning: true, isFailed: false, isDone: false };
    emit("render-canvas");
    emit("queue-change", store.queueStatus);
    try {
      const uploadedRefs = upImgs.length
        ? await Promise.all(upImgs.slice(0, 6).map(n => prepareForUpload(n.img)))
        : [];
      await saveBoard(boardId);
      const mode = node.copyMode === "social" ? "social" : "listing";
      const language = node.copyLanguage || "中文";
      const productContext = store.productDraft ? serializeProductDraftForGraph(store.productDraft) : null;
      const result = await api.post("/canvas/boards/" + encodeURIComponent(boardId) + "/copywriting", {
        version: Number(store.versions[boardId] || 1),
        node_id: node.id,
        client_operation_id: uid("cw"),
        reference_images: uploadedRefs,
        mode,
        target_platform: "1688",
        language,
        brief,
        product_context: productContext
      });
      if (Number.isInteger(result?.version)) {
        store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), result.version);
      }
      node.copyResult = null;
      node.running = false;
      node.progress = { status: "succeeded", stageLabel: "文案已生成", percent: 100, error: "", isRunning: false, isFailed: false, isDone: true };
      const textNode = result?.copywriting
        ? spawnTextOutputNode(g, node, result.copywriting, { mode, language })
        : null;
      if (textNode) {
        g.selectedNodeId = textNode.id;
        g.selectedNodeIds = [textNode.id];
      }
      emit("render-canvas");
      emit("queue-change", store.queueStatus);
      saveBoard(boardId).catch(() => {});
      refreshAccountCredits().catch(() => {});
      toast("文案已生成并连接至右侧文字节点", "ok");
    } catch (error) {
      node.running = false;
      node.progress = {
        status: "failed",
        stageLabel: "生成失败",
        percent: 15,
        error: error.message || "文案生成失败，请重试。",
        refunded: Boolean(error?.details?.refunded),
        isRunning: false,
        isFailed: true,
        isDone: false
      };
      emit("render-canvas");
      emit("queue-change", store.queueStatus);
      refreshAccountCredits().catch(() => {});
      toast(error.message || "文案生成失败", "err");
    } finally {
      submittingNodes.delete(submitKey);
    }
    return;
  }

  if (node.type === "mask") {
    if (upImgs.length !== 1) { toast("精修节点需要且仅支持连接 1 张输入图片。", "warn"); return; }
    const hasWhite = Boolean(node.whiteBg) || node.maskSubMode === "white_bg";
    const hasPrompt = Boolean(String(node.prompt || "").trim());
    const hasResize = Boolean(node.ratio && node.maskSubMode === "resize");
    if (!hasWhite && !hasPrompt && !hasResize && !node.maskAssetUrl) {
      toast("请填写精修指令，或开启白底 / 打开画板标注。", "warn");
      return;
    }
  } else {
    if (!upImgs.length) { toast("请先连接 1~6 张参考图片。", "warn"); return; }
    if (upImgs.length > 6) { toast("单个节点最多连接 6 张参考图。", "warn"); return; }
  }
  if (node.type === "prompt" && !String(node.prompt || "").trim()) {
    toast("请先输入生图提示词。", "warn");
    return;
  }

  let selectedTplPages = [];
  let activeCoverTpl = null;
  const tplKind = node.type === "template" ? (node.templateKind || "cover") : "";
  if (node.type === "template" && (tplKind === "cover" || tplKind === "sku")) {
    activeCoverTpl = findCoverTemplateById(node.templateId);
    if (!activeCoverTpl || !activeCoverTpl.blank) {
      toast("请先选择已配置的店铺和材质套版模板。", "warn");
      return;
    }
    // Instant local 0-credit Canvas compositing for Direct Main-Cover & SKU Templates!
    if (tplKind === "sku" || !node.coverUseAi) {
      submittingNodes.add(submitKey);
      node.running = true;
      node.progress = { status: "generating", stageLabel: "套版合成中", percent: 55, error: "", isRunning: true, isFailed: false, isDone: false };
      emit("render-canvas");
      try {
        const localRunId = uid("cover");
        const rendered = await Promise.all(upImgs.map(async (srcNode, idx) => {
          const blob = tplKind === "sku"
            ? await renderSkuComposite(activeCoverTpl, srcNode.img, {
                size: node.coverSize || "1440×1440",
                fit: node.coverFit || "cover",
                style: node.skuStyle || "",
                color: node.skuColor || "",
                skuSize: node.skuSize || "",
                charmSize: node.skuCharmSize || ""
              })
            : await renderCoverComposite(activeCoverTpl, srcNode.img, {
                size: node.coverSize || "1440×1440",
                fit: node.coverFit || activeCoverTpl.photoLayout?.fit || "cover"
              });
          const savedRef = await saveBlob(blob);
          return { srcNode, savedRef, idx };
        }));
        rendered.forEach(({ srcNode, savedRef, idx }) => {
          const outId = "output-" + localRunId + "-" + idx;
          const pos = computeSlotPos(g, node, localRunId, idx, rendered.length);
          const stem = tplKind === "sku"
            ? ([node.skuStyle, node.skuColor, node.skuSize].filter(Boolean).join("_") || activeCoverTpl.name)
            : `${srcNode.title || activeCoverTpl.name} · 主图`;
          g.nodes.push({
            id: outId,
            type: "image",
            title: stem,
            tag: tplKind === "sku" ? "SKU 套版" : "主图套版",
            generated: true,
            x: pos.x,
            y: pos.y,
            img: safeUrl(savedRef),
            sourceImg: safeUrl(srcNode.img)
          });
          g.edges.push({ from: node.id, to: outId });
        });
        node.running = false;
        node.progress = { status: "succeeded", stageLabel: "套版完成", percent: 100, error: "", isRunning: false, isFailed: false, isDone: true };
        emit("render-canvas");
        saveBoard(boardId).catch(() => {});
        toast(`已完成 ${rendered.length} 张${tplKind === "sku" ? " SKU " : "主图"}套版合成（0 积分）`, "ok");
      } catch (err) {
        node.running = false;
        node.progress = { status: "failed", stageLabel: "套版失败", percent: 20, error: err.message || "套版合成失败", isRunning: false, isFailed: true, isDone: false };
        emit("render-canvas");
        toast(err.message || "套版合成失败", "err");
      } finally {
        submittingNodes.delete(submitKey);
      }
      return;
    }
  } else if (node.type === "template") {
    const tpl = store.templates.find(t => t.id === node.templateId) || store.scenes.find(s => s.id === node.templateId);
    if (!tpl) { toast("请先选择一个分镜套图模板。", "warn"); return; }
    const allPages = Array.isArray(tpl.pages) ? tpl.pages : [{ id: tpl.id, purpose: tpl.name, reference_image: tpl.reference_image, prompt: tpl.prompt }];
    const wanted = Array.isArray(node.selectedPages) ? new Set(node.selectedPages.map(String)) : null;
    selectedTplPages = wanted ? allPages.filter((pg, idx) => wanted.has(String(pg.id || idx)) || wanted.has(String(idx))) : allPages;
    if (!selectedTplPages.length) { toast("请至少勾选 1 张套图子页面。", "warn"); return; }
  }

  submittingNodes.add(submitKey);
  const alwaysPlan = node.type === "prompt" && store.rates.canvas_plan_always !== false;
  const expectedCount = node.type === "mask"
    ? 1
    : (node.type === "template" && tplKind === "cover")
      ? upImgs.length
      : node.type === "template"
        ? selectedTplPages.length
        : Math.max(1, Math.min(10, Number(node.variants || 1)));
  const isOneToOne = !alwaysPlan && node.type === "prompt" && Boolean(node.oneToOne);
  const willPlan = node.type === "prompt" && (alwaysPlan || (expectedCount > 1 && !isOneToOne));
  const initialStageLabel = willPlan ? "推理中" : "上传中";
  node.running = true;
  node.progress = { status: "submitting", stageIndex: 0, stageLabel: initialStageLabel, percent: 15, error: "", refunded: false, isRunning: true, isFailed: false, isDone: false };
  node.pendingPages = (alwaysPlan && node.type === "prompt") ? [] : Array.from({ length: expectedCount }, (_, idx) => {
    const refTitle = node.type === "mask"
      ? (node.whiteBg || node.maskSubMode === "white_bg" ? "纯白底精修" : "局部精修")
      : (isOneToOne && upImgs.length > 1 ? `1对1 · 图#${(idx % upImgs.length) + 1}` : (expectedCount > 1 ? `画布变体 #${idx + 1}` : "画布衍生图"));
    return {
      index: idx,
      runId: "",
      title: (node.type === "template" && tplKind === "cover")
        ? `${activeCoverTpl?.name || "主图套版"} #${idx + 1}`
        : node.type === "template"
          ? (selectedTplPages[idx]?.purpose || `分镜 #${idx + 1}`)
          : refTitle,
      progress: { stageIndex: 0, stageLabel: initialStageLabel, percent: 15, isRunning: true, isFailed: false },
      done: false
    };
  });
  emit("render-canvas");
  emit("queue-change", store.queueStatus);

  const storageRunKey = "fc-standalone-run:" + submitKey;
  let submitted = false;
  try {
    // Upload user references, mask overlay, and template/cover reference images concurrently (deduped by SHA-256).
    const [uploadedRefs, uploadedMask, templateRefMap] = await Promise.all([
      Promise.all(upImgs.map(n => prepareForUpload(n.img))),
      (node.type === "mask" && node.maskAssetUrl) ? prepareForUpload(node.maskAssetUrl) : Promise.resolve(""),
      (async () => {
        if (node.type !== "template") return {};
        if (tplKind === "cover" && activeCoverTpl) {
          const refKey = String(activeCoverTpl.example || activeCoverTpl.blank || "").trim();
          if (!refKey) return {};
          return { [refKey]: await prepareForUpload(refKey) };
        }
        const uniqueRefs = [...new Set(selectedTplPages.map(pg => String(pg.reference_image || "").trim()).filter(Boolean))];
        const pairs = await Promise.all(uniqueRefs.map(async rawRef => [rawRef, await prepareForUpload(rawRef)]));
        return Object.fromEntries(pairs);
      })()
    ]);

    await saveBoard(boardId);
    const clientBatchId = localStorage.getItem(storageRunKey) || uid("batch");
    localStorage.setItem(storageRunKey, clientBatchId);

    const payload = {
      node_id: node.id,
      version: Number(store.versions[boardId] || 1),
      client_batch_id: clientBatchId,
      reference_images: uploadedRefs,
      ...(uploadedMask ? { mask_asset_url: uploadedMask } : {}),
      ...(Object.keys(templateRefMap).length ? { template_ref_urls: templateRefMap } : {})
    };
    const result = await api.post("/canvas/boards/" + encodeURIComponent(boardId) + "/runs", payload);
    submitted = true;
    node.run_id = result.task.id;
    if (store.profile?.user?.role === "admin" && result.task?.plan_debug) {
      node.planDebug = result.task.plan_debug;
    }
    if (Number.isInteger(result.version)) {
      store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), result.version);
    }
    if (result.queue_status) store.queueStatus = result.queue_status;
    persistedSig.set(boardKey(boardId), graphSig(g));
    if (Array.isArray(result.task?.pages) && result.task.pages.length) {
      const pageProgs = [];
      node.pendingPages = result.task.pages.map((pg, idx) => {
        const prog = computePageProgress(pg, 0);
        progressCache.set(result.task.id + ":" + String(pg.id || idx), prog.isRunning ? prog.percent : (prog.isDone ? 100 : 0));
        pageProgs.push(prog);
        return {
          index: idx,
          runId: result.task.id,
          pageId: pg.id,
          title: pg.title || (result.task.pages.length > 1 ? `变体 #${idx + 1}` : "AI 生成图"),
          progress: prog,
          done: Boolean(pg.image_url),
          failed: prog.isFailed
        };
      });
      node.progress = computeBatchProgress(result.task, pageProgs, 25);
      progressCache.set(result.task.id, node.progress.percent);
    }
    emit("render-canvas");
    emit("queue-change", store.queueStatus);
    if (result.plan_billing) refreshAccountCredits().catch(() => {});
    submittingNodes.delete(submitKey);
    await watchNodeRun(boardId, node);
    localStorage.removeItem(storageRunKey);
  } catch (error) {
    submittingNodes.delete(submitKey);
    node.running = false;
    node.pendingPages = [];
    if (isDeterministicSubmitReject(error, submitted) || (submitted && node.run_id && completedRuns.has(node.run_id))) {
      localStorage.removeItem(storageRunKey);
    }
    node.progress = {
      status: "failed",
      stageIndex: Number(node.progress?.stageIndex || 0),
      stageLabel: "生成失败",
      percent: Math.max(15, Number(node.progress?.percent || 15)),
      error: error.message || "生图请求失败，请重试。",
      refunded: Boolean(error?.details?.refunded),
      isRunning: false,
      isFailed: true,
      isDone: false
    };
    await resyncNodeRunAfterError(boardId, node, error);
    refreshAccountCredits().catch(() => {});
    emit("render-canvas");
    toast(error.message || "生图失败", "err");
  }
}

export async function runDirectRetouch(imageNodeId, maskPayload, boardId = store.activeBoardId) {
  const g = store.graphs[boardId];
  const node = g?.nodes?.find(n => n.id === imageNodeId && n.type === "image");
  const submitKey = boardKey(boardId) + ":" + imageNodeId + ":retouch";
  if (!g || !node || !node.img) { toast("找不到待精修图片", "warn"); return; }
  if (node.running || submittingNodes.has(submitKey)) { toast("该图正在精修中…", "warn"); return; }

  const p = maskPayload || {};
  if (!p.whiteBg && p.maskSubMode !== "white_bg" && !String(p.prompt || "").trim() && !p.maskAssetUrl && p.maskSubMode !== "resize") {
    toast("请涂抹标注、选择白底或输入修改要求", "warn");
    return;
  }

  const subMode = p.maskSubMode || (p.whiteBg ? "white_bg" : "annotate");
  const subLabel = MASK_SUB_LABELS[subMode] || "局部精修";
  const initialTitle = node.title && node.title !== subLabel && node.title !== "局部精修"
    ? `${subLabel} · ${String(node.title).slice(0, 36)}`
    : subLabel;

  submittingNodes.add(submitKey);
  node.running = true;
  node.progress = { status: "submitting", stageIndex: 0, stageLabel: "上传中", percent: 15, error: "", refunded: false, isRunning: true, isFailed: false, isDone: false };
  node.pendingPages = [{
    index: 0,
    runId: "",
    title: initialTitle,
    progress: { stageIndex: 0, stageLabel: "上传中", percent: 15, isRunning: true, isFailed: false },
    done: false
  }];
  emit("render-canvas");
  emit("queue-change", store.queueStatus);

  const storageRunKey = "fc-standalone-retouch:" + submitKey;
  let submitted = false;
  try {
    const [uploadedRef, uploadedMask] = await Promise.all([
      prepareForUpload(node.img),
      p.maskAssetUrl ? prepareForUpload(p.maskAssetUrl) : Promise.resolve("")
    ]);
    await saveBoard(boardId);
    const clientBatchId = localStorage.getItem(storageRunKey) || uid("batch");
    localStorage.setItem(storageRunKey, clientBatchId);
    const directMask = {
      maskSubMode: subMode,
      whiteBg: Boolean(p.whiteBg),
      maskResizeStrategy: p.maskResizeStrategy || "outpaint",
      prompt: String(p.prompt || "").trim(),
      ...(p.ratio ? { ratio: p.ratio } : {}),
      ...(Array.isArray(p.maskPins) && p.maskPins.length ? { maskPins: p.maskPins } : {})
    };
    const result = await api.post("/canvas/boards/" + encodeURIComponent(boardId) + "/runs", {
      node_id: node.id,
      version: Number(store.versions[boardId] || 1),
      client_batch_id: clientBatchId,
      reference_images: [uploadedRef],
      ...(uploadedMask ? { mask_asset_url: uploadedMask } : {}),
      direct_mask: directMask
    });
    submitted = true;
    node.run_id = result.task.id;
    if (Number.isInteger(result.version)) {
      store.versions[boardId] = Math.max(Number(store.versions[boardId] || 1), result.version);
    }
    if (result.queue_status) store.queueStatus = result.queue_status;
    persistedSig.set(boardKey(boardId), graphSig(g));
    if (Array.isArray(result.task?.pages) && result.task.pages.length) {
      const pageProgs = [];
      node.pendingPages = result.task.pages.map((pg, idx) => {
        const prog = computePageProgress(pg, 0);
        progressCache.set(result.task.id + ":" + String(pg.id || idx), prog.isRunning ? prog.percent : (prog.isDone ? 100 : 0));
        pageProgs.push(prog);
        return {
          index: idx,
          runId: result.task.id,
          pageId: pg.id,
          title: pg.title || initialTitle,
          progress: prog,
          done: Boolean(pg.image_url),
          failed: prog.isFailed
        };
      });
      node.progress = computeBatchProgress(result.task, pageProgs, 25);
      progressCache.set(result.task.id, node.progress.percent);
    }
    emit("render-canvas");
    emit("queue-change", store.queueStatus);
    submittingNodes.delete(submitKey);
    await watchNodeRun(boardId, node);
    localStorage.removeItem(storageRunKey);
  } catch (error) {
    submittingNodes.delete(submitKey);
    node.running = false;
    node.pendingPages = [];
    if (isDeterministicSubmitReject(error, submitted) || (submitted && node.run_id && completedRuns.has(node.run_id))) {
      localStorage.removeItem(storageRunKey);
    }
    node.progress = {
      status: "failed",
      stageIndex: Number(node.progress?.stageIndex || 0),
      stageLabel: "精修失败",
      percent: Math.max(15, Number(node.progress?.percent || 15)),
      error: error.message || "精修提交失败",
      refunded: Boolean(error?.details?.refunded),
      isRunning: false,
      isFailed: true,
      isDone: false
    };
    await resyncNodeRunAfterError(boardId, node, error);
    refreshAccountCredits().catch(() => {});
    emit("render-canvas");
    toast(error.message || "精修提交失败", "err");
  }
}

export async function exportImagesAsZip(imageNodes) {
  const list = (Array.isArray(imageNodes) ? imageNodes : []).filter(n => n && n.type === "image" && n.img);
  if (!list.length) { toast("画布上暂无可导出的图片。", "warn"); return; }
  toast(`正在打包 ${list.length} 张高清图片…`);
  const usedNames = new Map();
  const entries = [];
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    const blob = await getBlob(n.img);
    if (!blob) continue;
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[blob.type] || "png";
    const stem = String(n.title || `图片_${i + 1}`).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 42);
    const count = (usedNames.get(stem) || 0) + 1;
    usedNames.set(stem, count);
    const filename = count > 1 ? `${stem}_${count}.${ext}` : `${stem}.${ext}`;
    const crc = await crc32Blob(blob);
    entries.push({ name: filename, blob, crc32: crc });
  }
  if (!entries.length) { toast("未能读取到图片数据。", "err"); return; }
  const zipBlob = createLocalZip(entries);
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `星绘自由画布-${entries.length}张-${new Date().toISOString().slice(0, 10)}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  toast(`已导出 ${entries.length} 张图片压缩包`, "ok");
}

export function stopAllPolling() {
  poller.stop();
}
