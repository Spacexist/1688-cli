const { auditRequestContext, getCurrentRequestContext } = require("../context/request-context");
const { extractClientIp } = require("../services/security-guard.service");
const { createSafeDiagnosticsValue } = require("../services/diagnostics.service");

/** Mask sensitive token/secret query parameter values while preserving the request URL structure. */
function maskSensitiveUrl(rawUrl) {
  return String(rawUrl || "").replace(/([?&](?:token|access_token|refresh_token|secret|password|apikey|api_key|sig)=)[^&]+/gi, "$1***");
}

/** Build a compact, redacted subset of HTTP headers useful for audit & diagnostics inspection. */
function buildSafeHeaders(headers) {
  const src = headers && typeof headers === "object" ? headers : {};
  const out = {};
  const keepKeys = [
    "host",
    "origin",
    "referer",
    "content-type",
    "content-length",
    "accept",
    "user-agent",
    "x-device-fingerprint",
    "x-client-type",
    "x-forwarded-for",
    "x-real-ip"
  ];
  for (const k of Object.keys(src)) {
    const lower = String(k).toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "set-cookie" || lower === "x-api-key") {
      out[lower] = "[REDACTED]";
    } else if (keepKeys.indexOf(lower) >= 0) {
      out[lower] = String(src[k] || "").slice(0, 500);
    }
  }
  return out;
}

/** Build a sanitized JSON snapshot of the incoming HTTP request for audit & live logs. */
function isShopOperation(request) {
  return /^\/api\/v1\/1688\/operations\//i.test(request.originalUrl || request.url || "") ||
    /^ali1688[._]ops_/.test(String(request.body?.params?.name || ""));
}

function buildSafeRequestSnapshot(request) {
  const rawUrl = String(request && (request.originalUrl || request.url) || "/");
  const pathname = rawUrl.split("?")[0] || "/";
  return createSafeDiagnosticsValue({
    method: String(request && request.method || "GET").toUpperCase(),
    url: maskSensitiveUrl(rawUrl),
    path: pathname,
    params: request && request.params && Object.keys(request.params).length ? request.params : undefined,
    query: request && request.query && Object.keys(request.query).length ? request.query : {},
    headers: buildSafeHeaders(request && request.headers),
    body: isShopOperation(request) ? "[operations]" : request && request.body !== undefined ? request.body : null
  }, "");
}

/** Attach a request identifier, enforce IP blocklist, and write one grouped request lifecycle to server logs. */
function attachRequestContext(request, response, next) {
  const rawUrl = String(request.originalUrl || request.url || "");
  const pathname = rawUrl.split("?")[0];
  const method = String(request.method || "GET").toUpperCase();
  const requestId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  request.requestId = requestId;
  const securityGuard = request.app && request.app.locals ? request.app.locals.securityGuard : null;
  const trafficLogs = request.app && request.app.locals ? request.app.locals.trafficLogs : null;
  request.clientIp = securityGuard && typeof securityGuard.resolveRequestIp === "function"
    ? securityGuard.resolveRequestIp(request)
    : extractClientIp(request);
  response.setHeader("X-Request-Id", requestId);

  if (securityGuard && typeof securityGuard.getBlockedEntry === "function") {
    const blocked = securityGuard.getBlockedEntry(request.clientIp);
    if (blocked) {
      response.status(403).json({
        ok: false,
        data: null,
        error: {
          code: "IP_BLOCKED",
          message: "访问已被拒绝（IP 处于封禁名单）：" + (blocked.reason || "异常请求"),
          details: { ip: blocked.ip, mode: blocked.mode, expires_at: blocked.expires_at }
        },
        meta: { request_id: requestId }
      });
      if (trafficLogs && typeof trafficLogs.record === "function") {
        request.responsePayload = { error: { code: "IP_BLOCKED", message: blocked.reason } };
        trafficLogs.record(request, response, 0);
      }
      return;
    }
  }

  const reqStore = {
    method: method,
    url: maskSensitiveUrl(rawUrl),
    path: pathname,
    ip: request.clientIp,
    requestId: requestId,
    getRequestSnapshot: function getReqSnapshot() {
      return buildSafeRequestSnapshot(request);
    },
    onResponseComplete: []
  };

  if (pathname === "/api/v1/logs"
    || pathname === "/api/v1/logs/events"
    || pathname === "/api/v1/queue"
    || pathname === "/api/v1/image-tasks"
    || pathname === "/api/v1/image-failures"
    || pathname.startsWith("/api/v1/image-failures/")
    || pathname === "/api/v1/queue/events") {
    auditRequestContext.run(reqStore, next);
    return;
  }
  const longLivedEventPaths = ["/api/v1/events", "/api/v1/spacexist/models/events", "/api/v1/spacexist/logs/events", "/api/v1/spacexist/queue/events"];
  if (longLivedEventPaths.indexOf(pathname) >= 0) {
    auditRequestContext.run(reqStore, next);
    return;
  }
  if ((method === "GET" || method === "HEAD") && pathname.indexOf("/api/v1/cache/image/") === 0) {
    auditRequestContext.run(reqStore, next);
    return;
  }
  const diagnostics = request.app && request.app.locals ? request.app.locals.diagnostics : null;
  const startedAt = Date.now();
  const originalJson = response.json.bind(response);
  const originalSend = response.send.bind(response);
  let auditResponsesFlushed = false;

  /** Deliver the final HTTP response snapshot to any audit log rows written during this request. */
  function flushAuditResponses(bodyValue) {
    if (auditResponsesFlushed || !reqStore.onResponseComplete.length) {
      return;
    }
    auditResponsesFlushed = true;
    const respSnapshot = createSafeDiagnosticsValue({
      status: Number(response.statusCode || 0),
      duration_ms: Math.max(0, Date.now() - startedAt),
      body: bodyValue === undefined ? null : bodyValue
    }, "");
    for (let i = 0; i < reqStore.onResponseComplete.length; i += 1) {
      try {
        reqStore.onResponseComplete[i](respSnapshot);
      } catch (_) {}
    }
  }

  /** Capture one response body while summarizing the large workbench snapshot. */
  response.json = function sendCapturedJson(payload) {
    request.responsePayload = isShopOperation(request) ? {ok:payload?.ok,error:payload?.error?.code} : createResponseDiagnosticsPayload(request, payload);
    flushAuditResponses(request.responsePayload);
    return originalJson(payload);
  };

  /** Capture non-JSON string/buffer responses (e.g. CSV/JSON exports) for audit inspection. */
  response.send = function sendCapturedBody(body) {
    if (Buffer.isBuffer(body)) request._responseBytes = body.length;
    else if (typeof body === "string") request._responseBytes = Buffer.byteLength(body, "utf8");
    if (request.responsePayload === undefined) {
      const contentType = String(response.getHeader && response.getHeader("content-type") || "");
      if (Buffer.isBuffer(body)) {
        request._responseBytes = body.length;
        request.responsePayload = { content_type: contentType || "application/octet-stream", bytes: body.length };
      } else if (typeof body === "string") {
        request._responseBytes = Buffer.byteLength(body, "utf8");
        request.responsePayload = {
          content_type: contentType || "text/plain",
          bytes: request._responseBytes,
          preview: body.slice(0, 1200)
        };
      }
    }
    flushAuditResponses(request.responsePayload);
    return originalSend(body);
  };

  if (diagnostics && typeof diagnostics.write === "function") {
    diagnostics.write("RECEIVE", request.method + " " + maskSensitiveUrl(rawUrl), {
      source: getRequestSource(request),
      ip: request.clientIp,
      target: "Local API " + request.method + " " + maskSensitiveUrl(rawUrl),
      upload: createRequestUploadSummary(request),
      headers: buildSafeHeaders(request.headers),
      query: request.query,
      body: request.body || null
    }, requestId);
  }
  /** Write the response completion into the same request block. */
  function logCompletedResponse() {
    flushAuditResponses(request.responsePayload);
    const elapsedMs = Date.now() - startedAt;
    const reqSnapshot = buildSafeRequestSnapshot(request);
    const respPayload = createSafeDiagnosticsValue(request.responsePayload ?? null, "");
    const respSnapshot = {
      status: response.statusCode,
      duration_ms: elapsedMs,
      body: respPayload
    };
    let loggedEntry = null;
    if (trafficLogs && typeof trafficLogs.record === "function") {
      loggedEntry = trafficLogs.record(request, response, elapsedMs, {
        req: reqSnapshot,
        resp: respSnapshot
      });
    }
    if (loggedEntry && securityGuard && typeof securityGuard.observeTrafficEvent === "function") {
      securityGuard.observeTrafficEvent(loggedEntry);
    }
    if (!diagnostics || typeof diagnostics.write !== "function") {
      return;
    }
    const auth = request.auth || null;
    diagnostics.write("SEND", request.method + " " + maskSensitiveUrl(rawUrl) + " -> " + response.statusCode, {
      source: "Local API " + request.method + " " + maskSensitiveUrl(rawUrl),
      target: getRequestSource(request),
      ip: request.clientIp,
      actor: auth ? {
        username: auth.username || null,
        user_id: auth.userId || null,
        tenant_id: auth.tenantId || null,
        role: auth.role || null,
        client_type: auth.clientType || null
      } : null,
      status: response.statusCode,
      duration_ms: elapsedMs,
      req: reqSnapshot,
      resp: respSnapshot,
      body: respPayload
    }, requestId);
  }
  response.on("finish", logCompletedResponse);
  auditRequestContext.run(reqStore, next);
}

/** Return the browser, extension, or client origin visible to the local API. */
function getRequestSource(request) {
  const headers = request && request.headers ? request.headers : {};
  const origin = headers.origin || headers.referer || headers.referrer || "";
  const address = request && (request.ip || request.socket && request.socket.remoteAddress) || "";
  return String(origin || address || "local client");
}

/** Summarize one incoming upload without retaining bulky request details. */
function createRequestUploadSummary(request) {
  const headers = request && request.headers ? request.headers : {};
  const body = request && request.body;
  const summary = {
    content_type: String(headers["content-type"] || ""),
    content_length: String(headers["content-length"] || ""),
    has_body: body !== undefined && body !== null
  };
  if (Array.isArray(body)) {
    summary.body_type = "array";
    summary.item_count = body.length;
  } else if (body && typeof body === "object") {
    summary.body_type = "object";
    summary.fields = Object.keys(body).slice(0, 30);
    summary.field_count = Object.keys(body).length;
  } else {
    summary.body_type = typeof body;
  }
  return summary;
}

/** Replace one oversized workbench response with the fields useful for diagnostics. */
function createResponseDiagnosticsPayload(request, payload) {
  const pathname = String(request && request.originalUrl || request && request.url || "").split("?")[0];
  if (pathname === "/api/v1/spacexist/logs" && payload && typeof payload === "object") {
    const data = payload.data && typeof payload.data === "object" ? payload.data : {};
    return {
      ok: payload.ok,
      data: {
        log_count: Array.isArray(data.logs) ? data.logs.length : 0
      },
      error: payload.error,
      meta: payload.meta
    };
  }
  if (pathname !== "/api/v1/workbench" || !payload || typeof payload !== "object") {
    return payload;
  }
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  return {
    ok: payload.ok,
    data: {
      version: data.version,
      updated_at: data.updated_at,
      record_count: Array.isArray(data.records) ? data.records.length : 0,
      mapping_count: Array.isArray(data.mappings) ? data.mappings.length : 0,
      has_update_instruction: Boolean(data.update_instruction)
    },
    error: payload.error,
    meta: payload.meta
  };
}

/** Summarize a parsed request body without retaining any field values. */
function createRequestBodySummary(body) {
  if (Array.isArray(body)) {
    return { type: "array", item_count: body.length };
  }
  if (body && typeof body === "object") {
    return {
      type: "object",
      field_count: Object.keys(body).length,
      fields: Object.keys(body).slice(0, 50)
    };
  }
  return { type: typeof body, present: body !== undefined && body !== null };
}

/** Log parsed request-body metadata after Express completes JSON parsing. */
function logParsedRequestBody(request, response, next) {
  const method = String(request.method || "GET").toUpperCase();
  const bodyMethods = ["POST", "PUT", "PATCH", "DELETE"];
  const diagnostics = request.app && request.app.locals ? request.app.locals.diagnostics : null;
  if (diagnostics && typeof diagnostics.write === "function"
    && request.requestId && bodyMethods.indexOf(method) >= 0 && request.body !== undefined) {
    const summary = createRequestBodySummary(request.body);
    summary.req = buildSafeRequestSnapshot(request);
    diagnostics.write(
      "RECEIVE BODY",
      method + " " + maskSensitiveUrl(request.originalUrl || request.url || ""),
      summary,
      request.requestId
    );
  }
  next();
}

module.exports = {
  attachRequestContext: attachRequestContext,
  logParsedRequestBody: logParsedRequestBody,
  getCurrentRequestContext: getCurrentRequestContext
};
