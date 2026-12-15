/** Environment-neutral HTTP, authentication replay and ticketed SSE primitives. */
(function installHttpClient(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FashionClipHttp = api;
})(globalThis, function httpClient() {
  "use strict";

  function retryAfterMs(response, payload, now = Date.now()) {
    const header = response?.headers?.get("retry-after");
    const seconds = Number(header);
    const fromHeader = header ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now) : 0;
    const fromBody = Number(payload?.error?.details?.retry_after_seconds || payload?.details?.retry_after_seconds || 0) * 1000;
    return Math.max(0, Number.isFinite(fromHeader) ? fromHeader : 0, Number.isFinite(fromBody) ? fromBody : 0);
  }

  function apiError(response, payload, fallback) {
    const detail = payload && payload.error;
    const message = (detail && typeof detail === "object" ? detail.message : detail)
      || payload?.detail || payload?.message || fallback || "请求失败 HTTP " + response.status;
    const error = new Error(typeof message === "string" ? message : JSON.stringify(message));
    error.status = error.statusCode = response.status;
    error.code = detail?.code || payload?.code || "HTTP_ERROR";
    error.details = detail?.details;
    error.retryAfterMs = retryAfterMs(response, payload);
    error.requestId = payload?.meta?.request_id || response.headers?.get("x-request-id") || "";
    return error;
  }

  async function readJsonResponse(response, options = {}) {
    const payload = await response.json().catch(() => null);
    if (!response.ok || (options.envelope !== false && (!payload || payload.ok !== true))) {
      throw apiError(response, payload, options.fallback);
    }
    return options.envelope === false ? payload : payload.data;
  }

  /** Decode JWT user/tenant claims strictly for client-side session mismatch guards (not security authority). */
  function readJwtSubject(token) {
    const parts = String(token || "").trim().split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    try {
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64 + (b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4)));
      let jsonText = "";
      if (typeof atob === "function") {
        const bin = atob(padded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        jsonText = typeof TextDecoder !== "undefined" ? new TextDecoder().decode(bytes) : bin;
      } else if (typeof Buffer !== "undefined") {
        jsonText = Buffer.from(padded, "base64").toString("utf8");
      }
      if (!jsonText) return null;
      const claims = JSON.parse(jsonText);
      if (claims && (claims.sub !== undefined || claims.tid !== undefined)) {
        return String(claims.tid ?? "") + ":" + String(claims.sub ?? "");
      }
    } catch (_) {}
    return null;
  }

  function extractSessionDescriptor(state, options, accessTokenFn) {
    if (!state || typeof state !== "object") return { origin: "", userKey: "", generation: "" };
    const token = String(accessTokenFn(state) || "").trim();
    const origin = String(
      (typeof options.getOrigin === "function" ? options.getOrigin(state) : "")
      || state.serverOrigin || state.server_origin || state.origin || ""
    ).trim();
    const generation = state.sessionGeneration !== undefined && state.sessionGeneration !== null
      ? String(state.sessionGeneration)
      : (state.session_generation !== undefined && state.session_generation !== null ? String(state.session_generation) : "");
    let userKey = typeof options.sessionIdentity === "function" ? String(options.sessionIdentity(state) || "") : "";
    if (!userKey) {
      const profileUser = state.profile && state.profile.user;
      if (profileUser && (profileUser.id !== undefined || profileUser.tenant_id !== undefined)) {
        userKey = String(profileUser.tenant_id ?? "") + ":" + String(profileUser.id ?? profileUser.username ?? "");
      }
    }
    if (!userKey) {
      userKey = readJwtSubject(token) || "";
    }
    return { origin, userKey, generation };
  }

  function isSameAuthenticatedSession(started, current) {
    if (started.origin || current.origin) {
      if (started.origin !== current.origin) return false;
    }
    if (started.generation || current.generation) {
      if (started.generation !== current.generation) return false;
    }
    if (started.userKey || current.userKey) {
      if (started.userKey !== current.userKey) return false;
    }
    return true;
  }

  /** One refresh per session identity; late 401 never replays or mutates across switched accounts. */
  function createAuthenticatedFetch(options) {
    const nativeFetch = options.fetch || globalThis.fetch.bind(globalThis);
    const accessToken = options.accessToken || (session => session?.access_token || "");
    const refreshToken = options.refreshToken || (session => session?.refresh_token || "");
    let refreshing = null;
    let refreshingMeta = null;
    let lastCompletedRefresh = null;

    async function refreshForSession(startedDesc, firstToken, firstRefresh) {
      if (!refreshing) {
        refreshingMeta = { desc: startedDesc, firstToken, firstRefresh };
        refreshing = Promise.resolve()
          .then(() => options.refresh({
            expectedIdentity: startedDesc,
            expectedAccessToken: firstToken,
            expectedRefreshToken: firstRefresh
          }))
          .then(renewed => {
            lastCompletedRefresh = {
              desc: startedDesc,
              fromToken: firstToken,
              toToken: String(accessToken(renewed) || ""),
              session: renewed
            };
            return renewed;
          })
          .finally(() => { refreshing = null; refreshingMeta = null; });
      } else if (refreshingMeta && !isSameAuthenticatedSession(startedDesc, refreshingMeta.desc)) {
        const switchedErr = new Error("登录会话已切换，已取消旧账号请求重放。");
        switchedErr.status = switchedErr.statusCode = 409;
        switchedErr.code = "CLIENT_SESSION_CHANGED";
        throw switchedErr;
      }
      return refreshing;
    }

    return async function authenticatedFetch(input, init = {}) {
      if (options.isProtected && !options.isProtected(input)) return nativeFetch(input, init);
      const session = await options.getSession();
      const firstToken = String(accessToken(session) || "");
      const firstRefresh = String(refreshToken(session) || "");
      const startedDesc = extractSessionDescriptor(session, options, accessToken);
      const hasStructuredIdentity = Boolean(startedDesc.origin || startedDesc.userKey || startedDesc.generation);
      const replay = typeof Request !== "undefined" && input instanceof Request ? input.clone() : input;
      async function send(target, state, replaceToken) {
        const headers = new Headers(init.headers || (typeof input !== "string" && input?.headers) || {});
        const extra = options.headers ? await options.headers(state) : {};
        new Headers(extra).forEach((value, key) => headers.set(key, value));
        const token = accessToken(state);
        if (token && (replaceToken || !headers.has("Authorization"))) headers.set("Authorization", "Bearer " + token);
        return nativeFetch(target, Object.assign({}, init, { headers }));
      }
      let response = await send(input, session, false);
      if (response.status === 401 && firstRefresh) {
        const makeSessionChangedError = () => {
          const err = new Error("登录账号或服务器已切换，已取消旧请求自动重放。");
          err.status = err.statusCode = 409;
          err.code = "CLIENT_SESSION_CHANGED";
          return err;
        };
        try {
          const latest = await options.getSession();
          const latestToken = String(accessToken(latest) || "");
          const latestRefresh = String(refreshToken(latest) || "");
          const latestDesc = extractSessionDescriptor(latest, options, accessToken);
          if (!latest || !latestToken || !isSameAuthenticatedSession(startedDesc, latestDesc)) {
            throw makeSessionChangedError();
          }
          let renewed;
          if (latestToken !== firstToken) {
            const matchedPeerRefresh = Boolean(
              (lastCompletedRefresh && lastCompletedRefresh.toToken === latestToken
                && isSameAuthenticatedSession(startedDesc, lastCompletedRefresh.desc))
              || (hasStructuredIdentity && isSameAuthenticatedSession(startedDesc, latestDesc))
              || (!hasStructuredIdentity && latestRefresh && latestRefresh === firstRefresh)
            );
            if (!matchedPeerRefresh) {
              throw makeSessionChangedError();
            }
            renewed = latest;
          } else {
            renewed = await refreshForSession(startedDesc, firstToken, firstRefresh);
            const after = await options.getSession();
            const renewedDesc = extractSessionDescriptor(renewed, options, accessToken);
            const afterDesc = extractSessionDescriptor(after, options, accessToken);
            if (!after || !accessToken(after)
              || !isSameAuthenticatedSession(startedDesc, renewedDesc)
              || !isSameAuthenticatedSession(startedDesc, afterDesc)) {
              throw makeSessionChangedError();
            }
          }
          response = await send(replay, renewed, true);
        } catch (error) {
          if (error && error.code === "CLIENT_SESSION_CHANGED") {
            throw error;
          }
          if (!options.onRefreshError) throw error;
          const nowSession = await options.getSession().catch(() => null);
          const nowDesc = extractSessionDescriptor(nowSession, options, accessToken);
          if (nowSession && accessToken(nowSession) && isSameAuthenticatedSession(startedDesc, nowDesc)) {
            await options.onRefreshError(error, response);
          }
          return response;
        }
      }
      if (options.onResponse) await options.onResponse(response);
      return response;
    };
  }

  function createApiClient(options = {}) {
    const transport = options.fetch || globalThis.fetch.bind(globalThis);
    function url(pathname) {
      if (/^https?:\/\//i.test(String(pathname))) return pathname;
      const base = typeof options.baseUrl === "function" ? options.baseUrl() : options.baseUrl || "";
      return String(base).replace(/\/+$/, "") + "/" + String(pathname || "").replace(/^\/+/, "");
    }
    const raw = (pathname, init) => transport(url(pathname), init);
    const json = async (pathname, init, parseOptions) => readJsonResponse(await raw(pathname, init), Object.assign({ envelope: options.envelope !== false }, parseOptions));
    const write = (method, pathname, body, init = {}) => {
      const headers = new Headers(init.headers || {});
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      return json(pathname, Object.assign({}, init, { method, headers, body: JSON.stringify(body) }));
    };
    return Object.freeze({
      raw, json,
      get: (pathname, init) => json(pathname, init),
      post: (pathname, body, init) => write("POST", pathname, body, init),
      put: (pathname, body, init) => write("PUT", pathname, body, init),
      patch: (pathname, body, init) => write("PATCH", pathname, body, init),
      delete: (pathname, init = {}) => json(pathname, Object.assign({}, init, { method: "DELETE" }))
    });
  }

  function createTicketSse(options) {
    const EventSourceType = options.EventSource || globalThis.EventSource;
    const schedule = options.setTimeout || globalThis.setTimeout;
    const unschedule = options.clearTimeout || globalThis.clearTimeout;
    let source = null, timer = null, stopped = false;
    function retry(delay) {
      if (stopped) return;
      if (timer !== null) unschedule(timer);
      timer = schedule(connect, delay);
    }
    async function connect() {
      if (stopped) return;
      try {
        const ticket = await options.requestTicket();
        if (stopped) return;
        source = new EventSourceType(options.url(ticket));
        source.onopen = event => options.onopen?.(event);
        source.onmessage = event => options.onmessage?.(event);
        source.onerror = error => {
          options.onerror?.(error);
          source?.close(); source = null;
          retry(options.retryMs || 4000);
        };
        options.onconnect?.(source);
      } catch (error) {
        options.onerror?.(error);
        retry(options.failureRetryMs || 5000);
      }
    }
    connect();
    return {
      close() { stopped = true; if (timer !== null) unschedule(timer); source?.close(); source = null; },
      get readyState() { return stopped ? 2 : source?.readyState ?? 0; },
      set onopen(listener) { options.onopen = listener; },
      get onopen() { return options.onopen; },
      set onmessage(listener) { options.onmessage = listener; },
      get onmessage() { return options.onmessage; },
      set onerror(listener) { options.onerror = listener; },
      get onerror() { return options.onerror; }
    };
  }

  return Object.freeze({ apiError, retryAfterMs, readJsonResponse, createAuthenticatedFetch, createApiClient, createTicketSse });
});
