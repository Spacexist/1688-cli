const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Ensure MCP sidecar endpoint stays restricted to loopback unless explicitly allowed by env. */
function assertSafeMcpBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch (_) {
    throw Object.assign(new Error("1688-mcp 服务地址格式无效。"), { statusCode: 400, code: "ALI1688_MCP_URL_INVALID" });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw Object.assign(new Error("1688-mcp 仅支持 http/https 协议。"), { statusCode: 400, code: "ALI1688_MCP_URL_INVALID" });
  }
  const allowRemote = process.env.ALI1688_ALLOW_REMOTE_MCP === "1";
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw Object.assign(new Error("安全限制：1688-mcp 仅允许连接本机回环地址。"), { statusCode: 400, code: "ALI1688_MCP_HOST_FORBIDDEN" });
  }
  return parsed.toString().replace(/\/+$/, "");
}

/** HTTP client communicating with per-shop 1688-mcp Go sidecar instances. */
class Ali1688McpClient {
  constructor(options = {}) {
    this.fetch = options.fetchImpl || globalThis.fetch;
  }

  async _request(shop, method, path, body, timeoutMs = 45000) {
    const baseUrl = assertSafeMcpBaseUrl(shop && shop.mcp_url);
    const headers = { Accept: "application/json" };
    if (shop && shop.auth_token) {
      headers.Authorization = `Bearer ${shop.auth_token}`;
    }
    const init = {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    };
    if (body instanceof FormData) {
      init.body = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetch(baseUrl + path, init);
    } catch (err) {
      const unreachable = new Error("无法连接本地 1688-mcp 浏览器服务，请确认进程已启动。");
      unreachable.statusCode = 503;
      unreachable.code = "ALI1688_MCP_UNREACHABLE";
      unreachable.cause = err;
      throw unreachable;
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch (_) {
      payload = null;
    }

    if (!response.ok) {
      const code = response.status === 404
        ? "ALI1688_MCP_NOT_IMPLEMENTED"
        : String((payload && payload.code) || "ALI1688_MCP_ERROR");
      const message = response.status === 404
        ? "当前 1688-mcp 进程版本尚未启用该动作接口。"
        : String((payload && payload.error) || `1688-mcp 请求失败 (HTTP ${response.status})`);
      const err = new Error(message);
      err.code = code;
      err.statusCode = response.status === 401 || response.status === 429 ? response.status : (response.status === 404 ? 501 : 502);
      err.uncertain = response.status >= 500 || response.status === 408;
      err.details = payload && payload.details ? payload.details : null;
      throw err;
    }

    return payload && payload.data !== undefined ? payload.data : payload;
  }

  health(shop) {
    return this._request(shop, "GET", "/health", undefined, 3000);
  }

  checkLoginStatus(shop) {
    return this._request(shop, "GET", "/api/v1/login/status", undefined, 45000);
  }

  getLoginQrcode(shop) {
    return this._request(shop, "GET", "/api/v1/login/qrcode", undefined, 45000);
  }

  deleteCookies(shop) {
    return this._request(shop, "DELETE", "/api/v1/login/cookies", undefined, 10000);
  }

  importCookies(shop, payload) {
    return this._request(shop, "POST", "/api/v1/login/cookies", payload, 50000);
  }

  scrapeCompany(shop, payload) {
    return this._request(shop, "POST", "/api/v1/company/scrape", payload, 180000);
  }

  checkDraft(shop, payload) {
    return this._request(shop, "POST", "/api/v1/offer/draft/check", payload, 90000);
  }

  publishOffer(shop, payload, assets) {
    let body = payload;
    if (assets?.size) {
      body = new FormData();
      body.append("payload", JSON.stringify(payload));
      for (const [sha, image] of assets) {
        body.append(sha, new Blob([image.buffer], { type: image.mimeType }), sha);
      }
    }
    return this._request(shop, "POST", "/api/v1/offer/publish", body, 180000);
  }

  fetchRecentTraffic(shop, payload) {
    return this._request(shop, "POST", "/api/v1/traffic/recent", payload, 60000);
  }

  shutdown(shop) {
    return this._request(shop, "POST", "/api/v1/admin/shutdown", {}, 3000);
  }
}

module.exports = { Ali1688McpClient, assertSafeMcpBaseUrl };
