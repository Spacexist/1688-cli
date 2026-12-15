const fs = require("node:fs");
const path = require("node:path");
const { getTenantContext } = require("../db/tenant-context");
const { DEFAULT_IMAGE_QUEUE_SETTINGS } = require("../db/sqlite");

const BUILTIN_SCENE_TEMPLATES_PATH = path.resolve(__dirname, "..", "scene-templates.json");
const BUILTIN_COVER_TEMPLATES_PATH = path.resolve(__dirname, "..", "cover-templates.json");

const CANVAS_WHITE_BG_INSTRUCTION = "将图片背景替换为纯净纯白色（#FFFFFF）电商白底，严格保留商品主体真实结构、颜色、材质、纹理与细节，仅保留极轻微柔和的自然接触阴影，无多余杂物、无边框或水印。";
const CANVAS_REMOVE_WHITE_INSTRUCTION = "将图片背景完全移除并替换为纯净纯白色（#FFFFFF）电商白底。严格保留当前商品主体的真实形状、结构、款式、颜色、材质纹理、图案、Logo、文字和数量比例，不得重新设计或裁切商品；去除所有原图杂物、人物、手部或非商品道具，仅在商品底部保留极轻微、自然柔和的地面接触阴影，无边框、无水印、无新增文字。";
const CANVAS_ANNOTATE_INSTRUCTION = "图中彩色荧光涂抹/画笔/框选标记区域为目标修改位置。请严格按照用户要求仅在该标记区域内进行修改，保持标记区域外的商品主体、轮廓、颜色、材质、背景和文字完全不变，并在最终成图中彻底清除所有彩色标记线与色块。";
const CANVAS_ERASE_INSTRUCTION = "彻底擦除并移除图中被红色半透明涂抹覆盖的所有物体、文字、水印、标签或杂物，同时彻底清除红色涂抹标记本身，并根据周围真实背景纹理、光线与透视自然无缝补全被擦除区域。严禁修改未涂抹区域的商品主体、轮廓、颜色、材质与任何其他细节。";
const CANVAS_OUTPAINT_INSTRUCTION = "严格保持画面中间原图商品与已有内容完全不变，仅自然向外扩展并无缝补全原图四周的空白留白区域，延续原图的光线、材质、透视与背景风格，彻底消除留白边和接缝，不要拉伸变形或裁切中间商品。";
const CANVAS_REFRAME_INSTRUCTION = "按目标画幅比例重新构图，100% 保持原图商品外观、结构、颜色、材质、文字与比例真实一致，自然延伸并协调背景画面，不要拉伸变形或裁切商品主体。";
const CANVAS_PIN_COMMENT_HEADER = "请严格保持原图商品主体、结构、颜色、材质、比例与未提及区域不变，仅针对图中带有红色编号圆标的位置逐项执行以下修改，并在生成结果中彻底移除所有编号圆标与标记：";
const CANVAS_ONE_TO_ONE_INSTRUCTION = "【1对1单图独立创作】请严格仅基于当前提供给你的这一张参考图独立改图或重新构图，严格保留本图商品的真实外观结构、颜色、材质、数量与配件关系，绝不混入或虚构其他参考图中的元素，独立输出一张完整高质量成图。";
const CANVAS_SINGLE_IMAGE_GUARD = "【单图输出铁律】本次调用只允许输出 1 张完整、满画幅的独立单图成图；严禁把多张参考图拼贴在同一个画面中，严禁出现多格分屏、九宫格、上下/左右拼接或画中画对比拼图。";

const MASK_SUB_MODE_LABELS = {
  auto: "画布精修",
  white_bg: "一键白底",
  annotate: "涂抹标注",
  comment: "评论标注",
  erase: "智能擦除",
  resize: "扩图/改比例"
};

let cachedBuiltinSceneCatalog = null;
function loadBuiltinSceneCatalog() {
  if (cachedBuiltinSceneCatalog) return cachedBuiltinSceneCatalog;
  try {
    if (fs.existsSync(BUILTIN_SCENE_TEMPLATES_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(BUILTIN_SCENE_TEMPLATES_PATH, "utf8"));
      cachedBuiltinSceneCatalog = {
        packs: Array.isArray(parsed.packs) ? parsed.packs : [],
        scenes: Array.isArray(parsed.scenes) ? parsed.scenes : []
      };
      return cachedBuiltinSceneCatalog;
    }
  } catch (_) {}
  return { packs: [], scenes: [] };
}

let cachedBuiltinCoverCatalog = null;
function loadBuiltinCoverCatalog() {
  if (cachedBuiltinCoverCatalog) return cachedBuiltinCoverCatalog;
  try {
    if (fs.existsSync(BUILTIN_COVER_TEMPLATES_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(BUILTIN_COVER_TEMPLATES_PATH, "utf8"));
      cachedBuiltinCoverCatalog = {
        stores: Array.isArray(parsed.stores) ? parsed.stores : [],
        coverMaterials: Array.isArray(parsed.coverMaterials) ? parsed.coverMaterials : [],
        skuMaterials: Array.isArray(parsed.skuMaterials) ? parsed.skuMaterials : [],
        mainTemplates: Array.isArray(parsed.mainTemplates) ? parsed.mainTemplates : [],
        skuTemplates: Array.isArray(parsed.skuTemplates) ? parsed.skuTemplates : []
      };
      return cachedBuiltinCoverCatalog;
    }
  } catch (_) {}
  return { stores: [], coverMaterials: [], skuMaterials: [], mainTemplates: [], skuTemplates: [] };
}

function fail(message, status = 400, code = "CANVAS_BOARD_INVALID") {
  return Object.assign(new Error(message), { statusCode: status, code });
}

function stripMaskSystemInstructions(text) {
  let s = String(text || "").trim();
  if (!s) return "";
  if (s.startsWith(CANVAS_PIN_COMMENT_HEADER)) {
    const idx = s.indexOf("全局补充要求：");
    return idx >= 0 ? s.slice(idx + "全局补充要求：".length).trim() : "";
  }
  const wrappers = [
    { prefix: CANVAS_ANNOTATE_INSTRUCTION, marker: "用户修改要求：" },
    { prefix: CANVAS_ERASE_INSTRUCTION, marker: "用户补充要求：" },
    { prefix: CANVAS_OUTPAINT_INSTRUCTION, marker: "用户补充要求：" },
    { prefix: CANVAS_REFRAME_INSTRUCTION, marker: "用户补充要求：" }
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const { prefix, marker } of wrappers) {
      if (s === prefix) { s = ""; changed = true; break; }
      if (s.startsWith(prefix)) {
        s = s.slice(prefix.length).trim();
        if (s.startsWith(marker)) s = s.slice(marker.length).trim();
        changed = true;
      }
    }
    for (const whiteInst of [CANVAS_WHITE_BG_INSTRUCTION, CANVAS_REMOVE_WHITE_INSTRUCTION]) {
      if (s === whiteInst) { s = ""; changed = true; }
      else if (s.endsWith(whiteInst)) {
        s = s.slice(0, -whiteInst.length).trim();
        changed = true;
      }
    }
  }
  return s;
}

function buildMaskPageSpec(node) {
  const subMode = String(node?.maskSubMode || (node?.whiteBg ? "white_bg" : "auto"));
  const subLabel = MASK_SUB_MODE_LABELS[subMode] || "画布精修";
  const useWhiteBg = Boolean(node?.whiteBg) || subMode === "white_bg";
  const rawPrompt = stripMaskSystemInstructions(node?.prompt || "");
  const validPins = Array.isArray(node?.maskPins)
    ? node.maskPins.filter(pin => pin && String(pin.comment || "").trim())
    : [];
  const hasMaskAsset = Boolean(node?.maskAssetUrl);
  let effectivePrompt = rawPrompt;

  if (subMode === "comment" && validPins.length) {
    const pinLines = validPins.map((pin, idx) =>
      `- 标记 #${idx + 1}（坐标约 x=${Math.round(Number(pin.x || 0) * 100)}%, y=${Math.round(Number(pin.y || 0) * 100)}%）：${String(pin.comment || "").trim()}`
    );
    const pinParts = [CANVAS_PIN_COMMENT_HEADER, pinLines.join("\n")];
    if (rawPrompt) pinParts.push("全局补充要求：" + rawPrompt);
    effectivePrompt = pinParts.join("\n\n");
  } else if (subMode === "erase") {
    if (hasMaskAsset || !rawPrompt) {
      effectivePrompt = rawPrompt
        ? `${CANVAS_ERASE_INSTRUCTION}\n\n用户补充要求：${rawPrompt}`
        : CANVAS_ERASE_INSTRUCTION;
    }
  } else if (subMode === "annotate" && hasMaskAsset) {
    effectivePrompt = rawPrompt
      ? `${CANVAS_ANNOTATE_INSTRUCTION}\n\n用户修改要求：${rawPrompt}`
      : CANVAS_ANNOTATE_INSTRUCTION;
  } else if (subMode === "resize" && node?.ratio) {
    const resizeBase = (hasMaskAsset && node?.maskResizeStrategy !== "reframe")
      ? CANVAS_OUTPAINT_INSTRUCTION
      : `${CANVAS_REFRAME_INSTRUCTION}（目标画幅比例 ${node.ratio}）`;
    effectivePrompt = rawPrompt
      ? `${resizeBase}\n\n用户补充要求：${rawPrompt}`
      : resizeBase;
  }

  if (!effectivePrompt && useWhiteBg) {
    effectivePrompt = CANVAS_WHITE_BG_INSTRUCTION;
  } else if (effectivePrompt && useWhiteBg && !/纯白|white|#FFFFFF/i.test(effectivePrompt)) {
    effectivePrompt = effectivePrompt + "\n\n" + CANVAS_WHITE_BG_INSTRUCTION;
  }
  if (!effectivePrompt && node?.ratio) {
    effectivePrompt = `按目标画幅比例 ${node.ratio} 重新构图或自然扩展画面，100% 保持原图商品外观与主体一致。`;
  }
  const purpose = `${subLabel}${node?.title && node.title !== subLabel && node.title !== "局部精修" ? " · " + String(node.title).slice(0, 36) : ""}`;
  const page = { purpose, prompt: effectivePrompt };
  if (useWhiteBg) page.background = "opaque";
  return { subMode, subLabel, useWhiteBg, effectivePrompt, page };
}

function buildDirectCanvasPages({ basePrompt, variantCount, refsCount, isOneToOne, useWhiteBg, plannedShots, alwaysPlan = false }) {
  const usePlanned = (!isOneToOne || alwaysPlan) && Array.isArray(plannedShots) && plannedShots.length > 0;
  const pageTotal = usePlanned ? plannedShots.length : variantCount;

  return Array.from({ length: pageTotal }, (_, idx) => {
    const refNum = (idx % refsCount) + 1;
    const round = Math.floor(idx / refsCount) + 1;
    const planned = usePlanned ? (plannedShots[idx] || plannedShots[idx % plannedShots.length]) : null;
    const purpose = !usePlanned && isOneToOne && refsCount > 1
      ? (variantCount > refsCount ? `1对1 · 图#${refNum}-${round}` : `1对1 · 图#${refNum}`)
      : planned
        ? String(planned.purpose || (pageTotal > 1 ? `画布变体 #${idx + 1}` : "画布衍生图")).slice(0, 120)
        : (pageTotal > 1 ? `画布变体 #${idx + 1}` : "画布衍生图");

    const promptParts = [];
    if (!usePlanned && isOneToOne) promptParts.push(CANVAS_ONE_TO_ONE_INSTRUCTION);
    if (planned) {
      promptParts.push(String(planned.prompt || "").trim() || basePrompt);
    } else {
      promptParts.push(basePrompt);
    }
    const wantsCollage = pageTotal === 1
      ? /拼图|九宫格|四宫格|六宫格|拼贴|分格|collage|grid/i.test(basePrompt)
      : /拼图|九宫格|四宫格|六宫格|拼贴|分格|collage|grid/i.test(String(planned?.purpose || "") + "\n" + String(planned?.prompt || ""));
    if (!wantsCollage) promptParts.push(CANVAS_SINGLE_IMAGE_GUARD);
    if (useWhiteBg) promptParts.push(CANVAS_WHITE_BG_INSTRUCTION);
    const page = { purpose, prompt: promptParts.join("\n\n") };
    if (Array.isArray(planned?.reference_images) && planned.reference_images.length) {
      page.reference_images = planned.reference_images.slice();
    }
    if (useWhiteBg) page.background = "opaque";
    return page;
  });
}

function collectConnectedRefNodes(graph, nodeId) {
  return (graph.edges || [])
    .filter(e => e.to === nodeId)
    .map(e => (graph.nodes || []).find(n => n.id === e.from))
    .filter(n => n && n.type === "image" && n.img);
}

function canvasExecutionSignature(node, refs) {
  return JSON.stringify({
    type: String(node?.type || ""),
    prompt: (node?.type === "prompt" || node?.type === "mask") ? String(node.prompt || "").trim() : "",
    planMode: node?.type === "prompt" ? String(node.planMode || "auto") : "",
    templateId: node?.type === "template" ? String(node.templateId || "") : "",
    templateKind: node?.type === "template" ? String(node.templateKind || "cover") : "",
    coverUseAi: node?.type === "template" ? Boolean(node.coverUseAi) : false,
    selectedPages: node?.type === "template" && Array.isArray(node.selectedPages) ? node.selectedPages : null,
    ratio: String(node?.ratio || (node?.type === "mask" ? "auto" : "1:1")),
    variants: node?.type === "prompt"
      ? Math.max(1, Math.min(10, Number.isInteger(Number(node.variants)) ? Number(node.variants) : 1))
      : 0,
    whiteBg: Boolean(node?.whiteBg),
    oneToOne: Boolean(node?.oneToOne),
    maskSubMode: node?.type === "mask" ? String(node.maskSubMode || "auto") : "",
    maskAssetUrl: node?.type === "mask" ? String(node.maskAssetUrl || "") : "",
    refs: Array.isArray(refs) ? refs.map(r => String(r || "")) : []
  });
}

function stripNodeReasoningFields(graph) {
  if (!graph || !Array.isArray(graph.nodes)) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map(node => {
      if (!node || typeof node !== "object") return node;
      if (!Object.hasOwn(node, "replySummary") && !Object.hasOwn(node, "planDebug")) return node;
      const { replySummary: _dropSummary, planDebug: _dropDebug, ...rest } = node;
      return rest;
    })
  };
}

function isSafeRefUrl(value) {
  return /^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(String(value || "").trim());
}

/** Standalone free-canvas studio service decoupled from scraped products, with concurrent node runs and visual scene-set templates. */
class CanvasBoardService {
  constructor(options) {
    Object.assign(this, options);
  }

  getQueueStatus() {
    const queue = this.imageTaskQueue || this.toolbox?.providers?.imageTaskQueue;
    const defaults = DEFAULT_IMAGE_QUEUE_SETTINGS;
    if (!queue || typeof queue.getSnapshot !== "function") {
      return { active: 0, per_account_limit: defaults.per_account_max_concurrency, pending: 0, server_active: 0, server_limit: defaults.server_max_concurrency };
    }
    const snap = queue.getSnapshot();
    const ctx = getTenantContext();
    const tid = ctx && ctx.tenantId != null ? String(ctx.tenantId) : "";
    const activeForTenant = tid ? Number(snap.active_by_account?.[tid] || 0) : 0;
    const pendingForTenant = tid
      ? (snap.pending_tasks || []).filter(t => String(t.tenant_id ?? "") === tid).length
      : Number(snap.pending || 0);
    return {
      active: activeForTenant,
      per_account_limit: Number(snap.per_account_concurrency || defaults.per_account_max_concurrency),
      pending: pendingForTenant,
      server_active: Number(snap.active || 0),
      server_limit: Number(snap.server_max_concurrency || snap.concurrency || defaults.server_max_concurrency)
    };
  }

  listBoards() {
    let boards = this.repository.listBoards();
    if (!boards.length) {
      const created = this.repository.createBoard("默认创作画布", {
        panX: 80,
        panY: 64,
        zoom: 1,
        selectedNodeId: null,
        linkingFromId: null,
        groups: [],
        nodes: [
          {
            id: "prm-welcome",
            type: "prompt",
            title: "衍生生图",
            x: 420,
            y: 160,
            prompt: "",
            planMode: "auto",
            ratio: "1:1",
            variants: 1,
            whiteBg: false
          }
        ],
        edges: []
      });
      boards = [created];
    }
    const activeTasks = typeof this.toolbox?.listTasks === "function"
      ? (this.toolbox.listTasks("canvas", undefined) || []).filter(t => t.status === "queued" || t.status === "generating")
      : [];
    const activeByBoard = new Map();
    for (const t of activeTasks) {
      const bid = String(t.identity?.platform_id || "");
      activeByBoard.set(bid, (activeByBoard.get(bid) || 0) + 1);
    }
    return {
      boards: boards.map(b => ({
        id: b.id,
        title: b.title || "未命名画布",
        version: Number(b.version || 1),
        node_count: Array.isArray(b.graph?.nodes) ? b.graph.nodes.length : 0,
        image_count: Array.isArray(b.graph?.nodes) ? b.graph.nodes.filter(n => n.type === "image").length : 0,
        running_runs: activeByBoard.get(b.id) || 0,
        created_at: b.created_at || "",
        updated_at: b.updated_at || ""
      })),
      queue_status: this.getQueueStatus()
    };
  }

  createBoard(input) {
    const title = String(input?.title || "").trim() || ("创作画布 " + (this.repository.listBoards().length + 1));
    const created = this.repository.createBoard(title, input?.graph || null);
    const resigned = this.images ? this.images.resignValue(created) : created;
    return { board: resigned, queue_status: this.getQueueStatus() };
  }

  readBoard(boardId) {
    const board = this.repository.readBoard(boardId);
    if (!board) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    const resigned = this.images ? this.images.resignValue(board) : board;
    const isAdmin = getTenantContext()?.role === "admin";
    const safeBoard = !isAdmin && resigned?.graph
      ? { ...resigned, graph: stripNodeReasoningFields(resigned.graph) }
      : resigned;
    return { ...safeBoard, queue_status: this.getQueueStatus() };
  }

  renameBoard(boardId, title) {
    const updated = this.repository.renameBoard(boardId, title);
    if (!updated) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    return { id: updated.id, title: updated.title, updated_at: updated.updated_at };
  }

  deleteBoard(boardId) {
    const ok = this.repository.deleteBoard(boardId);
    if (!ok) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    return { deleted: true, id: boardId };
  }

  patchBoard({ board_id, version, add = [], update = [], connect = [], disconnect = [] }, schema) {
    const current = this.repository.readBoard(board_id);
    if (!current) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    if (current.version !== version) throw fail("画布已变化，请重新读取。", 409, "CANVAS_VERSION_CONFLICT");
    if (!(add.length || update.length || connect.length || disconnect.length)) throw fail("缺少编辑内容。");
    const graph = current.graph;
    const changes = new Map(update.map(n => [n.id, n]));
    if (changes.size !== update.length) throw fail("不能重复修改同一节点。");
    const nodes = graph.nodes.map(n => {
      const patch = changes.get(n.id);
      if (!patch) return n;
      changes.delete(n.id);
      return { ...n, ...patch };
    });
    if (changes.size) throw fail("待修改的节点不存在。");
    const edges = graph.edges.filter(e => !disconnect.some(d => d.from === e.from && d.to === e.to));
    if (graph.edges.length - edges.length !== disconnect.length) throw fail("待移除的连线不存在或重复。");
    const next = { ...graph, nodes: nodes.concat(add), edges: edges.concat(connect) };
    const result = schema.safeParse(next);
    if (!result.success) throw fail(result.error.issues[0].message);
    const saved = this.saveBoard(board_id, { version, graph: next });
    return { board_id, version: saved.version, nodes: saved.graph.nodes.length, edges: saved.graph.edges.length };
  }

  saveBoard(boardId, input) {
    const cleanGraph = stripNodeReasoningFields(input.graph);
    const saved = this.repository.saveBoard(boardId, cleanGraph, input.version);
    return this.images ? this.images.resignValue(saved) : saved;
  }

  resetChat(boardId) {
    const board = this.repository.readBoard(boardId);
    if (!board) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    const session = this.repository.resetChat(boardId);
    return { epoch: session.epoch || 1, cleared: true };
  }

  listTemplates() {
    const builtin = loadBuiltinSceneCatalog();
    const coverBuiltin = loadBuiltinCoverCatalog();
    const customTemplates = this.repository.listCustomTemplates();
    const customCovers = typeof this.repository.listCustomCoverTemplates === "function"
      ? this.repository.listCustomCoverTemplates()
      : [];
    const customMain = customCovers.filter(t => t.kind !== "sku");
    const customSku = customCovers.filter(t => t.kind === "sku");
    const storyboardConfig = this.templates && typeof this.templates.readForCurrentTenant === "function"
      ? this.templates.readForCurrentTenant()
      : { templates: [], default_template_id: "" };
    const storyboardTemplates = (Array.isArray(storyboardConfig.templates) ? storyboardConfig.templates : []).map(t => ({
      id: t.id,
      name: t.name,
      category: t.category || "电商分镜套图",
      source: "storyboard",
      starred: Boolean(t.starred),
      pages: (Array.isArray(t.pages) ? t.pages : []).map((pg, idx) => ({
        id: `${t.id}-p${idx}`,
        purpose: pg.purpose || `分镜 #${idx + 1}`,
        usage: "分镜",
        reference_image: "",
        prompt: pg.prompt || ""
      }))
    }));
    const allTemplates = [
      ...customTemplates,
      ...builtin.packs,
      ...storyboardTemplates
    ];
    const payload = {
      cover_catalog: {
        stores: coverBuiltin.stores,
        cover_materials: coverBuiltin.coverMaterials,
        sku_materials: coverBuiltin.skuMaterials,
        main_templates: [...customMain, ...coverBuiltin.mainTemplates],
        sku_templates: [...customSku, ...coverBuiltin.skuTemplates]
      },
      templates: allTemplates,
      scenes: builtin.scenes,
      default_template_id: allTemplates[0]?.id || ""
    };
    return this.images && typeof this.images.resignValue === "function" ? this.images.resignValue(payload) : payload;
  }

  saveCustomCoverTemplate(input) {
    const saved = this.repository.saveCustomCoverTemplate(input);
    return { template: this.images ? this.images.resignValue(saved) : saved };
  }

  deleteCustomCoverTemplate(templateId) {
    const ok = this.repository.deleteCustomCoverTemplate(templateId);
    if (!ok) throw fail("自定义套版模板不存在或已删除。", 404, "CANVAS_TEMPLATE_NOT_FOUND");
    return { deleted: true, id: templateId };
  }

  resolveCoverTemplateById(templateId) {
    const catalog = this.listTemplates().cover_catalog || {};
    return (catalog.main_templates || []).find(t => t.id === templateId)
      || (catalog.sku_templates || []).find(t => t.id === templateId)
      || null;
  }

  saveCustomTemplate(input) {
    const saved = this.repository.saveCustomTemplate(input);
    return { template: this.images ? this.images.resignValue(saved) : saved };
  }

  deleteCustomTemplate(templateId) {
    const ok = this.repository.deleteCustomTemplate(templateId);
    if (!ok) throw fail("自定义套图模板不存在或已删除。", 404, "CANVAS_TEMPLATE_NOT_FOUND");
    return { deleted: true, id: templateId };
  }

  resolveTemplateById(templateId) {
    const catalog = this.listTemplates();
    const exact = catalog.templates.find(t => t.id === templateId);
    if (exact) return exact;
    const scene = catalog.scenes.find(s => s.id === templateId);
    if (scene) {
      return {
        id: scene.id,
        name: scene.name,
        category: scene.category || "场景单图",
        source: "builtin-scene",
        pages: [{
          id: scene.id,
          purpose: scene.name,
          usage: scene.usage || "主图",
          reference_image: scene.reference_image || "",
          prompt: scene.prompt || ""
        }]
      };
    }
    return null;
  }

  inspectCanvasRun(boardId, input, options = {}) {
    const document = this.repository.readBoard(boardId);
    if (!document || !document.graph) throw fail("画布不存在或尚未保存。", 404, "CANVAS_BOARD_NOT_FOUND");
    const graph = document.graph;
    const storageNode = (graph.nodes || []).find(n => n.id === input.node_id);
    const isDirectMask = Boolean(storageNode && storageNode.type === "image" && input.direct_mask);
    if (!storageNode || (!isDirectMask && !["prompt", "template", "mask"].includes(storageNode.type))) {
      throw fail("请选择可执行的提示词、精修或套图模板节点。");
    }
    const suppliedMaskAssetUrl = isSafeRefUrl(input.mask_asset_url) ? String(input.mask_asset_url).trim() : "";
    const node = isDirectMask
      ? {
          ...storageNode,
          ...input.direct_mask,
          type: "mask",
          maskAssetUrl: suppliedMaskAssetUrl || ""
        }
      : storageNode;
    const sameReservation = storageNode.run_id === input.client_batch_id;
    const cancelled = storageNode.run_id && this.toolbox.isTaskCancelled?.(storageNode.run_id);
    if (cancelled && sameReservation) throw fail("此批次已取消，请使用新的任务 ID。", 409, "DIRECT_IMAGE_TASK_CANCELLED");
    if (storageNode.run_id && !cancelled) {
      const previous = this.toolbox.readTask(storageNode.run_id);
      if (previous && (previous.id === input.client_batch_id || ["queued", "generating"].includes(previous.status))) {
        return { existingResult: { task: this.toolbox.publicTask(previous), version: document.version, queue_status: this.getQueueStatus() } };
      }
      if (!previous && storageNode.run_id !== input.client_batch_id) {
        throw fail("已有提交待核对，请使用原任务 ID 恢复。", 409, "CANVAS_RUN_RESERVED");
      }
    }
    const refNodes = isDirectMask ? [storageNode] : collectConnectedRefNodes(graph, storageNode.id);
    const graphRefs = refNodes.map(n => n.img);
    if (document.version !== input.version && !sameReservation) {
      if (!options?.expectedSignature || canvasExecutionSignature(node, graphRefs) !== options.expectedSignature) {
        throw fail("画布已更新，请先同步最新版本。", 409, "CANVAS_VERSION_CONFLICT");
      }
    }
    const suppliedRefs = Array.isArray(input.reference_images) && input.reference_images.length === refNodes.length
      ? input.reference_images.map(u => String(u || "").trim()).filter(isSafeRefUrl)
      : null;
    const refs = suppliedRefs && suppliedRefs.length === refNodes.length ? suppliedRefs : graphRefs;

    if (node.type === "mask") {
      if (refs.length !== 1) throw fail("精修节点需要且仅支持连接 1 张输入图片。");
    } else if (!refs.length || refs.length > 6) {
      throw fail("请连接 1 到 6 张参考图片。");
    }

    const isOneToOne = node.type === "prompt" && Boolean(node.oneToOne);
    const variantCount = node.type === "prompt"
      ? Math.max(1, Math.min(10, Number.isInteger(Number(node.variants)) ? Number(node.variants) : 1))
      : 0;
    const effectivePlanMode = node.type === "prompt"
      ? (node.planMode === "direct" ? "direct" : (options?.alwaysPlan === false ? "direct" : "auto"))
      : "direct";

    let resolvedTemplate = null;
    let resolvedCoverTemplate = null;
    let selectedTemplatePages = [];
    if (node.type === "prompt") {
      if (!String(node.prompt || "").trim()) throw fail("请填写生图提示词。");
    } else if (node.type === "mask") {
      const maskSpec = buildMaskPageSpec(node);
      if (!maskSpec.effectivePrompt) throw fail("请填写精修指令，或开启白底 / 使用画板标注后再生成。");
    } else if (node.templateKind === "cover") {
      resolvedCoverTemplate = this.resolveCoverTemplateById(node.templateId);
      if (!resolvedCoverTemplate) throw fail("主图套版模板不存在，请重新选择店铺与材质。");
    } else {
      resolvedTemplate = this.resolveTemplateById(node.templateId);
      if (!resolvedTemplate || !Array.isArray(resolvedTemplate.pages) || !resolvedTemplate.pages.length) {
        throw fail("套图模板不存在，请重新选择。");
      }
      const wanted = Array.isArray(node.selectedPages)
        ? new Set(node.selectedPages.map(v => String(v)))
        : null;
      selectedTemplatePages = wanted
        ? resolvedTemplate.pages.filter((pg, idx) => wanted.has(String(pg.id || idx)) || wanted.has(String(idx)))
        : resolvedTemplate.pages;
      if (!selectedTemplatePages.length) throw fail("请至少勾选 1 张套图子页面。");
      if (selectedTemplatePages.length > 10) selectedTemplatePages = selectedTemplatePages.slice(0, 10);
    }

    const templateRefMap = input.template_ref_urls && typeof input.template_ref_urls === "object"
      ? input.template_ref_urls
      : {};

    if (typeof this.toolbox?.providers?.assertImageInputs === "function") {
      if (node.type === "mask") {
        const effectiveMaskUrl = suppliedMaskAssetUrl || String(node.maskAssetUrl || "");
        this.toolbox.providers.assertImageInputs(effectiveMaskUrl ? [effectiveMaskUrl] : [refs[0]]);
      } else if (node.type === "prompt" && isOneToOne && effectivePlanMode === "direct") {
        for (const img of refs) this.toolbox.providers.assertImageInputs([img]);
      } else {
        this.toolbox.providers.assertImageInputs(refs);
        if (node.type === "template") {
          for (const rawTplUrl of Object.values(templateRefMap)) {
            const cleanTplUrl = String(rawTplUrl || "").trim();
            if (cleanTplUrl && isSafeRefUrl(cleanTplUrl)) {
              this.toolbox.providers.assertImageInputs([cleanTplUrl]);
            }
          }
        }
      }
    }

    return {
      document,
      graph,
      node,
      storageNode,
      refNodes,
      refs,
      suppliedMaskAssetUrl,
      isOneToOne,
      variantCount,
      effectivePlanMode,
      resolvedTemplate,
      resolvedCoverTemplate,
      selectedTemplatePages,
      templateRefMap,
      sameReservation,
      executionSignature: canvasExecutionSignature(node, graphRefs)
    };
  }

  async run(boardId, input, requestId) {
    const billing = this.billing || this.toolbox?.billing;
    const rates = billing && typeof billing.getBillingRates === "function" ? billing.getBillingRates() : { canvas_plan_always: true };
    const tenantAlwaysPlan = rates?.canvas_plan_always !== false;
    const preflight = this.inspectCanvasRun(boardId, input, { alwaysPlan: tenantAlwaysPlan });
    if (preflight.existingResult) return preflight.existingResult;

    const { document, node, refNodes, refs, isOneToOne, variantCount, effectivePlanMode, executionSignature } = preflight;
    const useVlmPlan = node.type === "prompt"
      && typeof this.toolbox?.planCanvasPrompts === "function"
      && (effectivePlanMode === "auto" || (variantCount > 1 && !isOneToOne));
    const autonomousShots = effectivePlanMode === "auto";

    let planned = null;
    if (useVlmPlan) {
      const ctx = getTenantContext();
      let maxShots = autonomousShots ? 10 : variantCount;
      if (billing && ctx?.tenantId && typeof billing.estimateCredits === "function") {
        const planEst = billing.estimateCredits(ctx.tenantId, ctx.userId || null, { action: "canvas_plan", count: 1 });
        const imgUnitEst = billing.estimateCredits(ctx.tenantId, ctx.userId || null, { action: "toolbox_batch", count: autonomousShots ? 1 : variantCount });
        const minImageNeeded = Number(imgUnitEst.estimated_credits || 0);
        const planCredits = Number(planEst.estimated_credits || 0);
        const needed = planCredits + minImageNeeded;
        const currentBal = Number(imgUnitEst.current_balance || 0);
        if (!imgUnitEst.is_admin && needed > 0 && currentBal < needed) {
          const desc = autonomousShots ? "最低需 1 张生图 " : (variantCount + " 张生图 ");
          throw fail(
            "可用积分不足：本次需要 " + needed + " 积分（推理规划 " + planCredits + " + " + desc + minImageNeeded + "），当前余额 " + currentBal + " 积分，请先充值。",
            402,
            "INSUFFICIENT_CREDITS"
          );
        }
        const perImgUnit = Number(imgUnitEst.unit_cost || 0);
        if (autonomousShots && !imgUnitEst.is_admin && perImgUnit > 0) {
          const remainingForImgs = Math.max(0, currentBal - planCredits);
          maxShots = Math.max(1, Math.min(10, Math.floor(remainingForImgs / perImgUnit)));
        }
      }
      const chatSession = this.repository.readChat(boardId);
      const referenceLabels = refNodes.map((refNode, idx) => "参考图 #" + (idx + 1) + (refNode.title ? "（" + String(refNode.title).slice(0, 24) + "）" : ""));
      const referenceSources = refNodes.map(refNode => (refNode.tag === "本地上传" ? "external" : "product"));
      planned = await this.toolbox.planCanvasPrompts({
        platform: "canvas",
        platform_id: boardId,
        board_title: document.title || "自由画布创作",
        client_batch_id: input.client_batch_id,
        always_plan: autonomousShots,
        max_shots: maxShots,
        brief: String(node.prompt).trim(),
        count: variantCount,
        ratio: node.ratio || "1:1",
        background: node.whiteBg ? "opaque" : "auto",
        reference_count: refs.length,
        reference_labels: referenceLabels,
        reference_sources: referenceSources,
        reference_images: refs,
        chat_session: chatSession
      }, requestId);
    }

    const result = this.repository.transaction(() => {
      const created = this.reserveAndCreateRun(boardId, input, requestId, planned, executionSignature, tenantAlwaysPlan, autonomousShots);
      if (planned?.chat_session) {
        this.repository.saveChat(boardId, planned.chat_session);
      }
      return created;
    });
    return {
      ...result,
      ...(planned?.billing ? { plan_billing: planned.billing } : {}),
      queue_status: this.getQueueStatus()
    };
  }

  reserveAndCreateRun(boardId, input, requestId, planned, expectedSignature, tenantAlwaysPlan = true, autonomousShots = true) {
    const inspected = this.inspectCanvasRun(boardId, input, { expectedSignature, alwaysPlan: tenantAlwaysPlan });
    if (inspected.existingResult) return inspected.existingResult;
    const {
      document, graph, node, storageNode, refs, suppliedMaskAssetUrl, isOneToOne, variantCount,
      resolvedTemplate, resolvedCoverTemplate, selectedTemplatePages, templateRefMap, sameReservation
    } = inspected;

    let pages;
    let createBatchExtra = {};
    let effectiveRefs = refs;
    if (node.type === "prompt") {
      pages = buildDirectCanvasPages({
        basePrompt: String(node.prompt).trim(),
        variantCount,
        refsCount: refs.length,
        isOneToOne,
        useWhiteBg: Boolean(node.whiteBg),
        alwaysPlan: autonomousShots,
        plannedShots: planned?.shots || null
      });
    } else if (node.type === "mask") {
      const maskSpec = buildMaskPageSpec(node);
      pages = [maskSpec.page];
      const effectiveMaskUrl = suppliedMaskAssetUrl || String(node.maskAssetUrl || "");
      effectiveRefs = effectiveMaskUrl ? [effectiveMaskUrl] : [refs[0]];
      createBatchExtra = {
        use_system_prompt: false,
        template_id: "studio-mask",
        template_name: maskSpec.subLabel,
        brief: String(maskSpec.effectivePrompt).slice(0, 500),
        mask_target: {
          type: "canvas",
          index: 0,
          label: String(node.title || maskSpec.subLabel || "画布精修").slice(0, 60),
          canvas_node_id: node.id,
          canvas_sub_mode: maskSpec.subMode,
          mask_asset_url: effectiveMaskUrl,
          source_url: String(refs[0] || "")
        }
      };
    } else if (node.templateKind === "cover" && resolvedCoverTemplate) {
      const refKey = String(resolvedCoverTemplate.example || resolvedCoverTemplate.blank || "").trim();
      const uploadedExampleRef = refKey && isSafeRefUrl(templateRefMap[refKey])
        ? String(templateRefMap[refKey]).trim()
        : "";
      const baseAiPrompt = String(resolvedCoverTemplate.aiPrompt || "").trim()
        || "延展商品原图背景，保留商品原图的款式、数量、颜色、材质与镶嵌细节，商品适中居中并留出边缘空间，供工作台叠加固定版式。";
      pages = refs.map((prodRef, idx) => {
        const pageRefs = uploadedExampleRef ? [prodRef, uploadedExampleRef] : [prodRef];
        const header = uploadedExampleRef
          ? "【套版前 AI 构图融合】图1为我上传的商品原图，图2为构图位置与比例参考示例。请严格保留图1商品的真实外观、颜色、数量、材质与镶嵌细节，仅参考图2的商品大小、位置与自然留白输出干净商品底图（不要自己绘制文字/角标/右侧说明栏，版式文字由工作台自动叠加）。\n"
          : "【套版前 AI 构图延展】严格保留商品原图的真实外观、颜色、数量、材质与细节，不要绘制任何文字、角标或边框。\n";
        return {
          purpose: `${resolvedCoverTemplate.name}${refs.length > 1 ? ` #${idx + 1}` : ""}`.slice(0, 120),
          prompt: header + baseAiPrompt + "\n\n" + CANVAS_SINGLE_IMAGE_GUARD,
          reference_images: pageRefs
        };
      });
      createBatchExtra = {
        use_system_prompt: false,
        template_id: resolvedCoverTemplate.id,
        template_name: resolvedCoverTemplate.name
      };
    } else {
      const hasVisualScene = resolvedTemplate.source === "builtin-scene" || resolvedTemplate.source === "custom-scene";
      pages = selectedTemplatePages.map(pg => {
        const rawRefKey = String(pg.reference_image || "").trim();
        const uploadedTplRef = rawRefKey && isSafeRefUrl(templateRefMap[rawRefKey])
          ? String(templateRefMap[rawRefKey]).trim()
          : (isSafeRefUrl(rawRefKey) ? rawRefKey : "");
        let promptText = String(pg.prompt || "").trim();
        const pageObj = {
          purpose: String(pg.purpose || resolvedTemplate.name || "套图").slice(0, 120),
          prompt: promptText
        };
        if (uploadedTplRef) {
          const productRefs = refs.slice(0, 5);
          pageObj.reference_images = [...productRefs, uploadedTplRef];
          const tplIndex = productRefs.length + 1;
          if (productRefs.length > 1) {
            pageObj.prompt = `【多参考图对应说明】前 ${productRefs.length} 张参考图（图1~图${productRefs.length}）均为我上传的同一商品原图，最后一张（图${tplIndex}）为固定场景参考模板；请严格按前 ${productRefs.length} 张原图还原商品外观细节，并自然替换融入图${tplIndex}的场景构图与光线。\n` + promptText;
          } else if (!/场景模板替换铁律|图1.*图2/.test(promptText)) {
            pageObj.prompt = `【场景模板替换铁律】图1为我上传的商品原图，图2为固定场景参考模板。严格按图1还原商品的真实外形、颜色、材质、比例与所有细节，仅复用图2的场景背景、构图、道具与光线，绝不沿用图2中的示例产品。\n` + promptText;
          }
        }
        return pageObj;
      });
      createBatchExtra = {
        use_system_prompt: !hasVisualScene,
        template_id: resolvedTemplate.id,
        template_name: resolvedTemplate.name
      };
    }

    storageNode.run_id = input.client_batch_id;
    const reserved = sameReservation
      ? document
      : this.repository.saveBoard(boardId, graph, document.version, { reserveRun: true });
    const resolvedRatio = (node.templateKind === "cover" && resolvedCoverTemplate?.photoLayout?.aiRatio)
      ? resolvedCoverTemplate.photoLayout.aiRatio
      : (node.ratio || (node.type === "mask" ? "auto" : "1:1"));
    const task = this.toolbox.createBatch({
      platform: "canvas",
      platform_id: boardId,
      board_title: document.title || "自由画布创作",
      client_batch_id: input.client_batch_id,
      reference_images: effectiveRefs,
      reference_mode: (!autonomousShots && isOneToOne) ? "rotate" : "canvas",
      storyboard_pages: pages,
      use_system_prompt: false,
      ...(planned?.debug ? { plan_summary: planned.debug } : {}),
      ...createBatchExtra,
      settings: {
        platform: "自由画布",
        country: "通用",
        language: "中文",
        style: node.type === "mask" ? "局部精修" : "高级棚拍",
        ratio: resolvedRatio
      }
    }, requestId);
    return { task, version: reserved.version };
  }

  /** Execute one vision-aware copywriting node on a canvas board and persist its structured output. */
  async generateCopywriting(boardId, input, requestId) {
    const document = this.repository.readBoard(boardId);
    if (!document) throw fail("画布不存在或已删除。", 404, "CANVAS_BOARD_NOT_FOUND");
    const graph = document.graph || { nodes: [], edges: [] };
    const node = (graph.nodes || []).find(n => n.id === input.node_id);
    if (!node || node.type !== "copywriting") {
      throw fail("请先选择一个有效的文案生成节点。", 400, "CANVAS_COPYWRITING_NODE_INVALID");
    }
    const refNodes = collectConnectedRefNodes(graph, node.id);
    const suppliedRefs = Array.isArray(input.reference_images) ? input.reference_images.filter(isSafeRefUrl) : [];
    const graphRefs = refNodes.map(n => String(n.img || "").trim()).filter(isSafeRefUrl);
    const refs = (suppliedRefs.length ? suppliedRefs : graphRefs).slice(0, 6);

    const mode = String(input.mode || node.copyMode || "listing");
    const targetPlatform = String(input.target_platform || node.copyPlatform || "Temu");
    const language = String(input.language || node.copyLanguage || (mode === "1688_cn" ? "中文" : "English"));
    const brief = String(input.brief !== undefined ? input.brief : (node.prompt || "")).trim();

    const result = await this.toolbox.generateCanvasCopywriting({
      board_id: boardId,
      node_id: node.id,
      client_operation_id: input.client_operation_id,
      reference_images: refs,
      mode,
      target_platform: targetPlatform,
      language,
      brief,
      product_context: input.product_context || graph.productDraft || null
    }, requestId);

    const { billing, ...storedCopy } = result;
    let version = document.version;
    try {
      const fresh = this.repository.readBoard(boardId);
      if (fresh && fresh.graph) {
        const targetNode = (fresh.graph.nodes || []).find(n => n.id === node.id);
        if (targetNode) {
          targetNode.copyMode = mode;
          targetNode.copyPlatform = targetPlatform;
          targetNode.copyLanguage = language;
          targetNode.prompt = brief;
          targetNode.copyResult = storedCopy;
          const saved = this.repository.saveBoard(boardId, fresh.graph, fresh.version);
          version = saved.version;
        }
      }
    } catch (_) {
      // Do not fail a billed copywriting response if concurrent canvas edits changed board version.
    }

    return {
      copywriting: storedCopy,
      version,
      ...(billing ? { billing } : {})
    };
  }

  /** Save or update a complete workbench product configured inside the Free Canvas floating panel. */
  async saveProduct(input, requestId) {
    if (!this.products || typeof this.products.upsertCanvasProduct !== "function") {
      throw fail("商品持久化服务未初始化。", 500, "CANVAS_PRODUCT_SERVICE_UNAVAILABLE");
    }
    return this.products.upsertCanvasProduct(input, requestId);
  }
}

module.exports = { CanvasBoardService };
