/** Seller metrics only. Never retain raw request parameters, full responses or buyer records. */
const { appError } = require("../kernel/errors");
const ENDPOINTS = new Map([
  ["mtop.alibaba.cbu.workdiordatareaderservice.getvaluesfromgateway", "work"],
  ["mtop.1688.trading.dataline.service", "orders"],
  ["mtop.1688.offermanage.offerlistquery", "offers"],
  ["mtop.1688.offermanagedetailqueryservice.getflowdatas", "flow"],
  ["mtop.alibaba.cbu.diag.query.item.task", "tasks"]
]);

const PROMOTION = new Map([
  ["/ai/digitalStaff/smartWarningSummary.html", "warnings"],
  ["/account/getAcctCanUseBalance.html", "balance"],
  ["/newIndex/lastDayCostDetail.html", "cost"],
  ["/index/diagnosis/cateAndShopFlowData.html", "industry"]
]);

function sellerRequest(url, postData) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.origin === "https://p4p.1688.com" && PROMOTION.has(parsed.pathname)) {
    return { kind: "promotion", filter: PROMOTION.get(parsed.pathname) };
  }
  if (parsed.origin !== "https://h5api.m.1688.com") return null;
  const match = /^\/h5\/([^/]+)\/1\.0\/?$/i.exec(parsed.pathname);
  const kind = match && ENDPOINTS.get(match[1].toLowerCase());
  if (!kind) return null;
  if (kind !== "orders" && kind !== "offers") return { kind };
  const params = new URLSearchParams(postData || parsed.search);
  let q;
  try { q = JSON.parse(params.get("data")); } catch { return null; }
  if (kind === "orders") return q?.serviceId === "OrderListDataLineService.sellerOrderStat" ? { kind } : null;
  if (!["valid", "all", "auditing", "expired"].includes(q?.showType) || q.lifePeriod !== "all" || q.isFromSearch !== false) return null;
  return { kind, filter: q.isSellOut === true ? "sold_out" : q.showType };
}

function checkMtopStatus(body) {
  const ret = body?.ret?.[0];
  if (/USER_VALIDATE|USER_CHECK|RGV587/.test(ret)) throw appError("请在店铺窗口完成验证。",409,"VERIFICATION_REQUIRED");
  if (/SESSION_EXPIRED|LOGIN_REQUIRED/.test(ret)) throw appError("请重新登录店铺。",409,"LOGIN_REQUIRED");
  if (/RATE_LIMIT|FLOW_LIMIT|TRAFFIC_LIMIT/.test(ret)) throw appError("平台限流，请稍后再试。",429,"RATE_LIMIT");
}

function parseSellerBody(raw) {
  if (typeof raw !== "string" || raw.length > 3000000) return null;
  const body = raw.trim().replace(/^[\w$]+\s*\(([\s\S]*)\)\s*;?$/, "$1");
  try { return JSON.parse(body); } catch { return null; }
}

function number(value, integer = true) {
  if (!["number", "string"].includes(typeof value) || !String(value).trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && (!integer || Number.isSafeInteger(n)) ? n : null;
}

function failed(node) {
  return !node || [node.success, node.susccess, node.info?.ok].some(x => x === false || x === "false")
    || Boolean(node.ErrorCode || node.localizedMessage || node.error?.code);
}

function workValue(data, group, key) {
  const item = data[group]?.values?.[key];
  if (failed(item) || failed(item.value)) return null;
  return item.value;
}

function imageUrl(value) {
  try {
    const url = new URL(String(value));
    if (/^https?:$/.test(url.protocol) && /(^|\.)alicdn\.com$|^img\.china\.alibaba\.com$/.test(url.hostname)) {
      return "https://" + url.hostname + url.pathname;
    }
  } catch {}
  return "";
}

const ORDER_FIELDS = {
  waitSellerSendGoodsCount: "shipping", waitSellerSendGoodsCountWillTimeout: "urgent",
  waitBuyerPayCount: "unpaid", urgeSendGoods: "urged", refundingCount: "refunds",
  waitBuyerReceiveCount: "receiving", waitSellerRatedCount: "rating"
};
const DAILY_FIELDS = { amount: "gmv", visitor: "uv", pv: "pv", order: "orders", buyer: "buyers" };
const METRICS = { "7天搜索曝光": "exposure", "30天GMV": "gmv", "30天买家数": "buyers", "销量": "sales" };

class SellerSnapshot {
  constructor() {
    this.groups = {};
    this.items = new Map();
  }

  part(id, section, value) {
    const key = String(id);
    if (!/^\d{1,24}$/.test(key) || (typeof id === "number" && !Number.isSafeInteger(id))) return;
    const row = this.items.get(key) || { offer_id: key };
    row[section] = value;
    this.items.set(key, row);
  }

  accept(request, response) {
    if (!request || failed(response)) return;
    if (request.kind === "promotion") {
      const d = response.data;
      if (response.info?.ok !== true || failed(d)) return;
      const values = {
        warnings: { warnings: d.warningCount, campaigns: d.exceptionCampaignCount },
        balance: { cash: d.acctCanUseBalance?.canUseCashBalance },
        cost: { cash_cost: d.isDelay === false ? d.yesterdayCashCost : null }
      };
      if (request.filter === "industry" && Array.isArray(d.resList)) {
        const list = d.resList.flatMap(x => {
          const date = String(x?.statDate || "");
          if (!/^\d{4}-?\d{2}-?\d{2}$/.test(date) || number(x.shopData) === null || number(x.cateData) === null) return [];
          return [{ date, shop: number(x.shopData), category: number(x.cateData), name: String(x.cate2Name || "").slice(0, 40) }];
        }).sort((a,b) => b.date.localeCompare(a.date));
        if (list.length) this.groups.industry = list[0];
      }
      for (const [key, raw] of Object.entries(values[request.filter] || {})) {
        const v = number(raw, false);
        if (v !== null) this.groups[key] = v;
      }
      return;
    }
    if (!Array.isArray(response.ret) || !/^SUCCESS::/.test(response.ret[0])) return;
    const data = response.data;
    if (failed(data)) return;
    const { kind, filter } = request;
    const groups = this.groups;
    if (kind === "orders" || kind === "work") {
      const counts = kind === "orders" ? data.data : workValue(data, "CDT_7vffcX", "GetWorkOrderData")?.tradeCnt;
      if (!failed(counts)) {
        for (const [key, name] of Object.entries(ORDER_FIELDS)) {
          const value = number(counts[key]);
          if (value !== null && (kind === "orders" || !Object.hasOwn(groups, name))) groups[name] = value;
        }
      }
      for (const [key, name] of [["queryDayDimension", "day"], ["queryHourDimension", "hour"]]) {
        const src = workValue(data, "CDT_3cjGp3", key)?.data;
        if (!src) continue;
        const result = {};
        for (const [field, metric] of Object.entries(DAILY_FIELDS)) {
          const pair = {};
          for (const period of ["current", "yesterday"]) {
            const raw = src[field]?.[period];
            if (name === "hour") {
              if (Array.isArray(raw) && raw.length) pair[period] = raw.slice(0, 24).map(v => number(v, metric !== "gmv"));
            } else {
              const v = number(raw, metric !== "gmv");
              if (v !== null) pair[period] = v;
            }
          }
          if (Object.keys(pair).length) result[metric] = pair;
        }
        if (Object.keys(result).length) groups[name] = result;
      }
    } else if (kind === "offers" && Array.isArray(data.items)) {
      const count = number(data.totalCount);
      if (count !== null) groups[filter] = count;
      for (const it of data.items) {
        if (!it || typeof it.subject !== "string") continue;
        // itemNumber is useful in operations, but must not authenticate a manual publish receipt.
        const itemNumber = typeof it.itemNumber === "string" || Number.isSafeInteger(it.itemNumber)
          ? String(it.itemNumber).trim() : "";
        const cargo = it.cargoNumber ?? it.cargo_number ?? it.cargoNo;
        const numberText = typeof cargo === "string" || Number.isSafeInteger(cargo) ? String(cargo).trim() : "";
        this.part(it.offerId, "product", {
          ...(itemNumber && itemNumber.length <= 80 ? { item_number: itemNumber } : {}),
          ...(numberText && numberText.length <= 80 ? { cargo_number: numberText } : {}),
          title: it.subject.slice(0, 240), image: imageUrl(it.size100x100URL || it.imgUrl),
          list_filter: filter, status: String(it.statusName || "").slice(0, 30), stock: number(it.availableStock),
          low_stock: it.isLowStock === true, price: number(it.unitPrice, false)
        });
      }
    } else if (kind === "flow" && data.data) {
      for (const [id, fields] of Object.entries(data.data)) {
        if (!Array.isArray(fields)) continue;
        const metrics = {};
        for (const field of fields) {
          if (!field || !Object.hasOwn(METRICS, field.fieldName)) continue;
          const name = METRICS[field.fieldName];
          metrics[name] = number(field.value, name !== "gmv");
        }
        if (Object.values(metrics).some(v => v !== null)) this.part(id, "metrics", metrics);
      }
    } else if (kind === "tasks" && data.data?.degraded === false) {
      for (const [id, task] of Object.entries(data.data.itemTaskMap || {})) {
        if (!Array.isArray(task?.taskList)) continue;
        const names = task.taskList.map(t => typeof t?.taskName === "string" ? t.taskName.trim().slice(0, 100) : "").filter(Boolean);
        this.part(id, "tasks", [...new Set(names)].slice(0, 30));
      }
    }
  }

  finish() {
    const items = [...this.items.values()].filter(row => row.product);
    if (!Object.keys(this.groups).length && !items.length) {
      throw Object.assign(new Error("未取得卖家数据，请检查店铺登录状态和工作台权限。"), { statusCode: 502, code: "SELLER_DATA_UNAVAILABLE" });
    }
    return { groups: this.groups, items };
  }
}

module.exports = { sellerRequest, parseSellerBody, checkMtopStatus, SellerSnapshot };
