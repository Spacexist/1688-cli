/** Shared authenticated HTTP API client wrapper with session-switch guards. */

export function apiBase() {
  return String(window.APP_CONFIG?.apiBaseUrl || "/api/v1").replace(/\/$/, "");
}

export function createScopedApi(options = {}) {
  const getTenantId = typeof options.getTenantId === "function" ? options.getTenantId : () => "";
  const isDisposed = typeof options.isDisposed === "function" ? options.isDisposed : () => false;
  const beforeSend = typeof options.beforeSend === "function" ? options.beforeSend : (v) => v;
  const afterReceive = typeof options.afterReceive === "function" ? options.afterReceive : async (v) => v;
  const sessionChangedMsg = String(options.sessionChangedMessage || "账号已切换，请刷新页面。");

  let client = null;
  function getClient() {
    if (!client) {
      client = window.FashionClipHttp.createApiClient({
        baseUrl: apiBase(),
        fetch: (...args) => window.FashionClipAuth.fetch(...args)
      });
    }
    return client;
  }

  async function request(method, path, body, init) {
    const tid = String(getTenantId() || "");
    const payload = body !== undefined ? beforeSend(body) : undefined;
    const res = (method === "get" || method === "delete")
      ? await getClient()[method](path, init)
      : await getClient()[method](path, payload, init);
    if (isDisposed() || String(getTenantId() || "") !== tid) {
      throw Object.assign(new Error(sessionChangedMsg), { status: 409, code: "CLIENT_SESSION_CHANGED" });
    }
    if (init?.skipHydrate) return res;
    return afterReceive(res);
  }

  return {
    get: (path, init) => request("get", path, undefined, init),
    post: (path, body, init) => request("post", path, body, init),
    put: (path, body, init) => request("put", path, body, init),
    patch: (path, body, init) => request("patch", path, body, init),
    delete: (path, init) => request("delete", path, undefined, init)
  };
}

export async function downloadWithAuth(path, body, filename) {
  const init = body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" };
  const resp = await window.FashionClipAuth.fetch(apiBase() + path, init);
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    throw new Error(err?.error?.message || `下载失败 (${resp.status})`);
  }
  const blob = await resp.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
