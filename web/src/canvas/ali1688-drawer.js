import { preparePublishAssets } from "../ali1688/publish-assets.js";
import { categoryOptions,shopCategory } from "../ali1688/categories.js";
import { bindPublisher, createPublishDraft, productKeyOf, rememberPublisher, renderPublisher } from "../ali1688/publish.js";
import { api } from "./api.js";
import { safeUrl } from "./assets.js";
import { spawnImageUrlToCanvas, spawnProductWithShopTemplate } from "./canvas-engine.js";
import { hydrateDraftFromRecord, openFloatingIsland, openProductIntoDrawer, refreshProductList } from "./product-drawer.js";
import { esc, hideHoverPreview, showHoverPreview, store, toast } from "./store.js";

const CLOSE_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const CHECK_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>';
const BOX_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/></svg>';
const SEARCH_SVG = '<svg class="ico ico-sm fc-search-ico" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
const EXPAND_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>';
const SHRINK_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>';
const REFRESH_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
const TEMPLATE_SHOPS = ["", "恒光", "夜兰", "芙宁娜1", "晴光", "正樾"];

const aliState = {
  // Multi-shop hub
  shops: [],
  activeShopId: null,
  shopPopOpen: false,
  showConnect: false,
  connectMode: "qr", // "qr" | "cookie"
  connectName: "",
  connectCookies: "",
  quickShopId: null,
  ckShopId: null,
  qrShopId: null,
  qrDataUrl: "",
  cfgShopId: null,
  busy: false,

  // 1. Scheme A Sourcing
  wideSourcing: false,
  companies: [],
  company: null,
  targetUrl: "",
  maxProducts: 24,
  activeJob: null,
  products: [],
  selectedOfferKeys: new Set(),

  // 2. Multi-Shop Independent Publish
  widePublish: true,
  publisher: createPublishDraft(),
  publishTasks: [],

  // 3. Multi-Shop Traffic Manager
  wideTraffic: true,
  trafficTab: "own", // "own" | "comp"
  trafficDays: 7,
  trafficMetric: "uv", // "uv" | "gmv" | "reveal" | "pv" | "orders" | "ctr"
  trafficShopScope: "all", // "all" | shopId
  trafficFilter: "all", // "all" | "paid" | "low_ctr" | "rising"
  trafficSort: "uv", // "uv" | "pay_amt" | "reveal_cnt" | "ctr_asc"
  trafficCompareIds: new Set(),
  trafficOverview: null,
  showTrafficIngest: false,
  trafficSyncing: false
};

let jobPollTimer = null;
let qrPollTimer = null;
let pubPollTimer = null;
let interactionsInstalled = false;
let onClosePopoutCb = null;

export function configureAli1688({ onClosePopout } = {}) {
  if (typeof onClosePopout === "function") onClosePopoutCb = onClosePopout;
}

function safeQrSrc(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("data:image/")) return s;
  if (/^[A-Za-z0-9+/=]+$/.test(s) && s.length > 64) return `data:image/png;base64,${s}`;
  return safeUrl(s);
}

function statusMeta(loginStatus) {
  const s = String(loginStatus || "unknown");
  if (s === "online") return { cls: "ok", text: "在线" };
  if (s === "verification_required") return { cls: "warn", text: "需验证" };
  if (s === "login_required") return { cls: "warn", text: "未登录" };
  if (s === "offline") return { cls: "err", text: "离线" };
  return { cls: "", text: "待检" };
}

function shopById(id) {
  return aliState.shops.find(s => Number(s.id) === Number(id)) || null;
}

function selectedShop() {
  if (!aliState.shops.length) return null;
  return aliState.shops.find(s => s.id === aliState.activeShopId) || aliState.shops[0];
}

function syncActiveShopId() {
  if (!aliState.shops.length) { aliState.activeShopId = null; return; }
  if (!aliState.shops.some(s => s.id === aliState.activeShopId)) {
    const preferred = aliState.shops.find(s => s.login_status === "online") || aliState.shops[0];
    aliState.activeShopId = preferred.id;
  }
  if (!aliState.trafficCompareIds.size) {
    aliState.shops.slice(0, 5).forEach(s => aliState.trafficCompareIds.add(s.id));
  }
}

export function closeAli1688ShopPopover() {
  if (!aliState.shopPopOpen) return false;
  aliState.shopPopOpen = false;
  renderShopPopover();
  return true;
}

export function stopAli1688Polling() {
  if (jobPollTimer) { clearTimeout(jobPollTimer); jobPollTimer = null; }
  if (qrPollTimer) { clearTimeout(qrPollTimer); qrPollTimer = null; }
  if (pubPollTimer) { clearTimeout(pubPollTimer); pubPollTimer = null; }
}

export function syncPopPanelWidth() {
  const panel = document.getElementById("fcPopPanel");
  if (!panel) return;
  panel.classList.remove("is-med", "is-wide", "is-xwide");
  if (store.popTab === "ali1688") {
    panel.classList.add(aliState.wideSourcing ? "is-wide" : "is-med");
  } else if (store.popTab === "ali1688_publish") {
    panel.classList.add(aliState.widePublish ? "is-wide" : "is-med");
  } else if (store.popTab === "ali1688_traffic") {
    panel.classList.add(aliState.wideTraffic ? "is-xwide" : "is-med");
  }
}

function syncChromeBadges() {
  const total = aliState.shops.length;
  const online = aliState.shops.filter(s => s.login_status === "online").length;
  const hasWarn = aliState.shops.some(s => s.login_status === "verification_required" || s.login_status === "login_required");

  const topDot = document.getElementById("top1688Dot");
  const topTxt = document.getElementById("top1688ShopsTxt");
  if (topDot) topDot.className = "fc-ali-dot " + (online > 0 && !hasWarn ? "ok" : hasWarn ? "warn" : "");
  if (topTxt) topTxt.textContent = total ? `${online}/${total} 店在线` : "1688 店铺";

  const railDot = document.getElementById("rail1688Dot");
  if (railDot) {
    railDot.hidden = !total;
    railDot.className = "fc-rail-dot" + (hasWarn && online < total ? " is-warn" : "");
  }

  const runningPub = aliState.publishTasks.filter(t => t.status === "queued" || t.status === "running");
  const pausedPub = aliState.publishTasks.filter(t => t.status === "paused_human");
  const pubBadge = document.getElementById("rail1688PubBadge");
  if (pubBadge) {
    pubBadge.hidden = !runningPub.length;
    pubBadge.textContent = String(runningPub.length);
  }

  const qPill = document.getElementById("btnAli1688QueuePill");
  const qDot = document.getElementById("ali1688QueueDot");
  const qTxt = document.getElementById("ali1688QueueText");
  if (qPill && qDot && qTxt) {
    if (runningPub.length) {
      const shopIds = new Set(runningPub.map(t => t.shop_id));
      qPill.hidden = false;
      qPill.classList.add("is-active");
      qTxt.textContent = `1688 发品 · ${shopIds.size}店并行 (${runningPub.length})`;
    } else if (pausedPub.length) {
      qPill.hidden = false;
      qPill.classList.remove("is-active");
      qTxt.textContent = `1688 需验证 (${pausedPub.length})`;
    } else {
      qPill.hidden = true;
    }
  }

  const trDot = document.getElementById("rail1688TrafficDot");
  if (trDot) {
    const lowCtr = Number(aliState.trafficOverview?.summary?.low_ctr_count || 0);
    trDot.hidden = lowCtr <= 0;
  }
}

/* ==================== DATA LOADERS ==================== */
export async function refreshAli1688Shops() {
  const data = await api.get("/1688/shops", { skipHydrate: true });
  aliState.shops = Array.isArray(data?.shops) ? data.shops : [];
  syncActiveShopId();
  syncChromeBadges();
  renderAllAliViews();
  return aliState.shops;
}

export async function refreshAli1688Companies() {
  const data = await api.get("/1688/companies", { skipHydrate: true });
  aliState.companies = Array.isArray(data?.companies) ? data.companies : [];
  if (!aliState.company && aliState.companies.length) {
    aliState.company = aliState.companies[0];
    if (!aliState.targetUrl) aliState.targetUrl = aliState.companies[0].shop_url || "";
    if (!aliState.products.length) {
      await loadCompanyProducts(aliState.companies[0].id, { silent: true });
    }
  }
  renderAli1688Popout();
  return aliState.companies;
}

async function loadCompanyProducts(companyId, { silent = false } = {}) {
  try {
    const data = await api.get(`/1688/companies/${encodeURIComponent(companyId)}/products`, { skipHydrate: true });
    if (data?.company) {
      aliState.company = data.company;
      aliState.targetUrl = data.company.shop_url || aliState.targetUrl;
    }
    aliState.products = Array.isArray(data?.products) ? data.products : [];
    aliState.selectedOfferKeys.clear();
    renderAli1688Popout();
  } catch (err) {
    if (!silent) toast(err.message || "加载公司商品失败", "warn");
  }
}

export async function refreshAli1688PublishTasks() {
  try {
    const data = await api.get("/1688/publish-tasks?limit=120", { skipHydrate: true });
    aliState.publishTasks = Array.isArray(data?.tasks) ? data.tasks : [];
    syncChromeBadges();
    renderAli1688PublishPopout();
    const active = aliState.publishTasks.some(t => t.status === "queued" || t.status === "running");
    if (active && !pubPollTimer && !store.disposed) {
      pubPollTimer = setTimeout(async () => {
        pubPollTimer = null;
        await refreshAli1688PublishTasks();
        await refreshAli1688Shops().catch(() => {});
      }, 1500);
    }
  } catch (_) {}
}

export async function refreshAli1688Traffic() {
  try {
    const params = new URLSearchParams({ days: String(aliState.trafficDays) });
    if (aliState.trafficShopScope !== "all") params.set("shop_id", String(aliState.trafficShopScope));
    const data = await api.get("/1688/traffic/overview?" + params.toString(), { skipHydrate: true });
    aliState.trafficOverview = data || null;
    syncChromeBadges();
    renderAli1688TrafficPopout();
  } catch (err) {
    if (store.popTab === "ali1688_traffic") toast(err.message || "加载流量数据失败", "warn");
  }
}

export async function loadAli1688Initial() {
  try {
    await Promise.all([
      refreshAli1688Shops(),
      refreshAli1688Companies(),
      refreshAli1688PublishTasks(),
      refreshAli1688Traffic()
    ]);
  } catch (_) {}
}

export function openPublishForProduct(platform, platformId) {
  const key = `${String(platform || "temu").toLowerCase()}:${String(platformId || "")}`;
  aliState.publisher.focus = platformId ? key : "";
  aliState.publisher.scope = "all";
  if (platformId) {
    aliState.publisher.targets.clear();
    aliState.publisher.mode = "draft";
  }
  store.popTab = "ali1688_publish";
  syncPopPanelWidth();
  const panel = document.getElementById("fcPopPanel");
  if (panel) panel.hidden = false;
  document.querySelectorAll("[data-pop-tab]").forEach(b => b.classList.toggle("active", b.dataset.popTab === "ali1688_publish"));
  ["sidePanelProducts", "sidePanelTemplates", "sidePanelScenes", "sidePanelBoards", "sidePanelAli1688", "sidePanelAli1688Traffic"]
    .forEach(id => { const el = document.getElementById(id); if (el) el.hidden = true; });
  const pubEl = document.getElementById("sidePanelAli1688Publish");
  if (pubEl) {
    pubEl.hidden = false;
    const list = pubEl.querySelector(".fc-ali-pub-scroll");
    if (list && platformId) list.scrollTop = 0;
  }
  refreshAli1688PublishTasks();
  renderAli1688PublishPopout();
}

function renderAllAliViews() {
  renderShopPopover();
  if (store.popTab === "ali1688") renderAli1688Popout();
  else if (store.popTab === "ali1688_publish") renderAli1688PublishPopout();
  else if (store.popTab === "ali1688_traffic") renderAli1688TrafficPopout();
}

/* ==================== MULTI-SHOP DIRECT QR / COOKIE LOGIN POPOVER ==================== */
function renderShopPopover() {
  const pop = document.getElementById("ali1688ShopPopover");
  if (!pop) return;
  if (!aliState.shopPopOpen) { pop.hidden = true; return; }
  pop.hidden = false;

  const showQuick = aliState.showConnect || aliState.shops.length === 0;
  const quickQrActive = Boolean(aliState.quickShopId && aliState.qrShopId === aliState.quickShopId && aliState.qrDataUrl);
  const connectBox = showQuick ? `
    <div class="fc-ali-box">
      <div class="fc-seg-mini">
        <button type="button" class="${aliState.connectMode === "qr" ? "active" : ""}" data-ali-connect-mode="qr">扫码登录</button>
        <button type="button" class="${aliState.connectMode === "cookie" ? "active" : ""}" data-ali-connect-mode="cookie">粘贴 Cookie</button>
      </div>
      <input id="ali1688ConnectName" class="fc-field-inp fc-search-in plain" type="text" maxlength="60" value="${esc(aliState.connectName)}" placeholder="店铺备注名（可选，留空自动命名）">
      ${aliState.connectMode === "qr" ? `
        ${quickQrActive ? `
          <div class="fc-ali-qr">
            <img src="${esc(aliState.qrDataUrl)}" alt="1688 登录二维码">
            <div class="fc-ali-row" style="font-size:11px;">
              <span>请用 1688 App 扫码确认登录</span>
              <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-quick-qr="1" ${aliState.busy ? "disabled" : ""}>刷新</button>
            </div>
          </div>
        ` : `
          <div class="fc-ali-acts">
            <button class="fc-grad-btn fc-ali-mini-btn" style="flex:1;" type="button" data-ali-quick-qr="1" ${aliState.busy ? "disabled" : ""}>${aliState.busy ? "正在获取二维码…" : "生成 1688 登录二维码"}</button>
            ${aliState.shops.length ? '<button class="fc-chip-btn fc-ali-mini-btn" type="button" data-ali-toggle-new="1">取消</button>' : ""}
          </div>
        `}
      ` : `
        <form id="ali1688QuickCookieForm" class="fc-ali-box" style="padding:0;border:0;background:transparent;">
          <textarea id="ali1688ConnectCookies" class="fc-ali-ck-in" rows="3" placeholder="直接粘贴 1688 Cookie（Header 文本或 JSON 数组）" required>${esc(aliState.connectCookies)}</textarea>
          <div class="fc-ali-acts">
            <button class="fc-grad-btn fc-ali-mini-btn" style="flex:1;" type="submit" ${aliState.busy ? "disabled" : ""}>${aliState.busy ? "正在导入验态…" : "导入 Cookie 并登录"}</button>
            ${aliState.shops.length ? '<button class="fc-chip-btn fc-ali-mini-btn" type="button" data-ali-toggle-new="1">取消</button>' : ""}
          </div>
        </form>
      `}
    </div>
  ` : "";

  const rows = aliState.shops.length ? aliState.shops.map(s => {
    const st = statusMeta(s.login_status);
    const cfg = s.publish_config || {};
    const remain = Math.max(0, Number(cfg.album_capacity || 500) - Number(cfg.album_used || 0));
    const isSel = s.id === aliState.activeShopId;
    const isCk = aliState.ckShopId === s.id;
    const isQr = aliState.qrShopId === s.id && aliState.qrDataUrl && aliState.quickShopId !== s.id;
    const isCfg = aliState.cfgShopId === s.id;

    return `
      <div class="fc-ali-shop ${isSel ? "selected" : ""}">
        <div class="fc-ali-shop-top" data-ali-pick-shop="${s.id}">
          <div class="fc-ali-row" style="min-width:0;flex:1;">
            <span class="fc-ali-dot" style="background:${esc(cfg.accent_color || "#e58352")}"></span>
            <div class="fc-ali-shop-name">
              <strong>${esc(s.name)}</strong>
              <span class="fc-ali-user">${esc(s.login_username || s.shop_key)} · 相册余 ${remain}/${cfg.album_capacity || 500}</span>
            </div>
          </div>
          <span class="fc-ali-badge ${st.cls}"><span class="fc-ali-dot ${st.cls}"></span>${esc(st.text)}</span>
        </div>
        <div class="fc-ali-acts">
          <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-shop-act="qr" data-shop-id="${s.id}">扫码</button>
          <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-shop-act="ck" data-shop-id="${s.id}">Cookie</button>
          <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-shop-act="cfg" data-shop-id="${s.id}">发品模板</button>
          <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-shop-act="status" data-shop-id="${s.id}" title="校验登录态">${REFRESH_SVG}</button>
          <button type="button" class="fc-chip-btn fc-ali-mini-btn danger" data-ali-shop-act="del" data-shop-id="${s.id}" title="删除店铺">${CLOSE_SVG}</button>
        </div>
        ${isCk ? `
          <form class="fc-ali-box fc-ali-ck-form" data-shop-id="${s.id}">
            <textarea class="fc-ali-ck-in" rows="3" placeholder="粘贴 1688 Cookie Header 或 JSON 数组" required></textarea>
            <div class="fc-ali-acts">
              <button type="submit" class="fc-grad-btn fc-ali-mini-btn" ${aliState.busy ? "disabled" : ""}>导入并验态</button>
              <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-shop-act="reset" data-shop-id="${s.id}">清空旧态</button>
              <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-close-sub="1">取消</button>
            </div>
          </form>
        ` : ""}
        ${isQr ? `
          <div class="fc-ali-qr">
            <img src="${esc(aliState.qrDataUrl)}" alt="1688 登录二维码">
            <div class="fc-ali-row" style="font-size:11px;">
              <span>1688 App 扫码</span>
              <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-close-sub="1">关闭</button>
            </div>
          </div>
        ` : ""}
        ${isCfg ? `
          <form class="fc-ali-box fc-ali-cfg-form" data-shop-id="${s.id}">
            <div class="fc-ali-row">
              <select class="fc-field-inp fc-island-cell" name="template_shop" style="flex:1;" title="匹配主图套版店铺">
                ${TEMPLATE_SHOPS.map(ts => `<option value="${esc(ts)}" ${cfg.template_shop === ts ? "selected" : ""}>${ts ? `套版：${ts}` : "不绑定套版店"}</option>`).join("")}
              </select>
              <select class="fc-field-inp fc-island-cell" name="default_cat_id" aria-label="默认类目" style="max-width:140px;">${categoryOptions(shopCategory(s),"不设默认类目")}</select>
            </div>
            <input class="fc-field-inp fc-island-cell" name="send_address" value="${esc(cfg.send_address || "")}" placeholder="发货地址 / ID（如 浙江义乌 907932049）">
            <div class="fc-ali-row">
              <input class="fc-field-inp fc-island-cell" name="freight_template" value="${esc(cfg.freight_template || "")}" placeholder="运费模板" style="flex:1;">
              <input class="fc-field-inp fc-island-cell" name="user_category" value="${esc(cfg.user_category || "")}" placeholder="店铺分类" style="flex:1;">
            </div>
            <div class="fc-ali-acts">
              <button type="submit" class="fc-grad-btn fc-ali-mini-btn">保存模板</button>
              <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-close-sub="1">收起</button>
            </div>
          </form>
        ` : ""}
      </div>
    `;
  }).join("") : "";

  pop.innerHTML = `
    <div class="fc-ali-shop-pop-head">
      <strong>1688 店铺登录</strong>
      <div class="fc-ali-row">
        ${aliState.shops.length ? `<button type="button" class="fc-grad-btn fc-ali-mini-btn" data-ali-toggle-new="1">${aliState.showConnect ? "收起" : "+ 扫码 / Cookie"}</button>` : ""}
        <button type="button" class="fc-chip-btn fc-sq-btn" style="width:24px;height:24px;border-radius:7px;" data-ali-close-shop-pop="1">${CLOSE_SVG}</button>
      </div>
    </div>
    ${connectBox}
    ${rows ? `<div class="fc-ali-shop-scroll">${rows}</div>` : ""}
  `;
}

/* ==================== 1. SCHEME A: 1688 SOURCING POP-OUT ==================== */
export function renderAli1688Popout() {
  const el = document.getElementById("sidePanelAli1688");
  if (!el) return;
  syncPopPanelWidth();
  const focused = el.contains(document.activeElement) ? document.activeElement.id : "";
  const shop = selectedShop();
  const st = statusMeta(shop?.login_status);
  const co = aliState.company;
  const isRunning = aliState.activeJob?.status === "running" || aliState.busy;
  const selCount = aliState.selectedOfferKeys.size;

  const jobBanner = (() => {
    const job = aliState.activeJob;
    if (!job) return "";
    if (job.status === "running") {
      const m = { queued: "排队中…", connecting: "连接店铺…", fetching_page: "抓取新品中…" };
      return `<div class="fc-ali-banner running"><span>${esc(m[job.progress?.stage] || "采集中…")}</span></div>`;
    }
    if (job.status === "paused_human" || job.status === "failed") {
      return `
        <div class="fc-ali-banner err">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(job.error_message || "")}">${esc(job.error_message || "需登录或滑块验证")}</span>
          ${job.status === "paused_human" ? `<button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-open-shop-pop="1">去验证</button>` : ""}
        </div>
      `;
    }
    return "";
  })();

  const coStrip = co ? (() => {
    const m = co.metrics || {};
    const sub = [co.location, m.tp_years, m.repeat_rate, m.rep_gmv_30d ? `30日GMV ${m.rep_gmv_30d}` : ""].filter(Boolean).join(" · ");
    const href = safeUrl(co.shop_url);
    return `
      <div class="fc-ali-co-strip">
        <div style="min-width:0;flex:1;">
          ${href ? `<a class="fc-ali-co-title" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(co.company_name || co.shop_url)}</a>` : `<span class="fc-ali-co-title">${esc(co.company_name || "")}</span>`}
          ${sub ? `<div class="fc-ali-co-sub">${esc(sub)}</div>` : ""}
        </div>
        <span class="fc-ali-badge">${aliState.products.length || Number(co.product_count || 0)} 款</span>
      </div>
    `;
  })() : "";

  const gridHtml = aliState.products.length ? aliState.products.map((p, idx) => {
    const img = safeUrl(p.image_url || p.main_image_url || (Array.isArray(p.gallery_image_urls) ? p.gallery_image_urls[0] : ""));
    const key = String(p.offer_id || idx);
    const checked = aliState.selectedOfferKeys.has(key);
    const rawPrice = String(p.price ?? p.price_text ?? "").trim().replace(/^[¥￥]+/, "");
    const price = rawPrice ? `¥${esc(rawPrice)}` : "议价";
    const moqText = p.moq ? `起订${p.moq}` : (p.booked_count || "");
    const sub = [p.gmt_create ? String(p.gmt_create).slice(5, 10) : "", moqText].filter(Boolean).join(" · ");
    return `
      <div class="fc-ali-vcard ${checked ? "is-sel" : ""}" data-ali-prod-idx="${idx}" draggable="${img ? "true" : "false"}" data-drag-src="${esc(img)}" data-drag-title="${esc(p.title || "1688 商品")}" ${img ? `data-hover-src="${esc(img)}" data-hover-label="${esc(price + " · " + (p.title || ""))}"` : ""}>
        <div class="fc-ali-vthumb">
          <div class="fc-ali-vnoimg">${img ? "加载中" : "无图"}</div>
          ${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
          <span class="fc-ali-vprice">${price}</span>
          <button type="button" class="fc-ali-vchk" data-ali-toggle-sel="${esc(key)}" title="多选入画">${CHECK_SVG}</button>
          <div class="fc-ali-vhover">
            ${img ? `<button type="button" class="fc-grad-btn fc-ali-vbtn" data-ali-spawn="${idx}" title="加入画布">+ 画布</button>` : ""}
            <button type="button" class="fc-ali-vbtn dark" data-ali-to-island="${idx}" title="载入悬浮商品岛">${BOX_SVG}</button>
          </div>
        </div>
        <div class="fc-ali-vmeta">
          <div class="fc-ali-vtitle" title="${esc(p.title || "")}">${esc(p.title || p.offer_id || "未命名")}</div>
          <div class="fc-ali-vfoot">
            <span class="fc-ali-vmprice">${price}</span>
            <span class="fc-ali-vsub">${esc(sub || "1688 货源")}</span>
          </div>
        </div>
      </div>
    `;
  }).join("") : `<div class="fc-empty-note" style="grid-column:1/-1;">${isRunning ? "正在抓取工厂新品…" : "粘贴 1688 店铺主页 URL 开始采货"}</div>`;

  el.innerHTML = `
    <div class="fc-ali-head-col">
      <form id="ali1688ScrapeForm" class="fc-ali-row">
        <div class="fc-search-wrap">
          ${SEARCH_SVG}
          <input id="ali1688UrlInput" class="fc-field-inp fc-search-in" type="url" value="${esc(aliState.targetUrl)}" placeholder="粘贴 1688 店铺主页 URL…" required>
        </div>
        <button id="ali1688ScrapeBtn" class="fc-grad-btn fc-txt-btn" style="font-weight:650;flex-shrink:0;" type="submit" ${isRunning ? "disabled" : ""}>${isRunning ? "采集中" : "采集"}</button>
      </form>
      <div class="fc-ali-row between">
        <div class="fc-ali-chips-strip">
          ${aliState.companies.slice(0, 8).map(c => `
            <button type="button" class="fc-ali-pill-chip ${co?.id === c.id ? "active" : ""}" data-ali-co-id="${c.id}" title="${esc(c.company_name || c.shop_url)}">${esc((c.company_name || c.shop_url).slice(0, 7))}</button>
          `).join("")}
        </div>
        <div class="fc-ali-row" style="flex-shrink:0;">
          <button type="button" class="fc-ali-badge ${st.cls}" data-ali-open-shop-pop="1" title="切换采集店铺 / 扫码">
            <span class="fc-ali-dot ${st.cls}"></span><span>${esc(shop ? shop.name.slice(0, 5) : st.text)}</span>
          </button>
          <button type="button" class="fc-chip-btn fc-sq-btn" style="width:26px;height:26px;border-radius:8px;" data-ali-wide="sourcing" title="${aliState.wideSourcing ? "收窄" : "展开宽视图"}">${aliState.wideSourcing ? SHRINK_SVG : EXPAND_SVG}</button>
          <button type="button" class="fc-chip-btn fc-sq-btn" style="width:26px;height:26px;border-radius:8px;" data-close-pop="1" title="关闭">${CLOSE_SVG}</button>
        </div>
      </div>
    </div>
    ${jobBanner}
    ${coStrip}
    <div class="fc-ali-vscroll"><div class="fc-ali-vgrid">${gridHtml}</div></div>
    ${selCount > 0 ? `
      <div class="fc-ali-foot">
        <span style="font-size:12px;color:var(--text-2);">已选 <b class="fc-mono" style="color:var(--accent-copper);">${selCount}</b> 款</span>
        <div class="fc-ali-row">
          <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-clear-sel="1">取消</button>
          <button type="button" class="fc-grad-btn fc-ali-mini-btn" data-ali-batch-spawn="1">批量入画</button>
        </div>
      </div>
    ` : ""}
  `;

  if (focused) {
    const next = document.getElementById(focused);
    if (next && typeof next.focus === "function") next.focus();
  }
}

/* ==================== 2. MULTI-SHOP INDEPENDENT PUBLISH MATRIX ==================== */
function buildPublishableProducts() {
  const list = [];
  const seen = new Set();
  const d = store.productDraft;
  if (d && d.platform_id) {
    const k = productKeyOf(d);
    seen.add(k);
    list.push({
      platform: d.platform || "temu",
      platform_id: d.platform_id, version: d.version,
      dirty: Boolean(d.dirty),
      product_name: d.product_name || "未命名商品",
      thumb: safeUrl(d.main_image_url || d.gallery_image_urls?.[0] || ""),
      img_count: (d.gallery_image_urls || []).length,
      sku_count: (d.sku || []).length
    });
  }
  for (const p of (store.products || [])) {
    const k = productKeyOf(p);
    if (!p.platform_id || seen.has(k)) continue;
    seen.add(k);
    list.push({
      platform: p.platform || "temu",
      platform_id: p.platform_id, version: p.version,
      product_name: p.product_name || "未命名商品",
      thumb: safeUrl(p.main_image_url || p.gallery_image_urls?.[0] || ""),
      img_count: Number(p.gallery_count ?? (Array.isArray(p.gallery_image_urls) ? p.gallery_image_urls.length : 0)),
      sku_count: Number(p.sku_count ?? (Array.isArray(p.sku) ? p.sku.length : 0))
    });
  }
  const focus = list.findIndex(p => productKeyOf(p) === aliState.publisher.focus);
  if (focus > 0) list.unshift(...list.splice(focus, 1));
  return list.slice(0, 50);
}

function publishData() {
  return { products: buildPublishableProducts(), shops: aliState.shops, publishTasks: aliState.publishTasks };
}

export function renderAli1688PublishPopout() {
  const el = document.getElementById("sidePanelAli1688Publish");
  if (!el) return;
  syncPopPanelWidth();
  const restore = rememberPublisher(el);
  el.innerHTML = renderPublisher(aliState.publisher, publishData(), {
    esc, safeUrl,
    controls: `<button type="button" data-ali-wide="publish" aria-label="展开或收窄">${aliState.widePublish ? SHRINK_SVG : EXPAND_SVG}</button>
      <button type="button" data-close-pop="1" aria-label="关闭">${CLOSE_SVG}</button>`
  });
  restore();
}

/* ==================== 3. MULTI-SHOP TRAFFIC MANAGER ==================== */
function renderMiniSpark(vals, color) {
  if (!Array.isArray(vals) || vals.length < 2) return "";
  const max = Math.max(...vals, 1), min = Math.min(...vals);
  const span = Math.max(1, max - min);
  const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * 52).toFixed(1)},${(17 - ((v - min) / span) * 13).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 52 19" style="width:52px;height:19px;flex-shrink:0;"><polyline fill="none" stroke="${esc(color)}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
}

const METRIC_META = {
  uv: { label: "访客 UV", field: "series_uv", unit: "", prefix: "", fmt: v => Math.round(v).toLocaleString() },
  gmv: { label: "成交 GMV", field: "series_gmv", unit: "", prefix: "¥", fmt: v => "¥" + (v >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.round(v)) },
  reveal: { label: "展现曝光", field: "series_reveal", unit: "", prefix: "", fmt: v => v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v)) },
  pv: { label: "浏览 PV", field: "series_pv", unit: "", prefix: "", fmt: v => Math.round(v).toLocaleString() },
  orders: { label: "支付订单", field: "series_orders", unit: "单", prefix: "", fmt: v => String(Math.round(v)) },
  ctr: { label: "点击率 CTR", field: "series_ctr", unit: "%", prefix: "", fmt: v => Number(v).toFixed(1) + "%" }
};

function fmtDeltaPill(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "";
  const n = Number(v);
  const cls = n > 0 ? "up" : n < 0 ? "dn" : "flat";
  return `<span class="fc-delta ${cls}">${n > 0 ? "+" : ""}${n.toFixed(1)}%</span>`;
}

function renderMultiShopOverlayChart(ov) {
  const labels = ov.labels || [];
  const allShops = ov.shops || [];
  if (!labels.length || !allShops.length) return "";
  const mKey = METRIC_META[aliState.trafficMetric] ? aliState.trafficMetric : "uv";
  const meta = METRIC_META[mKey];
  const chosen = aliState.trafficShopScope === "all"
    ? allShops.filter(s => aliState.trafficCompareIds.has(s.shop_id))
    : allShops;
  const list = chosen.length ? chosen : [allShops[0]];
  const getSer = (s) => Array.isArray(s[meta.field]) ? s[meta.field] : (s.series || []);
  const flat = list.flatMap(getSer);
  const maxRaw = Math.max(...flat, mKey === "ctr" ? 1 : 5);
  const max = maxRaw * 1.18;
  const min = 0;
  const span = Math.max(0.01, max - min);
  const W = 760, H = 166, padL = 48, padR = 20, padT = 20, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xAt = (i, len) => padL + (len > 1 ? (i / (len - 1)) * plotW : plotW / 2);
  const yAt = (v) => padT + plotH - ((v - min) / span) * plotH;

  return `
    <div class="fc-ali-chart-box">
      <div class="fc-ali-row between wrap">
        <div class="fc-ali-row wrap" style="gap:4px;">
          ${Object.entries(METRIC_META).map(([k, cfg]) => `
            <button type="button" class="fc-ali-pill-chip ${mKey === k ? "active-soft" : ""}" style="height:22px;padding:0 8px;font-size:10.5px;" data-ali-tr-metric="${k}">${cfg.label}</button>
          `).join("")}
        </div>
        ${aliState.trafficShopScope === "all" && allShops.length > 1 ? `
          <div class="fc-ali-row wrap">
            ${allShops.map(s => {
              const on = aliState.trafficCompareIds.has(s.shop_id);
              return `<button type="button" class="fc-ali-pill-chip ${on ? "active-soft" : ""}" style="height:20px;padding:0 7px;font-size:10px;" data-ali-tr-cmp="${s.shop_id}"><span class="fc-ali-dot" style="background:${esc(s.accent_color)};"></span>${esc(s.name)}</button>`;
            }).join("")}
          </div>
        ` : `<span style="font-size:11px;color:var(--text-3);">${esc(list[0].name)} · ${labels.length}日走势</span>`}
      </div>
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:158px;overflow:visible;display:block;">
        <defs>
          <linearGradient id="fcTrAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${esc(list[0]?.accent_color || "#e58352")}" stop-opacity="0.24"/>
            <stop offset="100%" stop-color="${esc(list[0]?.accent_color || "#e58352")}" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${[0, 0.5, 1].map(r => {
          const val = min + r * span;
          const y = yAt(val).toFixed(1);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.08)" stroke-dasharray="${r === 0 ? "0" : "3 3"}"/>
            <text x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end" fill="#8890a4" font-size="10" font-family="monospace">${esc(meta.fmt(val))}</text>
          `;
        }).join("")}
        ${list.map(s => {
          const ser = getSer(s);
          const pts = ser.map((v, i) => ({ x: xAt(i, ser.length), y: yAt(v), v, dt: labels[i] || "" }));
          const line = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          const area = pts.length ? `${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} ${line} ${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)}` : "";
          const showPointLabels = list.length === 1 && pts.length <= 10;
          return `
            ${list.length === 1 && area ? `<polygon points="${area}" fill="url(#fcTrAreaGrad)"/>` : ""}
            <polyline points="${line}" fill="none" stroke="${esc(s.accent_color)}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
            ${pts.map(p => `
              <g>
                <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="var(--bg-surface-solid)" stroke="${esc(s.accent_color)}" stroke-width="2">
                  <title>${esc(s.name)} ${esc(p.dt)} ${meta.label}: ${esc(meta.fmt(p.v))}</title>
                </circle>
                ${showPointLabels ? `<text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="10" font-family="monospace">${esc(meta.fmt(p.v))}</text>` : ""}
              </g>
            `).join("")}
          `;
        }).join("")}
        ${labels.map((dt, i) => {
          const step = labels.length > 10 ? 5 : 1;
          if (i % step !== 0 && i !== labels.length - 1) return "";
          const x = xAt(i, labels.length);
          return `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="#8890a4" font-size="10.5" font-family="monospace">${dt.slice(5)}</text>`;
        }).join("")}
      </svg>
    </div>
  `;
}

export function renderAli1688TrafficPopout() {
  const el = document.getElementById("sidePanelAli1688Traffic");
  if (!el) return;
  syncPopPanelWidth();
  const ov = aliState.trafficOverview || {
    days: aliState.trafficDays, labels: [], summary: { uv: 0, pv: 0, reveal_cnt: 0, ctr: 0, inquiry_count: 0, order_count: 0, gmv: 0, has_data: false },
    shops: [], items: [], flow_sources: [], search_keywords: [], anomalies: [], competitor_calendar: [], competitor_offers: []
  };
  const sum = ov.summary || {};
  const peer = ov.peer_benchmark || {};
  const scopeShop = aliState.trafficShopScope === "all" ? null : shopById(aliState.trafficShopScope);
  const rawItems = ov.items || [];
  const filteredItems = rawItems.filter(it => {
    if (aliState.trafficFilter === "paid") return Number(it.pay_amt || 0) > 0 || Number(it.pay_count || 0) > 0;
    if (aliState.trafficFilter === "low_ctr") return it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5;
    if (aliState.trafficFilter === "rising") return it.uv_delta_pct !== null && it.uv_delta_pct > 0;
    return true;
  });
  const items = [...filteredItems].sort((a, b) => {
    if (aliState.trafficSort === "pay_amt") return (b.pay_amt - a.pay_amt) || (b.pay_count - a.pay_count);
    if (aliState.trafficSort === "reveal_cnt") return (b.reveal_cnt - a.reveal_cnt) || (b.uv - a.uv);
    if (aliState.trafficSort === "ctr_asc") return (a.ctr || 999) - (b.ctr || 999);
    return (b.uv - a.uv) || (b.pay_amt - a.pay_amt);
  });

  const ingestBox = aliState.showTrafficIngest ? `
    <form id="ali1688TrafficIngestForm" class="fc-ali-box">
      <div class="fc-ali-row">
        <select class="fc-field-inp fc-island-cell" name="shop_id" style="flex:1;">
          ${aliState.shops.map(s => `<option value="${s.id}" ${Number(aliState.trafficShopScope) === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
        </select>
        <input class="fc-field-inp fc-island-cell" type="date" name="stat_date" value="${new Date().toISOString().slice(0, 10)}" style="width:126px;">
      </div>
      <div class="fc-ali-row">
        <input class="fc-field-inp fc-island-cell" type="number" min="0" name="uv" placeholder="访客 UV" required style="flex:1;">
        <input class="fc-field-inp fc-island-cell" type="number" min="0" max="100" step="0.01" name="ctr" placeholder="CTR%" style="width:74px;">
        <input class="fc-field-inp fc-island-cell" type="number" min="0" name="inquiry_count" placeholder="买家" style="width:68px;">
        <input class="fc-field-inp fc-island-cell" type="number" min="0" step="0.01" name="gmv" placeholder="GMV¥" style="width:84px;">
      </div>
      <div class="fc-ali-acts">
        <button type="submit" class="fc-grad-btn fc-ali-mini-btn">录入流量快照</button>
        <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-toggle-ingest="1">收起</button>
      </div>
    </form>
  ` : "";

  const lt = ov.live_today;
  const ly = ov.live_yesterday;
  const rank = ov.shop_rank;
  const liveBar = lt ? `
    <div class="fc-ali-live-bar">
      <div class="fc-ali-live-metrics">
        <span style="display:inline-flex;align-items:center;gap:5px;font-weight:700;color:var(--ok);"><span class="fc-ali-dot ok"></span>今日实时</span>
        <span class="fc-ali-live-item">访客 <b>${Number(lt.uv || 0).toLocaleString()}</b>${ly ? `<small>昨${ly.uv}</small>` : ""}</span>
        <span class="fc-ali-live-item">浏览 <b>${Number(lt.pv || 0).toLocaleString()}</b>${ly ? `<small>昨${ly.pv}</small>` : ""}</span>
        <span class="fc-ali-live-item">订单 <b>${Number(lt.orders || 0).toLocaleString()}</b>${ly ? `<small>昨${ly.orders}</small>` : ""}</span>
        <span class="fc-ali-live-item">成交 <b style="color:var(--accent-copper);">¥${Number(lt.gmv || 0).toLocaleString()}</b>${ly ? `<small>昨¥${ly.gmv}</small>` : ""}</span>
      </div>
      ${rank ? `<span class="fc-ali-badge">${esc(rank.cate2 || rank.cate1)} · 第 ${rank.rank} 名</span>` : ""}
    </div>
  ` : "";

  const anomBar = (ov.anomalies || []).length ? `
    <div class="fc-ali-anom-strip">
      ${ov.anomalies.slice(0, 4).map(a => `<span class="fc-ali-anom-pill">⚠ ${esc(a.message)}</span>`).join("")}
    </div>
  ` : "";

  const paidCount = rawItems.filter(it => Number(it.pay_amt || 0) > 0 || Number(it.pay_count || 0) > 0).length;
  const lowCtrCount = rawItems.filter(it => it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5).length;
  const risingCount = rawItems.filter(it => it.uv_delta_pct !== null && it.uv_delta_pct > 0).length;

  const flowSources = ov.flow_sources || [];
  const keywords = ov.search_keywords || [];
  const intelDeck = (flowSources.length || keywords.length) ? `
    <div class="fc-ali-intel-grid">
      <div class="fc-ali-intel-card">
        <div class="fc-ali-intel-head"><span>流量渠道构成</span><span class="fc-mono" style="font-size:10.5px;color:var(--text-3);">无线端 Top</span></div>
        ${flowSources.length ? flowSources.slice(0, 6).map(f => `
          <div class="fc-ali-src-row">
            <div class="fc-ali-src-meta">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.name)}</span>
              <span class="fc-mono" style="flex-shrink:0;"><b>${f.uv}</b> UV · ${f.share_pct}% ${fmtDeltaPill(f.delta_pct)}</span>
            </div>
            <div class="fc-ali-src-bar"><div class="fc-ali-src-fill" style="width:${Math.max(4, Math.min(100, f.share_pct))}%"></div></div>
          </div>
        `).join("") : '<div class="fc-empty-note" style="padding:12px;">暂无渠道构成</div>'}
      </div>
      <div class="fc-ali-intel-card">
        <div class="fc-ali-intel-head"><span>进店热搜关键词</span><span class="fc-mono" style="font-size:10.5px;color:var(--text-3);">Top ${keywords.length}</span></div>
        ${keywords.length ? `
          <table class="fc-ali-kw-tbl">
            <thead><tr><th>搜索词</th><th class="num">展现</th><th class="num">访客</th><th class="num">CTR</th></tr></thead>
            <tbody>
              ${keywords.slice(0, 6).map(k => `
                <tr>
                  <td style="max-width:165px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(k.keyword)}">${esc(k.keyword)}</td>
                  <td class="num">${k.reveal_cnt}</td>
                  <td class="num"><b>${k.uv}</b></td>
                  <td class="num" style="color:${k.ctr >= 8 ? "var(--ok)" : "var(--text-2)"};">${k.ctr}%</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        ` : '<div class="fc-empty-note" style="padding:12px;">暂无进店热搜词</div>'}
      </div>
    </div>
  ` : "";

  const ownContent = `
    ${ingestBox}
    ${liveBar}
    ${anomBar}
    <div class="fc-ali-kpi-grid">
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">展现曝光 (${ov.days}日)</span>${fmtDeltaPill(sum.reveal_delta_pct)}</div>
        <div class="fc-ali-kpi-val">${Number(sum.reveal_cnt || 0).toLocaleString()}</div>
        <div class="fc-ali-kpi-sub"><span>${peer.reveal_cnt ? `同行均 ${Number(peer.reveal_cnt.peer || 0).toLocaleString()}` : "自然+搜索展现"}</span></div>
      </div>
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">${scopeShop ? esc(scopeShop.name) : "全部店铺"} 访客 UV</span>${fmtDeltaPill(sum.uv_delta_pct ?? peer.uv?.delta_pct)}</div>
        <div class="fc-ali-kpi-val">${Number(sum.uv || 0).toLocaleString()}</div>
        <div class="fc-ali-kpi-sub"><span>${peer.uv ? `同行均 ${Number(peer.uv.peer || 0).toLocaleString()}` : `浏览 ${Number(sum.pv || 0).toLocaleString()}`}</span></div>
      </div>
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">浏览量 PV</span></div>
        <div class="fc-ali-kpi-val">${Number(sum.pv || 0).toLocaleString()}</div>
        <div class="fc-ali-kpi-sub"><span>人均浏览 <b>${Number(sum.avg_pvs || 0).toFixed(2)}</b> 页</span></div>
      </div>
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">点击率 CTR</span>${peer.click_rate ? `<span class="fc-delta ${sum.ctr >= peer.click_rate.peer ? "up" : "dn"}">${sum.ctr >= peer.click_rate.peer ? "优于同行" : "低于同行"}</span>` : ""}</div>
        <div class="fc-ali-kpi-val ${sum.ctr > 0 && sum.ctr < 3 ? "warn" : "ok"}">${Number(sum.ctr || 0).toFixed(2)}%</div>
        <div class="fc-ali-kpi-sub"><span>${peer.click_rate ? `同行均值 ${peer.click_rate.peer}%` : "点击 / 展现"}</span></div>
      </div>
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">支付订单 / 买家</span>${fmtDeltaPill(sum.orders_delta_pct)}</div>
        <div class="fc-ali-kpi-val">${Number(sum.order_count || 0).toLocaleString()} <span style="font-size:12px;font-weight:500;color:var(--text-3);">/ ${Number(sum.inquiry_count || 0).toLocaleString()}</span></div>
        <div class="fc-ali-kpi-sub"><span>支付转化 <b>${Number(sum.pay_rate || 0).toFixed(2)}%</b>${peer.pay_rate ? ` · 同行 ${peer.pay_rate.peer}%` : ""}</span></div>
      </div>
      <div class="fc-ali-kpi">
        <div class="fc-ali-kpi-top"><span class="fc-ali-kpi-lbl">成交 GMV</span>${fmtDeltaPill(sum.gmv_delta_pct)}</div>
        <div class="fc-ali-kpi-val ac">¥${Number(sum.gmv || 0).toLocaleString()}</div>
        <div class="fc-ali-kpi-sub"><span>笔均 <b>¥${Number(sum.avg_order_value || 0).toFixed(0)}</b>${peer.pay_amt ? ` · 同行 ¥${Number(peer.pay_amt.peer || 0).toLocaleString()}` : ""}</span></div>
      </div>
    </div>

    ${ov.shops?.length ? renderMultiShopOverlayChart(ov) : ""}
    ${intelDeck}

    ${!scopeShop && (ov.shops || []).length > 1 ? `
      <div class="fc-ali-dtbl-wrap">
        <table class="fc-ali-dtbl">
          <thead><tr><th>店铺对比</th><th class="num">展现</th><th class="num">访客 UV</th><th class="num">CTR</th><th class="num">订单</th><th class="num">成交 GMV</th></tr></thead>
          <tbody>
            ${ov.shops.map(s => `
              <tr style="cursor:pointer;" data-ali-tr-scope="${s.shop_id}">
                <td><span class="fc-ali-row"><span class="fc-ali-dot" style="background:${esc(s.accent_color)};"></span><b>${esc(s.name)}</b></span></td>
                <td class="num">${Number(s.reveal_cnt || 0).toLocaleString()}</td>
                <td class="num"><b>${Number(s.uv || 0).toLocaleString()}</b> ${fmtDeltaPill(s.uv_delta_pct)}</td>
                <td class="num" style="color:${s.ctr > 0 && s.ctr < 3 ? "var(--warn)" : "var(--ok)"};">${s.ctr}%</td>
                <td class="num">${Number(s.order_count || 0)}</td>
                <td class="num" style="color:var(--accent-copper);font-weight:700;">¥${Number(s.gmv || 0).toLocaleString()}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    ` : ""}

    <div class="fc-ali-row between wrap" style="gap:6px;">
      <div class="fc-ali-row wrap" style="gap:4px;">
        <button type="button" class="fc-ali-pill-chip ${aliState.trafficFilter === "all" ? "active-soft" : ""}" data-ali-tr-filter="all">全部 (${rawItems.length})</button>
        <button type="button" class="fc-ali-pill-chip ${aliState.trafficFilter === "paid" ? "active-soft" : ""}" data-ali-tr-filter="paid">有成交 (${paidCount})</button>
        <button type="button" class="fc-ali-pill-chip ${aliState.trafficFilter === "low_ctr" ? "active-soft" : ""}" data-ali-tr-filter="low_ctr">低点击 (${lowCtrCount})</button>
        <button type="button" class="fc-ali-pill-chip ${aliState.trafficFilter === "rising" ? "active-soft" : ""}" data-ali-tr-filter="rising">访客上涨 (${risingCount})</button>
      </div>
      <div class="fc-ali-row" style="gap:4px;">
        ${[["uv", "访客↓"], ["pay_amt", "成交额↓"], ["reveal_cnt", "展现↓"], ["ctr_asc", "CTR↑"]].map(([k, lbl]) => `
          <button type="button" class="fc-ali-pill-chip ${aliState.trafficSort === k ? "active-soft" : ""}" style="height:22px;padding:0 7px;font-size:10.5px;" data-ali-tr-sort="${k}">${lbl}</button>
        `).join("")}
        ${scopeShop ? '<button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-tr-scope="all">← 全部店</button>' : ""}
      </div>
    </div>

    ${items.length ? `
      <div class="fc-ali-dtbl-wrap">
        <table class="fc-ali-dtbl">
          <thead>
            <tr>
              <th>商品（点击打开 1688）</th>
              <th class="num">展现</th>
              <th class="num">访客 / 环比</th>
              <th class="num">点击率</th>
              <th class="num">转化率</th>
              <th class="num">成交件</th>
              <th class="num">成交额</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(it => {
              const img = safeUrl(it.image_url);
              const href = safeUrl(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : ""));
              const isLow = it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5;
              const ctrBarW = Math.min(100, Math.round((Number(it.ctr || 0) / 20) * 100));
              return `
                <tr>
                  <td>
                    <div class="fc-ali-item-cell">
                      <div class="fc-ali-pub-thumb" style="width:34px;height:34px;">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : BOX_SVG}</div>
                      <div style="min-width:0;flex:1;">
                        ${href
                          ? `<a class="fc-ali-item-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="${esc(it.title)}">${esc(it.title)}</a>`
                          : `<div class="fc-ali-item-link" title="${esc(it.title)}">${esc(it.title)}</div>`}
                        ${(ov.shops || []).length > 1 ? `<div style="font-size:10px;color:${esc(it.accent_color)};margin-top:1px;">${esc(it.shop_name)}</div>` : ""}
                      </div>
                    </div>
                  </td>
                  <td class="num" style="color:var(--text-2);">${Number(it.reveal_cnt || 0).toLocaleString()}</td>
                  <td class="num"><b>${Number(it.uv || 0).toLocaleString()}</b> ${fmtDeltaPill(it.uv_delta_pct)}</td>
                  <td class="num">
                    <span style="font-weight:700;color:${isLow ? "var(--warn)" : "var(--ok)"};">${Number(it.ctr || 0).toFixed(2)}%</span>
                    <div class="fc-ali-ctr-bar"><div class="fc-ali-ctr-fill ${isLow ? "warn" : ""}" style="width:${ctrBarW}%"></div></div>
                  </td>
                  <td class="num" style="color:${it.pay_rate > 0 ? "var(--text-1)" : "var(--text-3)"};">${it.pay_rate > 0 ? `${Number(it.pay_rate).toFixed(2)}%` : "—"}</td>
                  <td class="num">${it.pay_count > 0 ? `<b>${it.pay_count}</b>` : '<span style="color:var(--text-3);">0</span>'}</td>
                  <td class="num" style="color:${it.pay_amt > 0 ? "var(--accent-copper)" : "var(--text-3)"};font-weight:${it.pay_amt > 0 ? "700" : "500"};">${it.pay_amt > 0 ? `¥${Number(it.pay_amt).toLocaleString()}` : "—"}</td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    ` : `<div class="fc-empty-note">${rawItems.length ? "当前筛选条件暂无命中商品" : (aliState.shops.length ? "暂无近期流量快照，点上方「同步」拉取生意参谋实时数据" : "先添加 1688 店铺后即可管理多店流量")}</div>`}
  `;

  el.innerHTML = `
    <div class="fc-ali-head-col">
      <div class="fc-ali-row between wrap">
        <div class="fc-ali-row">
          <span style="font-size:13px;font-weight:700;color:var(--text-1);margin-right:4px;">多店流量</span>
          <button type="button" class="fc-ali-pill-chip ${aliState.trafficDays === 7 ? "active-soft" : ""}" data-ali-tr-days="7">7日</button>
          <button type="button" class="fc-ali-pill-chip ${aliState.trafficDays === 30 ? "active-soft" : ""}" data-ali-tr-days="30">30日</button>
        </div>
        <div class="fc-ali-row">
          ${aliState.shops.length ? `
            <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-sync-traffic="1" ${aliState.trafficSyncing ? "disabled" : ""}>${aliState.trafficSyncing ? "同步中" : "同步"}</button>
            <button type="button" class="fc-chip-btn fc-ali-mini-btn" data-ali-toggle-ingest="1">录入</button>
          ` : ""}
          <button type="button" class="fc-chip-btn fc-sq-btn" style="width:26px;height:26px;border-radius:8px;" data-ali-wide="traffic" title="展开/收窄">${aliState.wideTraffic ? SHRINK_SVG : EXPAND_SVG}</button>
          <button type="button" class="fc-chip-btn fc-sq-btn" style="width:26px;height:26px;border-radius:8px;" data-close-pop="1">${CLOSE_SVG}</button>
        </div>
      </div>
      <div class="fc-ali-chips-strip">
        <button type="button" class="fc-ali-pill-chip ${aliState.trafficShopScope === "all" ? "active" : ""}" data-ali-tr-scope="all">全部 ${aliState.shops.length} 店</button>
        ${aliState.shops.map(s => `
          <button type="button" class="fc-ali-pill-chip ${Number(aliState.trafficShopScope) === s.id ? "active-soft" : ""}" data-ali-tr-scope="${s.id}">
            <span class="fc-ali-dot" style="background:${esc(s.publish_config?.accent_color || "#e58352")};"></span>
            <span>${esc(s.name)}</span>
          </button>
        `).join("")}
      </div>
    </div>
    <div class="fc-ali-pub-scroll">${ownContent}</div>
  `;
}

/* ==================== ASYNC POLLERS ==================== */
async function pollScrapeJob(jobId, attempt = 0) {
  if (store.disposed || attempt > 90) { jobPollTimer = null; return; }
  try {
    const data = await api.get(`/1688/scrape-jobs/${encodeURIComponent(jobId)}`, { skipHydrate: true });
    const job = data?.job;
    if (job) {
      aliState.activeJob = job;
      if (job.company) aliState.company = job.company;
      if (Array.isArray(job.products) && job.products.length) aliState.products = job.products;
      renderAli1688Popout();
      if (job.status === "succeeded" || job.status === "partial") {
        jobPollTimer = null;
        await Promise.all([refreshAli1688Shops(), refreshAli1688Companies(), refreshAli1688Traffic()]);
        await refreshProductList({ page: 0 });
        toast(job.error_message || `采货完成，已入库 ${job.progress?.ingested_count || 0} 款`, job.error_message ? "warn" : "ok");
        return;
      }
      if (job.status === "failed" || job.status === "paused_human") {
        jobPollTimer = null;
        await refreshAli1688Shops();
        toast(job.error_message || "采集已暂停", "warn");
        return;
      }
    }
  } catch (err) {
    jobPollTimer = null;
    toast(err.message || "查询采货进度失败", "err");
    return;
  }
  jobPollTimer = setTimeout(() => pollScrapeJob(jobId, attempt + 1), 1500);
}

async function startQrStatusPoll(shopId, attempt = 0) {
  if (store.disposed || aliState.qrShopId !== shopId || attempt > 24) { qrPollTimer = null; return; }
  try {
    const data = await api.get(`/1688/shops/${shopId}/status`, { skipHydrate: true });
    if (data?.status?.is_logged_in) {
      aliState.qrShopId = null;
      aliState.quickShopId = null;
      aliState.showConnect = false;
      aliState.connectName = "";
      aliState.qrDataUrl = "";
      qrPollTimer = null;
      await refreshAli1688Shops();
      toast(`已登录：${data.status.username || "1688"}`, "ok");
      return;
    }
  } catch (_) {}
  qrPollTimer = setTimeout(() => startQrStatusPoll(shopId, attempt + 1), 2500);
}

async function ensureQuickConnectShop() {
  const existingQuick = aliState.quickShopId ? shopById(aliState.quickShopId) : null;
  if (existingQuick && existingQuick.login_status !== "online") return existingQuick.id;
  const fallbackName = `1688 店铺 ${aliState.shops.length + 1}`;
  const name = String(document.getElementById("ali1688ConnectName")?.value ?? aliState.connectName ?? "").trim() || fallbackName;
  const res = await api.post("/1688/shops", { name });
  const id = Number(res?.shop?.id || 0);
  if (!id) throw new Error("初始化店铺失败");
  aliState.quickShopId = id;
  aliState.activeShopId = id;
  await refreshAli1688Shops();
  return id;
}

/* ==================== INTERACTIONS ==================== */
export function installAli1688Interactions() {
  if (interactionsInstalled) return;
  interactionsInstalled = true;

  document.getElementById("btnTop1688Shops")?.addEventListener("click", e => {
    e.stopPropagation();
    aliState.shopPopOpen = !aliState.shopPopOpen;
    renderShopPopover();
  });

  document.addEventListener("mousedown", e => {
    if (!aliState.shopPopOpen) return;
    if (e.target.closest("#ali1688ShopPopover, #btnTop1688Shops, [data-ali-open-shop-pop], [data-ali-open-qr]")) return;
    closeAli1688ShopPopover();
  });

  document.getElementById("btnAli1688QueuePill")?.addEventListener("click", () => {
    openPublishForProduct("", "");
  });

  // 1. Shop Popover interactions
  const shopPop = document.getElementById("ali1688ShopPopover");
  shopPop?.addEventListener("mousedown", e => e.stopPropagation());
  shopPop?.addEventListener("input", e => {
    if (e.target.id === "ali1688ConnectName") aliState.connectName = e.target.value;
    else if (e.target.id === "ali1688ConnectCookies") aliState.connectCookies = e.target.value;
  });
  shopPop?.addEventListener("click", async e => {
    if (e.target.closest("[data-ali-close-shop-pop]")) { aliState.shopPopOpen = false; renderShopPopover(); return; }
    if (e.target.closest("[data-ali-toggle-new]")) {
      aliState.showConnect = !aliState.showConnect;
      if (!aliState.showConnect) {
        aliState.quickShopId = null;
        aliState.qrShopId = null;
        aliState.qrDataUrl = "";
      }
      renderShopPopover();
      return;
    }
    const modeBtn = e.target.closest("[data-ali-connect-mode]");
    if (modeBtn) {
      aliState.connectMode = modeBtn.dataset.aliConnectMode === "cookie" ? "cookie" : "qr";
      renderShopPopover();
      return;
    }
    if (e.target.closest("[data-ali-quick-qr]")) {
      aliState.busy = true;
      renderShopPopover();
      try {
        const shopId = await ensureQuickConnectShop();
        const res = await api.post(`/1688/shops/${shopId}/qrcode`, {});
        if (res?.is_logged_in) {
          aliState.showConnect = false;
          aliState.quickShopId = null;
          aliState.connectName = "";
          await refreshAli1688Shops();
          toast("该店铺已在线", "ok");
          return;
        }
        const img = safeQrSrc(res?.img || res?.qrcode_base64 || res?.qrcode_url || res?.qrcode || res?.qr_code || "");
        if (!img) { toast("未获取到二维码，请稍后重试", "warn"); return; }
        aliState.qrShopId = shopId;
        aliState.qrDataUrl = img;
        aliState.ckShopId = null;
        aliState.cfgShopId = null;
        startQrStatusPoll(shopId);
      } catch (err) {
        toast(err.message || "获取二维码失败", "err");
      } finally {
        aliState.busy = false;
        renderShopPopover();
      }
      return;
    }
    if (e.target.closest("[data-ali-close-sub]")) { aliState.ckShopId = null; aliState.qrShopId = null; aliState.qrDataUrl = ""; aliState.cfgShopId = null; renderShopPopover(); return; }
    const pick = e.target.closest("[data-ali-pick-shop]");
    if (pick) { aliState.activeShopId = Number(pick.dataset.aliPickShop); renderAllAliViews(); return; }

    const actBtn = e.target.closest("[data-ali-shop-act]");
    if (!actBtn) return;
    const act = actBtn.dataset.aliShopAct;
    const shopId = Number(actBtn.dataset.shopId);
    if (!shopId) return;

    if (act === "ck") { aliState.ckShopId = aliState.ckShopId === shopId ? null : shopId; aliState.qrShopId = null; aliState.cfgShopId = null; renderShopPopover(); return; }
    if (act === "cfg") { aliState.cfgShopId = aliState.cfgShopId === shopId ? null : shopId; aliState.qrShopId = null; aliState.ckShopId = null; renderShopPopover(); return; }
    if (act === "del") {
      if (!confirm("确认删除该 1688 店铺配置？")) return;
      try {
        if (aliState.quickShopId === shopId) aliState.quickShopId = null;
        if (aliState.qrShopId === shopId) { aliState.qrShopId = null; aliState.qrDataUrl = ""; }
        await api.delete(`/1688/shops/${shopId}`);
        await refreshAli1688Shops();
        toast("已删除店铺");
      }
      catch (err) { toast(err.message || "删除失败", "err"); }
      return;
    }
    if (act === "reset") {
      try { await api.delete(`/1688/shops/${shopId}/cookies`); await refreshAli1688Shops(); toast("已清空登录态"); }
      catch (err) { toast(err.message || "清空失败", "err"); }
      return;
    }
    if (act === "status") {
      try {
        const res = await api.get(`/1688/shops/${shopId}/status`, { skipHydrate: true });
        await refreshAli1688Shops();
        toast(res?.status?.is_logged_in ? `在线：${res.status.username || "1688"}` : (res?.status?.message || "未登录"));
      } catch (err) { toast(err.message || "验态失败", "err"); }
      return;
    }
    if (act === "qr") {
      try {
        toast("正在获取登录二维码…");
        const res = await api.post(`/1688/shops/${shopId}/qrcode`, {});
        if (res?.is_logged_in) { await refreshAli1688Shops(); toast("该店铺已在线", "ok"); return; }
        const img = safeQrSrc(res?.img || res?.qrcode_base64 || res?.qrcode_url || res?.qrcode || res?.qr_code || "");
        if (!img) { toast("未获取到二维码，请稍后重试", "warn"); return; }
        aliState.qrShopId = shopId; aliState.qrDataUrl = img; aliState.ckShopId = null; aliState.cfgShopId = null;
        if (aliState.quickShopId === shopId) aliState.quickShopId = null;
        renderShopPopover();
        startQrStatusPoll(shopId);
      } catch (err) { toast(err.message || "获取二维码失败", "err"); }
    }
  });

  shopPop?.addEventListener("submit", async e => {
    e.preventDefault();
    if (e.target.id === "ali1688QuickCookieForm") {
      const raw = (document.getElementById("ali1688ConnectCookies")?.value || aliState.connectCookies || "").trim();
      if (!raw) return;
      let cookies = raw;
      if (raw.startsWith("[")) { try { cookies = JSON.parse(raw); } catch (_) { toast("Cookie JSON 格式错误", "warn"); return; } }
      aliState.busy = true; renderShopPopover();
      try {
        const shopId = await ensureQuickConnectShop();
        const res = await api.post(`/1688/shops/${shopId}/cookies`, { cookies, verify: true });
        aliState.showConnect = false;
        aliState.quickShopId = null;
        aliState.connectName = "";
        aliState.connectCookies = "";
        await refreshAli1688Shops();
        toast(res?.shop?.login_status === "online" ? "Cookie 导入并登录成功" : "Cookie 已导入，请核对登录态", "ok");
      } catch (err) { toast(err.message || "Cookie 导入失败", "err"); }
      finally { aliState.busy = false; renderShopPopover(); }
      return;
    }
    if (e.target.classList.contains("fc-ali-ck-form")) {
      const shopId = Number(e.target.dataset.shopId);
      const raw = e.target.querySelector(".fc-ali-ck-in")?.value?.trim() || "";
      if (!shopId || !raw) return;
      let cookies = raw;
      if (raw.startsWith("[")) { try { cookies = JSON.parse(raw); } catch (_) { toast("Cookie JSON 格式错误", "warn"); return; } }
      aliState.busy = true; renderShopPopover();
      try {
        const res = await api.post(`/1688/shops/${shopId}/cookies`, { cookies, verify: true });
        aliState.ckShopId = null;
        await refreshAli1688Shops();
        toast(res?.shop?.login_status === "online" ? "Cookie 导入并验证在线" : "Cookie 已导入，请核对登录态", "ok");
      } catch (err) { toast(err.message || "Cookie 导入失败", "err"); }
      finally { aliState.busy = false; renderShopPopover(); }
      return;
    }
    if (e.target.classList.contains("fc-ali-cfg-form")) {
      const shopId = Number(e.target.dataset.shopId);
      const fd = new FormData(e.target);
      try {
        await api.patch(`/1688/shops/${shopId}/config`, {
          template_shop: String(fd.get("template_shop") || ""),
          default_cat_id: String(fd.get("default_cat_id") || ""),
          send_address: String(fd.get("send_address") || ""),
          freight_template: String(fd.get("freight_template") || ""),
          user_category: String(fd.get("user_category") || "")
        });
        aliState.cfgShopId = null;
        await refreshAli1688Shops();
        toast("店铺发品模板已保存", "ok");
      } catch (err) { toast(err.message || "保存模板失败", "err"); }
    }
  });

  // 2. Scheme A Sourcing Panel interactions
  const srcPanel = document.getElementById("sidePanelAli1688");
  srcPanel?.addEventListener("input", e => {
    if (e.target.id === "ali1688UrlInput") aliState.targetUrl = e.target.value;
  });
  srcPanel?.addEventListener("submit", async e => {
    if (e.target.id !== "ali1688ScrapeForm") return;
    e.preventDefault();
    const url = (document.getElementById("ali1688UrlInput")?.value || "").trim();
    if (!url) return;
    aliState.targetUrl = url;
    aliState.busy = true; renderAli1688Popout();
    try {
      const data = await api.post("/1688/company/scrape", {
        company_url: url,
        ...(aliState.activeShopId ? { shop_id: aliState.activeShopId } : {}),
        max_products: aliState.maxProducts
      });
      if (data?.job?.id) {
        aliState.activeJob = data.job;
        pollScrapeJob(data.job.id);
      }
    } catch (err) { toast(err.message || "启动采集失败", "err"); }
    finally { aliState.busy = false; renderAli1688Popout(); }
  });
  srcPanel?.addEventListener("click", async e => {
    if (e.target.closest("[data-ali-open-shop-pop]")) { aliState.shopPopOpen = true; renderShopPopover(); return; }
    if (e.target.closest("[data-ali-wide='sourcing']")) { aliState.wideSourcing = !aliState.wideSourcing; renderAli1688Popout(); return; }
    const coBtn = e.target.closest("[data-ali-co-id]");
    if (coBtn) { await loadCompanyProducts(Number(coBtn.dataset.aliCoId)); return; }
    const selBtn = e.target.closest("[data-ali-toggle-sel]");
    if (selBtn) {
      e.stopPropagation();
      const k = selBtn.dataset.aliToggleSel;
      if (aliState.selectedOfferKeys.has(k)) aliState.selectedOfferKeys.delete(k);
      else aliState.selectedOfferKeys.add(k);
      renderAli1688Popout();
      return;
    }
    if (e.target.closest("[data-ali-clear-sel]")) { aliState.selectedOfferKeys.clear(); renderAli1688Popout(); return; }
    if (e.target.closest("[data-ali-batch-spawn]")) {
      const picked = aliState.products.filter((p, idx) => aliState.selectedOfferKeys.has(String(p.offer_id || idx)));
      picked.forEach(p => { if (p.image_url) spawnImageUrlToCanvas(p.image_url, p.title || "1688 商品", "1688货源"); });
      aliState.selectedOfferKeys.clear();
      renderAli1688Popout();
      if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
      return;
    }
    const sp = e.target.closest("[data-ali-spawn]");
    if (sp) {
      e.stopPropagation();
      hideHoverPreview();
      const p = aliState.products[Number(sp.dataset.aliSpawn)];
      if (p?.image_url) {
        spawnImageUrlToCanvas(p.image_url, p.title || "1688 商品", "1688货源");
        if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
      }
      return;
    }
    const isl = e.target.closest("[data-ali-to-island]");
    if (isl) {
      e.stopPropagation();
      hideHoverPreview();
      const p = aliState.products[Number(isl.dataset.aliToIsland)];
      if (p?.platform_id) {
        await openProductIntoDrawer("1688", p.platform_id);
        if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
        return;
      }
      if (p) {
        const gallery = Array.isArray(p.gallery_image_urls) && p.gallery_image_urls.length ? p.gallery_image_urls : (p.image_url ? [p.image_url] : []);
        hydrateDraftFromRecord({
          platform: "1688",
          platform_id: "",
          product_name: String(p.title || "1688 商品"),
          main_image_url: gallery[0] || "",
          gallery_image_urls: gallery,
          sku: [{
            SubSku1: "款式:默认款",
            sku_price: String(p.price || ""),
            sku_stock: 0,
            sku_length: "10", sku_width: "10", sku_height: "3", sku_weight: 50,
            sku_image_url: gallery[0] || ""
          }]
        }, { markDirty: true });
        openFloatingIsland(true);
        if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
        toast("已载入悬浮商品岛", "ok");
      }
    }
  });
  srcPanel?.addEventListener("dragstart", e => {
    const t = e.target.closest("[data-drag-src]");
    if (!t || !t.dataset.dragSrc) return;
    hideHoverPreview();
    e.dataTransfer?.setData("application/x-starspace-asset", JSON.stringify({ src: t.dataset.dragSrc, title: t.dataset.dragTitle || "1688 商品", tag: "1688货源" }));
  });
  srcPanel?.addEventListener("mouseover", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && t.dataset.hoverSrc) showHoverPreview(t.dataset.hoverSrc, t.dataset.hoverLabel || "", t.getBoundingClientRect());
  });
  srcPanel?.addEventListener("mouseout", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) hideHoverPreview();
  });

  // 3. Multi-Shop Publish Panel interactions
  const pubPanel = document.getElementById("sidePanelAli1688Publish");
  if (pubPanel) bindPublisher(pubPanel, aliState.publisher, {
    data: publishData, render: renderAli1688PublishPopout, toast,
    prepare: items => preparePublishAssets(api, store.profile, items),
    post: (url, body) => api.post(url, body),
    refresh: refreshAli1688PublishTasks,
    setup() { aliState.shopPopOpen = true; renderShopPopover(); },
    verify(sid) {
      aliState.shopPopOpen = true;
      renderShopPopover();
      shopPop?.querySelector(`[data-ali-shop-act="qr"][data-shop-id="${sid}"]`)?.click();
    }
  });
  pubPanel?.addEventListener("click", e => {
    if (!e.target.closest("[data-ali-wide='publish']")) return;
    aliState.widePublish = !aliState.widePublish;
    renderAli1688PublishPopout();
  });

  // 4. Multi-Shop Traffic Manager interactions
  const trPanel = document.getElementById("sidePanelAli1688Traffic");
  trPanel?.addEventListener("click", async e => {
    if (e.target.closest("[data-ali-wide='traffic']")) { aliState.wideTraffic = !aliState.wideTraffic; renderAli1688TrafficPopout(); return; }
    if (e.target.closest("[data-ali-toggle-ingest]")) { aliState.showTrafficIngest = !aliState.showTrafficIngest; renderAli1688TrafficPopout(); return; }
    const tb = e.target.closest("[data-ali-tr-tab]");
    if (tb) { aliState.trafficTab = tb.dataset.aliTrTab; renderAli1688TrafficPopout(); return; }
    const dy = e.target.closest("[data-ali-tr-days]");
    if (dy) { aliState.trafficDays = Number(dy.dataset.aliTrDays) === 30 ? 30 : 7; await refreshAli1688Traffic(); return; }
    const sc = e.target.closest("[data-ali-tr-scope]");
    if (sc) { aliState.trafficShopScope = sc.dataset.aliTrScope === "all" ? "all" : Number(sc.dataset.aliTrScope); await refreshAli1688Traffic(); return; }
    const fl = e.target.closest("[data-ali-tr-filter]");
    if (fl) { aliState.trafficFilter = fl.dataset.aliTrFilter; renderAli1688TrafficPopout(); return; }
    const mt = e.target.closest("[data-ali-tr-metric]");
    if (mt) { aliState.trafficMetric = mt.dataset.aliTrMetric; renderAli1688TrafficPopout(); return; }
    const srt = e.target.closest("[data-ali-tr-sort]");
    if (srt) { aliState.trafficSort = srt.dataset.aliTrSort; renderAli1688TrafficPopout(); return; }
    const cmp = e.target.closest("[data-ali-tr-cmp]");
    if (cmp) {
      const sid = Number(cmp.dataset.aliTrCmp);
      if (aliState.trafficCompareIds.has(sid) && aliState.trafficCompareIds.size > 1) aliState.trafficCompareIds.delete(sid);
      else aliState.trafficCompareIds.add(sid);
      renderAli1688TrafficPopout();
      return;
    }
    if (e.target.closest("[data-ali-sync-traffic]")) {
      const targets = aliState.trafficShopScope === "all" ? aliState.shops : [shopById(aliState.trafficShopScope)].filter(Boolean);
      if (!targets.length) return;
      aliState.trafficSyncing = true; renderAli1688TrafficPopout();
      let okCnt = 0, lastErr = "";
      for (const s of targets) {
        try { await api.post(`/1688/shops/${s.id}/traffic/sync`, { days: aliState.trafficDays }); okCnt++; }
        catch (err) { lastErr = err.message || "同步失败"; }
      }
      aliState.trafficSyncing = false;
      await refreshAli1688Traffic();
      toast(okCnt ? `已同步 ${okCnt}/${targets.length} 家店流量` : (lastErr || "暂无可同步的 MCP 流量接口，可用「录入」写入数据"), okCnt ? "ok" : "warn");
      return;
    }
    const rem = e.target.closest("[data-ali-tr-remake]");
    if (rem) {
      const ov = aliState.trafficOverview;
      const items = (ov?.items || []).filter(it => aliState.trafficFilter === "low_ctr" ? (it.ctr > 0 && it.ctr < 2.5) : aliState.trafficFilter === "hot" ? it.ctr >= 4.5 : true);
      const it = items[Number(rem.dataset.aliTrRemake)];
      if (it?.image_url) {
        spawnProductWithShopTemplate(it.image_url, it.title, `${it.shop_name} · CTR ${it.ctr}%`, it.template_shop || "");
        if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
      }
      return;
    }
    const compSp = e.target.closest("[data-ali-comp-spawn]");
    if (compSp) {
      const p = (aliState.trafficOverview?.competitor_offers || [])[Number(compSp.dataset.aliCompSpawn)];
      if (p?.image_url) {
        spawnImageUrlToCanvas(p.image_url, p.title || "竞品新品", "竞品二创");
        if (!store.popPinned && onClosePopoutCb) onClosePopoutCb();
      }
    }
  });
  trPanel?.addEventListener("submit", async e => {
    if (e.target.id !== "ali1688TrafficIngestForm") return;
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.post("/1688/traffic/ingest", {
        snapshots: [{
          shop_id: Number(fd.get("shop_id")),
          stat_date: String(fd.get("stat_date")),
          uv: Number(fd.get("uv") || 0),
          ctr: Number(fd.get("ctr") || 0),
          inquiry_count: Number(fd.get("inquiry_count") || 0),
          gmv: Number(fd.get("gmv") || 0)
        }]
      });
      aliState.showTrafficIngest = false;
      await refreshAli1688Traffic();
      toast("已录入店铺流量快照", "ok");
    } catch (err) { toast(err.message || "录入失败", "err"); }
  });
}
