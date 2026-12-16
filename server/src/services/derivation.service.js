"use strict";

const { randomUUID } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");

function cleanUrl(raw, tenantId) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (value.startsWith("/api/v1/cache/image/")) {
    const clean = value.split("?")[0];
    if (!clean.startsWith(`/api/v1/cache/image/${tenantId}/`) || clean.includes("..")) {
      throw appError("图片不属于当前工作区。", 403, "DERIVATION_ASSET_FORBIDDEN");
    }
    return clean;
  }
  if (/^\/1688\/new-arrivals\/images\/[\da-f]{64}\.(?:jpg|png|webp)$/.test(value)) {
    return value;
  }
  if (/^https:\/\/[^\s"'<>]+$/i.test(value)) return value;
  throw appError("图片地址格式无效，仅支持工作区缓存图、新品雷达图或 HTTPS 链接。", 400, "DERIVATION_URL_INVALID");
}

function isTenantCacheUrl(url, tenantId) {
  return typeof url === "string" && url.startsWith(`/api/v1/cache/image/${tenantId}/`);
}

/** Standalone hot-product derivation service (isolated from products archive; shared by HTTP & CLI). */
class DerivationService {
  constructor({ db, toolbox, images, events }) {
    this.db = db;
    this.toolbox = toolbox || null;
    this.images = images || null;
    this.events = events || null;
    this._ensureSchema();
  }

  _ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS derivation_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        row_code TEXT NOT NULL,
        source_title TEXT NOT NULL DEFAULT '',
        source_image_url TEXT NOT NULL,
        reference_image_url TEXT NOT NULL DEFAULT '',
        source_offer_id TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '',
        batch_id TEXT NOT NULL DEFAULT '',
        request_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS derivation_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        row_id INTEGER NOT NULL,
        slot_index INTEGER NOT NULL,
        image_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'succeeded',
        picked INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_deriv_rows_tenant ON derivation_rows(tenant_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_deriv_rows_req ON derivation_rows(tenant_id, request_key);
      CREATE INDEX IF NOT EXISTS idx_deriv_items_row ON derivation_items(tenant_id, row_id, slot_index ASC);
      CREATE INDEX IF NOT EXISTS idx_deriv_items_picked ON derivation_items(tenant_id, picked, id DESC);
    `);
  }

  _publish(payload, requestId, tenantId) {
    if (this.events && typeof this.events.publish === "function") {
      try {
        this.events.publish({ ...payload, tenant_id: tenantId }, requestId || "");
      } catch {}
    }
  }

  _resign(value) {
    if (this.images && typeof this.images.resignValue === "function") {
      return this.images.resignValue(value);
    }
    return value;
  }

  /** Pull latest status/images from toolbox batch when a row was created with generate=true. */
  _syncBatchIfNeeded(row) {
    if (!row?.batch_id || !this.toolbox || typeof this.toolbox.getTask !== "function") return row;
    if (row.status === "ready" || row.status === "failed") return row;
    let task = null;
    try { task = this.toolbox.getTask(row.batch_id); } catch {}
    if (!task || !Array.isArray(task.pages) || !task.pages.length) return row;

    const now = new Date().toISOString();
    const existing = this.db.prepare(
      "SELECT id, slot_index FROM derivation_items WHERE tenant_id = ? AND row_id = ? ORDER BY slot_index ASC"
    ).all(row.tenant_id, row.id);
    const bySlot = new Map(existing.map(x => [x.slot_index, x.id]));

    const updateItem = this.db.prepare(
      "UPDATE derivation_items SET image_url = ?, status = ?, error_message = ?, updated_at = ? WHERE id = ? AND tenant_id = ?"
    );
    const insertItem = this.db.prepare(
      `INSERT INTO derivation_items(tenant_id, row_id, slot_index, image_url, status, picked, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
    );

    runInTransaction(this.db, () => {
      task.pages.forEach((pg, idx) => {
        const slot = idx + 1;
        const img = String(pg.image_url || "").split("?")[0];
        const st = pg.status === "succeeded" ? "succeeded"
          : (pg.status === "failed" || pg.status === "interrupted") ? "failed"
          : pg.status === "generating" ? "running" : "queued";
        const err = String(pg.error || "").slice(0, 300);
        const existingId = bySlot.get(slot);
        if (existingId) updateItem.run(img, st, err, now, existingId, row.tenant_id);
        else insertItem.run(row.tenant_id, row.id, slot, img, st, err, now, now);
      });
      const nextStatus = task.status === "completed" || task.status === "partial" ? "ready"
        : task.status === "failed" ? "failed"
        : task.status === "generating" ? "running" : "queued";
      this.db.prepare("UPDATE derivation_rows SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run(nextStatus, now, row.id, row.tenant_id);
      row.status = nextStatus;
      row.updated_at = now;
    });
    return row;
  }

  _hydrateRow(row) {
    if (!row) return null;
    this._syncBatchIfNeeded(row);
    const items = this.db.prepare(
      `SELECT id, row_id, slot_index, image_url, status, picked, error_message, created_at, updated_at
       FROM derivation_items WHERE tenant_id = ? AND row_id = ? ORDER BY slot_index ASC, id ASC`
    ).all(row.tenant_id, row.id).map(it => ({
      id: it.id,
      row_id: it.row_id,
      slot_index: it.slot_index,
      image_url: it.image_url,
      status: it.status,
      picked: Boolean(it.picked),
      error_message: it.error_message || "",
      created_at: it.created_at,
      updated_at: it.updated_at
    }));
    const stats = {
      total: items.length,
      succeeded: items.filter(i => i.status === "succeeded" && i.image_url).length,
      failed: items.filter(i => i.status === "failed").length,
      picked: items.filter(i => i.picked).length
    };
    return this._resign({
      id: row.id,
      row_code: row.row_code,
      source_title: row.source_title,
      source_image_url: row.source_image_url,
      reference_image_url: row.reference_image_url,
      source_offer_id: row.source_offer_id,
      prompt: row.prompt,
      batch_id: row.batch_id,
      status: row.status,
      stats,
      items,
      created_at: row.created_at,
      updated_at: row.updated_at
    });
  }

  listRows(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const q = String(options.q || "").trim();
    const pickedOnly = Boolean(options.picked_only);
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));

    const where = ["tenant_id = ?"];
    const args = [tenantId];
    if (q) {
      where.push("(instr(lower(source_title), lower(?)) > 0 OR instr(lower(prompt), lower(?)) > 0 OR row_code = ? OR source_offer_id = ?)");
      args.push(q, q, q, q);
    }
    if (pickedOnly) {
      where.push("EXISTS (SELECT 1 FROM derivation_items i WHERE i.tenant_id = derivation_rows.tenant_id AND i.row_id = derivation_rows.id AND i.picked = 1)");
    }

    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM derivation_rows WHERE ${where.join(" AND ")}`).get(...args).n;
    const rows = this.db.prepare(
      `SELECT * FROM derivation_rows WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ? OFFSET ?`
    ).all(...args, limit, (page - 1) * limit);

    const hydrated = rows.map(r => this._hydrateRow(r));
    const totals = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM derivation_rows WHERE tenant_id = ?) AS rows_count,
        (SELECT COUNT(*) FROM derivation_items WHERE tenant_id = ?) AS items_count,
        (SELECT COUNT(*) FROM derivation_items WHERE tenant_id = ? AND picked = 1) AS picked_count
    `).get(tenantId, tenantId, tenantId);

    return {
      rows: hydrated,
      total,
      page,
      limit,
      summary: {
        rows: Number(totals.rows_count || 0),
        items: Number(totals.items_count || 0),
        picked: Number(totals.picked_count || 0)
      }
    };
  }

  getRow(rowId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db.prepare("SELECT * FROM derivation_rows WHERE id = ? AND tenant_id = ?").get(Number(rowId), tenantId);
    if (!row) throw appError("找不到该爆款衍生记录。", 404, "DERIVATION_ROW_NOT_FOUND");
    return this._hydrateRow(row);
  }

  createRow(input = {}, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const reqKey = String(input.request_key || "").trim().slice(0, 120);
    if (reqKey) {
      const existing = this.db.prepare("SELECT * FROM derivation_rows WHERE tenant_id = ? AND request_key = ? LIMIT 1").get(tenantId, reqKey);
      if (existing) return { row: this._hydrateRow(existing), deduplicated: true };
    }

    const sourceImage = cleanUrl(input.source_image_url, tenantId);
    if (!sourceImage) throw appError("请提供原图地址 source_image_url。", 400, "DERIVATION_SOURCE_REQUIRED");
    const refImage = input.reference_image_url ? cleanUrl(input.reference_image_url, tenantId) : "";
    const title = String(input.source_title || "").trim().slice(0, 200);
    const offerId = String(input.source_offer_id || "").trim().slice(0, 64);
    const prompt = String(input.prompt || "").trim().slice(0, 4000);
    const generate = Boolean(input.generate);
    const itemsIn = Array.isArray(input.items) ? input.items : [];
    const cleanedItems = itemsIn.map(it => ({
      image_url: it.image_url ? cleanUrl(it.image_url, tenantId) : "",
      status: ["queued", "running", "succeeded", "failed"].includes(it.status) ? it.status : "succeeded",
      picked: Boolean(it.picked),
      error_message: String(it.error_message || "").slice(0, 300)
    }));

    const count = generate ? Math.max(1, Math.min(20, Number(input.count) || 5)) : cleanedItems.length;
    const ratio = ["1:1", "3:4", "4:3", "9:16", "16:9", "auto"].includes(input.ratio) ? input.ratio : "1:1";
    const now = new Date().toISOString();

    let batchId = "";
    if (generate) {
      if (!this.toolbox || typeof this.toolbox.createBatch !== "function") {
        throw appError("生图调度服务未启用。", 503, "DERIVATION_GENERATION_UNAVAILABLE");
      }
      if (!prompt) throw appError("发起批量衍生生图需要填写 prompt。", 400, "DERIVATION_PROMPT_REQUIRED");
      if (!isTenantCacheUrl(sourceImage, tenantId)) {
        throw appError("批量衍生生图的原图需先上传至工作区缓存（/api/v1/cache/assets）。", 400, "DERIVATION_CACHE_IMAGE_REQUIRED");
      }
      if (refImage && !isTenantCacheUrl(refImage, tenantId)) {
        throw appError("参考图需先上传至工作区缓存（/api/v1/cache/assets）。", 400, "DERIVATION_CACHE_IMAGE_REQUIRED");
      }
      batchId = "batch-drv-" + (reqKey ? reqKey.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40) : randomUUID().slice(0, 12));
    }

    const rowId = runInTransaction(this.db, () => {
      if (reqKey) {
        const dup = this.db.prepare("SELECT id FROM derivation_rows WHERE tenant_id = ? AND request_key = ? LIMIT 1").get(tenantId, reqKey);
        if (dup) return dup.id;
      }
      const nextNum = Number(this.db.prepare("SELECT COUNT(*) AS n FROM derivation_rows WHERE tenant_id = ?").get(tenantId).n || 0) + 1;
      const rowCode = String(nextNum).padStart(4, "0");

      if (generate) {
        const refs = refImage ? [sourceImage, refImage] : [sourceImage];
        const pages = Array.from({ length: count }, (_, i) => ({
          purpose: `爆款衍生 #${i + 1}`,
          prompt: `${prompt}\n以图1为原款参考进行系列化爆款衍生设计，保持品类与做工质感，输出单张完整无字商品图（变体 #${i + 1}）。`
        }));
        this.toolbox.createBatch({
          client_batch_id: batchId,
          platform: "derivation",
          platform_id: rowCode,
          board_title: title || ("爆款衍生 " + rowCode),
          reference_images: refs,
          storyboard_pages: pages,
          use_system_prompt: false,
          settings: { platform: "1688", country: "通用", language: "中文", style: "爆款衍生", ratio }
        }, requestId);
      }

      const info = this.db.prepare(
        `INSERT INTO derivation_rows(tenant_id, row_code, source_title, source_image_url, reference_image_url, source_offer_id, prompt, batch_id, request_key, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(tenantId, rowCode, title, sourceImage, refImage, offerId, prompt, batchId, reqKey, generate ? "queued" : "ready", now, now);
      const insertedId = Number(info.lastInsertRowid);

      const insItem = this.db.prepare(
        `INSERT INTO derivation_items(tenant_id, row_id, slot_index, image_url, status, picked, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      if (generate) {
        for (let i = 1; i <= count; i++) {
          insItem.run(tenantId, insertedId, i, "", "queued", 0, "", now, now);
        }
      } else {
        cleanedItems.forEach((it, idx) => {
          insItem.run(tenantId, insertedId, idx + 1, it.image_url, it.status, it.picked ? 1 : 0, it.error_message, now, now);
        });
      }
      return insertedId;
    });

    const row = this.getRow(rowId, tenantId);
    this._publish({ resource: "derivations", action: "created", ids: [String(rowId)] }, requestId, tenantId);
    return { row, deduplicated: false };
  }

  appendItems(rowId, items = [], explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const id = Number(rowId);
    const row = this.db.prepare("SELECT * FROM derivation_rows WHERE id = ? AND tenant_id = ?").get(id, tenantId);
    if (!row) throw appError("找不到该爆款衍生记录。", 404, "DERIVATION_ROW_NOT_FOUND");
    if (!Array.isArray(items) || !items.length) throw appError("请提供至少 1 张衍生图。", 400, "DERIVATION_ITEMS_REQUIRED");
    const cleaned = items.map(it => ({
      image_url: cleanUrl(it.image_url, tenantId),
      status: ["queued", "running", "succeeded", "failed"].includes(it.status) ? it.status : "succeeded",
      picked: Boolean(it.picked),
      error_message: String(it.error_message || "").slice(0, 300)
    }));
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      const maxSlot = Number(this.db.prepare(
        "SELECT COALESCE(MAX(slot_index), 0) AS m FROM derivation_items WHERE tenant_id = ? AND row_id = ?"
      ).get(tenantId, id).m || 0);
      const ins = this.db.prepare(
        `INSERT INTO derivation_items(tenant_id, row_id, slot_index, image_url, status, picked, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      cleaned.forEach((it, idx) => {
        ins.run(tenantId, id, maxSlot + idx + 1, it.image_url, it.status, it.picked ? 1 : 0, it.error_message, now, now);
      });
      this.db.prepare("UPDATE derivation_rows SET status = 'ready', updated_at = ? WHERE id = ? AND tenant_id = ?").run(now, id, tenantId);
    });
    const hydrated = this.getRow(id, tenantId);
    this._publish({ resource: "derivations", action: "updated", ids: [String(id)] }, requestId, tenantId);
    return { row: hydrated };
  }

  setPicked(itemId, picked, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const id = Number(itemId);
    const existing = this.db.prepare("SELECT * FROM derivation_items WHERE id = ? AND tenant_id = ?").get(id, tenantId);
    if (!existing) throw appError("找不到该衍生图条目。", 404, "DERIVATION_ITEM_NOT_FOUND");
    const next = picked ? 1 : 0;
    const now = new Date().toISOString();
    this.db.prepare("UPDATE derivation_items SET picked = ?, updated_at = ? WHERE id = ? AND tenant_id = ?").run(next, now, id, tenantId);
    this._publish({ resource: "derivations", action: "picked", ids: [String(existing.row_id), String(id)] }, requestId, tenantId);
    return {
      item: this._resign({
        id: existing.id,
        row_id: existing.row_id,
        slot_index: existing.slot_index,
        image_url: existing.image_url,
        picked: Boolean(next)
      }),
      row: this.getRow(existing.row_id, tenantId)
    };
  }

  listPicked(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
    const where = ["i.tenant_id = ?", "i.picked = 1"];
    const args = [tenantId];
    if (options.row_id) {
      where.push("i.row_id = ?");
      args.push(Number(options.row_id));
    }
    const rows = this.db.prepare(
      `SELECT i.id, i.row_id, i.slot_index, i.image_url, i.updated_at,
              r.row_code, r.source_title, r.source_image_url, r.source_offer_id, r.prompt
       FROM derivation_items i
       JOIN derivation_rows r ON r.id = i.row_id AND r.tenant_id = i.tenant_id
       WHERE ${where.join(" AND ")}
       ORDER BY i.updated_at DESC, i.id DESC LIMIT ?`
    ).all(...args, limit);
    return this._resign({
      items: rows.map(r => ({
        item_id: r.id,
        row_id: r.row_id,
        row_code: r.row_code,
        slot_index: r.slot_index,
        image_url: r.image_url,
        source_title: r.source_title,
        source_image_url: r.source_image_url,
        source_offer_id: r.source_offer_id,
        prompt: r.prompt,
        picked_at: r.updated_at
      })),
      total: rows.length
    });
  }

  deleteRow(rowId, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const id = Number(rowId);
    const deleted = runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM derivation_items WHERE row_id = ? AND tenant_id = ?").run(id, tenantId);
      return this.db.prepare("DELETE FROM derivation_rows WHERE id = ? AND tenant_id = ?").run(id, tenantId).changes;
    });
    if (!deleted) throw appError("找不到该爆款衍生记录。", 404, "DERIVATION_ROW_NOT_FOUND");
    this._publish({ resource: "derivations", action: "deleted", ids: [String(id)] }, requestId, tenantId);
    return { deleted: true, id };
  }
}

module.exports = { DerivationService };
