const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ShopBrowserRouter } = require("./ali1688-cdp-router");
const { NativeShopClient } = require("./ali1688-native.client");

function resolveDefaultMcpBinary() {
  if (process.env.ALI1688_MCP_BIN && fs.existsSync(process.env.ALI1688_MCP_BIN)) {
    return process.env.ALI1688_MCP_BIN;
  }
  const exeName = process.platform === "win32" ? "1688-mcp.exe" : "1688-mcp";
  const candidate = path.resolve(__dirname, "..", "..", "..", "tools", "1688-mcp", "bin", exeName);
  const routed = path.join(path.dirname(candidate), "1688-mcp-router.exe");
  if (process.platform === "win32" && fs.existsSync(routed)) return routed;
  return fs.existsSync(candidate) ? candidate : "";
}

/** Bound shops use native CDP. Only legacy unbound shops may start a sidecar. */
class Ali1688ProcessManager {
  constructor(options = {}) {
    this.binaryPath = options.binaryPath !== undefined ? options.binaryPath : resolveDefaultMcpBinary();
    this.runtimeDirectory = options.runtimeDirectory || path.resolve(__dirname, "..", "..", "..", "data", "runtime");
    this.mcpClient = options.mcpClient;
    this.children = new Map();
    this.router = new ShopBrowserRouter(this.runtimeDirectory);
    this.nativeClient = new NativeShopClient(this.router);
    this.starting = new Map();
  }

  hasActiveWork() {
    return this.starting.size > 0 || this.router.pending.size > 0 || this.nativeClient.active > 0;
  }

  _shopKey(shop) {
    return `${shop.tenant_id}:${shop.shop_key || shop.id}`;
  }

  _buildEnv(shop) {
    const profileBase = shop.user_data_dir || path.join(
      this.runtimeDirectory,
      "ali1688",
      `tenant_${shop.tenant_id}`,
      String(shop.shop_key || `shop_${shop.id}`)
    );
    const profileDir = this.router.profile(shop);
    const cookiesPath = path.join(profileBase, "cookies_1688.json");
    fs.mkdirSync(profileDir, { recursive: true });
    return {
      ...process.env,
      ALI1688_USER_DATA_DIR: profileDir,
      STARSPACE_CDP_ID: "",
      ALI1688_COOKIES_PATH: cookiesPath,
      COOKIES_PATH: cookiesPath,
      ALI1688_PROXY: shop.proxy_url || "",
      ALI1688_FP_SEED: shop.fp_seed ? String(shop.fp_seed) : "",
      AUTH_TOKEN: shop.auth_token || ""
    };
  }

  async ensureStarted(shop) {
    if (!shop) return false;
    if (shop.cdp) {
      await this.router.connect(shop);
      return true;
    }
    if (!shop.mcp_url) return false;
    const matches = data => !data?.cdp_id;
    try {
      return matches(await this.mcpClient.health(shop));
    } catch (_) {
      // Not listening yet; try spawning local binary when loopback + binary present.
    }

    let parsed;
    try {
      parsed = new URL(shop.mcp_url);
    } catch (_) {
      return false;
    }
    if (!["127.0.0.1", "localhost"].includes(parsed.hostname.toLowerCase())) {
      return false;
    }
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      return false;
    }

    const key = this._shopKey(shop);
    if (this.starting.has(key)) {
      return this.starting.get(key);
    }

    const bootPromise = (async () => {
      const existing = this.children.get(key);
      if (!existing || existing.exitCode !== null || existing.killed) {
        const portNum = Number(parsed.port || shop.port || 18071);
        // Background jobs never start visible Chrome. Interactive login owns the CDP window.
        const args = [
          `-port=127.0.0.1:${portNum}`,
          "-headless=true"
        ];
        const child = spawn(this.binaryPath, args, {
          env: this._buildEnv(shop),
          cwd: path.dirname(this.binaryPath),
          stdio: "ignore",
          windowsHide: true
        });
        const forgetChild = () => {
          if (this.children.get(key) === child) this.children.delete(key);
        };
        child.once("exit", forgetChild);
        child.once("error", forgetChild);
        this.children.set(key, child);
      }

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          return matches(await this.mcpClient.health(shop));
        } catch (_) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      return false;
    })().finally(() => {
      this.starting.delete(key);
    });

    this.starting.set(key, bootPromise);
    return bootPromise;
  }

  async stopShop(tenantId, shopKey) {
    const key = `${tenantId}:${shopKey}`;
    for (const id of [key,key+":cdp"]) {
      const child = this.children.get(id);
      if (child && child.exitCode === null && !child.killed) {
        try { child.kill("SIGTERM"); } catch (_) {}
        this.children.delete(id);
      }
    }
  }

  async closeAll() {
    this.router.close();
    for (const child of this.children.values()) {
      if (child && child.exitCode === null && !child.killed) {
        try { child.kill("SIGTERM"); } catch (_) {}
      }
    }
    this.children.clear();
  }
}

module.exports = { Ali1688ProcessManager, resolveDefaultMcpBinary };
