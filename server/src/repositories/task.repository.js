const fs = require("node:fs");
const path = require("node:path");
const { requireTenantId } = require("../db/tenant-context");
const { writeJsonAtomic } = require("../storage/json-file-store");

function taskId(value) {
  const id = String(value || "");
  if (!/^[a-zA-Z0-9-]+$/.test(id)) {
    const error = new Error("任务 ID 无效。");
    error.code = "TASK_ID_INVALID"; error.statusCode = 400;
    throw error;
  }
  return id;
}

function cancelledError() {
  const error = new Error("单结果图片任务已被放弃。");
  error.code = "DIRECT_IMAGE_TASK_CANCELLED"; error.statusCode = 409;
  return error;
}

class SqliteTaskStore {
  constructor(options) {
    this.db = options.db;
    this.taskType = options.taskType;
    this.ignoreCorrupt = options.ignoreCorrupt !== false;
  }

  parse(row) {
    if (!row || row.status === "cancelled") return null;
    try { return JSON.parse(row.payload_json); }
    catch (error) { if (!this.ignoreCorrupt) throw error; return null; }
  }

  read(id, tenantId) {
    return this.parse(this.db.prepare("SELECT status, payload_json FROM ai_tasks WHERE tenant_id = ? AND task_type = ? AND id = ?")
      .get(requireTenantId(tenantId), this.taskType, taskId(id)));
  }

  exists(id, tenantId) {
    return Boolean(this.db.prepare("SELECT 1 FROM ai_tasks WHERE tenant_id = ? AND task_type = ? AND id = ? AND status != 'cancelled'")
      .get(requireTenantId(tenantId), this.taskType, taskId(id)));
  }

  isCancelled(id, tenantId) {
    const row = this.db.prepare("SELECT status FROM ai_tasks WHERE tenant_id = ? AND task_type = ? AND id = ?")
      .get(requireTenantId(tenantId), this.taskType, taskId(id));
    return row?.status === "cancelled";
  }

  save(task, explicitTenantId) {
    require("../storage/image-metadata").assertImageMetadataOnly(task);
    const id = taskId(task.id), tenantId = requireTenantId(explicitTenantId ?? task.tenant_id);
    const now = new Date().toISOString(), identity = task.identity || {};
    task.tenant_id = tenantId; task.created_at = task.created_at || now; task.updated_at = now;
    if (this.isCancelled(id, tenantId)) throw cancelledError();
    const result = this.db.prepare(
      "INSERT INTO ai_tasks (id, tenant_id, user_id, task_type, platform, platform_id, temu_main_id, status, payload_json, credit_tx_id, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, task_type, id) DO UPDATE SET "
      + "temu_main_id = excluded.temu_main_id, status = excluded.status, payload_json = excluded.payload_json, "
      + "credit_tx_id = COALESCE(excluded.credit_tx_id, ai_tasks.credit_tx_id), updated_at = excluded.updated_at WHERE ai_tasks.status != 'cancelled'"
    ).run(id, tenantId, task.user_id || null, this.taskType, identity.platform || task.platform || "temu",
      String(identity.platform_id || task.temu_platform_id || "") || null,
      String(identity.main_id || task.temu_main_id || "") || null,
      String(task.status || "queued"), JSON.stringify(task), task.credit_tx_id || null, task.created_at, now);
    if (!result.changes) throw cancelledError();
    return task;
  }

  list(tenantId, orderBy = "updated_at") {
    const order = orderBy === "created_at" ? "created_at" : "updated_at";
    const rows = this.db.prepare("SELECT status, payload_json FROM ai_tasks WHERE tenant_id = ? AND task_type = ? AND status != 'cancelled' ORDER BY " + order + " DESC")
      .all(requireTenantId(tenantId), this.taskType);
    return rows.map(row => { try { return this.parse(row); } catch (_) { return null; } }).filter(Boolean);
  }

  cancel(id, task, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId), safeId = taskId(id), now = new Date().toISOString();
    const payload = Object.assign({}, task || { id: safeId }, { status: "cancelled", cancelled_at: now });
    this.db.prepare("INSERT INTO ai_tasks (id, tenant_id, task_type, status, payload_json, created_at, updated_at) VALUES (?, ?, ?, 'cancelled', ?, ?, ?) "
      + "ON CONFLICT(tenant_id, task_type, id) DO UPDATE SET status = 'cancelled', payload_json = excluded.payload_json, updated_at = excluded.updated_at")
      .run(safeId, tenantId, this.taskType, JSON.stringify(payload), now, now);
  }

  remove(id, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId), safeId = taskId(id);
    const res = this.db.prepare("DELETE FROM ai_tasks WHERE tenant_id = ? AND task_type = ? AND id = ?")
      .run(tenantId, this.taskType, safeId);
    return Number(res.changes || 0) > 0;
  }

  /** Startup-only scan; each subsequent write restores the row's explicit tenant scope. */
  interruptedCandidates(options = {}) {
    return this.db.prepare("SELECT tenant_id, status, payload_json FROM ai_tasks WHERE task_type = ? AND (status IN ('queued', 'generating') "
      + "OR (? = 1 AND status = 'interrupted' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.provider_result') END IS NOT NULL))")
      .all(this.taskType, options.includeProviderResults ? 1 : 0).flatMap(row => {
        try { return [{ tenantId: Number(row.tenant_id), task: JSON.parse(row.payload_json) }]; } catch (_) { return []; }
      });
  }
}

class FileTaskStore {
  constructor(options) {
    this.directory = options.directory || ".";
    this.ignoreCorrupt = options.ignoreCorrupt !== false;
    fs.mkdirSync(this.directory, { recursive: true });
  }

  filePath(id) { return path.join(this.directory, taskId(id) + ".json"); }
  isCancelled(id) { return fs.existsSync(this.filePath(id) + ".cancelled"); }
  exists(id) { return !this.isCancelled(id) && fs.existsSync(this.filePath(id)); }
  read(id) {
    if (!this.exists(id)) return null;
    try { return JSON.parse(fs.readFileSync(this.filePath(id), "utf8")); }
    catch (error) { if (!this.ignoreCorrupt) throw error; return null; }
  }
  save(task) {
    require("../storage/image-metadata").assertImageMetadataOnly(task);
    if (this.isCancelled(task.id)) throw cancelledError();
    task.updated_at = new Date().toISOString();
    return writeJsonAtomic(this.filePath(task.id), task);
  }
  list() {
    return fs.readdirSync(this.directory).filter(name => /^[a-zA-Z0-9-]+\.json$/.test(name))
      .map(name => { try { return this.read(name.slice(0, -5)); } catch (_) { return null; } }).filter(Boolean);
  }
  cancel(id, task) {
    const file = this.filePath(id);
    if (!this.isCancelled(id)) writeJsonAtomic(file + ".cancelled", { id, provider_task_id: String(task?.provider_task_id || ""), cancelled_at: new Date().toISOString() });
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  remove(id) {
    const file = this.filePath(id);
    let removed = false;
    if (fs.existsSync(file)) { fs.unlinkSync(file); removed = true; }
    if (fs.existsSync(file + ".cancelled")) { fs.unlinkSync(file + ".cancelled"); removed = true; }
    return removed;
  }
  interruptedCandidates(options = {}) {
    return this.list().filter(task => ["queued", "generating"].includes(task.status)
      || (options.includeProviderResults && task.status === "interrupted" && task.provider_result)).map(task => ({ task, tenantId: undefined }));
  }
}

function createTaskStore(options) { return options.db ? new SqliteTaskStore(options) : new FileTaskStore(options); }
module.exports = { createTaskStore, SqliteTaskStore, FileTaskStore };
