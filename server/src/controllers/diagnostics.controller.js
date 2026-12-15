const configModule = require("../config/config-loader");
const { computeImageTaskProgress } = require("../services/task-lifecycle");

function safeJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isInFlightStatus(status) {
  return status === "queued" || status === "generating" || status === "running";
}

function normalizeTaskStatus(rawStatus, rawPhase) {
  const s = String(rawStatus || "").toLowerCase();
  const p = String(rawPhase || "").toLowerCase();
  if (s === "succeeded" || p === "succeeded") return "succeeded";
  if (s === "failed" || p === "failed" || p === "timeout") return "failed";
  if (s === "interrupted" || p === "interrupted") return "interrupted";
  if (s === "cancelled" || p === "cancelled") return "cancelled";
  if (s === "queued" || p === "queued" || p === "upstream_queued") return "queued";
  if (s === "generating" || s === "running" || p === "generating" || p === "submitting" || p === "submitted" || p === "downloading" || p === "polling") {
    return "generating";
  }
  return s || "failed";
}

/** Diagnostics HTTP controller for the local log and image queue pages. */
class DiagnosticsController {
  /** Store the shared diagnostics service and optional SQLite handle for rich task enrichment. */
  constructor(options) {
    const settings = options || {};
    this.diagnostics = settings.diagnostics;
    this.uiDrill = settings.uiDrill || null;
    this.db = settings.db || null;
  }

  /** Return the bounded in-memory server log history. */
  getLogs(request, response) {
    response.json({
      ok: true,
      data: {
        logs: this.diagnostics.getLogs(),
        last_event_id: this.diagnostics.serverLogSequence
      },
      error: null,
      meta: { request_id: request.requestId }
    });
  }

  /** Open the server log SSE stream. */
  connectLogs(request, response) {
    this.diagnostics.connectLogs(request, response);
  }

  /** Return the current image task queue snapshot. */
  getQueue(request, response) {
    response.json({
      ok: true,
      data: { queue: this.diagnostics.getQueueSnapshot() },
      error: null,
      meta: { request_id: request.requestId }
    });
  }

  /** Return retained + live + SQLite-backed image task executions with account, credits, channel & duration. */
  getImageTasks(request, response) {
    response.setHeader("Cache-Control", "no-store");
    const snapshot = this.diagnostics.imageTaskQueue.getTaskHistory() || { retention_ms: 0, tasks: [] };
    const tasks = this._buildEnrichedImageTasks(Array.isArray(snapshot.tasks) ? snapshot.tasks : []);
    const summaryStats = {
      total: tasks.length,
      active: 0,
      queued: 0,
      generating: 0,
      succeeded: 0,
      failed: 0,
      interrupted: 0,
      total_credits: 0,
      refunded_credits: 0
    };
    for (const item of tasks) {
      if (item.status === "queued") { summaryStats.queued += 1; summaryStats.active += 1; }
      else if (item.status === "generating") { summaryStats.generating += 1; summaryStats.active += 1; }
      else if (item.status === "succeeded") summaryStats.succeeded += 1;
      else if (item.status === "failed") summaryStats.failed += 1;
      else if (item.status === "interrupted") summaryStats.interrupted += 1;
      const cost = Math.max(0, Number(item.credits_cost || 0));
      summaryStats.total_credits += cost;
      if (item.refunded) summaryStats.refunded_credits += cost;
    }
    response.json({
      ok: true,
      data: {
        retention_ms: snapshot.retention_ms || 0,
        tasks: tasks,
        summary_stats: summaryStats
      },
      error: null,
      meta: { request_id: request.requestId || "" }
    });
  }

  /** Merge live image queue history with SQLite ai_tasks, users, credit_ledger, and model_invocation_logs. */
  _buildEnrichedImageTasks(historyTasks) {
    const nowMs = Date.now();
    const byId = new Map();
    const orderKey = (item) => {
      const activeRank = isInFlightStatus(item.status) ? 0 : 1;
      const ts = Date.parse(item.updated_at || item.created_at || "") || 0;
      return { activeRank, ts };
    };

    const userById = new Map();
    const ownerByTenant = new Map();
    const ledgerById = new Map();
    const refundedTxIds = new Set();
    const invLogsByReq = new Map();
    const invLogs = [];

    if (this.db) {
      try {
        const users = this.db.prepare("SELECT id, tenant_id, username, role FROM users ORDER BY id ASC").all();
        for (const u of users) {
          userById.set(Number(u.id), String(u.username || ""));
          const tid = Number(u.tenant_id || 0);
          if (tid && !ownerByTenant.has(tid)) ownerByTenant.set(tid, String(u.username || ""));
        }
      } catch (_) {}
      try {
        const ledgers = this.db.prepare(
          "SELECT id, delta, action_type, resource, request_id, meta_json FROM credit_ledger "
          + "WHERE action_type IN ('tuba_image', 'refund', 'direct_image', 'image_edit', 'canvas_run') "
          + "ORDER BY id DESC LIMIT 400"
        ).all();
        for (const row of ledgers) {
          const id = Number(row.id);
          if (row.action_type === "refund") {
            const m = String(row.resource || "").match(/^refund:(\d+)$/);
            if (m) refundedTxIds.add(Number(m[1]));
            const meta = safeJson(row.meta_json);
            if (meta && Number(meta.refund_of_ledger_id || meta.original_ledger_id || 0) > 0) {
              refundedTxIds.add(Number(meta.refund_of_ledger_id || meta.original_ledger_id));
            }
          } else {
            ledgerById.set(id, {
              cost: Math.abs(Number(row.delta || 0)),
              request_id: row.request_id ? String(row.request_id) : ""
            });
          }
        }
      } catch (_) {}
      try {
        const logs = this.db.prepare(
          "SELECT id, request_id, batch_id, tenant_id, user_id, username, channel_id, channel_name, "
          + "model_code, model_name, credits_cost, status, duration_ms, error_message, created_at, finished_at "
          + "FROM model_invocation_logs WHERE category = 'image' ORDER BY id DESC LIMIT 200"
        ).all();
        for (const l of logs) {
          invLogs.push(l);
          if (l.request_id) invLogsByReq.set(String(l.request_id), l);
          if (l.batch_id) invLogsByReq.set(String(l.batch_id), l);
        }
      } catch (_) {}
    }

    const resolveUsername = (userId, tenantId, current) => {
      if (current) return String(current);
      if (userId && userById.has(Number(userId))) return userById.get(Number(userId));
      if (tenantId && ownerByTenant.has(Number(tenantId))) return ownerByTenant.get(Number(tenantId));
      return "";
    };

    const matchInvocationLog = (item) => {
      if (item.execution_id && invLogsByReq.has(String(item.execution_id))) {
        return invLogsByReq.get(String(item.execution_id));
      }
      if (item.request_id && invLogsByReq.has(String(item.request_id))) {
        return invLogsByReq.get(String(item.request_id));
      }
      const createdTs = Date.parse(item.created_at || "");
      const tid = Number(item.tenant_id || 0);
      if (!Number.isFinite(createdTs) || !tid) return null;
      let best = null;
      let bestDiff = 15000;
      for (const l of invLogs) {
        if (Number(l.tenant_id || 0) !== tid) continue;
        if (item.toolbox_batch_id && l.batch_id && String(l.batch_id) !== String(item.toolbox_batch_id)) continue;
        const lTs = Date.parse(l.created_at || "");
        if (!Number.isFinite(lTs)) continue;
        const diff = Math.abs(lTs - createdTs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = l;
        }
      }
      return best;
    };

    const normalizeRecord = (raw) => {
      const rec = Object.assign({}, raw);
      const status = normalizeTaskStatus(rec.status, rec.phase);
      const creditTxId = Number(rec.credit_tx_id || 0) || null;
      const ledgerHit = creditTxId ? ledgerById.get(creditTxId) : null;
      const invHit = (!rec.channel_name || !rec.model || !rec.duration_ms) ? matchInvocationLog(rec) : null;

      const creditsCost = Number(rec.credits_cost || 0)
        || (ledgerHit ? ledgerHit.cost : 0)
        || (invHit ? Number(invHit.credits_cost || 0) : 0);
      const refunded = Boolean(rec.refunded || rec.billing_refunded || (creditTxId && refundedTxIds.has(creditTxId)));
      const username = resolveUsername(rec.user_id, rec.tenant_id, rec.username || (invHit && invHit.username));
      const channelName = String(rec.channel_name || (invHit && invHit.channel_name) || "");
      const model = String(rec.model || (invHit && (invHit.model_code || invHit.model_name)) || "");
      const errorMessage = String(rec.error_message || rec.error || (invHit && invHit.error_message) || "");

      const createdMs = Date.parse(rec.created_at || "");
      const finishedMs = Date.parse(rec.finished_at || rec.updated_at || "");
      let durationMs = Number(rec.duration_ms || 0) || (invHit && Number(invHit.duration_ms || 0)) || null;
      if (!durationMs && !isInFlightStatus(status) && Number.isFinite(createdMs) && Number.isFinite(finishedMs) && finishedMs >= createdMs) {
        durationMs = finishedMs - createdMs;
      }
      const elapsedMs = Number.isFinite(createdMs)
        ? (isInFlightStatus(status) ? Math.max(0, nowMs - createdMs) : (durationMs || Math.max(0, (Number.isFinite(finishedMs) ? finishedMs : nowMs) - createdMs)))
        : (durationMs || 0);

      const progress = computeImageTaskProgress(Object.assign({}, rec, { status }), nowMs);
      return {
        execution_id: String(rec.execution_id || rec.id || ""),
        source: String(rec.source || "queue"),
        mode: String(rec.mode || rec.task_type || "edit"),
        summary: String(rec.summary || rec.toolbox_page_title || (rec.mode === "toolbox" ? "AI 套图生图" : "AI 单图精修")),
        status: status,
        phase: String(rec.phase || status),
        stage_key: progress.stage_key,
        stage_index: progress.stage_index,
        stage_label: progress.stage_label,
        progress_pct: progress.progress_pct,
        download_attempt: Number(rec.download_attempt || 0),
        download_bytes: Number(progress.download_bytes || rec.download_bytes || 0),
        download_total_bytes: Number(progress.download_total_bytes || rec.download_total_bytes || 0),
        download_speed_bps: Number(progress.download_speed_bps || rec.download_speed_bps || 0),
        download_text: String(progress.download_text || ""),
        download_speed_text: String(progress.download_speed_text || ""),
        tenant_id: Number(rec.tenant_id || 0) || null,
        user_id: Number(rec.user_id || 0) || null,
        username: username || (rec.tenant_id ? ("租户 #" + rec.tenant_id) : "系统"),
        channel_id: Number(rec.channel_id || (invHit && invHit.channel_id) || 0) || null,
        channel_name: channelName,
        model: model,
        credits_cost: creditsCost,
        credit_tx_id: creditTxId,
        refunded: refunded,
        duration_ms: durationMs,
        elapsed_ms: elapsedMs,
        error_message: errorMessage,
        provider_status: String(rec.provider_status || ""),
        provider_task_id: String(rec.provider_task_id || ""),
        direct_task_id: String(rec.direct_task_id || ""),
        toolbox_batch_id: String(rec.toolbox_batch_id || ""),
        toolbox_page_id: String(rec.toolbox_page_id || ""),
        created_at: String(rec.created_at || ""),
        updated_at: String(rec.updated_at || rec.created_at || ""),
        finished_at: String(rec.finished_at || "")
      };
    };

    for (const item of historyTasks) {
      const key = String(item.execution_id || item.direct_task_id || "");
      if (!key) continue;
      byId.set(key, normalizeRecord(Object.assign({ source: "queue" }, item)));
    }

    if (this.db) {
      try {
        const dbRows = this.db.prepare(
          "SELECT a.id, a.tenant_id, a.user_id, a.task_type, a.status, a.payload_json, a.credit_tx_id, a.created_at, a.updated_at "
          + "FROM ai_tasks a "
          + "WHERE a.status != 'cancelled' "
          + "AND a.task_type IN ('toolbox_batch', 'toolbox', 'direct-image', 'direct', 'sku-blend') "
          + "ORDER BY CASE WHEN a.status IN ('queued', 'generating') THEN 0 ELSE 1 END, a.updated_at DESC LIMIT 80"
        ).all();
        for (const row of dbRows) {
          const payload = safeJson(row.payload_json) || {};
          if (Array.isArray(payload.pages) && payload.pages.length > 0) {
            for (const page of payload.pages) {
              const execId = String(page.generation_id || (row.id + ":" + (page.id || "page")));
              const existing = byId.get(execId);
              const merged = normalizeRecord({
                source: existing ? existing.source : "ai_tasks",
                execution_id: execId,
                mode: payload.reference_mode === "canvas" ? "canvas" : "toolbox",
                summary: String(page.title || payload.title || (payload.reference_mode === "canvas" ? "自由画布生图" : "AI 套图 / 分镜")),
                status: page.status || row.status,
                phase: existing ? existing.phase : "",
                provider_status: page.provider_status || (existing && existing.provider_status) || "",
                provider_task_id: page.provider_task_id || (existing && existing.provider_task_id) || "",
                download_attempt: Math.max(Number(page.download_attempt || 0), Number(existing && existing.download_attempt || 0)),
                download_bytes: Math.max(Number(page.download_bytes || 0), Number(existing && existing.download_bytes || 0)),
                download_total_bytes: Number(existing && existing.download_total_bytes || page.download_total_bytes || 0),
                download_speed_bps: Number(existing && existing.download_speed_bps || page.download_speed_bps || 0),
                tenant_id: row.tenant_id,
                user_id: row.user_id || payload.user_id || null,
                username: payload.username || (existing && existing.username) || "",
                channel_id: (existing && existing.channel_id) || null,
                channel_name: page.channel_name || (existing && existing.channel_name) || "",
                model: page.model || (existing && existing.model) || "",
                credits_cost: Number(page.credits_cost || (existing && existing.credits_cost) || 0),
                credit_tx_id: page.credit_tx_id || (existing && existing.credit_tx_id) || null,
                refunded: Boolean(page.billing_refunded || (existing && existing.refunded)),
                duration_ms: (existing && existing.duration_ms) || null,
                error_message: page.error || (existing && existing.error_message) || "",
                toolbox_batch_id: row.id,
                toolbox_page_id: String(page.id || ""),
                created_at: page.created_at || payload.created_at || row.created_at,
                updated_at: page.updated_at || payload.updated_at || row.updated_at,
                finished_at: page.finished_at || (existing && existing.finished_at) || ""
              });
              byId.set(execId, merged);
            }
          } else {
            const execId = String(row.id);
            const existing = byId.get(execId);
            const merged = normalizeRecord({
              source: existing ? existing.source : "ai_tasks",
              execution_id: execId,
              mode: String(payload.mode || row.task_type || "edit"),
              summary: String(payload.toolbox_page_title || (row.task_type === "studio_canvas" ? "自由画布生图" : "单图局部精修")),
              status: existing && !isInFlightStatus(existing.status) ? existing.status : (payload.status || row.status),
              phase: existing ? existing.phase : "",
              provider_status: payload.provider_status || (existing && existing.provider_status) || "",
              provider_task_id: payload.provider_task_id || (existing && existing.provider_task_id) || "",
              download_attempt: Math.max(Number(payload.download_attempt || 0), Number(existing && existing.download_attempt || 0)),
              download_bytes: Math.max(Number(payload.download_bytes || 0), Number(existing && existing.download_bytes || 0)),
              download_total_bytes: Number(existing && existing.download_total_bytes || payload.download_total_bytes || 0),
              download_speed_bps: Number(existing && existing.download_speed_bps || payload.download_speed_bps || 0),
              tenant_id: row.tenant_id,
              user_id: row.user_id || payload.user_id || null,
              username: payload.username || (existing && existing.username) || "",
              channel_id: (existing && existing.channel_id) || null,
              channel_name: payload.channel_name || (existing && existing.channel_name) || "",
              model: payload.model || (existing && existing.model) || "",
              credits_cost: Number(payload.credits_cost || (payload.billing && payload.billing.charged) || (existing && existing.credits_cost) || 0),
              credit_tx_id: row.credit_tx_id || payload.credit_tx_id || (existing && existing.credit_tx_id) || null,
              refunded: Boolean(payload.billing_refunded || (existing && existing.refunded)),
              duration_ms: (existing && existing.duration_ms) || null,
              error_message: payload.error || (existing && existing.error_message) || "",
              direct_task_id: row.id,
              created_at: payload.created_at || row.created_at,
              updated_at: payload.updated_at || row.updated_at,
              finished_at: payload.finished_at || (existing && existing.finished_at) || ""
            });
            byId.set(execId, merged);
          }
        }
      } catch (_) {}
    }

    const list = Array.from(byId.values());
    list.sort((a, b) => {
      const ka = orderKey(a);
      const kb = orderKey(b);
      if (ka.activeRank !== kb.activeRank) return ka.activeRank - kb.activeRank;
      return kb.ts - ka.ts;
    });
    return list.slice(0, 120);
  }

  /** Open the image task queue SSE stream. */
  connectQueue(request, response) {
    this.diagnostics.connectQueue(request, response);
  }

  /** Return the complete local effective configuration with every secret masked. */
  getServerConfig(request, response) {
    const config = configModule.readServerConfig();
    const publicConfig = configModule.createPublicServerConfig(config);
    response.setHeader("Cache-Control", "no-store");
    response.json({
      ok: true,
      data: {
        effective: {
          quality: publicConfig.image.quality,
          model: publicConfig.image.model,
          config_version: "cloud"
        },
        sync: { mode: "cloud", configVersion: "cloud" },
        config: configModule.createRedactedServerConfig(config)
      },
      error: null,
      meta: { request_id: request.requestId || "" }
    });
  }

  /** Return masked summaries of independently retained final image failures. */
  getImageFailures(request, response) {
    response.setHeader("Cache-Control", "no-store");
    response.json({ ok: true, data: this.diagnostics.imageTaskQueue.getFailures(), error: null, meta: { request_id: request.requestId || "" } });
  }

  /** Return one failure's full-URL detail only when explicitly expanded locally. */
  getImageFailureDetail(request, response) {
    const task = this.diagnostics.imageTaskQueue.getFailureDetail(String(request.params.executionId || ""));
    response.setHeader("Cache-Control", "no-store");
    response.status(task ? 200 : 404).json({
      ok: Boolean(task), data: task ? { task: task } : null,
      error: task ? null : { code: "IMAGE_FAILURE_NOT_FOUND", message: "失败记录不存在或已超过保留期限。" },
      meta: { request_id: request.requestId || "" }
    });
  }

  /** List Temu products eligible for the logs-page UI drill panel. */
  listUiDrillProducts(request, response, next) {
    try {
      if (!this.uiDrill) {
        const error = new Error("UI 演练服务未启用。");
        error.statusCode = 503;
        error.code = "UI_DRILL_UNAVAILABLE";
        throw error;
      }
      response.setHeader("Cache-Control", "no-store");
      response.json({
        ok: true,
        data: { products: this.uiDrill.listProducts() },
        error: null,
        meta: { request_id: request.requestId || "" }
      });
    } catch (error) {
      next(error);
    }
  }

  /** Create/start one real-upstream image task for manual UI success or disconnect drills. */
  startUiDrill(request, response, next) {
    try {
      if (!this.uiDrill) {
        const error = new Error("UI 演练服务未启用。");
        error.statusCode = 503;
        error.code = "UI_DRILL_UNAVAILABLE";
        throw error;
      }
      const result = this.uiDrill.startDrill(request.validatedBody, request.requestId);
      response.status(202).json({
        ok: true,
        data: result,
        error: null,
        meta: { request_id: request.requestId || "" }
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { DiagnosticsController: DiagnosticsController };
