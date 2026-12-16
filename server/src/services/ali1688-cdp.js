const fs = require("node:fs");
const path = require("node:path");

function resolveShopProfileDir(shop, runtimeDirectory) {
  if (shop?.cdp) return path.join(runtimeDirectory, "ali1688", "tenant_" + shop.tenant_id, "cdp", String(shop.id), "profile");
  if (shop && shop.user_data_dir) {
    return path.join(String(shop.user_data_dir), "profile");
  }
  const baseDir = runtimeDirectory || path.resolve(__dirname, "..", "..", "..", "data", "runtime");
  return path.join(
    baseDir,
    "ali1688",
    `tenant_${shop.tenant_id}`,
    String(shop.shop_key || `shop_${shop.id}`),
    "profile"
  );
}

async function readActiveCdpUrl(profileDir) {
  const portFile = path.join(profileDir, "DevToolsActivePort");
  try {
    const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port < 1024 || port>65535) return "";
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { redirect:"error", signal: AbortSignal.timeout(2500) });
    if (!res.ok) return "";
    const json = await res.json();
    const ws = new URL(json.webSocketDebuggerUrl);
    if (ws.protocol !== "ws:" || ws.hostname !== "127.0.0.1" || Number(ws.port) !== port ||
        !lines[1] || ws.pathname !== lines[1] || !/^\/devtools\/browser\/[\w-]+$/.test(ws.pathname)) return "";
    return ws.href;
  } catch (_) {
    return "";
  }
}

class SimpleCdpClient {
  constructor(ws) {
    this.ws = ws;
    this.subscribers = new Set();
    ws.addEventListener("close", () => this.close(), { once: true });
    this.seq = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch (_) {
        return;
      }
      if (msg.method) for (const client of this.subscribers) client.onEvent?.(msg);
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 20000) {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP 连接已关闭"));
    const id = this.seq++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 请求超时: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  // Each job owns a listener, never the shop's shared browser or another job's callbacks.
  lease() {
    const client = {
      onEvent: null,
      send: (...args) => this.send(...args),
      close: () => this.subscribers.delete(client)
    };
    this.subscribers.add(client);
    return client;
  }

  close() {
    this.subscribers.clear();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP 连接已关闭"));
    }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function openTransport(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      reject(new Error("连接 1688 浏览器调试端口超时"));
    }, 6000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(new SimpleCdpClient(ws));
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("无法连接 1688 常驻浏览器调试端口"));
    }, { once: true });
  });
}

async function connectCdp(wsUrl) {
  const transport = await openTransport(wsUrl);
  const client = transport.lease();
  client.close = () => transport.close();
  return client;
}

module.exports = { resolveShopProfileDir, readActiveCdpUrl, connectCdp, openTransport };
