const fs = require("fs");
const path = require("path");
const { computeImageTaskProgress } = require("./task-lifecycle");

const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_FINISHED = 1000;
const TERMINAL = new Set(["succeeded", "failed", "timeout", "cancelled", "interrupted"]);
const PHASES = new Set(["queued", "preparing", "submitting", "upstream_queued", "upstream_running", "downloading", ...TERMINAL]);
const TEXT_FIELDS = [
  "execution_id", "source", "mode", "request_id", "direct_task_id", "carousel_task_id",
  "multi_fusion_task_id", "toolbox_task_id", "toolbox_page_id", "generation_id",
  "temu_main_id", "temu_platform_id", "sku_id", "provider_task_id", "provider_status",
  "provider_submitted_at", "error_code", "error_message", "username", "channel_name",
  "model", "summary"
];
const NUMBER_FIELDS = [
  "tenant_id", "user_id", "channel_id", "credits_cost", "credit_tx_id", "duration_ms",
  "upstream_ms", "download_ms",
  "carousel_page_index", "multi_fusion_page_index", "candidate_index", "sku_index",
  "download_attempt", "download_bytes", "download_total_bytes", "download_speed_bps"
];
const TIME_FIELDS = ["created_at", "updated_at", "started_at", "finished_at"];

/** Select only short identity/status metadata; never persist prompts, credentials, images or URLs. */
function selectMetadata(input) {
  const value = input || {};
  const result = {};
  for (const key of TEXT_FIELDS) {
    if (value[key] !== undefined) {
      result[key] = String(value[key] || "").slice(0, 200);
    }
  }
  for (const key of NUMBER_FIELDS) {
    if (value[key] !== undefined && value[key] !== "" && value[key] !== null && Number.isFinite(Number(value[key])) && Number(value[key]) >= 0) {
      result[key] = Math.max(0, Math.floor(Number(value[key])));
    }
  }
  if (value.refunded !== undefined) {
    result.refunded = Boolean(value.refunded);
  }
  if (PHASES.has(value.phase)) { result.phase = value.phase; }
  return result;
}

/** Persist a bounded read-only ledger independent of disposable business runtime records. */
class ImageTaskHistoryService {
  /** Load existing metadata and end unfinished local tracking without resuming upstream work. */
  constructor(options) {
    const settings = options || {};
    this.now = settings.now || Date.now;
    this.file = path.join(settings.cacheDirectory, "runtime", "image-task-history.json");
    this.records = new Map();
    this.storageWarning = "";
    this.flushMs = Math.max(1, Number(settings.flushMs || 200));
    this.dirty = false;
    this.flushTimer = null;
    this.writePromise = null;
    this.closed = false;
    try {
      const payload = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!payload || !Array.isArray(payload.tasks)) { throw new Error("Invalid task history"); }
      const timestamp = this.timestamp();
      for (const stored of payload.tasks) {
        const record = selectMetadata(stored);
        if (!record.execution_id || !record.phase || !Number.isFinite(Date.parse(stored.created_at))) { continue; }
        for (const key of TIME_FIELDS) {
          record[key] = Number.isFinite(Date.parse(stored[key])) ? new Date(stored[key]).toISOString() : "";
        }
        if (!TERMINAL.has(record.phase)) {
          record.phase = "interrupted";
          record.error_code = "SERVER_RESTARTED";
          record.finished_at = timestamp;
          record.updated_at = timestamp;
        }
        this.records.set(record.execution_id, record);
      }
      this.prune();
      this.persist();
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.storageWarning = "任务历史读取失败；原文件已保留，本次任务仍可在内存查看。";
        this.readFailed = true;
      }
    }
  }

  /** Return the injected clock as an ISO timestamp. */
  timestamp() {
    return new Date(this.now()).toISOString();
  }

  /** Register one execution before it waits for the shared concurrency slot. */
  begin(metadata) {
    const record = selectMetadata(metadata);
    if (!record.execution_id || this.records.has(record.execution_id)) { return; }
    const timestamp = this.timestamp();
    Object.assign(record, {
      phase: "queued", created_at: timestamp, updated_at: timestamp, started_at: "", finished_at: "",
      provider_task_id: "", provider_status: "", download_attempt: 0, error_code: ""
    });
    this.records.set(record.execution_id, record);
    this.prune();
    this.persist();
  }

  /** Apply observer transitions without ever rebinding an execution to another provider task. */
  update(executionId, patch, options) {
    const settings = options && typeof options === "object" ? options : {};
    const record = this.records.get(executionId);
    if (!record) { return; }
    const updates = selectMetadata(patch);
    delete updates.execution_id;
    if (TERMINAL.has(record.phase)) {
      if (updates.refunded !== undefined) {
        record.refunded = Boolean(updates.refunded);
        record.updated_at = this.timestamp();
        this.persist();
      }
      return;
    }
    if (record.provider_task_id && updates.provider_task_id !== record.provider_task_id) {
      delete updates.provider_task_id;
    }
    Object.assign(record, updates, { updated_at: this.timestamp() });
    if (!record.started_at && record.phase === "preparing") { record.started_at = record.updated_at; }
    if (TERMINAL.has(record.phase)) {
      record.finished_at = record.updated_at;
      const startMs = Date.parse(record.started_at || record.created_at || "");
      const endMs = Date.parse(record.finished_at || "");
      if (!record.duration_ms && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        record.duration_ms = Math.max(0, endMs - startMs);
      }
    }
    if (settings.persist !== false || TERMINAL.has(record.phase)) {
      this.prune();
      this.persist();
    }
  }

  /** Remove only expired/excess finished monitoring records, never active work or business files. */
  prune() {
    const cutoff = this.now() - RETENTION_MS;
    const finished = [];
    for (const record of this.records.values()) {
      if (!TERMINAL.has(record.phase)) { continue; }
      if (Date.parse(record.finished_at || record.updated_at) < cutoff) {
        this.records.delete(record.execution_id);
      } else {
        finished.push(record);
      }
    }
    if (finished.length <= MAX_FINISHED) return;
    finished.sort(/** Retain the most recently finished executions first. */ function newest(a, b) {
      return Date.parse(b.finished_at || b.updated_at) - Date.parse(a.finished_at || a.updated_at);
    });
    for (const record of finished.slice(MAX_FINISHED)) { this.records.delete(record.execution_id); }
  }

  /** Coalesce observer updates; paid task persistence is owned by the separate task repository. */
  persist() {
    if (this.readFailed) return;
    this.dirty = true;
    if (this.closed || this.flushTimer || this.writePromise) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, this.flushMs);
    this.flushTimer.unref();
  }

  /** Serialize writes so an old snapshot can never replace newer metadata. Failures remain observational. */
  flush() {
    if (this.readFailed) return Promise.resolve();
    if (this.writePromise) return this.writePromise;
    clearTimeout(this.flushTimer); this.flushTimer = null;
    this.writePromise = (async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          const json = JSON.stringify({ version: 1, tasks: Array.from(this.records.values()) });
          await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
          await fs.promises.writeFile(this.file + ".tmp", json, "utf8");
          await fs.promises.rename(this.file + ".tmp", this.file);
          this.storageWarning = "";
        } catch (_) {
          this.dirty = true;
          this.storageWarning = "任务历史写入失败；当前状态仅在内存中，重启后可能丢失。";
          break;
        }
      }
    })().finally(() => {
      this.writePromise = null;
      if (this.dirty && !this.closed) this.persist();
    });
    return this.writePromise;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.flushTimer); this.flushTimer = null;
    await this.flush();
  }

  /** Return detached records for local polling without issuing provider requests. */
  getSnapshot() {
    const previousSize = this.records.size;
    this.prune();
    if (previousSize !== this.records.size) { this.persist(); }
    const nowMs = this.now();
    const tasks = Array.from(this.records.values(), /** Keep HTTP consumers from mutating the ledger. */ function copy(record) {
      const status = TERMINAL.has(record.phase) ? record.phase : (record.phase === "queued" ? "queued" : "running");
      const startMs = Date.parse(record.started_at || record.created_at || "");
      const endMs = record.finished_at ? Date.parse(record.finished_at) : nowMs;
      const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : Number(record.duration_ms || 0);
      const progress = computeImageTaskProgress({ status, phase: record.phase, provider_status: record.provider_status, provider_task_id: record.provider_task_id, download_attempt: record.download_attempt, download_bytes: record.download_bytes, download_total_bytes: record.download_total_bytes, download_speed_bps: record.download_speed_bps, started_at: record.started_at, provider_submitted_at: record.provider_submitted_at, created_at: record.created_at }, nowMs);
      return Object.assign({}, record, {
        status,
        duration_ms: record.duration_ms || elapsedMs,
        elapsed_ms: elapsedMs,
        stage_key: progress.stage_key,
        stage_index: progress.stage_index,
        stage_label: progress.stage_label,
        progress_pct: progress.progress_pct,
        download_text: progress.download_text || "",
        download_speed_text: progress.download_speed_text || ""
      });
    });
    tasks.sort((a, b) => Date.parse(b.created_at || b.updated_at || 0) - Date.parse(a.created_at || a.updated_at || 0));
    return {
      tasks,
      retention_days: 3, max_finished: MAX_FINISHED, storage_warning: this.storageWarning,
      server_time: this.timestamp()
    };
  }
}

module.exports = { ImageTaskHistoryService, RETENTION_MS, MAX_FINISHED, selectMetadata };
