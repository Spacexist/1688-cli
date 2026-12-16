"use strict";

const { randomUUID } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");

// Verified production prompt from user's real jewelry scene-swap spreadsheet (饰品场景组合.xlsx).
const DEFAULT_SCENE_SWAP_PROMPT = "图1为产品原图，图2为场景底图。请以图2场景图为底图，完整移除原有主体饰品，保留背景、道具、构图、拍摄角度和光线。将图1产品原图中的主体饰品放在原位置，准确保留轮廓、金属色泽、镶嵌结构、宝石数量和颜色。单件饰品按场景单只或成对陈列，多款同框时保留全部款式和配色。让比例、透视、反光和接触阴影与场景一致，不添加文字、边框或无关饰品。";

function cleanCacheUrl(raw, tenantId, allowExternal = false) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (value.startsWith("/api/v1/cache/image/")) {
    const clean = value.split("?")[0];
    if (!clean.startsWith(`/api/v1/cache/image/${tenantId}/`) || clean.includes("..")) {
      throw appError("图片不属于当前工作区。", 403, "SCENE_SWAP_ASSET_FORBIDDEN");
    }
    return clean;
  }
  if (allowExternal && /^https:\/\/[^\s"'<>]+$/i.test(value)) return value;
  throw appError("批量换场景的原图与场景图需先上传至工作区缓存（/api/v1/cache/assets）。", 400, "SCENE_SWAP_CACHE_IMAGE_REQUIRED");
}

function safeJson(raw, fallback) {
  try { return JSON.parse(raw || ""); } catch { return fallback; }
}

/** Dual-folder Product × Scene batch swap matrix service (shared by HTTP & CLI). */
class SceneSwapService {
  constructor({ db, toolbox, images, studio, events }) {
    this.db = db;
    this.toolbox = toolbox || null;
    this.images = images || null;
    this.studio = studio || null;
    this.events = events || null;
    this._ensureSchema();
  }

  _ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scene_swap_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        batch_code TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'matrix',
        prompt TEXT NOT NULL DEFAULT '',
        ratio TEXT NOT NULL DEFAULT '1:1',
        products_json TEXT NOT NULL DEFAULT '[]',
        scenes_json TEXT NOT NULL DEFAULT '[]',
        request_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scene_swap_cells (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        batch_id INTEGER NOT NULL,
        product_index INTEGER NOT NULL,
        scene_index INTEGER NOT NULL,
        product_name TEXT NOT NULL DEFAULT '',
        scene_name TEXT NOT NULL DEFAULT '',
        product_image_url TEXT NOT NULL DEFAULT '',
        scene_image_url TEXT NOT NULL DEFAULT '',
        toolbox_batch_id TEXT NOT NULL DEFAULT '',
        page_index INTEGER NOT NULL DEFAULT 0,
        output_image_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        picked INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ss_batches_tenant ON scene_swap_batches(tenant_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ss_batches_req ON scene_swap_batches(tenant_id, request_key);
      CREATE INDEX IF NOT EXISTS idx_ss_cells_batch ON scene_swap_cells(tenant_id, batch_id, product_index, scene_index);
    `);
  }

  _resign(val) {
    return this.images && typeof this.images.resignValue === "function" ? this.images.resignValue(val) : val;
  }

  _publish(payload, requestId, tenantId) {
    if (this.events && typeof this.events.publish === "function") {
      try { this.events.publish({ ...payload, tenant_id: tenantId }, requestId || ""); } catch {}
    }
  }

  _syncCells(batch) {
    if (!this.toolbox || typeof this.toolbox.getTask !== "function") return batch;
    const cells = this.db.prepare(
      "SELECT id, status, toolbox_batch_id, page_index FROM scene_swap_cells WHERE tenant_id = ? AND batch_id = ?"
    ).all(batch.tenant_id, batch.id);
    const pendingIds = new Set(
      cells.filter(c => c.toolbox_batch_id && ["queued", "running"].includes(c.status)).map(c => c.toolbox_batch_id)
    );
    if (!pendingIds.size) return batch;

    const now = new Date().toISOString();
    const upd = this.db.prepare(
      "UPDATE scene_swap_cells SET output_image_url = ?, status = ?, error_message = ?, updated_at = ? WHERE id = ? AND tenant_id = ?"
    );
    runInTransaction(this.db, () => {
      for (const bid of pendingIds) {
        let task = null;
        try { task = this.toolbox.getTask(bid, batch.tenant_id); } catch {}
        if (!task || !Array.isArray(task.pages) || !task.pages.length) continue;
        for (const c of cells) {
          if (c.toolbox_batch_id !== bid) continue;
          const pg = task.pages[c.page_index];
          if (!pg) continue;
          const out = String(pg.image_url || "").split("?")[0];
          const st = pg.status === "succeeded" ? "succeeded"
            : (pg.status === "failed" || pg.status === "interrupted" || pg.status === "cancelled") ? "failed"
            : pg.status === "generating" ? "running" : "queued";
          upd.run(out, st, String(pg.error || "").slice(0, 300), now, c.id, batch.tenant_id);
        }
      }
      const states = this.db.prepare("SELECT status FROM scene_swap_cells WHERE tenant_id = ? AND batch_id = ?").all(batch.tenant_id, batch.id);
      const anyRun = states.some(x => x.status === "running");
      const anyQueue = states.some(x => x.status === "queued");
      const anyOk = states.some(x => x.status === "succeeded");
      const next = anyRun ? "running" : anyQueue ? "queued" : (anyOk || !states.length ? "ready" : "failed");
      this.db.prepare("UPDATE scene_swap_batches SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run(next, now, batch.id, batch.tenant_id);
      batch.status = next;
      batch.updated_at = now;
    });
    return batch;
  }

  _hydrate(batch, includeCells = true) {
    if (!batch) return null;
    this._syncCells(batch);
    const products = safeJson(batch.products_json, []);
    const scenes = safeJson(batch.scenes_json, []);
    const rows = this.db.prepare(
      `SELECT id, batch_id, product_index, scene_index, product_name, scene_name,
              product_image_url, scene_image_url, output_image_url, status, picked, error_message, created_at, updated_at
       FROM scene_swap_cells WHERE tenant_id = ? AND batch_id = ? ORDER BY product_index ASC, scene_index ASC`
    ).all(batch.tenant_id, batch.id).map(c => ({
      ...c,
      picked: Boolean(c.picked)
    }));
    const stats = {
      total: rows.length,
      succeeded: rows.filter(c => c.status === "succeeded" && c.output_image_url).length,
      failed: rows.filter(c => c.status === "failed").length,
      pending: rows.filter(c => c.status === "queued" || c.status === "running").length,
      picked: rows.filter(c => c.picked).length
    };
    return this._resign({
      id: batch.id,
      batch_code: batch.batch_code,
      title: batch.title,
      mode: batch.mode,
      prompt: batch.prompt,
      ratio: batch.ratio,
      status: batch.status,
      products,
      scenes,
      stats,
      ...(includeCells ? { cells: rows } : {}),
      created_at: batch.created_at,
      updated_at: batch.updated_at
    });
  }

  listBatches(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
    const rows = this.db.prepare(
      "SELECT * FROM scene_swap_batches WHERE tenant_id = ? ORDER BY id DESC LIMIT ?"
    ).all(tenantId, limit);
    return {
      default_prompt: DEFAULT_SCENE_SWAP_PROMPT,
      batches: rows.map(r => this._hydrate(r, true))
    };
  }

  getBatch(batchId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db.prepare("SELECT * FROM scene_swap_batches WHERE id = ? AND tenant_id = ?").get(Number(batchId), tenantId);
    if (!row) throw appError("找不到该批量换场景任务。", 404, "SCENE_SWAP_NOT_FOUND");
    return this._hydrate(row, true);
  }

  createBatch(input = {}, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const reqKey = String(input.request_key || "").trim().slice(0, 120);
    if (reqKey) {
      const existing = this.db.prepare("SELECT * FROM scene_swap_batches WHERE tenant_id = ? AND request_key = ? LIMIT 1").get(tenantId, reqKey);
      if (existing) return { batch: this._hydrate(existing, true), deduplicated: true };
    }
    const mode = input.mode === "pair" ? "pair" : "matrix";
    const generate = input.generate !== false;
    const rawProducts = Array.isArray(input.products) ? input.products : [];
    const rawScenes = Array.isArray(input.scenes) ? input.scenes : [];
    if (!rawProducts.length || !rawScenes.length) {
      throw appError("请至少上传 1 张产品原图和 1 张场景图。", 400, "SCENE_SWAP_INPUT_EMPTY");
    }
    const products = rawProducts.map((p, i) => ({
      name: String(p.name || `P${String(i + 1).padStart(2, "0")}`).trim().slice(0, 120),
      image_url: cleanCacheUrl(p.image_url, tenantId, !generate)
    }));
    const scenes = rawScenes.map((s, i) => ({
      name: String(s.name || `S${String(i + 1).padStart(2, "0")}`).trim().slice(0, 120),
      image_url: cleanCacheUrl(s.image_url, tenantId, !generate)
    }));

    const pairs = [];
    if (mode === "pair") {
      const len = Math.min(products.length, scenes.length);
      for (let i = 0; i < len; i++) pairs.push([i, i]);
    } else {
      for (let p = 0; p < products.length; p++) {
        for (let s = 0; s < scenes.length; s++) pairs.push([p, s]);
      }
    }
    if (!pairs.length || pairs.length > 60) {
      throw appError("单次批量换场景组合数需在 1 ~ 60 张之间（如 4 产品 × 5 场景 = 20 张）。", 400, "SCENE_SWAP_PAIR_LIMIT");
    }

    const prompt = String(input.prompt || "").trim().slice(0, 4000) || DEFAULT_SCENE_SWAP_PROMPT;
    const ratio = ["1:1", "3:4", "4:3", "9:16", "16:9", "auto"].includes(input.ratio) ? input.ratio : "1:1";
    const title = String(input.title || `${products.length}款产品 × ${scenes.length}个场景`).trim().slice(0, 160);
    const preCells = Array.isArray(input.cells) ? input.cells : [];
    const now = new Date().toISOString();

    if (generate && (!this.toolbox || typeof this.toolbox.createBatch !== "function")) {
      throw appError("生图调度服务未启用。", 503, "SCENE_SWAP_GENERATION_UNAVAILABLE");
    }

    const batchId = runInTransaction(this.db, () => {
      const nextNum = Number(this.db.prepare("SELECT COUNT(*) AS n FROM scene_swap_batches WHERE tenant_id = ?").get(tenantId).n || 0) + 1;
      const batchCode = "SW" + String(nextNum).padStart(4, "0");
      const toolboxBatchId = generate ? ("batch-sw-" + batchCode + "-" + randomUUID().slice(0, 8)) : "";

      if (generate) {
        const allRefs = [...new Set([...products.map(p => p.image_url), ...scenes.map(s => s.image_url)])];
        const pages = pairs.map(([pi, si]) => ({
          purpose: `${products[pi].name} × ${scenes[si].name}`,
          reference_images: [products[pi].image_url, scenes[si].image_url],
          prompt
        }));
        this.toolbox.createBatch({
          client_batch_id: toolboxBatchId,
          platform: "scene_swap",
          platform_id: batchCode,
          board_title: title,
          reference_images: allRefs,
          storyboard_pages: pages,
          use_system_prompt: false,
          settings: { platform: "1688", country: "通用", language: "中文", style: "产品换场景", ratio }
        }, requestId);
      }

      const info = this.db.prepare(
        `INSERT INTO scene_swap_batches(tenant_id, batch_code, title, mode, prompt, ratio, products_json, scenes_json, request_key, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(tenantId, batchCode, title, mode, prompt, ratio, JSON.stringify(products), JSON.stringify(scenes), reqKey, generate ? "queued" : "ready", now, now);
      const id = Number(info.lastInsertRowid);

      const ins = this.db.prepare(
        `INSERT INTO scene_swap_cells(tenant_id, batch_id, product_index, scene_index, product_name, scene_name,
          product_image_url, scene_image_url, toolbox_batch_id, page_index, output_image_url, status, picked, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      pairs.forEach(([pi, si], idx) => {
        const pre = !generate ? preCells.find(c => Number(c.product_index) === pi && Number(c.scene_index) === si) : null;
        const outUrl = pre?.output_image_url ? cleanCacheUrl(pre.output_image_url, tenantId, true) : "";
        const st = generate ? "queued" : (pre?.status || (outUrl ? "succeeded" : "failed"));
        ins.run(
          tenantId, id, pi, si, products[pi].name, scenes[si].name,
          products[pi].image_url, scenes[si].image_url,
          toolboxBatchId, idx, outUrl, st, pre?.picked ? 1 : 0, String(pre?.error_message || "").slice(0, 300), now, now
        );
      });
      return id;
    });

    const retainRefs = [...new Set([...products.map(p => p.image_url), ...scenes.map(s => s.image_url)])]
      .filter(u => typeof u === "string" && u.startsWith(`/api/v1/cache/image/${tenantId}/`));
    if (retainRefs.length) this.images?.retainAssets?.(retainRefs, "scene_swap:" + batchId);

    const batch = this.getBatch(batchId, tenantId);
    this._publish({ resource: "scene_swap", action: "created", ids: [String(batchId)] }, requestId, tenantId);
    return { batch, deduplicated: false };
  }

  setCellPicked(cellId, picked, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const cell = this.db.prepare("SELECT * FROM scene_swap_cells WHERE id = ? AND tenant_id = ?").get(Number(cellId), tenantId);
    if (!cell) throw appError("找不到该场景格。", 404, "SCENE_SWAP_CELL_NOT_FOUND");
    const now = new Date().toISOString();
    this.db.prepare("UPDATE scene_swap_cells SET picked = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
      .run(picked ? 1 : 0, now, cell.id, tenantId);
    this._publish({ resource: "scene_swap", action: "picked", ids: [String(cell.batch_id)] }, requestId, tenantId);
    return { batch: this.getBatch(cell.batch_id, tenantId) };
  }

  retryCell(cellId, input = {}, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const cell = this.db.prepare("SELECT * FROM scene_swap_cells WHERE id = ? AND tenant_id = ?").get(Number(cellId), tenantId);
    if (!cell) throw appError("找不到该场景格。", 404, "SCENE_SWAP_CELL_NOT_FOUND");
    const batch = this.db.prepare("SELECT * FROM scene_swap_batches WHERE id = ? AND tenant_id = ?").get(cell.batch_id, tenantId);
    if (!batch) throw appError("找不到该批次。", 404, "SCENE_SWAP_NOT_FOUND");
    if (!this.toolbox || typeof this.toolbox.createBatch !== "function") {
      throw appError("生图调度服务未启用。", 503, "SCENE_SWAP_GENERATION_UNAVAILABLE");
    }
    const pUrl = cleanCacheUrl(cell.product_image_url, tenantId, false);
    const sUrl = cleanCacheUrl(cell.scene_image_url, tenantId, false);
    const prompt = String(input.prompt || batch.prompt || DEFAULT_SCENE_SWAP_PROMPT).trim().slice(0, 4000);
    const tbId = "batch-sw-retry-" + cell.id + "-" + randomUUID().slice(0, 8);
    const now = new Date().toISOString();

    runInTransaction(this.db, () => {
      this.toolbox.createBatch({
        client_batch_id: tbId,
        platform: "scene_swap",
        platform_id: batch.batch_code,
        board_title: `${cell.product_name} × ${cell.scene_name}`,
        reference_images: [pUrl, sUrl],
        storyboard_pages: [{ purpose: `重画 ${cell.product_name} × ${cell.scene_name}`, reference_images: [pUrl, sUrl], prompt }],
        use_system_prompt: false,
        settings: { platform: "1688", country: "通用", language: "中文", style: "产品换场景", ratio: batch.ratio || "1:1" }
      }, requestId);
      this.db.prepare(
        "UPDATE scene_swap_cells SET output_image_url = '', status = 'queued', error_message = '', toolbox_batch_id = ?, page_index = 0, updated_at = ? WHERE id = ? AND tenant_id = ?"
      ).run(tbId, now, cell.id, tenantId);
      this.db.prepare("UPDATE scene_swap_batches SET status = 'queued', updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run(now, batch.id, tenantId);
    });

    this._publish({ resource: "scene_swap", action: "retried", ids: [String(batch.id)] }, requestId, tenantId);
    return { batch: this.getBatch(batch.id, tenantId) };
  }

  /** Promote one product row (picked cells, or all succeeded cells) into a Studio 1688 product with trio lineage. */
  async promoteProductToStudio(batchId, productIndex, input = {}, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    if (!this.studio) throw appError("商品工作台服务未启用。", 503, "STUDIO_UNAVAILABLE");
    const batch = this.getBatch(batchId, tenantId);
    const pIdx = Number(productIndex);
    const product = batch.products[pIdx];
    if (!product) throw appError("找不到该产品行。", 404, "SCENE_SWAP_PRODUCT_NOT_FOUND");
    const rowCells = batch.cells.filter(c => Number(c.product_index) === pIdx);
    const picked = rowCells.filter(c => c.picked && c.output_image_url);
    const ok = rowCells.filter(c => c.status === "succeeded" && c.output_image_url);
    const chosen = (picked.length ? picked : ok).slice(0, 5);
    if (!chosen.length) throw appError("该产品暂无可用成图，请等待生图完成或重画失败格。", 400, "SCENE_SWAP_NO_OUTPUTS");

    const gallery = chosen.map(c => c.output_image_url);
    const cleanName = product.name.replace(/\.[^.]+$/, "").trim() || `新款 ${batch.batch_code}-${pIdx + 1}`;
    const pid = String(input.platform_id || (`SW-${batch.batch_code}-P${pIdx + 1}-${Date.now().toString(36).slice(-4)}`)).slice(0, 80);
    const catId = String(input.category_id || "1037271").trim();

    const created = await this.studio.initProduct({
      platform: "1688",
      platform_id: pid,
      product_name: String(input.product_name || cleanName).slice(0, 120),
      category_id: catId,
      gallery_image_urls: gallery,
      main_image_url: gallery[0],
      sku: [{ sku_id: pid + "-01", SubSku1: "颜色:默认款", sku_price: "", sku_stock: null, sku_image_url: gallery[0] }]
    }, requestId);

    let ver = created?.product?.version || 1;
    const stageRes = await this.studio.recordStageOutput("1688", pid, "images", {
      version: ver,
      gallery_image_urls: gallery,
      main_image_url: gallery[0],
      lineage: chosen.map((c, idx) => ({
        result_url: c.output_image_url,
        original_url: c.product_image_url,
        reference_url: c.scene_image_url,
        slot: `gallery:${idx}`
      }))
    }, requestId);
    ver = stageRes?.product?.version || ver;

    return {
      platform: "1688",
      platform_id: pid,
      version: ver,
      gallery_count: gallery.length,
      studio_url: `/studio?platform=1688&id=${encodeURIComponent(pid)}`
    };
  }

  deleteBatch(batchId, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const id = Number(batchId);
    const existing = this.db.prepare("SELECT products_json, scenes_json FROM scene_swap_batches WHERE tenant_id = ? AND id = ?").get(tenantId, id);
    const deleted = runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM scene_swap_cells WHERE tenant_id = ? AND batch_id = ?").run(tenantId, id);
      const r = this.db.prepare("DELETE FROM scene_swap_batches WHERE tenant_id = ? AND id = ?").run(tenantId, id);
      return r.changes > 0;
    });
    if (!deleted) throw appError("找不到该批量换场景任务。", 404, "SCENE_SWAP_NOT_FOUND");
    if (existing) {
      const urls = [...safeJson(existing.products_json, []).map(p => p?.image_url), ...safeJson(existing.scenes_json, []).map(s => s?.image_url)]
        .filter(u => typeof u === "string" && u.startsWith(`/api/v1/cache/image/${tenantId}/`));
      if (urls.length) this.images?.releaseAssets?.(urls, "scene_swap:" + id, { keepUntilExpiry: true });
    }
    this._publish({ resource: "scene_swap", action: "deleted", ids: [String(id)] }, requestId, tenantId);
    return { deleted: true, id };
  }
}

module.exports = { SceneSwapService, DEFAULT_SCENE_SWAP_PROMPT };
