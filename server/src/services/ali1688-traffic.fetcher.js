const fs = require("node:fs");
const path = require("node:path");

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toBeijingDateStr(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Date(n + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function todayBeijingDateStr() {
  return new Date(Date.now() + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function normalizeAlibabaImageUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("//")) return "https:" + s;
  return "https://cbu01.alicdn.com/" + s.replace(/^\/+/, "");
}

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function round1(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function resolveShopProfileDir(shop, runtimeDirectory) {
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
  if (!fs.existsSync(portFile)) return "";
  const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0) return "";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) });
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
    this.onEvent = null;
    this.seq = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch (_) {
        return;
      }
      if (msg.method && this.onEvent) this.onEvent(msg);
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

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP 连接已关闭"));
    }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function connectCdp(wsUrl) {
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

function parseSycmItems(rawList, mapById) {
  if (!Array.isArray(rawList)) return;
  for (const row of rawList) {
    const item = row && row.item ? row.item : {};
    const offerId = String(item.offerId || (row && row.itemId && row.itemId.value) || "").trim();
    if (!offerId) continue;
    const uv = Math.max(0, Math.round(Number(row?.uv?.value || 0)));
    const revealCnt = Math.max(0, Math.round(Number(row?.revealCnt?.value || 0)));
    const rawClickRate = row?.clickRate?.value;
    let ctr = 0;
    if (rawClickRate !== undefined && rawClickRate !== null && Number.isFinite(Number(rawClickRate))) {
      const v = Number(rawClickRate);
      ctr = v <= 1 ? round2(v * 100) : round2(v);
    } else if (revealCnt > 0) {
      ctr = round2((uv / revealCnt) * 100);
    }
    const rawPayRate = row?.payRate?.value;
    const payRate = rawPayRate !== undefined && rawPayRate !== null && Number.isFinite(Number(rawPayRate))
      ? (Number(rawPayRate) <= 1 ? round2(Number(rawPayRate) * 100) : round2(Number(rawPayRate)))
      : 0;
    const payCount = Math.max(0, Math.round(Number(row?.payItemQty?.value || 0)));
    const payBuyers = Math.max(0, Math.round(Number(row?.payByrCnt?.value || 0)));
    const payAmt = round2(Number(row?.payAmt?.value || 0));
    const rawCrc = row?.uv?.cycleCrc;
    const uvDeltaPct = rawCrc !== undefined && rawCrc !== null && Number.isFinite(Number(rawCrc))
      ? round1(Number(rawCrc) * 100)
      : undefined;
    const rawAmtCrc = row?.payAmt?.cycleCrc;
    const payAmtDeltaPct = rawAmtCrc !== undefined && rawAmtCrc !== null && Number.isFinite(Number(rawAmtCrc))
      ? round1(Number(rawAmtCrc) * 100)
      : undefined;

    const existing = mapById.get(offerId);
    const next = {
      offer_id: offerId,
      product_platform: "1688",
      product_platform_id: offerId,
      detail_url: String(item.detailUrl || `https://detail.1688.com/offer/${offerId}.html`),
      title: String(item.offerTitle || existing?.title || `1688 商品 ${offerId}`).trim().slice(0, 200),
      image_url: normalizeAlibabaImageUrl(item.offerImageUrl) || existing?.image_url || "",
      reveal_cnt: Math.max(revealCnt, existing?.reveal_cnt || 0),
      uv: Math.max(uv, existing?.uv || 0),
      ctr: ctr > 0 ? ctr : (existing?.ctr || 0),
      pay_rate: payRate > 0 ? payRate : (existing?.pay_rate || 0),
      pay_count: Math.max(payCount, existing?.pay_count || 0),
      pay_buyers: Math.max(payBuyers, existing?.pay_buyers || 0),
      pay_amt: Math.max(payAmt, existing?.pay_amt || 0),
      ...(uvDeltaPct !== undefined ? { uv_delta_pct: uvDeltaPct } : (existing?.uv_delta_pct !== undefined ? { uv_delta_pct: existing.uv_delta_pct } : {})),
      ...(payAmtDeltaPct !== undefined ? { pay_amt_delta_pct: payAmtDeltaPct } : (existing?.pay_amt_delta_pct !== undefined ? { pay_amt_delta_pct: existing.pay_amt_delta_pct } : {}))
    };
    mapById.set(offerId, next);
  }
}

/**
 * Fetches live seller traffic snapshots (30-day trend + today live + top/low-CTR offers)
 * from sycm.1688.com using the shop's own logged-in 1688-mcp persistent Chromium session.
 */
class Ali1688TrafficFetcher {
  constructor(options = {}) {
    this.runtimeDirectory = options.runtimeDirectory || path.resolve(__dirname, "..", "..", "..", "data", "runtime");
  }

  async fetchShopTraffic({ shop, days = 7, mcpClient }) {
    const profileDir = resolveShopProfileDir(shop, this.runtimeDirectory);
    let wsUrl = await readActiveCdpUrl(profileDir);
    if (!wsUrl && mcpClient) {
      const status = await mcpClient.checkLoginStatus(shop);
      if (!status || !status.is_logged_in) {
        throw Object.assign(new Error("该 1688 店铺尚未登录，请先扫码或导入 Cookie。"), {
          statusCode: 401,
          code: "LOGIN_REQUIRED"
        });
      }
      wsUrl = await readActiveCdpUrl(profileDir);
    }
    if (!wsUrl) {
      throw Object.assign(new Error("未能连接到该店铺的 1688 常驻浏览器，请先检查店铺登录态。"), {
        statusCode: 503,
        code: "ALI1688_BROWSER_NOT_READY"
      });
    }

    const cdp = await connectCdp(wsUrl);
    let targetId = "";
    let browserWindowId = null;

    const setBrowserWindowState = async (windowState) => {
      if (!targetId) return;
      try {
        if (browserWindowId === null) {
          const w = await cdp.send("Browser.getWindowForTarget", { targetId }, undefined, 3000);
          if (w && Number.isInteger(w.windowId)) browserWindowId = w.windowId;
        }
        if (browserWindowId !== null) {
          await cdp.send("Browser.setWindowBounds", {
            windowId: browserWindowId,
            bounds: { windowState }
          }, undefined, 3000);
        }
      } catch (_) {}
    };

    try {
      // Create tab strictly in background so Windows does NOT pull Chromium above the user's window
      const created = await cdp.send("Target.createTarget", { url: "about:blank", background: true });
      targetId = created.targetId;
      await setBrowserWindowState("minimized");
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);

      await cdp.send("Page.navigate", { url: "https://sycm.1688.com/ms/home/home" }, sessionId);

      let settledHref = "";
      let stableCount = 0;
      for (let i = 0; i < 24; i++) {
        await sleep(750);
        try {
          const st = await cdp.send("Runtime.evaluate", {
            returnByValue: true,
            expression: `JSON.stringify({ href: location.href, ready: document.readyState, title: document.title })`
          }, sessionId, 8000);
          const info = JSON.parse(st?.result?.value || "{}");
          const curHref = String(info.href || "");
          if (/login\.1688\.com|login\.taobao\.com/i.test(curHref)) {
            await setBrowserWindowState("normal");
            try { await cdp.send("Page.bringToFront", {}, sessionId, 3000); } catch (_) {}
            throw Object.assign(new Error("生意参谋登录态已失效，请重新扫码或导入 Cookie。"), {
              statusCode: 401,
              code: "LOGIN_REQUIRED"
            });
          }
          if (/punish|sec\.1688|verify|baxia/i.test(curHref)) {
            await setBrowserWindowState("normal");
            try { await cdp.send("Page.bringToFront", {}, sessionId, 3000); } catch (_) {}
            throw Object.assign(new Error("生意参谋触发人机验证，已将店铺浏览器置顶，请完成滑块验证后重试。"), {
              statusCode: 429,
              code: "VERIFICATION_REQUIRED"
            });
          }
          if (info.ready === "complete" && curHref.includes("sycm.1688.com") && curHref.includes("dateRange=")) {
            stableCount = curHref === settledHref ? stableCount + 1 : 1;
            settledHref = curHref;
            if (stableCount >= 2) break;
          } else {
            settledHref = curHref;
            stableCount = 0;
          }
        } catch (err) {
          if (err && (err.code === "LOGIN_REQUIRED" || err.code === "VERIFICATION_REQUIRED")) throw err;
          stableCount = 0;
        }
      }
      await sleep(800);

      const rangeDays = Number(days) === 30 ? 30 : 7;
      const evalExpr = `(async () => {
          const getJ = async (u, ms = 7000) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), ms);
            try {
              const r = await fetch(u, { credentials: "include", signal: ctrl.signal, headers: { Accept: "application/json, text/plain, */*" } });
              const t = await r.text();
              try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 160), _status: r.status }; }
            } catch (e) {
              return { _err: String(e && e.message || e) };
            } finally {
              clearTimeout(timer);
            }
          };
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const comm = await getJ("/ms/common/commDate.json?targetUrl=" + encodeURIComponent("http://sycm.1688.com/ms/home/home"), 8000);
          const day = (comm && comm.data && comm.data.updateDay) || "";
          if (!day) {
            return JSON.stringify({ error: "SYCM_NO_DATE", href: location.href, comm });
          }
          const dr = encodeURIComponent(day + "|" + day);
          const spanDays = ${rangeDays};
          const startDate = new Date(new Date(day + "T00:00:00Z").getTime() - (spanDays - 1) * 86400000).toISOString().slice(0, 10);
          const drRange = encodeURIComponent(startDate + "|" + day);
          const dateTypeRange = spanDays === 30 ? "recent30" : "recent7";

          // Batch 1: Core live + UV/GMV/CTR trends
          const [live, dev, trUv, trAmt, trCtr] = await Promise.all([
            getJ("/ms/portal/live/overview.json"),
            getJ("/ms/portal/flow/deviceConstitute.json?dateType=day&dateRange=" + dr + "&device=2"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=uv"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=payAmt"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=clickRate")
          ]);
          await wait(120);

          // Batch 2: PV/Orders/Buyers/Reveal trends + rank
          const [trPv, trOrd, trByr, trRev, rankIdx] = await Promise.all([
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=pv"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=payMordCnt"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=payByrCnt"),
            getJ("/ms/portal/core/trend.json?dateType=day&dateRange=" + dr + "&indexCode=revealCnt"),
            getJ("/ms/portal/shopSummaryIndex.json?dateType=day&dateRange=" + dr)
          ]);
          await wait(120);

          // Batch 3: Peer benchmark + flow sources + keywords + anomalies
          const [peerIdx, flowSrc, kwTop, anomaly] = await Promise.all([
            getJ("/ms/portal/getMyAndSameCateIndexEx.json?dateType=" + dateTypeRange + "&dateRange=" + drRange + "&device=0"),
            getJ("/ms/portal/flowBoard/getFlowSourceTopV2.json?dateRange=" + dr + "&dateType=day&device=2&indexCode=" + encodeURIComponent("uv,crtByrCnt")),
            getJ("/ms/portal/flowBoard/getSekeywordTop.json?dateRange=" + dr + "&dateType=day&device=2&indexCode=" + encodeURIComponent("uv,crtByrCnt")),
            getJ("/ms/dataAnomaly.json")
          ]);
          await wait(120);

          // Batch 4: Per-offer item performance (by UV, by Reveal, by GMV)
          const itemIdx = encodeURIComponent("revealCnt,uv,payByrCnt,payRate,payAmt,payItemQty");
          const [topByUv, topByReveal, topByAmt] = await Promise.all([
            getJ("/ms/item/itemTop.json?order=desc&orderBy=uv&device=0&dateRange=" + drRange + "&dateType=" + dateTypeRange + "&pageSize=25&page=1&indexCode=" + itemIdx),
            getJ("/ms/item/itemTop.json?order=desc&orderBy=revealCnt&device=0&dateRange=" + drRange + "&dateType=" + dateTypeRange + "&pageSize=25&page=1&indexCode=" + itemIdx),
            getJ("/ms/item/itemTop.json?order=desc&orderBy=payAmt&device=0&dateRange=" + drRange + "&dateType=" + dateTypeRange + "&pageSize=20&page=1&indexCode=" + itemIdx)
          ]);

          return JSON.stringify({
            day,
            liveToday: live?.data?.data?.today || null,
            liveYesterday: live?.data?.data?.yesterday || null,
            peerIdx: peerIdx?.data?.data || null,
            flowSources: Array.isArray(flowSrc?.data) ? flowSrc.data : [],
            searchKeywords: Array.isArray(kwTop?.data) ? kwTop.data : [],
            anomalyData: anomaly?.data || null,
            shopRank: rankIdx?.data || null,
            statDates: Array.isArray(dev?.data?.statDate) ? dev.data.statDate : [],
            pcUv: Array.isArray(dev?.data?.pcUv) ? dev.data.pcUv : [],
            wlUv: Array.isArray(dev?.data?.wlUv) ? dev.data.wlUv : [],
            trends: {
              uv: Array.isArray(trUv?.data?.my?.uv) ? trUv.data.my.uv : [],
              pv: Array.isArray(trPv?.data?.my?.pv) ? trPv.data.my.pv : [],
              clickRate: Array.isArray(trCtr?.data?.my?.clickRate) ? trCtr.data.my.clickRate : [],
              payAmt: Array.isArray(trAmt?.data?.my?.payAmt) ? trAmt.data.my.payAmt : [],
              payMordCnt: Array.isArray(trOrd?.data?.my?.payMordCnt) ? trOrd.data.my.payMordCnt : [],
              payByrCnt: Array.isArray(trByr?.data?.my?.payByrCnt) ? trByr.data.my.payByrCnt : [],
              revealCnt: Array.isArray(trRev?.data?.my?.revealCnt) ? trRev.data.my.revealCnt : []
            },
            itemsByUv: Array.isArray(topByUv?.data?.data) ? topByUv.data.data : [],
            itemsByReveal: Array.isArray(topByReveal?.data?.data) ? topByReveal.data.data : [],
            itemsByAmt: Array.isArray(topByAmt?.data?.data) ? topByAmt.data.data : []
          });
        })()`;
      let evalRes = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          evalRes = await cdp.send("Runtime.evaluate", {
            awaitPromise: true,
            returnByValue: true,
            expression: evalExpr
          }, sessionId, 38000);
          break;
        } catch (err) {
          if (attempt === 0 && /navigated|context|closed/i.test(String(err?.message || ""))) {
            await sleep(1600);
            continue;
          }
          throw err;
        }
      }

      if (evalRes?.exceptionDetails) {
        throw new Error(evalRes.exceptionDetails.text || "生意参谋页面脚本执行失败");
      }
      const raw = JSON.parse(String(evalRes?.result?.value || "{}"));
      if (raw.error) {
        throw Object.assign(new Error("无法从生意参谋读取店铺数据，请确认该账号已开通生意参谋并处于登录状态。"), {
          statusCode: 502,
          code: "SYCM_DATA_UNAVAILABLE"
        });
      }

      const itemMap = new Map();
      parseSycmItems(raw.itemsByUv, itemMap);
      parseSycmItems(raw.itemsByReveal, itemMap);
      parseSycmItems(raw.itemsByAmt, itemMap);
      const items = [...itemMap.values()].sort((a, b) => (b.pay_amt - a.pay_amt) || (b.uv - a.uv)).slice(0, 50);

      // Parse rich store-level telemetry (live today, peer benchmark, flow sources, search keywords, anomalies, rank)
      const normPeer = (src) => {
        if (!src || typeof src !== "object") return null;
        const pick = (k, isRate = false) => {
          const obj = src[k];
          if (!obj) return null;
          const myV = Number(obj?.myShop?.value ?? 0);
          const peerV = Number(obj?.sameLevel?.value ?? 0);
          const crc = obj?.myShop?.cycleCrc;
          return {
            my: isRate ? (myV <= 1 ? round2(myV * 100) : round2(myV)) : round2(myV),
            peer: isRate ? (peerV <= 1 ? round2(peerV * 100) : round2(peerV)) : round2(peerV),
            delta_pct: crc !== undefined && crc !== null && Number.isFinite(Number(crc)) ? round1(Number(crc) * 100) : null
          };
        };
        return {
          reveal_cnt: pick("revealCnt", false),
          uv: pick("uv", false),
          pv: pick("pv", false),
          click_rate: pick("clickRate", true),
          pay_rate: pick("payRate", true),
          pay_buyers: pick("payByrCnt", false),
          pay_amt: pick("payAmt", false)
        };
      };

      const flowSources = (Array.isArray(raw.flowSources) ? raw.flowSources : []).slice(0, 10).map((f) => ({
        name: String(f?.outerName?.value || f?.parentOuterName?.value || "其他").trim(),
        parent: String(f?.parentOuterName?.value || "").trim(),
        uv: Math.max(0, Math.round(Number(f?.uv?.value || 0))),
        delta_pct: f?.uv?.cycleCrc !== undefined && f?.uv?.cycleCrc !== null && Number.isFinite(Number(f.uv.cycleCrc))
          ? round1(Number(f.uv.cycleCrc) * 100)
          : null
      })).filter((f) => f.uv > 0);

      const searchKeywords = (Array.isArray(raw.searchKeywords) ? raw.searchKeywords : []).slice(0, 15).map((k) => {
        const cr = Number(k?.clickRate?.value || 0);
        return {
          keyword: String(k?.seKeyword?.value || "").trim(),
          reveal_cnt: Math.max(0, Math.round(Number(k?.revealCnt?.value || 0))),
          uv: Math.max(0, Math.round(Number(k?.uv?.value || 0))),
          pv: Math.max(0, Math.round(Number(k?.pv?.value || 0))),
          ctr: cr <= 1 ? round2(cr * 100) : round2(cr)
        };
      }).filter((k) => k.keyword);

      const anomalies = [];
      if (raw.anomalyData && typeof raw.anomalyData === "object") {
        for (const pack of [
          raw.anomalyData.recent7OfferAnomalyData,
          raw.anomalyData.recent7ShopAnomalyDataPack,
          raw.anomalyData.recent1ShopAnomalyDataPack
        ]) {
          for (const entry of (Array.isArray(pack?.dataList) ? pack.dataList : [])) {
            if (entry?.message) {
              anomalies.push({ type: String(entry.type || "info"), message: String(entry.message) });
            }
          }
        }
      }

      const shopRank = raw.shopRank && raw.shopRank.rank?.value
        ? {
            cate1: String(raw.shopRank.cateLevel1Name?.value || ""),
            cate2: String(raw.shopRank.cateLevel2Name?.value || ""),
            layer: Number(raw.shopRank.mainCate1Layer?.value || 0),
            rank: Number(raw.shopRank.rank.value || 0)
          }
        : null;

      const latestMeta = {
        settled_date: String(raw.day || ""),
        synced_at: new Date().toISOString(),
        live_today: raw.liveToday ? {
          uv: Math.max(0, Math.round(Number(raw.liveToday?.uv?.value || 0))),
          pv: Math.max(0, Math.round(Number(raw.liveToday?.pv?.value || 0))),
          orders: Math.max(0, Math.round(Number(raw.liveToday?.payMordCnt?.value || 0))),
          buyers: Math.max(0, Math.round(Number(raw.liveToday?.payByrCnt?.value || 0))),
          gmv: round2(Number(raw.liveToday?.payAmt?.value || 0))
        } : null,
        live_yesterday: raw.liveYesterday ? {
          uv: Math.max(0, Math.round(Number(raw.liveYesterday?.uv?.value || 0))),
          pv: Math.max(0, Math.round(Number(raw.liveYesterday?.pv?.value || 0))),
          orders: Math.max(0, Math.round(Number(raw.liveYesterday?.payMordCnt?.value || 0))),
          buyers: Math.max(0, Math.round(Number(raw.liveYesterday?.payByrCnt?.value || 0))),
          gmv: round2(Number(raw.liveYesterday?.payAmt?.value || 0))
        } : null,
        peer_benchmark: normPeer(raw.peerIdx),
        flow_sources: flowSources,
        search_keywords: searchKeywords,
        anomalies: anomalies.slice(0, 6),
        shop_rank: shopRank
      };

      const snapshotsByDate = new Map();
      const statDates = Array.isArray(raw.statDates) ? raw.statDates : [];
      const tr = raw.trends || {};

      for (let i = 0; i < statDates.length; i++) {
        const dt = toBeijingDateStr(statDates[i]);
        if (!dt) continue;
        const uv = Math.max(0, Math.round(Number(tr.uv?.[i] ?? ((Number(raw.pcUv?.[i] || 0) + Number(raw.wlUv?.[i] || 0))))));
        const pv = Math.max(0, Math.round(Number(tr.pv?.[i] || 0)));
        const rawCtr = tr.clickRate?.[i];
        const reveal = Math.max(0, Math.round(Number(tr.revealCnt?.[i] || 0)));
        let ctr = 0;
        if (rawCtr !== undefined && rawCtr !== null && Number.isFinite(Number(rawCtr))) {
          const c = Number(rawCtr);
          ctr = c <= 1 ? round2(c * 100) : round2(c);
        } else if (reveal > 0) {
          ctr = round2((uv / reveal) * 100);
        }
        const gmv = round2(Number(tr.payAmt?.[i] || 0));
        const orders = Math.max(0, Math.round(Number(tr.payMordCnt?.[i] || 0)));
        const buyers = Math.max(0, Math.round(Number(tr.payByrCnt?.[i] || 0)));

        snapshotsByDate.set(dt, {
          stat_date: dt,
          uv,
          pv,
          reveal_cnt: reveal,
          ctr,
          inquiry_count: buyers,
          order_count: orders,
          gmv,
          items: [],
          meta: {}
        });
      }

      // Attach latest settled day's items & telemetry, and add today's live real-time snapshot if available
      const settledDate = String(raw.day || "");
      const todayDate = todayBeijingDateStr();
      const liveToday = raw.liveToday;
      const lastCtr = settledDate && snapshotsByDate.has(settledDate)
        ? snapshotsByDate.get(settledDate).ctr
        : 0;

      if (liveToday && todayDate && (!settledDate || todayDate > settledDate)) {
        const uv = Math.max(0, Math.round(Number(liveToday?.uv?.value || 0)));
        const pv = Math.max(0, Math.round(Number(liveToday?.pv?.value || 0)));
        const orders = Math.max(0, Math.round(Number(liveToday?.payMordCnt?.value || 0)));
        const buyers = Math.max(0, Math.round(Number(liveToday?.payByrCnt?.value || 0)));
        const gmv = round2(Number(liveToday?.payAmt?.value || 0));
        snapshotsByDate.set(todayDate, {
          stat_date: todayDate,
          uv,
          pv,
          reveal_cnt: 0,
          ctr: lastCtr,
          inquiry_count: buyers,
          order_count: orders,
          gmv,
          items,
          meta: latestMeta
        });
      } else if (settledDate && snapshotsByDate.has(settledDate)) {
        snapshotsByDate.get(settledDate).items = items;
        snapshotsByDate.get(settledDate).meta = latestMeta;
      }

      const snapshots = [...snapshotsByDate.values()].sort((a, b) => a.stat_date.localeCompare(b.stat_date));
      if (!snapshots.length) {
        throw Object.assign(new Error("生意参谋未返回近期趋势数据，请稍后重试。"), {
          statusCode: 502,
          code: "SYCM_EMPTY_DATA"
        });
      }

      return { snapshots, items_count: items.length, source: "sycm_live" };
    } finally {
      if (targetId) {
        try { await cdp.send("Target.closeTarget", { targetId }, undefined, 3000); } catch (_) {}
      }
      cdp.close();
    }
  }
}

module.exports = { Ali1688TrafficFetcher, toBeijingDateStr, normalizeAlibabaImageUrl, resolveShopProfileDir, readActiveCdpUrl, connectCdp };
