const { randomUUID } = require("node:crypto");
const { createTaskStore } = require("./task.repository");
const { runInTransaction } = require("../db/sqlite");
const { assertImageMetadataOnly } = require("../storage/image-metadata");

const BOARD_ID_PATTERN = /^board-[a-zA-Z0-9-]+$/;
const TEMPLATE_ID_PATTERN = /^ctpl-[a-zA-Z0-9-]+$/;
const COVER_TEMPLATE_ID_PATTERN = /^cvtpl-[a-zA-Z0-9-]+$/;

/** Tenant-scoped persistence for standalone free-canvas boards, VLM sessions, and custom visual/cover templates. */
class CanvasBoardRepository {
  constructor(options) {
    this.db = options.db;
    this.boardStore = createTaskStore({ db: this.db, taskType: "standalone_canvas_board" });
    this.chatStore = createTaskStore({ db: this.db, taskType: "standalone_canvas_chat" });
    this.templateStore = createTaskStore({ db: this.db, taskType: "standalone_scene_template" });
    this.coverTemplateStore = createTaskStore({ db: this.db, taskType: "standalone_cover_template" });
  }

  transaction(callback) {
    return runInTransaction(this.db, callback);
  }

  isValidBoardId(boardId) {
    return BOARD_ID_PATTERN.test(String(boardId || ""));
  }

  isValidTemplateId(templateId) {
    return TEMPLATE_ID_PATTERN.test(String(templateId || ""));
  }

  listBoards() {
    const rows = this.boardStore.list(undefined, "updated_at") || [];
    return rows
      .filter(row => row && this.isValidBoardId(row.id))
      .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));
  }

  readBoard(boardId) {
    if (!this.isValidBoardId(boardId)) return null;
    return this.boardStore.read(boardId);
  }

  createBoard(title, initialGraph) {
    const now = new Date().toISOString();
    const id = "board-" + randomUUID().replace(/-/g, "").slice(0, 16);
    const graph = JSON.parse(JSON.stringify(initialGraph || {
      panX: 80, panY: 60, zoom: 1, selectedNodeId: null, linkingFromId: null, groups: [], nodes: [], edges: []
    }));
    assertImageMetadataOnly(graph);
    const record = {
      id,
      title: String(title || "未命名画布").trim().slice(0, 80) || "未命名画布",
      status: "saved",
      version: 1,
      graph,
      created_at: now,
      updated_at: now
    };
    return this.boardStore.save(record);
  }

  renameBoard(boardId, title) {
    return runInTransaction(this.db, () => {
      const current = this.readBoard(boardId);
      if (!current) return null;
      current.title = String(title || "未命名画布").trim().slice(0, 80) || "未命名画布";
      current.updated_at = new Date().toISOString();
      return this.boardStore.save(current);
    });
  }

  deleteBoard(boardId) {
    if (!this.isValidBoardId(boardId)) return false;
    return runInTransaction(this.db, () => {
      const existed = Boolean(this.boardStore.read(boardId));
      this.boardStore.remove(boardId);
      try { this.chatStore.remove(boardId); } catch (_) {}
      return existed;
    });
  }

  saveBoard(boardId, graph, version, options = {}) {
    return runInTransaction(this.db, () => {
      const current = this.readBoard(boardId);
      if (!current) {
        const error = new Error("画布不存在或已删除。");
        error.statusCode = 404;
        error.code = "CANVAS_BOARD_NOT_FOUND";
        throw error;
      }
      if (Number(version) !== Number(current.version || 0)) {
        const error = new Error("画布已在其他窗口更新，请刷新或选择版本后再保存。");
        error.statusCode = 409;
        error.code = "CANVAS_VERSION_CONFLICT";
        throw error;
      }
      const next = JSON.parse(JSON.stringify(graph));
      assertImageMetadataOnly(next);
      for (const node of next.nodes) {
        delete node.running;
        delete node.progress;
        delete node.pendingPages;
      }
      if (!options.reserveRun) {
        for (const node of next.nodes) {
          const previous = current.graph?.nodes?.find(n => n.id === node.id);
          delete node.run_id;
          if (previous?.run_id) node.run_id = previous.run_id;
        }
      }
      const now = new Date().toISOString();
      return this.boardStore.save({
        ...current,
        status: "saved",
        version: Number(version) + 1,
        graph: next,
        updated_at: now
      });
    });
  }

  readChat(boardId) {
    const existing = this.isValidBoardId(boardId) ? this.chatStore.read(boardId) : null;
    return existing || {
      id: boardId,
      identity: { platform: "canvas", platform_id: String(boardId) },
      status: "active",
      epoch: 1,
      image_registry: [],
      turns: [],
      traces: [],
      last_prompt_tokens: 0
    };
  }

  saveChat(boardId, chatSession) {
    const current = chatSession && typeof chatSession === "object" ? chatSession : {};
    const record = {
      id: boardId,
      identity: { platform: "canvas", platform_id: String(boardId) },
      status: "active",
      epoch: Math.max(1, Number(current.epoch || 1)),
      image_registry: Array.isArray(current.image_registry) ? current.image_registry : [],
      turns: Array.isArray(current.turns) ? current.turns : [],
      traces: Array.isArray(current.traces) ? current.traces : [],
      last_prompt_tokens: Math.max(0, Number(current.last_prompt_tokens || 0)),
      updated_at: new Date().toISOString()
    };
    assertImageMetadataOnly(record);
    return this.chatStore.save(record);
  }

  resetChat(boardId) {
    const prev = this.isValidBoardId(boardId) ? this.chatStore.read(boardId) : null;
    const nextEpoch = Math.max(1, Number(prev?.epoch || 1)) + 1;
    return this.saveChat(boardId, {
      epoch: nextEpoch,
      image_registry: [],
      turns: [],
      traces: [],
      last_prompt_tokens: 0
    });
  }

  listCustomTemplates() {
    const rows = this.templateStore.list(undefined, "updated_at") || [];
    return rows
      .filter(row => row && this.isValidTemplateId(row.id))
      .sort((a, b) => Number(Boolean(b.starred)) - Number(Boolean(a.starred)) || String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }

  readCustomTemplate(templateId) {
    if (!this.isValidTemplateId(templateId)) return null;
    return this.templateStore.read(templateId);
  }

  saveCustomTemplate(input) {
    const now = new Date().toISOString();
    const existing = input.id && this.isValidTemplateId(input.id) ? this.templateStore.read(input.id) : null;
    const id = existing ? existing.id : ("ctpl-" + randomUUID().replace(/-/g, "").slice(0, 14));
    const record = {
      id,
      name: String(input.name || "未命名套图模板").trim().slice(0, 80),
      category: String(input.category || "自定义套图").trim().slice(0, 40),
      source: "custom-scene",
      starred: Boolean(input.starred),
      pages: Array.isArray(input.pages) ? input.pages.slice(0, 10).map((pg, idx) => ({
        id: String(pg.id || `pg-${idx + 1}`).slice(0, 80),
        purpose: String(pg.purpose || `场景 #${idx + 1}`).trim().slice(0, 80),
        usage: String(pg.usage || "主图").trim().slice(0, 20),
        reference_image: String(pg.reference_image || "").trim().slice(0, 4096),
        prompt: String(pg.prompt || "").trim().slice(0, 4000)
      })) : [],
      created_at: existing?.created_at || now,
      updated_at: now
    };
    assertImageMetadataOnly(record);
    return this.templateStore.save(record);
  }

  deleteCustomTemplate(templateId) {
    if (!this.isValidTemplateId(templateId)) return false;
    const existed = Boolean(this.templateStore.read(templateId));
    this.templateStore.remove(templateId);
    return existed;
  }

  isValidCoverTemplateId(templateId) {
    return COVER_TEMPLATE_ID_PATTERN.test(String(templateId || ""));
  }

  listCustomCoverTemplates() {
    const rows = this.coverTemplateStore.list(undefined, "updated_at") || [];
    return rows
      .filter(row => row && this.isValidCoverTemplateId(row.id))
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }

  saveCustomCoverTemplate(input) {
    const now = new Date().toISOString();
    const existing = input.id && this.isValidCoverTemplateId(input.id) ? this.coverTemplateStore.read(input.id) : null;
    const id = existing ? existing.id : ("cvtpl-" + randomUUID().replace(/-/g, "").slice(0, 14));
    const kind = input.kind === "sku" ? "sku" : "cover";
    const record = {
      id,
      kind,
      custom: true,
      platform: String(input.platform || "1688").trim().slice(0, 40) || "1688",
      shop: String(input.shop || "").trim().slice(0, 40),
      material: String(input.material || "").trim().slice(0, 60),
      name: String(input.name || "自定义套版").trim().slice(0, 80),
      blank: String(input.blank || "").trim().slice(0, 4096),
      example: String(input.example || "").trim().slice(0, 4096),
      photoFraction: Number.isFinite(Number(input.photoFraction)) ? Math.max(0.2, Math.min(1, Number(input.photoFraction))) : 1,
      photoLayout: input.photoLayout && typeof input.photoLayout === "object"
        ? { fit: input.photoLayout.fit === "contain" ? "contain" : "cover", overlay: Boolean(input.photoLayout.overlay) }
        : { fit: "cover", overlay: true },
      aiPrompt: String(input.aiPrompt || "").trim().slice(0, 1500),
      created_at: existing?.created_at || now,
      updated_at: now
    };
    assertImageMetadataOnly(record);
    return this.coverTemplateStore.save(record);
  }

  deleteCustomCoverTemplate(templateId) {
    if (!this.isValidCoverTemplateId(templateId)) return false;
    const existed = Boolean(this.coverTemplateStore.read(templateId));
    this.coverTemplateStore.remove(templateId);
    return existed;
  }
}

module.exports = { CanvasBoardRepository, BOARD_ID_PATTERN, TEMPLATE_ID_PATTERN, COVER_TEMPLATE_ID_PATTERN };
