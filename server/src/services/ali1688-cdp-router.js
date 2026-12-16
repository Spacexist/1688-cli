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
  const exe = [process.env.STARSPACE_CHROME_BIN, ...["ProgramFiles","ProgramFiles(x86)","LOCALAPPDATA"]
    .filter(k=>process.env[k]).map(k=>path.join(process.env[k],"Google","Chrome","Application","chrome.exe"))]
    .find(file=>file && fs.existsSync(file));
  if (!exe) throw failure("CDP_CHROME_MISSING","请安装 Chrome 或设置 STARSPACE_CHROME_BIN。");
  return exe;
}

// Chrome owns its random, profile-specific debug port. Expose a stable local alias only
// while the DevToolsActivePort identity still belongs to this shop. Never accept remote destinations.
class ShopBrowserRouter {
  constructor(runtimeDirectory) {
    this.runtimeDirectory=runtimeDirectory;
    this.listeners=new Map();
    this.pending=new Map();
    this.idleMs = Math.max(15000, Number(process.env.STARSPACE_HEADLESS_IDLE_MS) || 60000);
  }
  key(shop) { return shop.tenant_id+":"+shop.id; }
  profile(shop) { return resolveShopProfileDir(shop,this.runtimeDirectory); }
  async endpoint(shop) {
    return shop.cdp ? readActiveCdpUrl(this.profile(shop)) : "";
  }
  release(shop) {
    const key=this.key(shop), item=this.listeners.get(key);
    if (!item) return;
    this.listeners.delete(key);
    item.transport?.close();
    clearInterval(item.timer);
    if (item.idleTimer) clearTimeout(item.idleTimer);
    item.server.close();
    for (const socket of item.sockets) socket.destroy();
    if (item.headlessChild && item.headlessChild.exitCode === null) {
      try { item.headlessChild.kill(); } catch {}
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
    if (!item || (expected && item.ws !== expected) || item.ws !== await this.endpoint(shop) ||
        this.listeners.get(key) !== item) throw failure("CDP_NOT_READY", "店铺窗口已断开，请重新检查账号。");
    if (item.transport?.ws.readyState !== WebSocket.OPEN) {
      item.opening ??= openTransport(item.ws).then(transport => {
        if (this.listeners.get(key) !== item) {
          transport.close();
          throw failure("CDP_NOT_READY", "店铺连接已更换。");
        }
        item.transport = transport;
      }).finally(() => { item.opening = null; });
      await item.opening;
    }
    item.activeLeases = (item.activeLeases || 0) + 1;
    if (item.idleTimer) { clearTimeout(item.idleTimer); item.idleTimer = null; }
    const leased = await item.transport.lease();
    const origRelease = typeof leased?.release === "function" ? leased.release.bind(leased) : null;
    if (origRelease) {
      leased.release = (...args) => {
        item.activeLeases = Math.max(0, (item.activeLeases || 1) - 1);
        if (!item.activeLeases) this._touchIdle(item);
        return origRelease(...args);
      };
    } else {
      item.activeLeases = Math.max(0, (item.activeLeases || 1) - 1);
      this._touchIdle(item);
    }
    return leased;
  }
  connect(shop,interactive=false) {
    const key=this.key(shop);
    const running=this.pending.get(key);
    if (running) {
      // A status probe can finish with LOGIN_REQUIRED as the operator requests login.
      // Only that explicit request may initiate another, interactive connection.
      if (interactive !== true) return running;
      return running.catch(error=>{
        if (error.code !== "LOGIN_REQUIRED") throw error;
        return this.connect(shop,true);
      });
    }
    const work=this.open(shop,interactive).finally(()=>this.pending.delete(key));
    this.pending.set(key,work);
    return work;
  }
  async open(shop,interactive) {
    const {ip,port,width,height,language}=shop.cdp;
    if (!net.isIPv4(ip) || !ip.startsWith("127.") || !Number.isInteger(port) || port<1024 || port>65535) {
      throw failure("CDP_ADDRESS_INVALID","仅允许本机 CDP 地址。");
    }
    const key=this.key(shop);
    const old=this.listeners.get(key);
    let ws=await this.endpoint(shop);
    if (old && ws && old.ws===ws && old.port===port && old.ip===ip) return {reused:true};
    this.release(shop);
    const onDemandHeadless = interactive !== true && process.env.STARSPACE_ON_DEMAND_HEADLESS === "1"
      && fs.existsSync(this.profile(shop));
    if (!ws && interactive !== true && !onDemandHeadless) throw failure("LOGIN_REQUIRED","请先手动打开 cdp-"+shop.id+" 登录窗口。");
    const reused=Boolean(ws);
    let headlessChild = null;
    const sockets=new Set();
    const server=net.createServer({pauseOnConnect:true},socket=>{
      sockets.add(socket);
      socket.on("close",()=>sockets.delete(socket));
      socket.on("error",()=>socket.destroy());
      if (!ws) return socket.destroy();
      this.endpoint(shop).then(current=>{
        if (!current || current!==ws || socket.destroyed) return socket.destroy();
        const upstream=net.connect({host:"127.0.0.1",port:Number(new URL(current).port)});
        upstream.on("error",()=>socket.destroy());
        upstream.on("close",()=>socket.destroy());
        socket.on("close",()=>upstream.destroy());
        socket.pipe(upstream).pipe(socket);
      }).catch(()=>socket.destroy());
    });
    server.maxConnections=32;
    await new Promise((resolve,reject)=>{
      server.once("error",()=>reject(failure("CDP_PORT_BUSY","该 CDP 地址不可用，请换一个本机端口。")));
      server.listen({host:ip,port,exclusive:true},resolve);
    });
    try {
      if (!ws) {
        const dir=this.profile(shop);
        fs.mkdirSync(dir,{recursive:true});
        const args = onDemandHeadless
          ? ["--headless=new","--user-data-dir="+dir,"--remote-debugging-port=0",
            "--no-first-run","--no-default-browser-check","--lang="+language,"--window-size="+width+","+height,"about:blank"]
          : ["--user-data-dir="+dir,"--remote-debugging-port=0",
            "--no-first-run","--no-default-browser-check","--lang="+language,"--window-size="+width+","+height,
            "https://login.1688.com/member/signin.htm"];
        const child=spawn(chromeBinary(),args,{stdio:"ignore",detached:!onDemandHeadless,windowsHide:onDemandHeadless});
        let failed=false;
        child.once("error",()=>{failed=true;});
        if (onDemandHeadless) headlessChild = child;
        else child.unref();
        for (let i=0; i<80 && !failed && !ws; i++) {
          await delay(125);
          ws=await this.endpoint(shop);
        }
        if (!ws) {
          if (headlessChild && headlessChild.exitCode === null) { try { headlessChild.kill(); } catch {} }
          throw failure("CDP_NOT_READY","未连接到该实例。请核对 Chrome 和独立用户目录。");
        }
      }
      const timer=setInterval(async()=>{
        const current=await this.endpoint(shop).catch(()=>"");
        if (this.listeners.get(key)?.server===server && current!==ws) {
          this.release(shop);
          this.onDisconnect?.(shop);
        }
      },10000);
      timer.unref();
      const entry = {server,shop,timer,ip,port,ws,sockets,headlessChild,activeLeases:0,idleTimer:null};
      this.listeners.set(key,entry);
      if (headlessChild) this._touchIdle(entry);
      return {reused, headless: Boolean(headlessChild)};
    } catch (err) {
      server.close();
      for (const socket of sockets) socket.destroy();
      throw err;
    }
  }
}
module.exports={ShopBrowserRouter};
