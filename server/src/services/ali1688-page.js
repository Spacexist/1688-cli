"use strict";

const { setTimeout: wait } = require("node:timers/promises");
const { appError } = require("../kernel/errors");

const loginRequired = () => appError("请在该店的浏览器窗口登录原账号后重新检查。", 409, "LOGIN_REQUIRED");
const verification = () => appError("该店需要人工验证，请在对应窗口处理后重新核验。",409,"VERIFICATION_REQUIRED");
const limited = () => appError("平台限流，本次操作已停止。",429,"RATE_LIMIT");
const unavailable = () => appError("未能核对店铺页面，请检查浏览器连接和页面状态。",409,"CDP_NOT_READY");

function checkedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw unavailable(); }
  if (u.protocol !== "https:" || u.port || u.username || u.password ||
      !(u.hostname === "1688.com" || u.hostname.endsWith(".1688.com"))) throw unavailable();
  return u;
}

function checkFrames(tree) {
  const raw = tree.frame.url;
  if (/_____tmd_____|\/punish|baxia|^https:\/\/(verify|sec)\.1688\.com\//i.test(raw)) throw verification();
  if (/^https:\/\/(?:(login|pass)\.1688\.com|login\.taobao\.com|passport\.alibabagroup\.com)\//i.test(raw)) throw loginRequired();
  for (const child of tree.childFrames || []) checkFrames(child);
}

// Only this job's background target is touched. Page code and values travel separately.
class ShopPage {
  constructor(client, sessionId) {
    this.client = client;
    this.sessionId = sessionId;
    client.onEvent = ({sessionId: sid, method, params}) => {
      if (sid !== sessionId) return;
      if (method === "Network.responseReceived") {
        if (params.response.status === 429) this.blocked = limited();
        if (params.type === "Document" && params.response.status === 403) this.blocked = verification();
        if (this.blocked) this.onBlocked?.();
      }
      if (!this.blocked && method.startsWith("Network.")) this.onNetwork?.(method,params);
    };
  }
  send(method, params, timeout) {
    if (this.blocked) throw this.blocked;
    return this.client.send(method, params, this.sessionId, timeout);
  }
  async navigate(target, allowed = [checkedUrl(target).origin]) {
    checkedUrl(target);
    this.allowed = allowed;
    const nav = await this.send("Page.navigate", {url:target}, 30000);
    if (nav.errorText || nav.isDownload) throw unavailable();
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const {frameTree} = await this.send("Page.getFrameTree");
      if (frameTree.frame.url !== "about:blank" && (!nav.loaderId || frameTree.frame.loaderId === nav.loaderId)) {
        const current = await this.check(frameTree);
        if (current.ready) return current;
      }
      await wait(150);
    }
    throw unavailable();
  }
  async check(tree) {
    const frameTree = tree || (await this.send("Page.getFrameTree")).frameTree;
    checkFrames(frameTree);
    const url = checkedUrl(frameTree.frame.url);
    if (!this.allowed.includes(url.origin)) throw unavailable();
    const {executionContextId} = await this.send("Page.createIsolatedWorld", {
      frameId:frameTree.frame.id, worldName:"starspace-shop"
    });
    this.contextId = executionContextId;
    this.frameId = frameTree.frame.id;
    this.loaderId = frameTree.frame.loaderId;
    this.href = url.href;
    const info = await this.run(() => ({
      ready:document.readyState === "complete",
      verify:[...document.querySelectorAll("#nc_1_n1z,.nc-container,#baxia-dialog-content,.baxia-dialog,iframe[src*='punish']")]
        .some(el => el.getClientRects().length > 0)
    }));
    if (info.verify) throw verification();
    return {url, ready:info.ready};
  }
  async run(fn, ...args) {
    if (!this.contextId) throw unavailable();
    const result = await this.send("Runtime.callFunctionOn", {
      executionContextId:this.contextId,
      functionDeclaration:`function(href,...args){ if(location.href!==href) throw Error("page changed");return (${fn})(...args); }`,
      arguments:[this.href,...args].map(value=>({value})), awaitPromise:true, returnByValue:true
    }, 45000);
    if (this.blocked) throw this.blocked;
    if (result.exceptionDetails || !result.result) throw unavailable();
    return result.result.value;
  }
}

async function withPage(client, action, { isolated = false } = {}) {
  let targetId, browserContextId;
  try {
    if (isolated) {
      ({browserContextId} = await client.send("Target.createBrowserContext", {disposeOnDetach:true}));
      if (!browserContextId) throw unavailable();
    }
    ({targetId} = await client.send("Target.createTarget", {url:"about:blank",background:true,browserContextId}));
    const {sessionId} = await client.send("Target.attachToTarget", {targetId,flatten:true});
    const page = new ShopPage(client,sessionId);
    await page.send("Page.enable");
    await page.send("Network.enable");
    return await action(page);
  } finally {
    client.onEvent = null;
    if (targetId) await client.send("Target.closeTarget",{targetId},undefined,3000).catch(()=>{});
    if (browserContextId) await client.send("Target.disposeBrowserContext",{browserContextId},undefined,3000).catch(()=>{});
    client.close();
  }
}

async function account(page) {
  await page.navigate("https://work.1688.com/home/seller.htm");
  const username = await page.run(async () => {
    for (let attempt=0;attempt<20;attempt++) {
      const nodes = [...document.querySelectorAll("[data-login-id],header [data-member-id],.topbar-user[data-member-id],.account-name[data-member-id]")]
        .filter(el=>el.getClientRects().length && !el.closest("main,article,[data-offer-id]"));
      const loginIds = nodes.map(el=>el.dataset.loginId?.trim()).filter(Boolean);
      const names = new Set(loginIds.length ? loginIds : nodes.map(el=>el.dataset.memberId?.trim()).filter(Boolean));
      // Current seller workbench exposes the login only in its own account menu.
      if (location.pathname==="/home/seller.htm") {
        const menu=".topbar-main-box .topbar-box-right .user-box .user-name-action .user-name-box > span.user-name";
        for (const el of document.querySelectorAll(menu)) {
          if (!el.getClientRects().length || el.closest("article,[data-offer-id]")) continue;
          const name=el.innerText.trim();
          if (name) names.add(name);
        }
      }
      if (names.size === 1) return [...names][0];
      if (names.size > 1) return "";
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    return "";
  });
  await page.check();
  if (!username || username.length > 100 || /[\r\n]|请登录|登录账号|^登录$/.test(username)) throw loginRequired();
  return username;
}
module.exports = { withPage, checkedUrl, account, loginRequired, unavailable, checkFrames };
