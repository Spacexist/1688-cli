const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveShopProfileDir, readActiveCdpUrl, openTransport } = require("./ali1688-cdp");

function failure(code, message) {
  return Object.assign(new Error(message), { code, statusCode:409 });
}

function chromeBinary() {
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const linux = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium-browser", "/usr/bin/chromium"];
  const windows = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
    .filter(key => process.env[key])
    .map(key => path.join(process.env[key], "Google", "Chrome", "Application", "chrome.exe"));
  const exe = [process.env.STARSPACE_CHROME_BIN, mac, ...linux, ...windows].find(file => file && fs.existsSync(file));
  if (!exe) throw failure("CDP_CHROME_MISSING", "请安装 Chrome 或设置 STARSPACE_CHROME_BIN。");
  return exe;
}

function childAlive(child) {
  return Boolean(child && child.exitCode === null && !child.signalCode);
}

// Chrome writes SingletonLock as a symlink (or a short file) of "hostname-pid".
// A live pid means this profile already has a browser. Never start a second one.
function profileLockPid(dir) {
  const lock = path.join(dir, "SingletonLock");
  let target = "";
  try {
    target = fs.readlinkSync(lock);
  } catch (_) {
    try { target = fs.readFileSync(lock, "utf8"); } catch (_) { return 0; }
  }
  const pid = Number(String(target).trim().split("-").pop());
  if (!Number.isInteger(pid) || pid <= 0) return 0;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (_) {
    return 0;
  }
}

// Chrome owns its random, profile-specific debug port. Expose a stable local alias only
// while the DevToolsActivePort identity still belongs to this shop. Never accept remote destinations.
class ShopBrowserRouter {
  constructor(runtimeDirectory) {
    this.runtimeDirectory = runtimeDirectory;
    this.listeners = new Map();
    this.pending = new Map();
    this.owned = new Map();
    this.idleMs = Math.max(15000, Number(process.env.STARSPACE_HEADLESS_IDLE_MS) || 60000);
    this.attachAttempts = 40;
  }
  key(shop) { return shop.tenant_id + ":" + shop.id; }
  profile(shop) { return resolveShopProfileDir(shop, this.runtimeDirectory); }
  async endpoint(shop) {
    return shop.cdp ? readActiveCdpUrl(this.profile(shop)) : "";
  }
  launchChrome(args, headless) {
    return spawn(chromeBinary(), args, { stdio: "ignore", detached: !headless, windowsHide: Boolean(headless) });
  }
  _rebind(item, ws) {
    if (!item || item.ws === ws) return;
    item.ws = ws;
    item.transport?.close();
    item.transport = null;
  }
  async waitForEndpoint(shop, attempts) {
    let ws = "";
    for (let i = 0; i < attempts && !ws; i++) {
      if (i) await delay(125);
      ws = await this.endpoint(shop);
    }
    return ws;
  }
  // Chrome rewrites DevToolsActivePort and drops SingletonLock a moment after exit.
  // An empty address during that window is not a logout.
  async waitUntilUnlocked(dir, attempts) {
    for (let i = 0; i < attempts; i++) {
      if (!profileLockPid(dir)) return true;
      await delay(125);
    }
    return !profileLockPid(dir);
  }
  // Same profile, new debug URL: keep the shop online and let the next command attach.
  // An empty endpoint means this shop's browser is gone only when its process is gone too.
  async reconcile(shop) {
    const key = this.key(shop);
    const live = this.listeners.get(key);
    if (!live) return "gone";
    const current = await this.endpoint(shop).catch(() => "");
    if (current === live.ws) return "same";
    if (current) {
      this._rebind(live, current);
      return "rebound";
    }
    const ownedChild = this.owned.get(key)?.child;
    const chromeAlive = childAlive(live.headlessChild) || childAlive(ownedChild) || Boolean(profileLockPid(this.profile(shop)));
    if (chromeAlive) return "blip";
    this.release(shop);
    this.onDisconnect?.(shop);
    return "down";
  }
  release(shop) {
    const key = this.key(shop), item = this.listeners.get(key);
    if (!item) return;
    this.listeners.delete(key);
    item.transport?.close();
    clearInterval(item.timer);
    if (item.idleTimer) clearTimeout(item.idleTimer);
    item.server.close();
    for (const socket of item.sockets) socket.destroy();
    if (childAlive(item.headlessChild)) {
      try { item.headlessChild.kill(); } catch (_) {}
    }
  }
  _touchIdle(item) {
    if (!item?.headlessChild) return;
    if (item.idleTimer) clearTimeout(item.idleTimer);
    item.idleTimer = setTimeout(() => {
      if (this.listeners.get(this.key(item.shop)) === item && !item.activeLeases) {
        this.release(item.shop);
      }
    }, this.idleMs);
    item.idleTimer.unref();
  }
  close() {
    for (const item of this.listeners.values()) this.release(item.shop);
  }
  async lease(shop, expected) {
    const key = this.key(shop);
    const item = this.listeners.get(key);
    const current = await this.endpoint(shop);
    if (item && current && item.ws !== current && (!expected || expected === current)) this._rebind(item, current);
    if (!item || (expected && item.ws !== expected) || !current || item.ws !== current ||
        this.listeners.get(key) !== item) throw failure("CDP_NOT_READY", "店铺窗口已断开，请重新检查账号。");
    if (item.transport?.ws.readyState !== WebSocket.OPEN) {
      item.opening ??= openTransport(item.ws).then(transport => {
        if (this.listeners.get(key) !== item || item.ws !== current) {
          transport.close();
          throw failure("CDP_NOT_READY", "店铺连接已更换。");
        }
        item.transport = transport;
      }).finally(() => { item.opening = null; });
      await item.opening;
    }
    item.activeLeases = (item.activeLeases || 0) + 1;
    if (item.idleTimer) { clearTimeout(item.idleTimer); item.idleTimer = null; }
    const leased = item.transport.lease();
    const origClose = typeof leased?.close === "function" ? leased.close.bind(leased) : null;
    if (origClose) {
      let closed = false;
      leased.close = (...args) => {
        if (!closed) {
          closed = true;
          item.activeLeases = Math.max(0, (item.activeLeases || 1) - 1);
          if (!item.activeLeases) this._touchIdle(item);
        }
        return origClose(...args);
      };
    }
    return leased;
  }
  connect(shop, interactive = false) {
    const key = this.key(shop);
    const running = this.pending.get(key);
    if (running) {
      // A status probe can finish with LOGIN_REQUIRED as the operator requests login.
      // Only that explicit request may initiate another, interactive connection.
      if (interactive !== true) return running;
      return running.catch(error => {
        if (error.code !== "LOGIN_REQUIRED") throw error;
        return this.connect(shop, true);
      });
    }
    const work = this.open(shop, interactive).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }
  async open(shop, interactive) {
    const { ip, port, width, height, language } = shop.cdp;
    if (!net.isIPv4(ip) || !ip.startsWith("127.") || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw failure("CDP_ADDRESS_INVALID", "仅允许本机 CDP 地址。");
    }
    const key = this.key(shop);
    let ws = await this.endpoint(shop);
    const old = this.listeners.get(key);
    if (old && old.port === port && old.ip === ip && ws && !(interactive === true && old.headlessChild)) {
      this._rebind(old, ws);
      if (old.headlessChild) this._touchIdle(old);
      return { reused: true, headless: Boolean(old.headlessChild) };
    }
    const previousHeadless = old?.headlessChild;
    this.release(shop);
    const dir = this.profile(shop);
    if (previousHeadless) ws = "";
    const ours = new Set([previousHeadless?.pid, this.owned.get(key)?.child?.pid].filter(Boolean));
    let lockPid = profileLockPid(dir);
    const foreignLock = Boolean(lockPid && !ours.has(lockPid));
    if (!ws && !foreignLock && (lockPid || previousHeadless || childAlive(this.owned.get(key)?.child))) {
      await this.waitUntilUnlocked(dir, 80);
      ws = await this.endpoint(shop);
      lockPid = profileLockPid(dir);
    }
    const owned = this.owned.get(key);
    const ownedAlive = childAlive(owned?.child) && owned.child !== previousHeadless;
    const blocked = ownedAlive || Boolean(lockPid && lockPid !== owned?.child?.pid);
    if (!ws && blocked) ws = await this.waitForEndpoint(shop, this.attachAttempts);
    const onDemandHeadless = interactive !== true && process.env.STARSPACE_ON_DEMAND_HEADLESS !== "0"
      && fs.existsSync(dir);
    if (!ws && interactive !== true && !onDemandHeadless) {
      throw failure("LOGIN_REQUIRED", "该店铺尚未登录，请先点「浏览器登录」或「导入 Cookie」完成首次登录。");
    }
    if (!ws && blocked) {
      throw failure("CDP_NOT_READY", "该店浏览器已在运行，请稍后再检查账号。");
    }
    const reused = Boolean(ws);
    let headlessChild = null;
    const sockets = new Set();
    const server = net.createServer({ pauseOnConnect: true }, socket => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      const live = this.listeners.get(key);
      if (!live?.ws) return socket.destroy();
      this.endpoint(shop).then(current => {
        const now = this.listeners.get(key);
        if (!current || !now || current !== now.ws || socket.destroyed) return socket.destroy();
        const upstream = net.connect({ host: "127.0.0.1", port: Number(new URL(current).port) });
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
        socket.on("close", () => upstream.destroy());
        socket.pipe(upstream).pipe(socket);
      }).catch(() => socket.destroy());
    });
    server.maxConnections = 32;
    await new Promise((resolve, reject) => {
      server.once("error", () => reject(failure("CDP_PORT_BUSY", "该 CDP 地址不可用，请换一个本机端口。")));
      server.listen({ host: ip, port, exclusive: true }, resolve);
    });
    try {
      if (!ws) {
        fs.mkdirSync(dir, { recursive: true });
        const args = onDemandHeadless
          ? ["--headless=new", "--user-data-dir=" + dir, "--remote-debugging-port=0",
            "--no-first-run", "--no-default-browser-check", "--lang=" + language, "--window-size=" + width + "," + height, "about:blank"]
          : ["--user-data-dir=" + dir, "--remote-debugging-port=0",
            "--no-first-run", "--no-default-browser-check", "--lang=" + language, "--window-size=" + width + "," + height,
            "https://login.1688.com/member/signin.htm"];
        const child = this.launchChrome(args, onDemandHeadless);
        this.owned.set(key, { child, headless: onDemandHeadless });
        child.once("exit", () => {
          if (this.owned.get(key)?.child === child) this.owned.delete(key);
        });
        let failed = false;
        child.once("error", () => { failed = true; });
        if (onDemandHeadless) headlessChild = child;
        else child.unref();
        for (let i = 0; i < 80 && !failed && !ws; i++) {
          await delay(125);
          ws = await this.endpoint(shop);
        }
        if (!ws) {
          if (childAlive(headlessChild)) { try { headlessChild.kill(); } catch (_) {} }
          throw failure("CDP_NOT_READY", "未连接到该实例。请核对 Chrome 和独立用户目录。");
        }
      }
      const timer = setInterval(() => { this.reconcile(shop); }, 10000);
      timer.unref();
      const entry = { server, shop, timer, ip, port, ws, sockets, headlessChild, activeLeases: 0, idleTimer: null };
      this.listeners.set(key, entry);
      if (headlessChild) this._touchIdle(entry);
      return { reused, headless: Boolean(headlessChild) };
    } catch (err) {
      server.close();
      for (const socket of sockets) socket.destroy();
      throw err;
    }
  }
}
module.exports = { ShopBrowserRouter };
