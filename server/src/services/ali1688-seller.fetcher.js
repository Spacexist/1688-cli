const { resolveShopProfileDir, readActiveCdpUrl, connectCdp } = require("./ali1688-cdp");
const { sellerRequest, parseSellerBody, checkMtopStatus, SellerSnapshot } = require("./ali1688-seller-data");
const { setTimeout: delay } = require("node:timers/promises");
const { checkFrames } = require("./ali1688-page");
const { appError } = require("../kernel/errors");

const PAGES = [
  "https://work.1688.com/home/seller.htm",
  "https://air.1688.com/app/ctf-page/trade-order-pc-air/seller-order-list.html",
  "https://offer.1688.com/app/pages-group/manage-home/index.html",
  "https://p4p.1688.com/main.html"
];

// Never retain the gateway payload or reuse its URL. Only the current page's
// account type is needed to read dashboard dimensions it didn't load on its own.
function workAccountType(request) {
  try {
    const params = new URLSearchParams(request.postData || new URL(request.url).search);
    const q = JSON.parse(params.get("data"));
    if (q?.terminalType === "work" && q.routingDataType === "POSTMAN" &&
        typeof q.accountType === "string" && /^\w{4}$/.test(q.accountType)) return q.accountType;
  } catch {}
}

async function readDimensions(send, accountType, snapshot, check) {
  const missing = [["day","queryDayDimension"], ["hour","queryHourDimension"]]
    .filter(([key]) => !snapshot.groups[key]);
  if (!missing.length) return;
  const { result } = await send("Runtime.evaluate", { expression: "window" });
  if (!result?.objectId) return;
  const read = async function(accountType, key) {
    if (location.origin !== "https://work.1688.com" || location.pathname !== "/home/seller.htm" ||
        typeof window.lib?.mtop?.request !== "function") return null;
    try {
      const response = await window.lib.mtop.request({
        api:"mtop.alibaba.cbu.workdiordatareaderservice.getvaluesfromgateway",
        v:"1.0", type:"POST", dataType:"json", timeout:7500,
        data:{terminalType:"work",accountType,ref:"{}",bizParams:"{}",routingDataType:"POSTMAN",
          dataPlans:JSON.stringify({CDT_3cjGp3:{items:[key],params:{[key]:{}}}})}
      });
      return {ret:response.ret, data:{CDT_3cjGp3:{values:{[key]:response.data?.CDT_3cjGp3?.values?.[key]}}}};
    } catch (error) { return {ret:error?.ret}; }
  };
  try {
    for (const [group,key] of missing) {
      check();
      if (snapshot.groups[group]) continue;
      const response = await send("Runtime.callFunctionOn", {
        objectId:result.objectId, functionDeclaration:read.toString(), awaitPromise:true, returnByValue:true,
        arguments:[{value:accountType},{value:key}]
      }, 10000);
      check();
      const body = response.result?.value;
      checkMtopStatus(body);
      snapshot.accept({kind:"work"},body);
    }
  } finally {
    await send("Runtime.releaseObject", {objectId:result.objectId}).catch(()=>{});
  }
}

// Use an isolated background tab and read only the shop's own data.
async function readSellerPage(cdp, url, snapshot) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", background: true });
  const pending = new Map();
  const reads = [];
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params, timeout = 5500) => cdp.send(method, params, sessionId, timeout);
    let accountType;
    let loaded = false;
    let stopped;
    let lastActivity = Date.now();
    cdp.onEvent = event => {
      if (event.sessionId !== sessionId) return;
      const { method, params: p } = event;
      if (method === "Network.responseReceived") {
        if (p.response.status === 429) stopped = appError("平台限流，暂停同步。",429,"RATE_LIMIT");
        if (p.type === "Document" && p.response.status === 403) stopped = appError("请在店铺窗口完成验证。",409,"VERIFICATION_REQUIRED");
      }
      if (method === "Page.frameNavigated") {
        try { checkFrames({frame:p.frame}); } catch (error) { stopped = error; }
      }
      if (stopped) return;
      if (method === "Page.loadEventFired") loaded = true;
      if (method === "Network.requestWillBeSent") {
        const request = sellerRequest(p.request.url, p.request.postData);
        if (url === PAGES[0] && request?.kind === "work") accountType ??= workAccountType(p.request);
        pending.delete(p.requestId);
        if (request) pending.set(p.requestId, request);
      }
      const req = pending.get(p.requestId);
      if (!req) return;
      lastActivity = Date.now();
      if (method === "Network.responseReceived" && p.response.status !== 200) pending.delete(p.requestId);
      if (method === "Network.loadingFailed") pending.delete(p.requestId);
      if (method !== "Network.loadingFinished") return;
      pending.delete(p.requestId);
      if (p.encodedDataLength > 3000000 || reads.length >= 100) return;
      reads.push(send("Network.getResponseBody", { requestId: p.requestId }).then(({ body, base64Encoded }) => {
        const raw = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
        const response = parseSellerBody(raw);
        try { checkMtopStatus(response); } catch (error) { stopped = error; return; }
        snapshot.accept(req, response);
      }).catch(() => {}));
    };
    await send("Page.enable");
    await send("Network.enable", { maxResourceBufferSize: 3000000, maxTotalBufferSize: 12000000 });
    await send("Page.navigate", { url });
    for (let i = 0; i < 36; i++) {
      await delay(250);
      if (stopped) throw stopped;
      if (loaded && reads.length && !pending.size && Date.now() - lastActivity > 1800) break;
    }
    if (accountType) {
      await Promise.all(reads);
      if (stopped) throw stopped;
      await readDimensions(send, accountType, snapshot, () => { if (stopped) throw stopped; });
    }
    cdp.onEvent = null;
    await Promise.all(reads);
    if (stopped) throw stopped;
  } finally {
    cdp.onEvent = null;
    await cdp.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
  }
}

async function fetchSeller({ shop, runtimeDirectory, shopClient }) {
  const status = await shopClient.checkLoginStatus(shop);
  if (!status?.is_logged_in || (shop.login_username && shop.login_username !== status.username)) {
    throw Object.assign(new Error("店铺登录已失效或账号不匹配，请先在多店矩阵核对。"), { statusCode: 409, code: "SELLER_LOGIN_REQUIRED" });
  }
  const endpoint = await readActiveCdpUrl(resolveShopProfileDir(shop, runtimeDirectory));
  if (!endpoint) throw Object.assign(new Error("未找到店铺浏览器，请先在多店矩阵登录。"), { statusCode: 503 });
  const cdp = shopClient.openCdp ? await shopClient.openCdp(shop, endpoint) : await connectCdp(endpoint);
  const snapshot = new SellerSnapshot();
  try {
    for (const url of PAGES) {
      try { await readSellerPage(cdp, url, snapshot); }
      catch (error) {
        if (["LOGIN_REQUIRED","VERIFICATION_REQUIRED","RATE_LIMIT"].includes(error.code)) throw error;
        // One unavailable page need not discard successful independent groups.
      }
    }
    const result = snapshot.finish();
    const end = await shopClient.checkLoginStatus(shop);
    if (!end?.is_logged_in || end.username !== status.username) {
      throw Object.assign(new Error("同步期间店铺会话已变化，未保存本次结果。"), { statusCode: 409, code: "SELLER_SESSION_CHANGED" });
    }
    return result;
  } finally {
    cdp.close();
  }
}

module.exports = { fetchSeller, readSellerPage, readDimensions };
