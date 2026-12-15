const { getTenantContext } = require("../db/tenant-context");
const { resolveDateRange, createTimeBuckets } = require("../context/date-range");

const SECRET_KEY_RE = /^(?:api[-_]?key|apikey|api[-_]?secret|internal[-_]?secret|secret|password|passwd|authorization|x-internal-secret|access[-_]?token|refresh[-_]?token|private[-_]?key)$/i;
const REDACT_TEXT_TOKEN_RE = /^(?:Bearer\s+\S+|sk-fc-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,})$/;
const OBSERVER_METHODS = new Set(["startInvocation", "finishInvocation", "syncScoringBatchFromPoll", "cancelScoringBatch", "broadcastEvent"]);

/** Observer failures are diagnostic only, including injected observers and rejected async callbacks. */
function safeModelTelemetry(service) {
  if (!service) return null;
  return new Proxy(service, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (!OBSERVER_METHODS.has(name)) return value.bind(target);
      return (...args) => {
        try {
          const result = value.apply(target, args);
          return result && typeof result.catch === "function" ? result.catch(() => null) : result;
        } catch (_) { return null; }
      };
    }
  });
}

/** Safe JSON parse returning fallback when malformed. */
function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

/**
 * Scrub only API keys, auth headers, and secret credentials while preserving all non-secret
 * prompts, product payloads, URLs, responses, and diagnostic text verbatim.
 */
function stripApiSecrets(value, depth) {
  const level = Number(depth || 0);
  if (level > 8) return "***DEPTH_LIMIT***";
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return { binary: true, bytes: value.byteLength };
  if (value === null || value === undefined) {
    return value === undefined ? null : value;
  }
  if (typeof value === "string") {
    if (/^data:image\//i.test(value)) return "***IMAGE_CONTENT_OMITTED***";
    if (REDACT_TEXT_TOKEN_RE.test(value.trim())) {
      return "***REDACTED_API_CREDENTIAL***";
    }
    return value;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => stripApiSecrets(item, level + 1));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (/^(?:image_base64|base64|b64_json|image_bytes|buffer|binary|images_base64)$/i.test(key)) {
      out[key] = "***IMAGE_CONTENT_OMITTED***";
      continue;
    }
    if (SECRET_KEY_RE.test(key)) {
      if (value[key]) {
        out[key] = "***REDACTED_API_KEY***";
      }
      continue;
    }
    out[key] = stripApiSecrets(value[key], level + 1);
  }
  return out;
}

/** Compute percentile (0-100) over an unsorted numeric array. */
function computePercentile(values, percentile) {
  if (!Array.isArray(values) || !values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

/**
 * Persistent & real-time telemetry store tracking per-model runtime health,
 * hot-cached .pt weights, upstream AI channels, and full non-credential request logs.
 */
class ModelTelemetryService {
  /** Initialize DB handle, optional analytics/config readers, retention policy, and SSE clients. */
  constructor(options) {
    const opts = options || {};
    this.db = opts.db;
    this.analyticsService = opts.analyticsService || null;
    this.channelService = opts.channelService || null;
    this.authService = opts.authService || null;
    this.retentionDays = Math.max(0, Math.floor(Number(opts.retentionDays ?? 0)));
    this.lastCleanupAt = 0;
    this.sseClients = [];
    this.sseSequence = 0;
    this.sseHeartbeatMs = 15000;
    this.sseRetryMs = 2000;
    for (const name of OBSERVER_METHODS) {
      const observer = this[name];
      if (typeof observer !== "function") continue;
      this[name] = (...args) => {
        try {
          const result = observer.apply(this, args);
          return result && typeof result.catch === "function" ? result.catch(() => null) : result;
        } catch (_) { return null; }
      };
    }
  }

  /** Allow setting analyticsService lazily when instantiated before AdminAnalyticsService. */
  setAnalyticsService(analyticsService) {
    this.analyticsService = analyticsService || null;
  }

  /** Resolve actor metadata (tenantId, userId, username, accountClass) from hints or AsyncLocalStorage. */
  resolveActor(hints) {
    const h = hints && typeof hints === "object" ? hints : {};
    const ctx = getTenantContext() || {};
    const tenantId = Number(h.tenant_id || h.tenantId || ctx.tenantId || 0) || null;
    let userId = Number(h.user_id || h.userId || ctx.userId || 0) || null;
    let username = h.username ? String(h.username) : (ctx.username ? String(ctx.username) : null);
    let accountClass = h.account_class || h.accountClass || ctx.accountClass || ctx.class || null;

    if (this.db && tenantId && (!username || !accountClass || !userId)) {
      try {
        const userRow = userId
          ? this.db.prepare("SELECT id, username, role, account_class FROM users WHERE id = ?").get(userId)
          : this.db.prepare("SELECT id, username, role, account_class FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1").get(tenantId);
        if (userRow) {
          userId = Number(userRow.id);
          username = username || String(userRow.username || "");
          if (!accountClass) {
            accountClass = userRow.account_class
              ? String(userRow.account_class)
              : (userRow.role === "admin" ? "admin" : (userRow.role === "member" ? "sub" : "main"));
          }
        }
      } catch (_) {}
    }

    return {
      tenant_id: tenantId,
      user_id: userId,
      username: username || null,
      account_class: accountClass || null
    };
  }

  /** Periodically purge logs older than retentionDays (throttled to every 6 hours). */
  cleanupOldLogs(force) {
    if (!this.db || this.retentionDays === 0) return;
    try {
      const nowMs = Date.now();
      if (!force && nowMs - this.lastCleanupAt < 6 * 60 * 60 * 1000) return;
      this.lastCleanupAt = nowMs;
      const cutoffIso = new Date(nowMs - this.retentionDays * 24 * 60 * 60 * 1000).toISOString();
      this.db.prepare("DELETE FROM model_invocation_logs WHERE created_at < ?").run(cutoffIso);
    } catch (_) {}
  }

  /** Record the start of one model invocation (status defaults to 'running') and broadcast SSE. */
  startInvocation(input) {
    if (!this.db) return null;
    const data = input && typeof input === "object" ? input : {};
    this.cleanupOldLogs(false);
    const actor = this.resolveActor(data);
    const nowIso = data.created_at || new Date().toISOString();
    const safeReqPayload = JSON.stringify(stripApiSecrets(data.request_payload || {}));
    const safeRespPayload = JSON.stringify(stripApiSecrets(data.response_summary || {}));

    const res = this.db.prepare(
      "INSERT INTO model_invocation_logs ("
      + "request_id, category, model_id, model_code, model_name, channel_id, channel_name, "
      + "tenant_id, user_id, username, account_class, action, batch_id, "
      + "item_count, done_count, error_count, threshold_used, prompt_tokens, completion_tokens, total_tokens, credits_cost, "
      + "status, http_status, duration_ms, inference_ms, download_ms, error_code, error_message, "
      + "request_payload_json, response_summary_json, created_at, finished_at"
      + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      data.request_id ? String(data.request_id) : null,
      String(data.category || "scoring"),
      data.model_id !== undefined && data.model_id !== null && Number(data.model_id) > 0 ? Number(data.model_id) : null,
      String(data.model_code || ""),
      String(data.model_name || data.model_code || ""),
      data.channel_id !== undefined && data.channel_id !== null && Number(data.channel_id) > 0 ? Number(data.channel_id) : null,
      String(data.channel_name || ""),
      actor.tenant_id,
      actor.user_id,
      actor.username,
      actor.account_class,
      String(data.action || ""),
      data.batch_id ? String(data.batch_id) : null,
      Math.max(0, Number(data.item_count || 0)),
      Math.max(0, Number(data.done_count || 0)),
      Math.max(0, Number(data.error_count || 0)),
      data.threshold_used !== undefined && data.threshold_used !== null ? Number(data.threshold_used) : null,
      data.prompt_tokens !== undefined && data.prompt_tokens !== null ? Number(data.prompt_tokens) : null,
      data.completion_tokens !== undefined && data.completion_tokens !== null ? Number(data.completion_tokens) : null,
      data.total_tokens !== undefined && data.total_tokens !== null ? Number(data.total_tokens) : null,
      Math.max(0, Number(data.credits_cost || 0)),
      String(data.status || "running"),
      Number(data.http_status || 200),
      Math.max(0, Math.round(Number(data.duration_ms || 0))),
      data.inference_ms !== undefined && data.inference_ms !== null && Number.isFinite(Number(data.inference_ms)) ? Math.round(Number(data.inference_ms)) : null,
      data.download_ms !== undefined && data.download_ms !== null && Number.isFinite(Number(data.download_ms)) ? Math.max(0, Math.round(Number(data.download_ms))) : null,
      data.error_code ? String(data.error_code) : null,
      data.error_message ? String(data.error_message) : null,
      safeReqPayload,
      safeRespPayload,
      nowIso,
      data.finished_at || (data.status && data.status !== "running" ? nowIso : null)
    );

    const insertedId = Number(res.lastInsertRowid || 0);
    const row = this.getInvocationSummaryRow(insertedId);
    if (row) {
      this.broadcastEvent("invocation_started", { invocation: row });
    }
    return row;
  }

  /** Complete or fail a tracked invocation row by numeric id. */
  finishInvocation(invocationId, patch) {
    if (!this.db || !invocationId) return null;
    const existing = this.db.prepare("SELECT * FROM model_invocation_logs WHERE id = ?").get(Number(invocationId));
    if (!existing) return null;

    const p = patch && typeof patch === "object" ? patch : {};
    const nextStatus = String(p.status || "succeeded");
    const finishedAt = p.finished_at !== undefined
      ? p.finished_at
      : (nextStatus === "running" ? null : new Date().toISOString());
    const createdMs = Date.parse(existing.created_at);
    const finishedMs = finishedAt ? Date.parse(finishedAt) : NaN;
    const computedDuration = Number.isFinite(createdMs) && Number.isFinite(finishedMs)
      ? Math.max(0, Math.round(finishedMs - createdMs))
      : Number(existing.duration_ms || 0);

    const nextDuration = p.duration_ms !== undefined && p.duration_ms !== null
      ? Math.max(0, Math.round(Number(p.duration_ms)))
      : computedDuration;

    const mergedResp = p.response_summary !== undefined
      ? JSON.stringify(stripApiSecrets(p.response_summary))
      : existing.response_summary_json;

    this.db.prepare(
      "UPDATE model_invocation_logs SET "
      + "model_id = COALESCE(?, model_id), "
      + "model_code = CASE WHEN ? != '' THEN ? ELSE model_code END, "
      + "model_name = CASE WHEN ? != '' THEN ? ELSE model_name END, "
      + "channel_id = COALESCE(?, channel_id), "
      + "channel_name = CASE WHEN ? != '' THEN ? ELSE channel_name END, "
      + "done_count = COALESCE(?, done_count), "
      + "error_count = COALESCE(?, error_count), "
      + "prompt_tokens = COALESCE(?, prompt_tokens), "
      + "completion_tokens = COALESCE(?, completion_tokens), "
      + "total_tokens = COALESCE(?, total_tokens), "
      + "credits_cost = COALESCE(?, credits_cost), "
      + "status = ?, "
      + "http_status = ?, "
      + "duration_ms = ?, "
      + "inference_ms = COALESCE(?, inference_ms), "
      + "download_ms = COALESCE(?, download_ms), "
      + "error_code = ?, "
      + "error_message = ?, "
      + "response_summary_json = ?, "
      + "finished_at = ? "
      + "WHERE id = ?"
    ).run(
      p.model_id !== undefined && p.model_id !== null ? Number(p.model_id) : null,
      String(p.model_code || ""),
      String(p.model_code || ""),
      String(p.model_name || ""),
      String(p.model_name || ""),
      p.channel_id !== undefined && p.channel_id !== null ? Number(p.channel_id) : null,
      String(p.channel_name || ""),
      String(p.channel_name || ""),
      p.done_count !== undefined && p.done_count !== null ? Number(p.done_count) : null,
      p.error_count !== undefined && p.error_count !== null ? Number(p.error_count) : null,
      p.prompt_tokens !== undefined && p.prompt_tokens !== null ? Number(p.prompt_tokens) : null,
      p.completion_tokens !== undefined && p.completion_tokens !== null ? Number(p.completion_tokens) : null,
      p.total_tokens !== undefined && p.total_tokens !== null ? Number(p.total_tokens) : null,
      p.credits_cost !== undefined && p.credits_cost !== null ? Number(p.credits_cost) : null,
      String(p.status || "succeeded"),
      Number(p.http_status || existing.http_status || 200),
      nextDuration,
      p.inference_ms !== undefined && p.inference_ms !== null && Number.isFinite(Number(p.inference_ms)) ? Math.round(Number(p.inference_ms)) : null,
      p.download_ms !== undefined && p.download_ms !== null && Number.isFinite(Number(p.download_ms)) ? Math.max(0, Math.round(Number(p.download_ms))) : null,
      p.error_code ? String(p.error_code) : null,
      p.error_message ? String(p.error_message) : null,
      mergedResp,
      finishedAt,
      Number(invocationId)
    );

    const row = this.getInvocationSummaryRow(Number(invocationId));
    if (row) {
      this.broadcastEvent("invocation_updated", { invocation: row });
    }
    return row;
  }

  /** Sync a scoring batch invocation when pollBatch returns summary/items from ai-scoring. */
  syncScoringBatchFromPoll(options) {
    if (!this.db) return null;
    const opts = options || {};
    const batchId = String(opts.batchId || "").trim();
    const tenantId = Number(opts.tenantId || 0);
    const payload = opts.payload && typeof opts.payload === "object" ? opts.payload : null;
    if (!batchId || !tenantId || !payload || !payload.summary) return null;

    const rows = this.db.prepare(
      "SELECT * FROM model_invocation_logs WHERE category = 'scoring' AND batch_id = ? AND tenant_id = ? ORDER BY id DESC"
    ).all(batchId, tenantId);
    if (!rows.length) return null;

    const summary = payload.summary;
    const total = Number(summary.total || 0);
    const queued = Number(summary.queued || 0);
    const processing = Number(summary.processing || 0);
    const done = Number(summary.done || 0);
    const errCount = Number(summary.error || 0);
    const avgInf = summary.avg_inference_ms !== undefined && summary.avg_inference_ms !== null
      ? Number(summary.avg_inference_ms)
      : null;
    const avgDl = summary.avg_download_ms !== undefined && summary.avg_download_ms !== null && Number.isFinite(Number(summary.avg_download_ms))
      ? Number(summary.avg_download_ms)
      : null;

    const latest = rows[0];
    if (latest.status === "cancelled" && !rows.some((r) => r.status === "running")) return null;

    const resolveDownloadMsForRow = (rowObj, overrideAvgDl) => {
      const rp = safeJsonParse(rowObj && rowObj.request_payload_json, {});
      const base = Number(rp.resolve_ms);
      const baseVal = Number.isFinite(base) && base >= 0 ? base : null;
      const dlPart = overrideAvgDl !== undefined ? overrideAvgDl : avgDl;
      if (baseVal === null && dlPart === null) return null;
      return Math.max(0, Math.round((baseVal || 0) + (dlPart || 0)));
    };

    const itemsList = Array.isArray(payload.items) ? payload.items : [];
    const resultsSample = itemsList
      .filter((it) => it && (it.status === "done" || it.status === "error"))
      .map((it) => ({
        client_key: it.client_key || "",
        status: it.status,
        score: it.score !== undefined ? it.score : null,
        error: it.error || "",
        download_ms: it.download_ms !== undefined && it.download_ms !== null && Number.isFinite(Number(it.download_ms)) ? Math.round(Number(it.download_ms)) : null,
        inference_ms: it.inference_ms !== undefined && it.inference_ms !== null && Number.isFinite(Number(it.inference_ms)) ? Math.round(Number(it.inference_ms)) : null,
        total_ms: it.total_ms !== undefined && it.total_ms !== null && Number.isFinite(Number(it.total_ms)) ? Math.round(Number(it.total_ms)) : null,
        finished_at: it.finished_at !== undefined && it.finished_at !== null && Number.isFinite(Number(it.finished_at)) ? Number(it.finished_at) : null
      }));
    const sampleByKey = new Map();
    for (const r of resultsSample) {
      if (r.client_key) sampleByKey.set(String(r.client_key), r);
    }

    const nowMs = Date.now();
    const latestAgeMs = nowMs - Date.parse(latest.created_at || "");
    const zeroDrained = total === 0 && queued === 0 && processing === 0
      && (resultsSample.length > 0 || (Number.isFinite(latestAgeMs) && latestAgeMs >= 1500));
    const batchTerminal = (total > 0 || zeroDrained) && queued === 0 && processing === 0;
    const firstBatchError = itemsList.find((it) => it && it.status === "error" && it.error);

    let lastUpdated = null;
    for (let idx = 0; idx < rows.length; idx += 1) {
      const rowObj = rows[idx];
      if (rowObj.status !== "running") continue;

      const reqObj = safeJsonParse(rowObj.request_payload_json, {});
      const waveKeys = Array.from(new Set(
        (Array.isArray(reqObj.items) ? reqObj.items : [])
          .map((it) => String(it && it.client_key || "").trim())
          .filter(Boolean)
      ));

      if (waveKeys.length > 0) {
        const waveKeySet = new Set(waveKeys);
        const prevResp = safeJsonParse(rowObj.response_summary_json, {});
        const prevResults = Array.isArray(prevResp.results) ? prevResp.results : [];
        const mergedWaveMap = new Map();
        for (const r of prevResults) {
          if (r && r.client_key && waveKeySet.has(String(r.client_key))) {
            mergedWaveMap.set(String(r.client_key), r);
          }
        }
        for (const key of waveKeys) {
          const fresh = sampleByKey.get(key);
          if (fresh) mergedWaveMap.set(key, fresh);
        }
        const waveResults = Array.from(mergedWaveMap.values());
        const waveDone = waveResults.filter((r) => r.status === "done").length;
        const waveErr = waveResults.filter((r) => r.status === "error").length;
        const waveCompleted = waveDone + waveErr;
        const waveAllDone = waveCompleted >= waveKeys.length;
        const rowTerminal = waveAllDone || batchTerminal;

        if (!rowTerminal && waveCompleted === prevResults.length && waveDone === Number(rowObj.done_count || 0) && waveErr === Number(rowObj.error_count || 0)) {
          continue;
        }

        const infVals = waveResults.map((r) => r.inference_ms).filter((v) => v !== null && Number.isFinite(v));
        const dlVals = waveResults.map((r) => r.download_ms).filter((v) => v !== null && Number.isFinite(v));
        const waveAvgInf = infVals.length
          ? Math.round(infVals.reduce((s, v) => s + v, 0) / infVals.length)
          : (batchTerminal && waveCompleted === 0 ? avgInf : null);
        const waveAvgDl = dlVals.length
          ? Math.round(dlVals.reduce((s, v) => s + v, 0) / dlVals.length)
          : (batchTerminal && waveCompleted === 0 ? avgDl : null);

        const nextStatus = rowTerminal
          ? ((waveDone === 0 && waveErr > 0) || (waveCompleted === 0 && done === 0 && errCount > 0) ? "failed" : "succeeded")
          : "running";
        const effectiveDone = rowTerminal && waveCompleted === 0 && nextStatus === "succeeded"
          ? Math.max(Number(rowObj.done_count || 0), Number(rowObj.item_count || waveKeys.length))
          : waveDone;
        const effectiveErr = rowTerminal && waveCompleted === 0 && nextStatus === "failed"
          ? Math.max(Number(rowObj.error_count || 0), errCount || 1)
          : waveErr;
        const waveFirstErr = waveResults.find((r) => r.status === "error" && r.error) || (batchTerminal ? firstBatchError : null);
        const errMsg = nextStatus === "failed"
          ? (waveFirstErr ? String(waveFirstErr.error) : "批量打分推理失败")
          : (effectiveErr > 0 && waveFirstErr ? `部分失败 (${effectiveErr} 条)：${waveFirstErr.error}` : null);
        const timing = rowTerminal
          ? this._resolveScoringWaveTiming(rowObj, itemsList, waveResults, summary, nowMs)
          : { durationMs: undefined, finishedAt: null };

        const updatedRow = this.finishInvocation(rowObj.id, {
          status: nextStatus,
          done_count: effectiveDone,
          error_count: effectiveErr,
          duration_ms: timing.durationMs,
          inference_ms: waveAvgInf,
          download_ms: resolveDownloadMsForRow(rowObj, waveAvgDl),
          error_code: nextStatus === "failed" ? "SCORING_BATCH_FAILED" : null,
          error_message: errMsg,
          finished_at: timing.finishedAt,
          response_summary: {
            settled_with_batch: batchId,
            summary: summary,
            results: waveResults
          }
        });
        if (idx === 0) lastUpdated = updatedRow;
        continue;
      }

      // Legacy fallback when request_payload does not carry per-item client_keys.
      if (idx === 0) {
        const prevResp = safeJsonParse(rowObj.response_summary_json, {});
        const mergedResultsMap = new Map();
        for (const r of (Array.isArray(prevResp.results) ? prevResp.results : [])) {
          mergedResultsMap.set(String(r.client_key || Math.random()), r);
        }
        for (const r of resultsSample) {
          mergedResultsMap.set(String(r.client_key || Math.random()), r);
        }
        const mergedResults = Array.from(mergedResultsMap.values()).slice(0, 200);
        const effectiveDone = Math.max(done, mergedResults.filter((r) => r.status === "done").length);
        const nextStatus = batchTerminal
          ? (effectiveDone === 0 && errCount > 0 ? "failed" : "succeeded")
          : "running";
        const errMsg = nextStatus === "failed"
          ? (firstBatchError ? String(firstBatchError.error) : "批量打分推理失败")
          : (errCount > 0 && firstBatchError ? `部分失败 (${errCount} 条)：${firstBatchError.error}` : null);
        const latestDownloadMs = resolveDownloadMsForRow(rowObj);
        if (
          rowObj.status === nextStatus
          && Number(rowObj.done_count || 0) === effectiveDone
          && Number(rowObj.error_count || 0) === errCount
          && (latestDownloadMs === null || rowObj.download_ms !== null)
          && !batchTerminal
        ) {
          continue;
        }
        const timing = batchTerminal
          ? this._resolveScoringWaveTiming(rowObj, itemsList, mergedResults, summary, nowMs)
          : { durationMs: undefined, finishedAt: null };
        lastUpdated = this.finishInvocation(rowObj.id, {
          status: nextStatus,
          done_count: effectiveDone,
          error_count: errCount,
          duration_ms: timing.durationMs,
          inference_ms: avgInf,
          download_ms: latestDownloadMs,
          error_code: nextStatus === "failed" ? "SCORING_BATCH_FAILED" : null,
          error_message: errMsg,
          finished_at: timing.finishedAt,
          response_summary: {
            summary: summary,
            results: mergedResults
          }
        });
      } else if (batchTerminal) {
        const nextStatus = done === 0 && errCount > 0 ? "failed" : "succeeded";
        const errMsg = nextStatus === "failed"
          ? (firstBatchError ? String(firstBatchError.error) : "批量打分推理失败")
          : (errCount > 0 && firstBatchError ? `部分失败 (${errCount} 条)：${firstBatchError.error}` : null);
        const oldTiming = this._resolveScoringWaveTiming(rowObj, itemsList, resultsSample, summary, nowMs);
        this.finishInvocation(rowObj.id, {
          status: nextStatus,
          done_count: nextStatus === "failed" ? Number(rowObj.done_count || 0) : Math.max(Number(rowObj.done_count || 0), Number(rowObj.item_count || 0)),
          duration_ms: oldTiming.durationMs,
          inference_ms: avgInf,
          download_ms: resolveDownloadMsForRow(rowObj),
          error_code: nextStatus === "failed" ? "SCORING_BATCH_FAILED" : null,
          error_message: nextStatus === "failed" ? errMsg : null,
          finished_at: oldTiming.finishedAt,
          response_summary: {
            settled_with_batch: batchId,
            summary: summary
          }
        });
      }
    }
    return lastUpdated;
  }

  /** Derive backend completion timestamp and duration_ms from Python timings without client poll idle delay. */
  _resolveScoringWaveTiming(rowObj, itemsList, mergedResults, summary, nowMs) {
    const createdMs = Date.parse(rowObj && rowObj.created_at || "");
    const reqObj = safeJsonParse(rowObj && rowObj.request_payload_json, {});
    const resolveMs = Number.isFinite(Number(reqObj.resolve_ms)) && Number(reqObj.resolve_ms) >= 0
      ? Number(reqObj.resolve_ms)
      : 0;

    const waveKeys = new Set(
      (Array.isArray(reqObj.items) ? reqObj.items : [])
        .map((it) => String(it && it.client_key || "").trim())
        .filter(Boolean)
    );

    const candidateItems = [];
    if (waveKeys.size > 0) {
      const byKey = new Map();
      for (const it of (Array.isArray(mergedResults) ? mergedResults : [])) {
        if (it && it.client_key && waveKeys.has(String(it.client_key))) byKey.set(String(it.client_key), it);
      }
      for (const it of (Array.isArray(itemsList) ? itemsList : [])) {
        if (it && it.client_key && waveKeys.has(String(it.client_key))) byKey.set(String(it.client_key), it);
      }
      candidateItems.push(...byKey.values());
    }

    const matchedFinishedMs = candidateItems
      .map((it) => Number(it.finished_at))
      .filter((sec) => Number.isFinite(sec) && sec > 0)
      .map((sec) => Math.round(sec * 1000));
    const matchedTotalMs = candidateItems
      .map((it) => Number(it.total_ms))
      .filter((ms) => Number.isFinite(ms) && ms >= 0);

    const boundFinish = (targetMs) => {
      const upper = nowMs;
      const lower = Number.isFinite(createdMs) ? createdMs : 0;
      const clamped = Math.min(upper, Math.max(lower, Math.round(targetMs)));
      return {
        finishedAt: new Date(clamped).toISOString(),
        durationMs: Number.isFinite(createdMs) ? Math.max(0, Math.round(clamped - createdMs)) : undefined
      };
    };

    if (matchedFinishedMs.length > 0) {
      const maxPyFinishedMs = Math.max(...matchedFinishedMs);
      if (!Number.isFinite(createdMs) || (maxPyFinishedMs >= createdMs - 2000 && maxPyFinishedMs <= nowMs + 2000)) {
        return boundFinish(maxPyFinishedMs);
      }
    }

    if (matchedTotalMs.length > 0) {
      const waveSpan = Math.max(0, Math.round(resolveMs + Math.max(...matchedTotalMs)));
      if (!Number.isFinite(createdMs)) return { durationMs: waveSpan, finishedAt: new Date(nowMs).toISOString() };
      const boundedDur = Math.min(Math.max(0, nowMs - createdMs), waveSpan);
      return {
        durationMs: boundedDur,
        finishedAt: new Date(Math.min(nowMs, createdMs + boundedDur)).toISOString()
      };
    }

    const summaryLastFin = Number(summary && summary.last_finished_at_ms);
    if (Number.isFinite(summaryLastFin) && summaryLastFin > 0) {
      if (!Number.isFinite(createdMs) || (summaryLastFin >= createdMs - 2000 && summaryLastFin <= nowMs + 2000)) {
        return boundFinish(summaryLastFin);
      }
    }

    const summaryMaxTotal = Number(summary && summary.max_total_ms);
    if (Number.isFinite(summaryMaxTotal) && summaryMaxTotal >= 0) {
      const waveSpan = Math.max(0, Math.round(resolveMs + summaryMaxTotal));
      if (!Number.isFinite(createdMs)) return { durationMs: waveSpan, finishedAt: new Date(nowMs).toISOString() };
      const boundedDur = Math.min(Math.max(0, nowMs - createdMs), waveSpan);
      return {
        durationMs: boundedDur,
        finishedAt: new Date(Math.min(nowMs, createdMs + boundedDur)).toISOString()
      };
    }

    return { durationMs: undefined, finishedAt: new Date(nowMs).toISOString() };
  }

  /** Mark any active running scoring invocation for batchId + tenantId as cancelled. */
  cancelScoringBatch(batchId, tenantId) {
    if (!this.db || !batchId) return 0;
    const rows = this.db.prepare(
      "SELECT id FROM model_invocation_logs WHERE category = 'scoring' AND batch_id = ? AND tenant_id = ? AND status = 'running'"
    ).all(String(batchId), Number(tenantId || 0));
    for (const r of rows) {
      this.finishInvocation(r.id, {
        status: "cancelled",
        error_code: "BATCH_CANCELLED",
        error_message: "客户端取消打分批次"
      });
    }
    return rows.length;
  }

  /** Return formatted summary row for UI tables and SSE frames. */
  getInvocationSummaryRow(id) {
    if (!this.db) return null;
    const row = this.db.prepare(
      "SELECT m.id, m.request_id, m.category, m.model_id, m.model_code, m.model_name, "
      + "m.channel_id, m.channel_name, m.tenant_id, m.user_id, m.username, m.account_class, "
      + "m.action, m.batch_id, m.item_count, m.done_count, m.error_count, m.threshold_used, "
      + "m.prompt_tokens, m.completion_tokens, m.total_tokens, m.credits_cost, "
      + "m.status, m.http_status, m.duration_ms, m.inference_ms, m.download_ms, m.error_code, m.error_message, "
      + "m.request_payload_json, m.response_summary_json, m.created_at, m.finished_at "
      + "FROM model_invocation_logs m WHERE m.id = ?"
    ).get(Number(id));
    if (!row) return null;
    const reqObj = safeJsonParse(row.request_payload_json, {});
    const respObj = safeJsonParse(row.response_summary_json, {});
    return this._formatSummaryRow(row, reqObj, respObj);
  }

  /** Build human-readable prompt/product preview without redacting non-secret fields. */
  _formatSummaryRow(row, reqObj, respObj) {
    const resp = respObj && typeof respObj === "object"
      ? respObj
      : (row.response_summary_json ? safeJsonParse(row.response_summary_json, {}) : {});
    let infMs = row.inference_ms !== null && row.inference_ms !== undefined ? Number(row.inference_ms) : null;
    let dlMs = row.download_ms !== null && row.download_ms !== undefined ? Number(row.download_ms) : null;
    if (row.category === "image" && row.status === "succeeded") {
      if (infMs === null && resp.upstream_ms !== undefined && resp.upstream_ms !== null && Number.isFinite(Number(resp.upstream_ms))) {
        infMs = Math.max(0, Math.round(Number(resp.upstream_ms)));
      }
      if (dlMs === null && resp.download_ms !== undefined && resp.download_ms !== null && Number.isFinite(Number(resp.download_ms))) {
        dlMs = Math.max(0, Math.round(Number(resp.download_ms)));
      }
      if ((infMs === null || dlMs === null) && Array.isArray(resp.attempts) && resp.attempts.length && resp.image_url) {
        const attemptsMs = resp.attempts.reduce((sum, a) => sum + Math.max(0, Number(a && a.latency_ms || 0)), 0);
        if (attemptsMs > 0) {
          if (infMs === null) infMs = Math.round(attemptsMs);
          if (dlMs === null && Number(row.duration_ms || 0) >= attemptsMs) {
            dlMs = Math.max(0, Math.round(Number(row.duration_ms || 0) - attemptsMs));
          }
        }
      }
    } else if (row.category === "kimi" && infMs === null && row.status === "succeeded" && Number(row.duration_ms || 0) > 0) {
      infMs = Number(row.duration_ms);
    }
    let preview = "";
    if (row.category === "scoring") {
      const items = Array.isArray(reqObj.items) ? reqObj.items : [];
      const firstTitles = items.slice(0, 2).map((x) => String(x.title_zh || x.title_en || x.product_id || "").trim()).filter(Boolean);
      preview = firstTitles.length ? firstTitles.join(" | ") + (items.length > 2 ? ` 等 ${items.length} 条` : "") : `${row.item_count} 条商品`;
    } else if (row.category === "image") {
      preview = String(reqObj.prompt || "").trim();
    } else if (row.category === "kimi") {
      const msgs = Array.isArray(reqObj.messages) ? reqObj.messages : [];
      const userMsg = msgs.slice().reverse().find((m) => m && m.role === "user") || msgs[0];
      preview = String(reqObj.brief || (userMsg && userMsg.content) || "").trim();
    }
    return {
      id: Number(row.id),
      request_id: row.request_id || "",
      category: row.category,
      model_id: row.model_id ? Number(row.model_id) : null,
      model_code: row.model_code || "",
      model_name: row.model_name || row.model_code || "",
      channel_id: row.channel_id ? Number(row.channel_id) : null,
      channel_name: row.channel_name || "",
      tenant_id: row.tenant_id ? Number(row.tenant_id) : null,
      user_id: row.user_id ? Number(row.user_id) : null,
      username: row.username || "",
      account_class: row.account_class || "main",
      action: row.action || "",
      batch_id: row.batch_id || "",
      item_count: Number(row.item_count || 0),
      done_count: Number(row.done_count || 0),
      error_count: Number(row.error_count || 0),
      threshold_used: row.threshold_used !== null && row.threshold_used !== undefined ? Number(row.threshold_used) : null,
      prompt_tokens: row.prompt_tokens !== null && row.prompt_tokens !== undefined ? Number(row.prompt_tokens) : null,
      completion_tokens: row.completion_tokens !== null && row.completion_tokens !== undefined ? Number(row.completion_tokens) : null,
      total_tokens: row.total_tokens !== null && row.total_tokens !== undefined ? Number(row.total_tokens) : null,
      credits_cost: Number(row.credits_cost || 0),
      status: row.status || "running",
      http_status: Number(row.http_status || 200),
      duration_ms: Number(row.duration_ms || 0),
      inference_ms: infMs,
      download_ms: dlMs,
      error_code: row.error_code || "",
      error_message: row.error_message || "",
      preview: preview,
      created_at: row.created_at,
      finished_at: row.finished_at || null
    };
  }

  /** Aggregate live engine runtime, upstream channel health, per-model stats, and in-flight requests. */
  async getRuntimeDashboard(options) {
    const opts = options || {};
    const minutes = Math.max(5, Math.min(30 * 24 * 60, Number(opts.minutes || 1440)));
    const cutoffIso = new Date(Date.now() - minutes * 60 * 1000).toISOString();

    const scoringEngine = this.analyticsService && typeof this.analyticsService.getScoringHealthSnapshot === "function"
      ? await this.analyticsService.getScoringHealthSnapshot({ recentLimit: 100 })
      : { reachable: false };

    const hotItems = scoringEngine && scoringEngine.head_cache && Array.isArray(scoringEngine.head_cache.items)
      ? scoringEngine.head_cache.items
      : [];
    const hotByModelId = new Map();
    const hotByModelCode = new Map();
    const hotByPath = new Map();
    for (const h of hotItems) {
      if (h.model_id) hotByModelId.set(String(h.model_id), h);
      if (h.model_code) hotByModelCode.set(String(h.model_code), h);
      if (h.file_path) hotByPath.set(String(h.file_path).replace(/\\/g, "/"), h);
    }

    const logRows = this.db.prepare(
      "SELECT id, category, model_id, model_code, model_name, channel_id, channel_name, "
      + "item_count, done_count, error_count, prompt_tokens, completion_tokens, total_tokens, credits_cost, "
      + "status, duration_ms, inference_ms, download_ms, error_message, created_at "
      + "FROM model_invocation_logs WHERE created_at >= ? ORDER BY id DESC LIMIT 10000"
    ).all(cutoffIso);

    const modelAggMap = new Map();
    const channelAggMap = new Map();

    for (const row of logRows) {
      const cat = String(row.category || "scoring");
      const mKey = cat === "scoring"
        ? `scoring:${row.model_id ? "id_" + row.model_id : "code_" + (row.model_code || "default")}`
        : `${cat}:${row.model_code || row.model_name || "default"}`;

      let entry = modelAggMap.get(mKey);
      if (!entry) {
        entry = {
          key: mKey,
          category: cat,
          model_id: row.model_id ? Number(row.model_id) : null,
          model_code: String(row.model_code || ""),
          model_name: String(row.model_name || row.model_code || ""),
          total_requests: 0,
          running_count: 0,
          succeeded_count: 0,
          failed_count: 0,
          cancelled_count: 0,
          total_items: 0,
          total_done_items: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          credits_cost: 0,
          durations: [],
          inferences: [],
          downloads: [],
          last_request_at: row.created_at,
          last_error: ""
        };
        modelAggMap.set(mKey, entry);
      }
      entry.total_requests += 1;
      if (row.status === "running") entry.running_count += 1;
      else if (row.status === "succeeded") entry.succeeded_count += 1;
      else if (row.status === "failed") {
        entry.failed_count += 1;
        if (!entry.last_error && row.error_message) entry.last_error = String(row.error_message);
      } else if (row.status === "cancelled") entry.cancelled_count += 1;
      entry.total_items += Number(row.item_count || 0);
      entry.total_done_items += Number(row.done_count || 0);
      entry.prompt_tokens += Number(row.prompt_tokens || 0);
      entry.completion_tokens += Number(row.completion_tokens || 0);
      entry.total_tokens += Number(row.total_tokens || 0);
      entry.credits_cost += Number(row.credits_cost || 0);
      if (row.status !== "running" && Number(row.duration_ms || 0) >= 0) {
        entry.durations.push(Number(row.duration_ms || 0));
      }
      if (row.inference_ms !== null && row.inference_ms !== undefined) {
        entry.inferences.push(Number(row.inference_ms));
      }
      if (row.download_ms !== null && row.download_ms !== undefined) {
        entry.downloads.push(Number(row.download_ms));
      }

      if (row.channel_id) {
        const cid = Number(row.channel_id);
        let chStat = channelAggMap.get(cid);
        if (!chStat) {
          chStat = { requests: 0, succeeded: 0, failed: 0, durations: [] };
          channelAggMap.set(cid, chStat);
        }
        chStat.requests += 1;
        if (row.status === "succeeded") chStat.succeeded += 1;
        else if (row.status === "failed") chStat.failed += 1;
        if (row.status !== "running") chStat.durations.push(Number(row.duration_ms || 0));
      }
    }

    // Merge all registered .pt scoring models so idle models still show hot-cache & binding stats
    const scoringModels = this.db.prepare(
      "SELECT m.id, m.code, m.name, m.scope, m.file_path, m.threshold_default, m.is_active, "
      + "(SELECT COUNT(*) FROM tenants t WHERE t.active_model_id = m.id) AS assigned_tenants "
      + "FROM scoring_models m WHERE m.is_active = 1 ORDER BY m.id ASC"
    ).all();
    const scoringModelMetaMap = new Map();
    for (const sm of scoringModels) {
      scoringModelMetaMap.set(Number(sm.id), sm);
      const mKey = `scoring:id_${sm.id}`;
      const existing = modelAggMap.get(mKey);
      if (!existing) {
        modelAggMap.set(mKey, {
          key: mKey,
          category: "scoring",
          model_id: Number(sm.id),
          model_code: sm.code,
          model_name: sm.name,
          total_requests: 0,
          running_count: 0,
          succeeded_count: 0,
          failed_count: 0,
          cancelled_count: 0,
          total_items: 0,
          total_done_items: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          credits_cost: 0,
          durations: [],
          inferences: [],
          last_request_at: null,
          last_error: ""
        });
      } else {
        existing.model_code = sm.code;
        existing.model_name = sm.name;
      }
    }

    // Enrich upstream channels with live cooldown / health state + window throughput
    const nowMs = Date.now();
    const channelRows = this.db.prepare(
      "SELECT id, kind, name, baseurl, endpoint, model, quality, priority, weight, is_active, "
      + "fail_count, cooldown_until, last_test_at, last_test_ok, last_latency_ms, last_error, updated_at "
      + "FROM upstream_channels ORDER BY kind ASC, is_active DESC, priority DESC, id ASC"
    ).all();
    const upstreamChannels = channelRows.map((ch) => {
      const cdMs = ch.cooldown_until ? Date.parse(ch.cooldown_until) : NaN;
      const cooldownRemSec = Number.isFinite(cdMs) && cdMs > nowMs ? Math.ceil((cdMs - nowMs) / 1000) : 0;
      let healthState = "healthy";
      if (!Number(ch.is_active)) healthState = "disabled";
      else if (cooldownRemSec > 0) healthState = "cooldown";
      else if (Number(ch.fail_count || 0) > 0 || ch.last_test_ok === 0) healthState = "degraded";

      const chAgg = channelAggMap.get(Number(ch.id)) || { requests: 0, succeeded: 0, failed: 0, durations: [] };
      const chModel = String(ch.model || ch.name || "");
      const mKey = `${ch.kind}:${chModel}`;
      if (chModel && !modelAggMap.has(mKey)) {
        modelAggMap.set(mKey, {
          key: mKey,
          category: String(ch.kind),
          model_id: null,
          model_code: chModel,
          model_name: chModel,
          total_requests: 0,
          running_count: 0,
          succeeded_count: 0,
          failed_count: 0,
          cancelled_count: 0,
          total_items: 0,
          total_done_items: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          credits_cost: 0,
          durations: [],
          inferences: [],
          last_request_at: null,
          last_error: ""
        });
      }

      return {
        id: Number(ch.id),
        kind: String(ch.kind),
        name: String(ch.name),
        model: String(ch.model || ""),
        quality: String(ch.quality || "medium"),
        baseurl: String(ch.baseurl || ""),
        priority: Number(ch.priority || 100),
        weight: Number(ch.weight || 1),
        is_active: Boolean(ch.is_active),
        health_state: healthState,
        fail_count: Number(ch.fail_count || 0),
        cooldown_until: ch.cooldown_until || null,
        cooldown_remaining_sec: cooldownRemSec,
        last_test_at: ch.last_test_at || null,
        last_test_ok: ch.last_test_ok === null || ch.last_test_ok === undefined ? null : Boolean(ch.last_test_ok),
        last_latency_ms: ch.last_latency_ms !== null && ch.last_latency_ms !== undefined ? Number(ch.last_latency_ms) : null,
        last_error: ch.last_error || "",
        window_requests: chAgg.requests,
        window_succeeded: chAgg.succeeded,
        window_failed: chAgg.failed,
        window_avg_ms: chAgg.durations.length ? Math.round(chAgg.durations.reduce((a, b) => a + b, 0) / chAgg.durations.length) : null
      };
    });

    const modelStats = Array.from(modelAggMap.values()).map((m) => {
      const completed = m.succeeded_count + m.failed_count;
      const sm = m.model_id ? scoringModelMetaMap.get(Number(m.model_id)) : null;
      const hotHead = m.category === "scoring"
        ? (
          (m.model_id && hotByModelId.get(String(m.model_id)))
          || (m.model_code && hotByModelCode.get(String(m.model_code)))
          || (sm && sm.file_path && hotByPath.get(String(sm.file_path).replace(/\\/g, "/")))
          || null
        )
        : null;
      const matchingChannels = m.category !== "scoring"
        ? upstreamChannels.filter((c) => c.kind === m.category && (c.model === m.model_code || c.name === m.model_code))
        : [];
      const activeChannelCount = matchingChannels.filter((c) => c.is_active && c.health_state !== "cooldown").length;

      return {
        key: m.key,
        category: m.category,
        model_id: m.model_id,
        model_code: m.model_code,
        model_name: m.model_name,
        file_path: sm ? sm.file_path : null,
        threshold_default: null,
        assigned_tenants: sm ? Number(sm.assigned_tenants || 0) : null,
        hot_cached: Boolean(hotHead),
        hot_cache_info: hotHead,
        channels_total: matchingChannels.length,
        channels_healthy: activeChannelCount,
        total_requests: m.total_requests,
        running_count: m.running_count,
        succeeded_count: m.succeeded_count,
        failed_count: m.failed_count,
        cancelled_count: m.cancelled_count,
        success_rate: completed > 0 ? Math.round((m.succeeded_count / completed) * 1000) / 10 : null,
        total_items: m.total_items,
        total_done_items: m.total_done_items,
        prompt_tokens: m.prompt_tokens,
        completion_tokens: m.completion_tokens,
        total_tokens: m.total_tokens,
        credits_cost: m.credits_cost,
        avg_duration_ms: m.durations.length ? Math.round(m.durations.reduce((a, b) => a + b, 0) / m.durations.length) : null,
        p95_duration_ms: computePercentile(m.durations, 95),
        avg_inference_ms: m.inferences.length ? Math.round(m.inferences.reduce((a, b) => a + b, 0) / m.inferences.length) : null,
        avg_download_ms: m.downloads && m.downloads.length ? Math.round(m.downloads.reduce((a, b) => a + b, 0) / m.downloads.length) : null,
        last_request_at: m.last_request_at,
        last_error: m.last_error
      };
    }).sort((a, b) => {
      if (b.running_count !== a.running_count) return b.running_count - a.running_count;
      if (b.total_requests !== a.total_requests) return b.total_requests - a.total_requests;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      return a.model_code.localeCompare(b.model_code);
    });

    const staleCutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const activeDbRows = this.db.prepare(
      "SELECT * FROM model_invocation_logs WHERE status = 'running' AND created_at >= ? ORDER BY id DESC LIMIT 30"
    ).all(staleCutoffIso).map((r) => this._formatSummaryRow(r, safeJsonParse(r.request_payload_json, {})));

    return {
      generated_at: new Date().toISOString(),
      window_minutes: minutes,
      scoring_engine: scoringEngine,
      upstream_channels: upstreamChannels,
      model_stats: modelStats,
      active_requests: {
        scoring_in_flight: Array.isArray(scoringEngine && scoringEngine.in_flight) ? scoringEngine.in_flight : [],
        active_invocations: activeDbRows
      }
    };
  }

  /** Filter, summarize, bucket and paginate persisted model invocation logs for Admin inspection. */
  listInvocations(filters) {
    const f = filters || {};
    const where = ["1 = 1"];
    const params = [];

    const range = resolveDateRange({
      minutes: f.minutes,
      date: f.date,
      date_from: f.date_from,
      date_to: f.date_to,
      start_at: f.start_at,
      end_at: f.end_at
    }, 0);
    if (range.startIso) {
      where.push("m.created_at >= ?");
      params.push(range.startIso);
    }
    if (range.endIso) {
      where.push("m.created_at < ?");
      params.push(range.endIso);
    }
    if (f.category) {
      where.push("m.category = ?");
      params.push(String(f.category).trim());
    }
    if (f.model) {
      where.push("(m.model_code = ? OR m.model_name = ? OR m.channel_name = ?)");
      params.push(String(f.model).trim(), String(f.model).trim(), String(f.model).trim());
    }
    if (f.model_id) {
      where.push("m.model_id = ?");
      params.push(Number(f.model_id));
    }
    if (f.channel_id) {
      where.push("m.channel_id = ?");
      params.push(Number(f.channel_id));
    }
    if (f.tenant_id) {
      where.push("m.tenant_id = ?");
      params.push(Number(f.tenant_id));
    }
    if (f.username) {
      where.push("LOWER(COALESCE(m.username, '')) LIKE ?");
      params.push("%" + String(f.username).trim().toLowerCase() + "%");
    }
    if (f.status) {
      where.push("m.status = ?");
      params.push(String(f.status).trim());
    }
    if (f.only_errors) {
      where.push("(m.status IN ('failed', 'cancelled') OR COALESCE(m.error_count, 0) > 0 OR COALESCE(m.http_status, 200) >= 400)");
    }
    if (f.batch_id) {
      where.push("m.batch_id = ?");
      params.push(String(f.batch_id).trim());
    }
    if (f.q) {
      const q = "%" + String(f.q).trim().toLowerCase() + "%";
      where.push(
        "(LOWER(COALESCE(m.model_code, '')) LIKE ? OR LOWER(COALESCE(m.model_name, '')) LIKE ? "
        + "OR LOWER(COALESCE(m.channel_name, '')) LIKE ? OR LOWER(COALESCE(m.username, '')) LIKE ? "
        + "OR LOWER(COALESCE(m.request_id, '')) LIKE ? OR LOWER(COALESCE(m.batch_id, '')) LIKE ? "
        + "OR LOWER(COALESCE(m.action, '')) LIKE ? OR LOWER(COALESCE(m.error_code, '')) LIKE ? "
        + "OR LOWER(COALESCE(m.error_message, '')) LIKE ? OR LOWER(COALESCE(m.request_payload_json, '')) LIKE ?)"
      );
      params.push(q, q, q, q, q, q, q, q, q, q);
    }

    const whereSql = where.join(" AND ");
    const limit = Math.max(10, Math.min(300, Math.floor(Number(f.limit || 50))));

    const aggRows = this.db.prepare(
      "SELECT m.category, m.status, m.duration_ms, m.inference_ms, m.download_ms, "
      + "m.credits_cost, m.total_tokens, m.item_count, m.done_count, m.error_count, m.created_at "
      + "FROM model_invocation_logs m WHERE " + whereSql + " ORDER BY m.id ASC"
    ).all(...params);

    const total = aggRows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const requestedPage = f.page !== undefined && f.page !== null && String(f.page).trim() !== ""
      ? Number(f.page)
      : (Math.floor(Math.max(0, Number(f.offset || 0)) / limit) + 1);
    const page = Math.max(1, Math.min(totalPages, Math.floor(Number.isFinite(requestedPage) ? requestedPage : 1)));
    const offset = (page - 1) * limit;

    const rows = this.db.prepare(
      "SELECT m.* FROM model_invocation_logs m WHERE " + whereSql + " ORDER BY m.id DESC LIMIT ? OFFSET ?"
    ).all(...params, limit, offset);

    const observedTs = [];
    const durations = [];
    const inferences = [];
    const downloads = [];
    const summary = {
      total: 0,
      succeeded: 0,
      failed: 0,
      running: 0,
      cancelled: 0,
      success_rate: null,
      avg_duration_ms: null,
      p95_duration_ms: null,
      avg_inference_ms: null,
      avg_download_ms: null,
      total_credits: 0,
      total_tokens: 0,
      total_items: 0,
      total_done_items: 0,
      total_error_items: 0,
      by_category: { scoring: 0, image: 0, kimi: 0, other: 0 }
    };

    const parsedAgg = [];
    for (const r of aggRows) {
      const ts = Date.parse(String(r.created_at || ""));
      if (Number.isFinite(ts)) observedTs.push(ts);
      const cat = String(r.category || "other").toLowerCase();
      const st = String(r.status || "running").toLowerCase();
      const dur = r.duration_ms !== null && r.duration_ms !== undefined && Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : null;
      const inf = r.inference_ms !== null && r.inference_ms !== undefined && Number.isFinite(Number(r.inference_ms)) ? Number(r.inference_ms) : null;
      const dl = r.download_ms !== null && r.download_ms !== undefined && Number.isFinite(Number(r.download_ms)) ? Number(r.download_ms) : null;
      const cred = Math.max(0, Number(r.credits_cost || 0));

      summary.total += 1;
      if (st === "succeeded") summary.succeeded += 1;
      else if (st === "failed") summary.failed += 1;
      else if (st === "running") summary.running += 1;
      else if (st === "cancelled") summary.cancelled += 1;

      if (cat in summary.by_category) summary.by_category[cat] += 1;
      else summary.by_category.other += 1;

      summary.total_credits += cred;
      summary.total_tokens += Math.max(0, Number(r.total_tokens || 0));
      summary.total_items += Math.max(0, Number(r.item_count || 0));
      summary.total_done_items += Math.max(0, Number(r.done_count || 0));
      summary.total_error_items += Math.max(0, Number(r.error_count || 0));

      if (st !== "running" && dur !== null && dur >= 0) durations.push(dur);
      if (inf !== null && inf >= 0) inferences.push(inf);
      if (dl !== null && dl >= 0) downloads.push(dl);

      parsedAgg.push({ ts, cat, st, dur, cred });
    }

    const completed = summary.succeeded + summary.failed;
    summary.success_rate = completed > 0 ? Math.round((summary.succeeded / completed) * 1000) / 10 : null;
    summary.avg_duration_ms = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
    summary.p95_duration_ms = computePercentile(durations, 95);
    summary.avg_inference_ms = inferences.length ? Math.round(inferences.reduce((a, b) => a + b, 0) / inferences.length) : null;
    summary.avg_download_ms = downloads.length ? Math.round(downloads.reduce((a, b) => a + b, 0) / downloads.length) : null;

    const bucketSpec = createTimeBuckets(range, observedTs, Date.now());
    const bucketMap = new Map();
    const points = bucketSpec.buckets.map((b) => {
      const pt = {
        key: b.key,
        label: b.label,
        full_label: b.full_label,
        total: 0,
        succeeded: 0,
        failed: 0,
        running: 0,
        cancelled: 0,
        scoring: 0,
        image: 0,
        kimi: 0,
        credits: 0,
        avg_duration_ms: 0,
        _durSum: 0,
        _durCnt: 0
      };
      bucketMap.set(b.key, pt);
      return pt;
    });

    for (const ev of parsedAgg) {
      if (!Number.isFinite(ev.ts)) continue;
      const pt = bucketMap.get(bucketSpec.keyForMs(ev.ts));
      if (!pt) continue;
      pt.total += 1;
      if (ev.st === "succeeded") pt.succeeded += 1;
      else if (ev.st === "failed") pt.failed += 1;
      else if (ev.st === "running") pt.running += 1;
      else if (ev.st === "cancelled") pt.cancelled += 1;
      if (ev.cat === "scoring") pt.scoring += 1;
      else if (ev.cat === "image") pt.image += 1;
      else if (ev.cat === "kimi") pt.kimi += 1;
      pt.credits += ev.cred;
      if (ev.st !== "running" && ev.dur !== null && ev.dur >= 0) {
        pt._durSum += ev.dur;
        pt._durCnt += 1;
      }
    }

    const cleanPoints = points.map((pt) => ({
      key: pt.key,
      label: pt.label,
      full_label: pt.full_label,
      total: pt.total,
      succeeded: pt.succeeded,
      failed: pt.failed,
      running: pt.running,
      cancelled: pt.cancelled,
      scoring: pt.scoring,
      image: pt.image,
      kimi: pt.kimi,
      credits: pt.credits,
      avg_duration_ms: pt._durCnt > 0 ? Math.round(pt._durSum / pt._durCnt) : 0
    }));

    const items = rows.map((r) => this._formatSummaryRow(r, safeJsonParse(r.request_payload_json, {}), safeJsonParse(r.response_summary_json, {})));
    const distinctModels = this.db.prepare(
      "SELECT DISTINCT category, model_code, model_name FROM model_invocation_logs WHERE model_code != '' ORDER BY category ASC, model_code ASC LIMIT 200"
    ).all();

    return {
      total: total,
      limit: limit,
      offset: offset,
      page: page,
      total_pages: totalPages,
      has_more: (offset + items.length) < total,
      range: {
        start_iso: range.startIso,
        end_iso: range.endIso,
        date_from: range.date_from,
        date_to: range.date_to,
        start_at: range.start_at,
        end_at: range.end_at,
        window_minutes: range.window_minutes,
        is_precise: range.is_precise
      },
      summary: summary,
      trend: {
        granularity: bucketSpec.granularity,
        date_from: bucketSpec.date_from,
        date_to: bucketSpec.date_to,
        start_iso: bucketSpec.start_iso,
        end_iso: bucketSpec.end_iso,
        points: cleanPoints
      },
      items: items,
      facets: {
        models: distinctModels
      }
    };
  }

  /** Return complete non-credential request payload + response summary for a single invocation row. */
  getInvocationDetail(id) {
    if (!this.db) return null;
    const row = this.db.prepare("SELECT * FROM model_invocation_logs WHERE id = ?").get(Number(id));
    if (!row) return null;
    const reqPayload = safeJsonParse(row.request_payload_json, {});
    const respSummary = safeJsonParse(row.response_summary_json, {});
    return Object.assign({}, this._formatSummaryRow(row, reqPayload, respSummary), {
      request_payload: reqPayload,
      response_summary: respSummary
    });
  }

  /** Attach an Admin SSE client to live model invocation and head-cache events. */
  connectEvents(request, response) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    if (typeof response.flushHeaders === "function") {
      response.flushHeaders();
    }
    const client = { response: response, heartbeat: null, closed: false };
    this.sseClients.push(client);
    const connectedFrame = this._formatSseFrame({
      type: "connected",
      event_id: this.sseSequence,
      ts: new Date().toISOString()
    }, this.sseSequence);
    this._writeSseClient(client, "retry: " + this.sseRetryMs + "\n\n");
    this._writeSseClient(client, connectedFrame);
    if (!client.closed) {
      const self = this;
      client.heartbeat = setInterval(() => {
        self._writeSseClient(client, ": heartbeat\n\n");
      }, this.sseHeartbeatMs);
      if (client.heartbeat && typeof client.heartbeat.unref === "function") {
        client.heartbeat.unref();
      }
    }
    const remove = () => this._removeSseClient(client);
    request.on("close", remove);
    if (typeof response.on === "function") response.on("error", remove);
  }

  /** Broadcast a real-time model telemetry event to all subscribed Admin portals. */
  broadcastEvent(type, data) {
    if (!this.sseClients.length) return;
    this.sseSequence += 1;
    const payload = Object.assign({
      type: String(type || "model_event"),
      event_id: this.sseSequence,
      ts: new Date().toISOString()
    }, data || {});
    const frame = this._formatSseFrame(payload, this.sseSequence);
    for (let i = this.sseClients.length - 1; i >= 0; i -= 1) {
      this._writeSseClient(this.sseClients[i], frame);
    }
  }

  _formatSseFrame(payload, eventId) {
    return "id: " + String(eventId) + "\ndata: " + JSON.stringify(payload) + "\n\n";
  }

  _writeSseClient(client, message) {
    if (!client || client.closed) return false;
    try {
      const ok = client.response.write(message);
      if (ok === false) {
        this._removeSseClient(client);
        if (client.response && typeof client.response.destroy === "function") {
          client.response.destroy();
        }
        return false;
      }
      return true;
    } catch (_) {
      this._removeSseClient(client);
      return false;
    }
  }

  _removeSseClient(client) {
    if (!client || client.closed) return;
    client.closed = true;
    if (client.heartbeat) {
      clearInterval(client.heartbeat);
      client.heartbeat = null;
    }
    const idx = this.sseClients.indexOf(client);
    if (idx >= 0) this.sseClients.splice(idx, 1);
  }
}

module.exports = {
  ModelTelemetryService: ModelTelemetryService,
  safeModelTelemetry: safeModelTelemetry,
  stripApiSecrets: stripApiSecrets
};
