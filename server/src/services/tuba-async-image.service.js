const { setTimeout: delay } = require("node:timers/promises");
const { reportImageFailure } = require("./image-failure.service");
const { retryAfterMs } = require("../../../shared/http-client");
const { createHash } = require("node:crypto");

const PROVIDER_TIMEOUT_MS = 600000;
const { DEFAULTS: API_DEFAULTS } = require("../../../shared/api-policy");
const PRE_TLS_BACKOFF_MS = [500, 1500];
const PRE_TLS_MESSAGE = "Client network socket disconnected before secure TLS connection was established";
const MAX_ASYNC_REQUESTS_PER_ORIGIN = 16;
const MAX_BASE64_IMAGE_CHARS = 24 * 1024 * 1024;
const ALLOWED_PROTOCOL_MODES = new Set(["auto", "openai_sync", "tuba_async", "newapi_async"]);
const COMPLETED_STATUSES = new Set(["completed", "succeeded", "success", "done", "finished"]);
const FAILED_STATUSES = new Set(["failed", "error", "cancelled", "canceled"]);
const PENDING_STATUSES = new Set(["queued", "pending", "running", "processing", "submitted", "in_progress", "starting"]);

/** Strip internal vendor names and upstream URLs from error strings shown to clients. */
function sanitizeProviderMessage(raw, fallback) {
  const text = String(raw || "").replace(/https?:\/\/\S+/gi, "[upstream]").trim();
  if (!text) return String(fallback || "生图服务请求失败。");
  return text.replace(/\btuba\b/gi, "生图服务").replace(/图把/g, "生图服务").replace(/\bkimi\b/gi, "AI 引擎").slice(0, 300);
}

/** Create a stable image error without attaching credentials or request bodies. */
function imageError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode || 502;
  return error;
}

/** Stop cancelled work before submitting, polling, or writing an image. */
function assertImageActive(options) {
  const source = options || {};
  if ((source.signal && source.signal.aborted) || (source.isCancelled && source.isCancelled())) {
    throw imageError("图片任务已被放弃；上游任务可能仍会完成并计费。", "IMAGE_TASK_CANCELLED", 409);
  }
}

/** Wait without blocking the event loop and stop promptly on runtime cancellation. */
async function waitForImageTick(milliseconds, signal) {
  try {
    await delay(milliseconds, undefined, { signal: signal });
  } catch (error) {
    assertImageActive({ signal: signal });
    throw error;
  }
}

/** Accept the documented task object and a wrapped data object, never an image data array. */
/** Extract normalized token usage metadata if returned by upstream image endpoints. */
function extractProviderUsage(task, rawPayload) {
  const candidates = [
    task && task.usage,
    rawPayload && rawPayload.usage,
    task && task.result && task.result.usage,
    task && task.response && task.response.usage,
    task && task.output && task.output.usage,
    task && task.data && !Array.isArray(task.data) && task.data.usage
  ];
  const raw = candidates.find(u => u && typeof u === "object" && !Array.isArray(u));
  if (!raw) return null;
  const inputTokens = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0);
  const outputTokens = Number(raw.output_tokens ?? raw.completion_tokens ?? 0);
  const totalTokens = Number(raw.total_tokens ?? (inputTokens + outputTokens));
  const inputDetails = (raw.input_tokens_details && typeof raw.input_tokens_details === "object")
    ? raw.input_tokens_details
    : (raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object" ? raw.prompt_tokens_details : null);
  const outputDetails = (raw.output_tokens_details && typeof raw.output_tokens_details === "object")
    ? raw.output_tokens_details
    : (raw.completion_tokens_details && typeof raw.completion_tokens_details === "object" ? raw.completion_tokens_details : null);
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0 && !inputDetails && !outputDetails) return null;
  const normalized = {
    input_tokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    output_tokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    total_tokens: Number.isFinite(totalTokens) ? totalTokens : 0,
    prompt_tokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    completion_tokens: Number.isFinite(outputTokens) ? outputTokens : 0
  };
  if (inputDetails) normalized.input_tokens_details = Object.assign({}, inputDetails);
  if (outputDetails) normalized.output_tokens_details = Object.assign({}, outputDetails);
  const imageTokens = Number((inputDetails && inputDetails.image_tokens) ?? raw.image_tokens ?? 0);
  const textTokens = Number((inputDetails && inputDetails.text_tokens) ?? raw.text_tokens ?? 0);
  if (imageTokens > 0) normalized.image_tokens = imageTokens;
  if (textTokens > 0) normalized.text_tokens = textTokens;
  return normalized;
}

function taskPayload(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  return source.data && !Array.isArray(source.data) && typeof source.data === "object"
    && !source.status && !source.task_id && !source.id && !source.request_id ? source.data : source;
}

/** Infer a safe image MIME type from a hint or base64 magic prefix. */
function detectBase64ImageMime(cleanB64, hintedMime) {
  const hint = String(hintedMime || "").trim().toLowerCase();
  if (/^image\/(?:png|jpeg|jpg|webp|gif)$/.test(hint)) {
    return hint === "image/jpg" ? "image/jpeg" : hint;
  }
  if (/^(?:png|jpeg|jpg|webp|gif)$/.test(hint)) {
    return "image/" + (hint === "jpg" ? "jpeg" : hint);
  }
  if (cleanB64.startsWith("/9j/")) return "image/jpeg";
  if (cleanB64.startsWith("UklGR")) return "image/webp";
  if (cleanB64.startsWith("R0lGOD")) return "image/gif";
  return "image/png";
}

/** Resolve one same-origin polling URL without allowing credentials or SSRF origin pivots. */
function resolveSafeSameOriginUrl(endpointUrl, rawTarget) {
  const target = String(rawTarget || "").trim();
  if (!target) return "";
  try {
    const parsed = new URL(target, endpointUrl.origin);
    if (parsed.origin !== endpointUrl.origin || parsed.username || parsed.password) {
      return "";
    }
    return parsed.toString();
  } catch (_) {
    return "";
  }
}

/** Build ordered candidate polling URLs matching Tuba, New API, or custom channel poll templates. */
function resolvePollCandidates(endpointUrl, id, task, protocolMode, pollEndpoint) {
  const encId = encodeURIComponent(id);
  const custom = String(pollEndpoint || "").trim();
  if (custom) {
    const filled = /\{(?:id|task_id|request_id)\}/.test(custom)
      ? custom.replace(/\{(?:id|task_id|request_id)\}/g, encId)
      : (custom.replace(/\/+$/, "") + "/" + encId);
    const customUrl = resolveSafeSameOriginUrl(endpointUrl, filled);
    if (customUrl) return [customUrl];
  }
  const rawUrls = [];
  const explicitPoll = task && (task.poll_url || task.status_url || (task.urls && task.urls.get));
  if (explicitPoll) {
    const safeExplicit = resolveSafeSameOriginUrl(endpointUrl, explicitPoll);
    if (safeExplicit) rawUrls.push(safeExplicit);
  }
  const preferNewApi = protocolMode === "newapi_async" || (protocolMode === "auto" && !task.task_id && !task.id && Boolean(task.request_id));
  const paths = protocolMode === "tuba_async"
    ? ["/v1/images/" + encId]
    : preferNewApi
      ? ["/v1/images/tasks/" + encId, "/v1/tasks/" + encId, "/v1/images/" + encId]
      : ["/v1/images/" + encId, "/v1/images/tasks/" + encId, "/v1/tasks/" + encId];
  for (const p of paths) {
    const resolved = resolveSafeSameOriginUrl(endpointUrl, p);
    if (resolved) rawUrls.push(resolved);
  }
  return Array.from(new Set(rawUrls));
}

/** Return safe multipart submit facts for diagnostics without retaining binary image bytes. */
function summarizeImageSubmitBody(body) {
  if (!(body instanceof FormData)) {
    return { uploaded: 0, mask: false, mask_prompt: false };
  }
  const hasMask = Boolean(body.get("mask"));
  return {
    uploaded: body.getAll("image").length,
    mask: hasMask,
    mask_prompt: hasMask
  };
}

// Only Node's specific TLS failure proves a new HTTPS connection failed before any HTTP bytes.
// Generic resets (including stale pooled sockets), aborts and response-body errors remain ambiguous.
function resetBeforeTls(error) {
  let cause = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++, cause = cause.cause) {
    if (cause.response || cause.status || cause.statusCode || cause.http_status || cause.headersSent ||
        cause.bodySent || cause.bytesWritten || cause.socket?.bytesWritten || cause.provider_task_id) return false;
    if (cause.code === "ECONNRESET") {
      return cause.name === "Error" && cause.message === PRE_TLS_MESSAGE && !cause.cause;
    }
    if (cause.code || !["TypeError", "Error"].includes(cause.name) || cause.message !== "fetch failed") return false;
  }
  return false;
}

function notSent(message, cause) {
  return Object.assign(imageError(message, "PROVIDER_SUBMISSION_NOT_SENT"), { submissionNotSent: true, http_status: 0, cause });
}

/** Submit at most one paid request and poll its task. The caller owns the generation queue. */
class TubaAsyncImageService {
  /** Inject transport and time only for offline tests; production uses the fixed protocol limits. */
  constructor(options) {
    const settings = options || {};
    this.fetch = settings.fetch || globalThis.fetch;
    this.now = settings.now || Date.now;
    this.wait = settings.wait || waitForImageTick;
    this.requestBudgets = new Map();
    this.cooldowns = new Map();
    this.origins = new Map();
    this.maxResponseReads = Math.max(1, Math.min(8, Number(settings.maxResponseReads || 2)));
    this.responseReads = 0;
    this.responseReadBytes = 0;
    this.responseWaiters = [];
  }

  /** Bound response bodies before consuming Base64 results; completed images hold the lease through caching. */
  acquireResponseRead(response, signal) {
    const length = Number(response.headers?.get?.("content-length"));
    const maxBytes = 128 * 1024 * 1024;
    const bytes = length > 0 ? Math.min(maxBytes, Math.max(1024 * 1024, length * 6)) : maxBytes / 2;
    return new Promise((resolve, reject) => {
      const waiter = { bytes, resolve, reject, signal };
      waiter.onAbort = () => {
        const index = this.responseWaiters.indexOf(waiter);
        if (index >= 0) this.responseWaiters.splice(index, 1);
        signal?.removeEventListener("abort", waiter.onAbort);
        reject(imageError("图片结果读取等待中断。", "PROVIDER_NETWORK_ERROR"));
      };
      if (signal?.aborted) { waiter.onAbort(); return; }
      if (this.responseWaiters.length >= 5000) { reject(imageError("图片结果读取队列繁忙。", "PROVIDER_NETWORK_ERROR")); return; }
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.responseWaiters.push(waiter); this.pumpResponseReads();
    });
  }

  pumpResponseReads() {
    while (this.responseReads < this.maxResponseReads) {
      const index = this.responseWaiters.findIndex(waiter => this.responseReadBytes + waiter.bytes <= 128 * 1024 * 1024);
      if (index < 0) return;
      const waiter = this.responseWaiters.splice(index, 1)[0];
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      this.responseReads++; this.responseReadBytes += waiter.bytes;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.responseReads--; this.responseReadBytes -= waiter.bytes; this.pumpResponseReads();
      });
    }
  }

  /** Enforce a streaming bound instead of allocating an unbounded provider JSON string. */
  async readResponseText(response) {
    const limit = 32 * 1024 * 1024;
    if (Number(response.headers?.get?.("content-length")) > limit) {
      throw imageError("生图响应超过读取上限。", "PROVIDER_RESPONSE_TOO_LARGE");
    }
    if (!response.body?.getReader) {
      const text = await response.text();
      if (Buffer.byteLength(text) > limit) throw imageError("生图响应超过读取上限。", "PROVIDER_RESPONSE_TOO_LARGE");
      return text;
    }
    const reader = response.body.getReader(), chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw imageError("生图响应超过读取上限。", "PROVIDER_RESPONSE_TOO_LARGE");
        chunks.push(value);
      }
      return Buffer.concat(chunks, bytes).toString("utf8").replace(/^\uFEFF/, "");
    } catch (error) {
      await reader.cancel().catch(() => {}); throw error;
    } finally { reader.releaseLock(); }
  }

  rateKey(url, init, options) {
    return new URL(url).origin + ":" + createHash("sha256").update(String(options.apiKey || "")).digest("hex") + ":" + init.method;
  }

  // Bound short async HTTP exchanges, not the number of queued/running image jobs.
  // Consuming each body before releasing its slot lets Node's shared fetch pool reuse the connection.
  async acquireOrigin(url, init, options, deadline) {
    if (init.method === "POST" && options.synchronousSubmit) return () => {};
    const origin = new URL(url).origin;
    let pool = this.origins.get(origin);
    if (!pool) {
      pool = { active: 0, waiting: new Set() };
      this.origins.set(origin, pool);
    }
    if (pool.active >= MAX_ASYNC_REQUESTS_PER_ORIGIN) {
      await new Promise((resolve, reject) => {
        const finish = error => {
          pool.waiting.delete(grant);
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve();
        };
        const grant = () => finish();
        const abort = () => finish(imageError("图片任务已取消。", "IMAGE_TASK_CANCELLED", 409));
        const timer = setTimeout(() => finish(init.method === "POST"
          ? notSent("等待连接超时，生图请求未发送。")
          : imageError("生图查询等待连接超时。", "PROVIDER_TIMEOUT", 504)), Math.max(1, deadline - this.now()));
        pool.waiting.add(grant);
        options.signal?.addEventListener("abort", abort, { once: true });
      });
    } else pool.active++;
    return () => {
      const next = pool.waiting.values().next().value;
      if (next) next();
      else if (--pool.active === 0) this.origins.delete(origin);
    };
  }

  async reserveRequest(url, init, options, remainingMs) {
    const key = this.rateKey(url, init, options), deadline = this.now() + remainingMs;
    for (;;) {
      assertImageActive(options);
      const release = await this.acquireOrigin(url, init, options, deadline);
      // The policy can change while waiting for a socket or a per-key allowance.
      let policy;
      try { policy = options.readApiPolicy?.(); }
      catch (error) {
        release();
        if (init.method === "POST") throw notSent("读取上游请求策略失败，生图请求未发送。", error);
        throw error;
      }
      const limit = Number(init.method === "POST"
        ? policy?.provider_submit_rpm ?? options.submitRpm
        : policy?.provider_status_rpm ?? options.statusRpm) || 0;
      const now = this.now(), recent = (this.requestBudgets.get(key) || []).filter(time => time > now - 60000);
      if (now >= deadline) {
        release();
        if (init.method === "POST") throw notSent("提交期限已过，生图请求未发送。");
        throw imageError("生图查询已超过等待期限。", "PROVIDER_TIMEOUT", 504);
      }
      const wait = Math.max(0, (this.cooldowns.get(key) || 0) - now, limit > 0 && recent.length >= limit ? recent[0] + 60001 - now : 0);
      if (!wait) {
        if (limit > 0) { recent.push(now); this.requestBudgets.set(key, recent); }
        return { key, release };
      }
      release();
      if (now + wait >= deadline) throw Object.assign(imageError("上游请求额度仍在等待，请稍后核对任务。", "PROVIDER_RATE_WAIT_TIMEOUT", 504), { submissionNotSent: init.method === "POST" });
      await this.wait(options.readApiPolicy ? Math.min(wait, 1000) : wait, options.signal);
    }
  }

  /** Persist protocol state and log only identifiers/status rather than full polling payloads. */
  async publish(options, state) {
    if (options.onState) {
      try { await options.onState(Object.assign({}, state)); } catch (error) {
        error.image_stage = "state_persistence";
        throw error;
      }
    }
    if (options.writeLog) {
      options.writeLog("UPSTREAM", "Tuba async image state", state, options.requestId);
    }
  }

  /** Fetch and consume the entire JSON body inside a bounded abortable request. */
  async request(url, init, options, remainingMs) {
    assertImageActive(options);
    const queuedAt = this.now();
    const { key: rateKey, release } = await this.reserveRequest(url, init, options, remainingMs);
    remainingMs -= this.now() - queuedAt;
    if (remainingMs <= 0) {
      release();
      if (init.method === "POST") throw notSent("提交期限已过，生图请求未发送。");
      throw imageError("生图查询已超过等待期限。", "PROVIDER_TIMEOUT", 504);
    }
    const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.min(init.method === "POST" ? PROVIDER_TIMEOUT_MS : 15000, Math.floor(remainingMs))));
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    let response, releaseRead, fetching = false;
    try {
      assertImageActive(options);
      fetching = true;
      response = await this.fetch(url, Object.assign({}, init, { signal: signal, redirect: "error" }));
      fetching = false;
      releaseRead = await this.acquireResponseRead(response, signal);
      const text = await this.readResponseText(response);
      assertImageActive(options);
      let payload = {};
      try {
        payload = JSON.parse(text);
      } catch (error) {
        // A malformed successful polling response is treated as an unknown state.
      }
      const retryMs = retryAfterMs(response, payload, this.now());
      if (response.status === 429 && retryMs > 0) {
        this.cooldowns.set(rateKey, Math.max(this.cooldowns.get(rateKey) || 0, this.now() + retryMs));
      }
      if (response.status === 429) options.onPressure?.("429", retryMs);
      else if (response.status === 408 || response.status >= 500) options.onPressure?.("upstream");
      const task = taskPayload(payload), status = String(task.status || task.state || payload.status || "").toLowerCase();
      if (response.ok && typeof options.onResultReadLease === "function"
        && !PENDING_STATUSES.has(status) && !FAILED_STATUSES.has(status)
        && this.tryReadImageResult(task, payload, true).startsWith("data:image/")) {
        options.onResultReadLease(releaseRead);
        releaseRead = null;
      }
      return { ok: response.ok, status: response.status, payload: payload, retryAfterMs: retryMs };
    } catch (error) {
      assertImageActive(options);
      if (fetching || signal.aborted || !String(error.code || "").startsWith("PROVIDER_")) options.onPressure?.("network");
      if (fetching && !signal.aborted && init.method === "POST" && new URL(url).protocol === "https:" && resetBeforeTls(error)) {
        const failure = notSent("TLS 连接建立前中断，生图请求未发送。", error);
        failure.preTlsReset = true;
        throw failure;
      }
      throw Object.assign(imageError("生图服务网络请求失败或超时。", "PROVIDER_NETWORK_ERROR"), {
        cause: error, failure_url: url, http_status: response && response.status || 0
      });
    } finally {
      releaseRead?.();
      try {
        if (response?.body && !response.body.locked && (!response.bodyUsed || signal.aborted)) await response.body.cancel().catch(() => {});
      } finally {
        release();
      }
    }
  }

  /** Extract one safe HTTP(S) image URL or bounded data:image base64 payload, or return empty if absent. */
  tryReadImageResult(task, rawPayload, deferValidation = false) {
    const source = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
    const primary = task && typeof task === "object" ? task : source;
    const candidates = [];
    if (Array.isArray(source.data)) candidates.push(...source.data);
    if (Array.isArray(primary.data)) candidates.push(...primary.data);
    if (Array.isArray(primary.images)) candidates.push(...primary.images);
    if (Array.isArray(source.images)) candidates.push(...source.images);
    candidates.push(primary, source);

    for (const item of candidates) {
      if (!item) continue;
      if (typeof item === "string") {
        const str = item.trim();
        if (deferValidation && str.length <= MAX_BASE64_IMAGE_CHARS && /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(str.slice(0, 64))) return str;
        if (/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(str) && str.length <= MAX_BASE64_IMAGE_CHARS) {
          return str;
        }
        try {
          const parsed = new URL(str);
          if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
            return str;
          }
        } catch (_) {}
        continue;
      }
      if (typeof item !== "object") continue;
      const urlRaw = String(item.url || item.image_url || item.imageUrl || item.output_url || "").trim();
      if (urlRaw) {
        try {
          const parsed = new URL(urlRaw);
          if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
            return urlRaw;
          }
        } catch (_) {}
      }
      const b64Raw = item.b64_json || item.base64;
      if (typeof b64Raw === "string" && b64Raw.length > 16 && b64Raw.length <= MAX_BASE64_IMAGE_CHARS) {
        const stripped = b64Raw.trim();
        if (deferValidation) {
          if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(stripped.slice(0, 64))) return stripped;
          return "data:" + detectBase64ImageMime(stripped, item.mime_type || item.mimeType || primary.output_format || source.output_format) + ";base64," + stripped;
        }
        if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(stripped)) {
          return stripped.replace(/[\r\n\s]/g, "");
        }
        if (/^[a-z0-9+/=\r\n\s]+$/i.test(stripped)) {
          const clean = stripped.replace(/[\r\n\s]/g, "");
          const mime = detectBase64ImageMime(clean, item.mime_type || item.mimeType || primary.output_format || source.output_format);
          return "data:" + mime + ";base64," + clean;
        }
      }
    }
    return "";
  }

  /** Return a single completed HTTP(S) image URL or valid base64 image, throwing if missing. */
  readImageUrl(task, rawPayload, deferValidation = false) {
    const result = this.tryReadImageResult(task, rawPayload, deferValidation);
    if (result) return result;
    const data = Array.isArray(task && task.data) ? task.data : [];
    const value = String(data[0] && data[0].url || "").trim();
    throw Object.assign(imageError("生图服务已完成任务，但未返回有效图片 URL。", "PROVIDER_EMPTY_IMAGE"), { failure_url: value });
  }

  /** Execute one submission and handle either synchronous image completion or async task polling. */
  async generate(options) {
    const settings = options || {};
    const protocolMode = ALLOWED_PROTOCOL_MODES.has(String(settings.protocolMode || "").trim().toLowerCase())
      ? String(settings.protocolMode).trim().toLowerCase()
      : "auto";
    const failureOptions = {
      onFailure: settings.onFailure,
      sensitiveValues: [settings.apiKey, settings.body instanceof FormData ? settings.body.get("prompt") : settings.body && settings.body.prompt]
    };
    const failureContext = { stage: "provider_submit", method: "POST", attempt: 1, url: settings.endpoint };
    const state = { provider_status: "submitting", provider_task_id: "", provider_image_url: "" };
    const startedAt = this.now();
    const deadline = startedAt + PROVIDER_TIMEOUT_MS;
    assertImageActive(settings);
    const endpoint = new URL(settings.endpoint);
    if (!/\/images\/(generations|edits)(?:\/async)?$/i.test(endpoint.pathname)) {
      throw imageError("生图服务图片端点必须为 /images/generations 或 /images/edits 路径。", "PROVIDER_ENDPOINT_INVALID", 400);
    }
    const isOfficialOpenAiSync = protocolMode === "openai_sync" || (protocolMode === "auto" && endpoint.hostname.toLowerCase() === "api.openai.com");
    // Use the same decision for the wire format and admission. Auto still needs
    // its original mode later to select the polling route from the task ID.
    const submitOptions = { ...settings, synchronousSubmit: isOfficialOpenAiSync };
    const headers = { Authorization: "Bearer " + settings.apiKey };
    let body;
    if (settings.body instanceof FormData) {
      if (!isOfficialOpenAiSync) {
        settings.body.set("async", "true");
        settings.body.set("response_format", "url");
      }
      body = settings.body;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(
        isOfficialOpenAiSync
          ? Object.assign({}, settings.body)
          : Object.assign({}, settings.body, { async: true, response_format: "url" })
      );
    }
    const submitSummary = summarizeImageSubmitBody(body);
    await this.publish(settings, state);
    try {
      let submitted;
      const init = { method: "POST", headers, body };
      for (;;) {
        assertImageActive(settings);
        try {
          submitted = await this.request(endpoint.toString(), init, submitOptions, deadline - this.now());
          break;
        } catch (error) {
          if (error.code === "IMAGE_TASK_CANCELLED") throw error;
          if (error.submissionNotSent && error.preTlsReset) {
            const base = PRE_TLS_BACKOFF_MS[failureContext.attempt - 1];
            if (!base) throw error;
            const backoff = base + Math.floor(Math.random() * base / 2);
            if (this.now() + backoff >= deadline) throw error;
            reportImageFailure(failureOptions, error, failureContext);
            await this.wait(backoff, settings.signal);
            assertImageActive(settings);
            if (this.now() >= deadline) throw error;
            failureContext.attempt++;
            continue;
          }
          if (error.submissionNotSent) {
            if (failureContext.attempt > 1 && error.code === "PROVIDER_RATE_WAIT_TIMEOUT") {
              throw notSent("连接恢复前上游请求额度已用尽，生图请求未发送。", error);
            }
            throw error;
          }
          throw Object.assign(imageError("生图提交结果不确定，未自动重发；请核查任务记录后手动重试。", "PROVIDER_SUBMISSION_UNKNOWN"), { cause: error, http_status: error.http_status });
        }
      }
      if (settings.writeLog) {
        const submittedTask = taskPayload(submitted.payload);
        settings.writeLog("UPSTREAM", "Async image submit response", {
          status: submitted.status,
          response: true,
          protocol_mode: protocolMode,
          uploaded: submitSummary.uploaded,
          mask: submitSummary.mask,
          mask_prompt: submitSummary.mask_prompt,
          provider_task_id: String(submittedTask.task_id || submittedTask.id || submittedTask.request_id || "")
        }, settings.requestId);
      }
      failureContext.http_status = submitted.status;
      if (!submitted.ok) {
        throw this.responseError(submitted, "生图任务提交失败，未自动重发。");
      }
      const task = taskPayload(submitted.payload);
      const submitStatus = String(task.status || task.state || submitted.payload.status || "").trim().toLowerCase();
      if (FAILED_STATUSES.has(submitStatus)) {
        const failMessage = sanitizeProviderMessage(task.error && task.error.message || task.message, "图片生成失败。");
        failureContext.stage = "provider_generation";
        throw Object.assign(imageError(failMessage, "PROVIDER_FAILED"), {
          provider_code: task.error && task.error.code || task.code || "",
          http_status: submitted.status
        });
      }
      const immediateImage = this.tryReadImageResult(task, submitted.payload, settings.deferImageValidation);
      if (immediateImage && !PENDING_STATUSES.has(submitStatus)) {
        const syncId = String(task.task_id || task.id || task.request_id || "").trim();
        if (syncId) state.provider_task_id = syncId;
        failureContext.stage = "result_validation";
        state.provider_image_url = immediateImage;
        state.provider_status = "completed";
        const immediateUsage = extractProviderUsage(task, submitted.payload);
        if (immediateUsage) state.provider_usage = immediateUsage;
        failureContext.stage = "state_persistence";
        await this.publish(settings, state);
        assertImageActive(settings);
        return state.provider_image_url;
      }

      const id = String(task.task_id || task.id || task.request_id || "").trim();
      if (!id || !/^[a-zA-Z0-9_.:-]+$/.test(id)) {
        throw imageError("生图提交响应既未包含成图结果，也缺少有效任务 ID。", "PROVIDER_SUBMISSION_UNKNOWN");
      }
      state.provider_task_id = id;
      state.provider_submitted_at = new Date(this.now()).toISOString();
      state.provider_status = "queued";
      await this.publish(settings, state);
      const pollUrls = resolvePollCandidates(endpoint, id, task, protocolMode, settings.pollEndpoint);
      let activePollIdx = 0;
      let pollLocked = false;
      Object.assign(failureContext, { stage: "provider_poll", method: "GET", attempt: 0, url: pollUrls[activePollIdx], http_status: 0 });
      const submittedAt = this.now();
      let unknownCount = 0;
      let backoff = 0, retryAfter = 0;
      while (this.now() < deadline) {
        assertImageActive(settings);
        const policy = settings.readApiPolicy?.();
        const pollInterval = Number(policy?.provider_poll_ms ?? settings.pollIntervalMs) || API_DEFAULTS.provider_poll_ms;
        const maxInterval = Number(policy?.provider_poll_max_ms ?? settings.maxPollIntervalMs) || API_DEFAULTS.provider_poll_max_ms;
        const nextDelay = Math.max(pollInterval, Math.min(backoff, maxInterval), retryAfter);
        retryAfter = 0;
        await this.wait(Math.min(nextDelay, deadline - this.now()), settings.signal);
        assertImageActive(settings);
        if (this.now() >= deadline) {
          break;
        }
        let result;
        failureContext.attempt += 1;
        failureContext.http_status = 0;
        try {
          for (;;) {
            const pollUrl = pollUrls[activePollIdx];
            failureContext.url = pollUrl;
            result = await this.request(pollUrl, { method: "GET", headers: { Authorization: headers.Authorization } }, settings, deadline - this.now());
            const errObj = result.payload && result.payload.error;
            const errCode = String(errObj && errObj.code || result.payload && result.payload.code || "");
            const errMsg = String(errObj && errObj.message || result.payload && result.payload.message || "");
            const isRoute404 = !result.ok && result.status === 404 && !/task_not_found/i.test(errCode) && (!errCode || /invalid url|not found/i.test(errMsg));
            if (isRoute404 && !pollLocked && activePollIdx + 1 < pollUrls.length && this.now() < deadline) {
              activePollIdx += 1;
              continue;
            }
            break;
          }
        } catch (error) {
          if (error.code !== "PROVIDER_NETWORK_ERROR") {
            throw error;
          }
          reportImageFailure(failureOptions, error, failureContext);
          unknownCount = 0;
          backoff = nextDelay * 2;
          continue;
        }
        if (this.now() >= deadline) {
          break;
        }
        failureContext.http_status = result.status;
        if (!result.ok) {
          unknownCount = 0;
          if (result.status !== 404) {
            pollLocked = true;
          }
          if (result.status === 429 || result.status >= 500 || (result.status === 404 && this.now() - submittedAt < 30000)) {
            retryAfter = Number(result.retryAfterMs) || 0;
            backoff = nextDelay * 2;
            reportImageFailure(failureOptions, this.responseError(result, "生图查询暂时失败，将继续查询。"), failureContext);
            continue;
          }
          throw this.responseError(result, "生图服务查询失败。");
        }
        pollLocked = true;
        const current = taskPayload(result.payload);
        backoff = 0;
        const currentId = String(current.task_id || current.id || current.request_id || "").trim();
        if (currentId && currentId !== id) {
          throw imageError("生图查询返回了不匹配的任务 ID。", "PROVIDER_TASK_ID_CONFLICT");
        }
        const status = String(current.status || current.state || result.payload && result.payload.status || "").trim().toLowerCase();
        if (FAILED_STATUSES.has(status)) {
          const message = sanitizeProviderMessage(current.error && current.error.message || current.message, "图片生成失败。");
          failureContext.stage = "provider_generation";
          throw Object.assign(imageError(message, "PROVIDER_FAILED"), {
            provider_code: current.error && current.error.code || current.code || "",
            http_status: result.status
          });
        }
        const polledImage = COMPLETED_STATUSES.has(status) || !status ? this.tryReadImageResult(current, result.payload, settings.deferImageValidation) : "";
        if (COMPLETED_STATUSES.has(status) || (!status && polledImage)) {
          failureContext.stage = "result_validation";
          state.provider_image_url = this.readImageUrl(current, result.payload, settings.deferImageValidation);
          state.provider_status = "completed";
          const polledUsage = extractProviderUsage(current, result.payload);
          if (polledUsage) state.provider_usage = polledUsage;
          failureContext.stage = "state_persistence";
          await this.publish(settings, state);
          assertImageActive(settings);
          return state.provider_image_url;
        }
        if (!PENDING_STATUSES.has(status)) {
          unknownCount += 1;
          if (unknownCount >= 3) {
            throw imageError("生图服务连续三次返回未知任务状态。", "PROVIDER_UNKNOWN_STATUS");
          }
          reportImageFailure(failureOptions, imageError("生图服务返回未知任务状态：" + (status || "empty"), "PROVIDER_UNKNOWN_STATUS"), Object.assign({}, failureContext, { http_status: result.status }));
          continue;
        }
        unknownCount = 0;
        const normalizedState = ["queued", "pending", "submitted"].includes(status) ? "queued" : "running";
        if (state.provider_status !== normalizedState) {
          state.provider_status = normalizedState;
          await this.publish(settings, state);
        }
      }
      failureContext.http_status = 0;
      throw imageError("生图任务等待超过 600 秒，已停止查询；请核查任务记录后再试。", "PROVIDER_TIMEOUT", 504);
    } catch (error) {
      if (error.code !== "IMAGE_TASK_CANCELLED") { reportImageFailure(failureOptions, error, failureContext); }
      error.provider_task_id = String(state.provider_task_id || "");
      error.provider_status = error.submissionNotSent ? "failed" : String(state.provider_status || "");
      state.provider_status = error.code === "IMAGE_TASK_CANCELLED" ? "cancelled"
        : error.code === "PROVIDER_SUBMISSION_UNKNOWN" ? "submission_unknown" : "failed";
      state.provider_error_code = String(error.code || "PROVIDER_ERROR");
      // Cancellation callbacks must not recreate a deleted local task.
      if (error.code !== "IMAGE_TASK_CANCELLED") {
        await this.publish(settings, state);
      } else if (settings.writeLog) {
        settings.writeLog("UPSTREAM", "Async image task abandoned; upstream may still bill", state, settings.requestId);
      }
      throw error;
    }
  }

  /** Preserve real HTTP status and bounded provider error fields without retaining the response body. */
  responseError(response, fallback) {
    const payload = taskPayload(response.payload);
    const detail = payload && payload.error;
    const rawMessage = detail && typeof detail === "object" ? detail.message : typeof detail === "string" ? detail : payload.message;
    const message = sanitizeProviderMessage(rawMessage, fallback);
    return Object.assign(imageError(message, "PROVIDER_HTTP_" + response.status, response.status), {
      http_status: response.status,
      provider_code: detail && typeof detail === "object" ? detail.code || "" : payload.code || ""
    });
  }
}

module.exports = { TubaAsyncImageService, PROVIDER_TIMEOUT_MS, assertImageActive, waitForImageTick, imageError };
