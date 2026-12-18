"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { ShopBrowserRouter } = require("../src/services/ali1688-cdp-router");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function shop(id, port) {
  return {
    id,
    tenant_id: 7,
    cdp: { ip: "127.0.0.1", port, width: 1280, height: 800, language: "zh-CN" }
  };
}

test("同一资料目录换调试地址只重连，不把这家店标成掉线", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-rebind-"));
  const router = new ShopBrowserRouter(dir);
  const urls = new Map();
  router.endpoint = async (target) => urls.get(target.id) || "";
  const port = await freePort();
  const current = shop(1, port);
  const first = "ws://127.0.0.1:9222/devtools/browser/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const second = "ws://127.0.0.1:9333/devtools/browser/ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
  urls.set(1, first);
  const dropped = [];
  router.onDisconnect = (target) => dropped.push(target.id);
  try {
    await router.open(current, false);
    assert.equal(router.listeners.get(router.key(current)).ws, first);
    urls.set(1, second);
    assert.equal(await router.reconcile(current), "rebound");
    assert.equal(router.listeners.get(router.key(current)).ws, second);
    assert.deepEqual(dropped, []);
    const again = await router.open(current, false);
    assert.equal(again.reused, true);
    assert.equal(router.listeners.size, 1);
  } finally {
    router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("一家店的浏览器消失只暂停这一家", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-isolate-"));
  const router = new ShopBrowserRouter(dir);
  const urls = new Map();
  router.endpoint = async (target) => urls.get(target.id) || "";
  const [portA, portB] = [await freePort(), await freePort()];
  const a = shop(1, portA);
  const b = shop(2, portB);
  urls.set(1, "ws://127.0.0.1:9222/devtools/browser/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  urls.set(2, "ws://127.0.0.1:9223/devtools/browser/bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee");
  const dropped = [];
  router.onDisconnect = (target) => dropped.push(target.id);
  try {
    await router.open(a, false);
    await router.open(b, false);
    urls.set(1, "");
    assert.equal(await router.reconcile(a), "down");
    assert.deepEqual(dropped, [1]);
    assert.equal(router.listeners.has(router.key(b)), true);
    assert.equal(router.listeners.has(router.key(a)), false);
  } finally {
    router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("资料目录已有浏览器时不再启动第二个 Chrome", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-lock-"));
  const router = new ShopBrowserRouter(dir);
  router.attachAttempts = 1;
  router.endpoint = async () => "";
  let launched = 0;
  router.launchChrome = () => { launched += 1; throw new Error("should not launch"); };
  const port = await freePort();
  const current = shop(3, port);
  const profile = router.profile(current);
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync("testhost-" + process.pid, path.join(profile, "SingletonLock"));
  try {
    await assert.rejects(router.open(current, false), { code: "CDP_NOT_READY" });
    assert.equal(launched, 0);
    await assert.rejects(router.connect({ tenant_id: 7, id: 9, cdp: { ip: "127.0.0.1", port } }), { code: "LOGIN_REQUIRED" });
  } finally {
    router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("调试地址短暂为空且浏览器还在时，不把这家店标成掉线", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-blip-"));
  const router = new ShopBrowserRouter(dir);
  const urls = new Map();
  router.endpoint = async (target) => urls.get(target.id) || "";
  const port = await freePort();
  const current = shop(4, port);
  urls.set(4, "ws://127.0.0.1:9222/devtools/browser/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  const dropped = [];
  router.onDisconnect = (target) => dropped.push(target.id);
  const profile = router.profile(current);
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync("testhost-" + process.pid, path.join(profile, "SingletonLock"));
  try {
    await router.open(current, false);
    urls.set(4, "");
    assert.equal(await router.reconcile(current), "blip");
    assert.deepEqual(dropped, []);
    assert.equal(router.listeners.has(router.key(current)), true);
  } finally {
    router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("刚退出的无头窗口放开锁之后可以再打开", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-reopen-"));
  const router = new ShopBrowserRouter(dir);
  router.attachAttempts = 1;
  const port = await freePort();
  const current = shop(5, port);
  const profile = router.profile(current);
  fs.mkdirSync(profile, { recursive: true });
  const lock = path.join(profile, "SingletonLock");
  fs.symlinkSync("testhost-" + process.pid, lock);
  const child = { pid: process.pid, exitCode: null, signalCode: null, kill() { this.exitCode = 0; }, unref() {}, once() { return this; } };
  router.owned.set(router.key(current), { child, headless: true });
  const ws = "ws://127.0.0.1:9222/devtools/browser/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let launched = 0;
  router.endpoint = async () => launched ? ws : "";
  router.waitUntilUnlocked = async () => {
    fs.rmSync(lock, { force: true });
    child.exitCode = 0;
    return true;
  };
  router.launchChrome = () => {
    launched += 1;
    return { pid: 4242, exitCode: null, signalCode: null, unref() {}, once() { return this; }, kill() {} };
  };
  try {
    const opened = await router.open(current, false);
    assert.equal(launched, 1);
    assert.equal(opened.reused, false);
    assert.equal(router.listeners.get(router.key(current)).ws, ws);
  } finally {
    router.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("空闲回收只针对无头进程，登录窗口不设回收计时", async () => {
  const router = new ShopBrowserRouter(os.tmpdir());
  const visible = { shop: { tenant_id: 1, id: 1 }, headlessChild: null, activeLeases: 0 };
  router._touchIdle(visible);
  assert.equal(visible.idleTimer, undefined);
  const headless = { shop: { tenant_id: 1, id: 2 }, headlessChild: { pid: 1 }, activeLeases: 0 };
  router.listeners.set(router.key(headless.shop), headless);
  router._touchIdle(headless);
  assert.equal(typeof headless.idleTimer, "object");
  clearTimeout(headless.idleTimer);
});
