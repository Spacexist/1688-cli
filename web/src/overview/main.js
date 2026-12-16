import { preparePublishAssets } from "../ali1688/publish-assets.js";
import { bindPublisher, rememberPublisher } from "../ali1688/publish.js";
import { api, disposeOverviewAssets, downloadWithAuth } from "./api.js";
import { emit, esc, on, setTheme, store, toast, toggleSidebarCollapsed } from "./store.js";
import { renderDashboardView } from "./views-dashboard.js";
import { renderProductDetailDrawer, renderProductsView } from "./views-products.js";
import { renderShopDelivery, renderPublishMatrixView, renderShopModal, renderTrafficView } from "./views-shops.js";
import { renderScrapeTemplateModal, renderSourcingView } from "./views-sourcing.js";

import { bindSeller, loadSellerOffers, loadSellerSummary, reconcileSellerShop } from "./seller.js";
import { renderSeller } from "./views-seller.js";

const NAV_META = {
  seller: { title: "卖家工作台", sub: "" },
  dashboard: { title: "经营总览", sub: "" },
  products: { title: "1688 商品库", sub: "" },
  sourcing: { title: "竞对采品", sub: "" },
  publish: { title: "多店管理", sub: "" },
  traffic: { title: "流量诊断", sub: "" }
};

let scrapePollTimer = null;
let pubPollTimer = null;
let productionEvents = null;
let qrPollTimer = null;
let prodSearchTimer = null;
let qrRequest = 0;

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("脚本加载失败：" + src));
    document.body.appendChild(s);
  });
}

function syncChrome() {
  const shell = document.getElementById("ovApp");
  if (shell) shell.classList.toggle("is-collapsed", Boolean(store.sidebarCollapsed));
  const collapseBtn = document.getElementById("btnCollapseSide");
  if (collapseBtn) collapseBtn.title = store.sidebarCollapsed ? "展开导航" : "收起导航";

  const meta = NAV_META[store.activeNav] || NAV_META.dashboard;
  const titleEl = document.getElementById("ovPageTitle");
  const subEl = document.getElementById("ovPageSub");
  if (titleEl) {
    titleEl.textContent = meta.title;
    titleEl.hidden = store.activeNav === "dashboard";
  }
  if (subEl) subEl.textContent = meta.sub;

  document.querySelectorAll("[data-nav]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.nav === store.activeNav);
  });

  const u = store.profile?.user || {};
  const planEl = document.getElementById("ovPlanBadge");
  if (planEl) planEl.textContent = "1688 经营台";
  const userChar = document.getElementById("ovUserChar");
  if (userChar && u.username) {
    userChar.textContent = String(u.username).slice(0, 1).toUpperCase();
    userChar.title = u.username;
  }

  const totalShops = store.shops.length;
  const onlineShops = store.shops.filter(s => s.login_status === "online").length;
  const warnShops = store.shops.some(s => s.login_status === "verification_required" || s.login_status === "login_required");
  const sDot = document.getElementById("ovShopDot");
  const sTxt = document.getElementById("ovShopTxt");
  if (sDot) sDot.className = "ov-dot" + (totalShops && onlineShops === totalShops ? " ok" : warnShops ? " warn" : "");
  if (sTxt) sTxt.textContent = totalShops ? `${onlineShops}/${totalShops} 店在线` : "接入 1688 店铺";
  const syncBtn = document.getElementById("btnOvSyncAll");
  if (syncBtn) {
    syncBtn.hidden = !totalShops || store.activeNav === "seller" || store.activeNav === "traffic";
    syncBtn.disabled = Boolean(store.trafficSyncing);
    const syncLabel = syncBtn.querySelector("span");
    if (syncLabel) syncLabel.textContent = store.trafficSyncing ? "同步中…" : "同步生意参谋";
    else syncBtn.textContent = store.trafficSyncing ? "同步中…" : "同步生意参谋";
  }

  // Nav badges
  const setBadge = (id, count) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = !count;
    el.textContent = String(count);
  };
  setBadge("navBadgeProducts", Number(store.productSummary?.total || 0));
  setBadge("navBadgeTemplates", store.scrapeTemplates.length);
  const activePub = store.publishTasks.filter(t => ["queued", "running", "paused_human", "submitted", "unconfirmed"].includes(t.status)).length;
  setBadge("navBadgePublish", activePub);
  setBadge("navBadgeTraffic", Number(store.trafficOverview?.summary?.low_ctr_count || 0));
}

function renderActiveView() {
  syncChrome();
  const main = document.getElementById("ovMain");
  if (!main) return;
  const nav = NAV_META[store.activeNav] ? store.activeNav : "dashboard";
  if (nav === "dashboard") {
    // Preserve expanded task receipts when a background poll repaints the dashboard.
    const open = new Set([...main.querySelectorAll("[data-run][open]")].map(el => el.dataset.run));
    const focus = document.activeElement;
    const focusedRun = focus?.closest("[data-run]")?.dataset.run;
    main.innerHTML = renderDashboardView();
    for (const el of main.querySelectorAll("[data-run]")) {
      if (open.has(el.dataset.run)) el.open = true;
      if (el.dataset.run === focusedRun) {
        const target = focus.matches("a") && el.querySelector("a") || el.querySelector("summary");
        target.focus({ preventScroll: true });
      }
    }
    if (focus?.id === "ovRunShop") document.getElementById("ovRunShop")?.focus({ preventScroll: true });
  }
  else if (nav === "seller") main.innerHTML = renderSeller();
  else if (nav === "products") main.innerHTML = renderProductsView();
  else if (nav === "sourcing") main.innerHTML = renderSourcingView();
  else if (nav === "publish") {
    const restore = rememberPublisher(main);
    main.innerHTML = renderPublishMatrixView();
    restore();
  }
  else if (nav === "traffic") main.innerHTML = renderTrafficView();
}

function openModalHtml(html) {
  const host = document.getElementById("ovModalHost");
  const box = document.getElementById("ovModalBox");
  if (!host || !box) return;
  box.innerHTML = html;
  const category = box.querySelector("#ovCatSelect");
  if (category) {
    const id = category.form.elements.default_cat_id;
    category.onchange = () => {
      id.value = category.value;
      if (!id.value) id.focus();
    };
    id.oninput = () => {
      category.value = id.value;
      if (category.selectedIndex<0) category.value = "";
    };
  }
  host.hidden = false;
}

function closeModal() {
  if (qrPollTimer) { clearTimeout(qrPollTimer); qrPollTimer = null; }
  ++qrRequest;
  const host = document.getElementById("ovModalHost");
  const box = document.getElementById("ovModalBox");
  if (host) host.hidden = true;
  if (box) box.innerHTML = "";
}

function openDrawerHtml(html) {
  const host = document.getElementById("ovDrawerHost");
  const box = document.getElementById("ovDrawerBox");
  if (!host || !box) return;
  box.innerHTML = html;
  host.hidden = false;
}

function closeDrawer() {
  const host = document.getElementById("ovDrawerHost");
  const box = document.getElementById("ovDrawerBox");
  if (host) host.hidden = true;
  if (box) box.innerHTML = "";
}

/* ==================== DATA LOADERS ==================== */
let productsRequest = 0;
async function loadProducts({ page = 0 } = {}) {
  const request = ++productsRequest;
  const limit = 50;
  const offset = Math.max(0, page) * limit;
  const params = new URLSearchParams({
    view: "summary",
    limit: String(limit),
    offset: String(offset),
    filter: store.productFilter || "all"
  });
  if (store.productQuery.trim()) params.set("q", store.productQuery.trim());
  const res = await api.get("/workbench?" + params.toString());
  if (request !== productsRequest) return;
  store.products = Array.isArray(res?.records) ? res.records : [];
  store.productSummary = res?.summary || { total: store.products.length };
  store.imageStorage = res?.image_storage;
  store.productPagination = res?.pagination || { offset, limit, total: store.products.length };
}

let companyRequest = 0;
async function loadCompanyOffers(companyId, filter = store.competitorHistory.filter, page = 1) {
  const request = ++companyRequest;
  const params = new URLSearchParams({ page: String(page) });
  if (["1", "7", "30"].includes(filter)) params.set("days", filter);
  else params.set("view", filter);
  const res = await api.get(`/1688/companies/${encodeURIComponent(companyId)}/products?${params}`, { skipHydrate: true });
  if (request !== companyRequest) return;
  if (res?.company) store.activeCompany = res.company;
  store.competitorHistory = { filter, page, total: res.total, limit: res.limit, baseline: res.baseline, unknown: res.unknown_dates };
  store.companyProducts = Array.isArray(res?.products) ? res.products : [];
}

let trafficRequest = 0;
async function load1688Data() {
  const request = ++trafficRequest;
  const tParams = new URLSearchParams({ days: String(store.trafficDays) });
  if (store.trafficShopScope !== "all") tParams.set("shop_id", String(store.trafficShopScope));
  const [shopsRes, tplRes, jobsRes, coRes, pubRes, trRes, summary] = await Promise.allSettled([
    api.get("/1688/shops", { skipHydrate: true }),
    api.get("/1688/scrape-templates", { skipHydrate: true }),
    api.get("/1688/scrape-jobs?limit=30", { skipHydrate: true }),
    api.get("/1688/companies", { skipHydrate: true }),
    api.get("/1688/publish-tasks?limit=120", { skipHydrate: true }),
    api.get("/1688/traffic/overview?" + tParams.toString(), { skipHydrate: true }),
    api.post("/1688/matrix/summary", {}, { skipHydrate: true }),
    loadSellerSummary()
  ]);
  if (request !== trafficRequest) return;
  store.matrixSummary = summary.status === "fulfilled" ? summary.value : null;
  if (shopsRes.status === "fulfilled") store.shops = shopsRes.value?.shops || [];
  const sellerReady = reconcileSellerShop();
  if (tplRes.status === "fulfilled") store.scrapeTemplates = tplRes.value?.templates || [];
  if (jobsRes.status === "fulfilled") store.scrapeJobs = jobsRes.value?.jobs || [];
  if (coRes.status === "fulfilled") {
    store.companies = coRes.value?.companies || [];
    const selected = store.activeCompany || store.companies[0];
    if (selected && (!store.activeCompany || store.activeNav === "sourcing")) {
      await loadCompanyOffers(selected.id, store.competitorHistory.filter, store.competitorHistory.page).catch(() => {});
    }
  }
  if (pubRes.status === "fulfilled") store.publishTasks = pubRes.value?.tasks || [];
  await sellerReady;
  if (request === trafficRequest) {
    store.trafficOverview = trRes.status === "fulfilled" ? trRes.value : null;
    if (!store.trafficOverview) toast("流量数据加载失败，请刷新重试", "err");
  }
  scheduleBackgroundPolls();
}

async function refreshAllData() {
  await Promise.allSettled([
    loadProducts(),
    load1688Data()
  ]);
  renderActiveView();
}

async function refreshTaskProgress() {
  const request = trafficRequest;
  const [pub] = await Promise.all([
    api.get("/1688/publish-tasks?limit=120", { skipHydrate: true }).catch(() => null),
    loadSellerSummary()
  ]);
  if (!store.disposed && request === trafficRequest && pub?.tasks) store.publishTasks = pub.tasks;
}

function onTaskUpdate() {
  if (["dashboard","publish"].includes(store.activeNav)) scheduleBackgroundPolls(true);
}

// Events only invalidate the view. Reload through the scoped API.
function syncProductionEvents() {
  if (store.disposed || !["dashboard","publish"].includes(store.activeNav)) {
    productionEvents?.close();
    productionEvents = null;
    return;
  }
  productionEvents ??= window.FashionClipAuth.connectTicketSse({
    onmessage({ data }) {
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (event.resource === "ali1688" && event.action === "shop_status" && store.activeNav === "publish") {
        const shop = store.shops.find(s => s.id === event.shop_id);
        if (shop) {
          shop.login_status = event.login_status;
          if (event.login_status === "offline") shop.connection = "offline";
          renderActiveView();
        }
      }
      if (event.resource === "ali1688" && ["production_updated", "publish_updated"].includes(event.action)) onTaskUpdate();
    }
  });
}

function scheduleBackgroundPolls(refreshProduction = false) {
  const hasRunningScrape = store.scrapeJobs.some(j => j.status === "running" || j.status === "queued");
  if (hasRunningScrape && !scrapePollTimer && !store.disposed) {
    scrapePollTimer = setTimeout(async () => {
      scrapePollTimer = null;
      await Promise.allSettled([
        api.get("/1688/scrape-jobs?limit=30", { skipHydrate: true }).then(r => { store.scrapeJobs = r?.jobs || []; }),
        api.get("/1688/scrape-templates", { skipHydrate: true }).then(r => { store.scrapeTemplates = r?.templates || []; }),
        api.get("/1688/companies", { skipHydrate: true }).then(async r => {
          store.companies = r?.companies || [];
          const active = store.activeCompany || store.companies[0];
          if (active) await loadCompanyOffers(active.id).catch(() => {});
        })
      ]);
      if (!store.scrapeJobs.some(j => ["running", "queued"].includes(j.status))) {
        await loadProducts().catch(() => toast("商品库刷新失败，请重试", "err"));
      }
      if (["dashboard", "products", "publish"].includes(store.activeNav) || (store.activeNav === "sourcing" && !document.querySelector("#ovQuickScrapeForm"))) renderActiveView();
      else if (store.activeNav === "sourcing") {
        const form = document.getElementById("ovQuickScrapeForm");
        const focus = form.contains(document.activeElement) ? document.activeElement : null;
        renderActiveView();
        document.getElementById("ovQuickScrapeForm")?.replaceWith(form);
        focus?.focus({ preventScroll: true });
      }
      else syncChrome();
      scheduleBackgroundPolls();
    }, 2200);
  }

  const active = task => task.status === "queued" || task.status === "running" || task.stage === "draft_received";
  if ((refreshProduction || store.seller.runs.some(active) || store.publishTasks.some(active)) && !pubPollTimer && !store.disposed) {
    pubPollTimer = setTimeout(async () => {
      pubPollTimer = null;
      await refreshTaskProgress();
      if (store.disposed) return;
      if (["dashboard", "publish"].includes(store.activeNav)) renderActiveView();
      else syncChrome();
      scheduleBackgroundPolls();
    }, refreshProduction ? 500 : 2000);
  }
}

async function navigate(navKey) {
  const valid = Object.hasOwn(NAV_META, navKey) ? navKey : "dashboard";
  if (valid !== "products") clearTimeout(prodSearchTimer);
  if (valid !== store.activeNav) document.getElementById("ovMain")?.scrollTo(0, 0);
  store.activeNav = valid;
  syncProductionEvents();
  if (window.location.hash !== "#" + valid) {
    history.replaceState(null, "", "#" + valid);
  }
  document.getElementById("ovApp")?.classList.remove("is-mobile-open");
  const bd = document.getElementById("ovSideBackdrop");
  if (bd) bd.hidden = true;

  if (["products","publish"].includes(valid)) await loadProducts({ page: Math.floor((store.productPagination?.offset || 0) / 50) });
  if (valid === "sourcing") await load1688Data();
  if (valid === "seller") {
    const work = loadSellerOffers();
    renderActiveView();
    await work;
  }
  if (valid === "dashboard" && (store.trafficShopScope !== "all" || store.trafficDays !== store.trendDays)) {
    store.trafficShopScope = "all";
    store.trafficDays = store.trendDays;
    store.trafficOverview = null;
    await load1688Data();
  } else if (valid === "dashboard") {
    await refreshTaskProgress();
    scheduleBackgroundPolls();
  }
  renderActiveView();
}

/* ==================== ACTION HANDLERS ==================== */
async function openProductDetail(pKey) {
  const sep = pKey.indexOf(":");
  if (sep < 0) return;
  const plat = pKey.slice(0, sep);
  const pid = pKey.slice(sep + 1);
  try {
    const res = await api.get(`/products/${encodeURIComponent(plat)}/${encodeURIComponent(pid)}`);
    if (!res?.product) throw new Error("未找到商品详情");
    store.productDetail = res.product;
    openDrawerHtml(renderProductDetailDrawer(res.product));
  } catch (err) {
    toast(err.message || "读取商品失败", "err");
  }
}

function openNewProductModal() {
  openModalHtml(`
    <div class="ov-row between"><h2 class="ov-card-title">新建 1688 商品档案</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
    <form id="ovNewProdForm" class="ov-list">
      <input type="hidden" name="platform" value="1688">
      <div class="ov-form-grid">
        <div class="ov-field">
          <label>所属平台</label>
          <input class="ov-input" value="1688" disabled>
        </div>
        <div class="ov-field">
          <label>批发价 (¥)</label>
          <input class="ov-input" name="sku_price" type="number" min="0.01" step="0.01" required>
        </div>
        <div class="ov-field full">
          <label>商品标题 *</label>
          <input class="ov-input" name="product_name" placeholder="输入 1688 商品名称" required>
        </div>
        <div class="ov-field full">
          <label>商品类目</label>
          <input class="ov-input" name="product_category" placeholder="如：饰品 / 耳饰">
        </div>
      </div>
      <div class="ov-row" style="justify-content:flex-end;">
        <button class="ov-btn-secondary" type="button" data-close-modal="1">取消</button>
        <button class="ov-btn-primary" type="submit">保存商品</button>
      </div>
    </form>
  `);
}

async function openBrowserLogin(shopId) {
  const route = await api.post(`/1688/cdp/cdp-${shopId}/login`, {}, {skipHydrate:true});
  await load1688Data();
  renderActiveView();
  toast(route.id + " 窗口已就绪，登录后请点验态。");
}

async function openShopQrModal(shopId) {
  if (store.shops.some(s => s.id === Number(shopId) && s.cdp)) return openBrowserLogin(shopId);
  const shop = store.shops.find(s => s.id === Number(shopId));
  if (!shop) return;
  const request = ++qrRequest;
  openModalHtml(`
    <div class="ov-row between"><h2 class="ov-card-title">扫码登录 · ${esc(shop.name)}</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
    <div class="ov-empty">正在获取 1688 登录二维码…</div>
  `);
  try {
    const res = await api.post(`/1688/shops/${shop.id}/qrcode`, {}, { skipHydrate: true });
    if (request !== qrRequest || store.disposed) return;
    if (res?.shop?.login_status === "online") {
      closeModal();
      await load1688Data();
      renderActiveView();
      toast(`${shop.name} 已在线`);
      return;
    }
    const raw = String(res?.img || res?.qrcode_base64 || res?.qrcode_url || res?.qrcode || res?.qr_code || "").trim();
    const src = raw.startsWith("data:image/") ? raw : (/^[A-Za-z0-9+/=]+$/.test(raw) && raw.length > 64 ? `data:image/png;base64,${raw}` : raw);
    if (!src) throw new Error("未返回二维码图片");
    openModalHtml(`
      <div class="ov-row between"><h2 class="ov-card-title">扫码登录 · ${esc(shop.name)}</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
      <div style="display:grid;place-items:center;padding:12px 0;gap:10px;">
        <img src="${esc(src)}" alt="1688 二维码" style="width:190px;height:190px;border-radius:10px;background:#fff;padding:6px;">
        <span style="font-size:12px;color:var(--text-2);">请使用 1688 App 扫码确认登录，状态会自动更新</span>
      </div>
    `);
    const pollQr = async () => {
      if (request !== qrRequest || store.disposed) return;
      const st = await api.get(`/1688/shops/${shop.id}/status`, { skipHydrate: true }).catch(() => null);
      if (request !== qrRequest || store.disposed) return;
      if (st?.shop?.login_status === "online") {
        closeModal();
        await load1688Data();
        renderActiveView();
        toast(`${shop.name} 登录成功`);
        return;
      }
      qrPollTimer = setTimeout(pollQr, 2500);
    };
    qrPollTimer = setTimeout(pollQr, 2500);
  } catch (err) {
    if (request !== qrRequest || store.disposed) return;
    closeModal();
    toast(err.message || "获取二维码失败", "err");
  }
}

function bindEvents() {
  // Sidebar collapse & mobile drawer
  document.getElementById("btnCollapseSide")?.addEventListener("click", () => {
    toggleSidebarCollapsed();
    syncChrome();
  });
  document.getElementById("btnMobileMenu")?.addEventListener("click", () => {
    document.getElementById("ovApp")?.classList.add("is-mobile-open");
    const bd = document.getElementById("ovSideBackdrop");
    if (bd) bd.hidden = false;
  });
  document.getElementById("ovSideBackdrop")?.addEventListener("click", () => {
    document.getElementById("ovApp")?.classList.remove("is-mobile-open");
    const bd = document.getElementById("ovSideBackdrop");
    if (bd) bd.hidden = true;
  });

  // Nav clicks
  document.getElementById("ovNav")?.addEventListener("click", e => {
    const btn = e.target.closest("[data-nav]");
    if (btn) navigate(btn.dataset.nav);
  });

  // Topbar controls
  document.getElementById("btnOvTheme")?.addEventListener("click", () => {
    setTheme(store.theme === "obsidian" ? "alabaster" : "obsidian");
  });
  document.getElementById("btnOvRefresh")?.addEventListener("click", async () => {
    await refreshAllData();
    toast("数据已刷新");
  });
  document.getElementById("ovShopPill")?.addEventListener("click", () => navigate("publish"));
  document.getElementById("btnOvSyncAll")?.addEventListener("click", async () => {
    const targets = store.shops.filter(s => s.login_status === "online");
    const list = targets.length ? targets : store.shops;
    if (!list.length) { toast("请先添加 1688 店铺", "warn"); return; }
    store.trafficSyncing = true;
    syncChrome();
    let okCnt = 0, lastErr = "";
    for (const s of list) {
      try {
        await api.post(`/1688/shops/${s.id}/traffic/sync`, { days: store.trafficDays }, { skipHydrate: true });
        okCnt++;
      } catch (err) {
        lastErr = err.message || "同步失败";
      }
    }
    store.trafficSyncing = false;
    await load1688Data();
    renderActiveView();
    toast(okCnt ? `已同步 ${okCnt}/${list.length} 家店铺生意参谋数据` : (lastErr || "同步失败"), okCnt ? "ok" : "err");
  });

  document.getElementById("ovGlobalSearch")?.addEventListener("keydown", async e => {
    if (e.key !== "Enter") return;
    const kw = e.target.value.trim();
    clearTimeout(prodSearchTimer);
    store.productFilter = "all";
    store.productQuery = kw;
    await loadProducts({ page: 0 });
    navigate("products");
  });

  // Modal & Drawer close
  document.getElementById("ovModalHost")?.addEventListener("click", e => {
    if (e.target.id === "ovModalHost" || e.target.closest("[data-close-modal]")) closeModal();
  });
  document.getElementById("ovDrawerHost")?.addEventListener("click", e => {
    if (e.target.id === "ovDrawerHost" || e.target.closest("[data-close-drawer]")) closeDrawer();
  });

  // Main viewport delegated clicks
  const main = document.getElementById("ovMain");
  if (main) bindSeller(main, { render: renderActiveView, navigate, drawer: openDrawerHtml });
  if (main) bindPublisher(main, store.publisher, {
    data: () => store, render: renderActiveView, toast,
    prepare: items => preparePublishAssets(api, store.profile, items),
    post: (url, body) => api.post(url, body, { skipHydrate: true }),
    refresh: load1688Data, verify: openShopQrModal,
    setup: () => openModalHtml(renderShopModal("new"))
  });
  main?.addEventListener("click", async e => {
    const goNav = e.target.closest("[data-go-nav]");
    if (goNav) { navigate(goNav.dataset.goNav); return; }

    const shop = e.target.closest("[data-drill-shop]");
    if (shop) {
      store.trafficShopScope = shop.dataset.drillShop;
      store.trafficFilter = "all";
      store.trafficOverview = null;
      await navigate("traffic");
      await load1688Data();
      renderActiveView();
      return;
    }
    const publish = e.target.closest("[data-publish-product]");
    if (publish) {
      store.publisher.focus = publish.dataset.publishProduct;
      store.publisher.scope = "all";
      store.publisher.mode = "draft";
      store.publisher.targets.clear();
      await navigate("publish");
      const card = main.querySelector(".fc-ali-pub-card.is-focus");
      if (card) {
        card.scrollIntoView({ block: "center" });
        card.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
      } else toast("请先添加店铺并检查商品状态", "warn");
      return;
    }
    // Dashboard trend switches
    const tTab = e.target.closest("[data-trend-tab]");
    if (tTab) { store.trendTab = tTab.dataset.trendTab; renderActiveView(); return; }
    const tDays = e.target.closest("[data-trend-days]");
    if (tDays) {
      const days = Number(tDays.dataset.trendDays) === 30 ? 30 : 7;
      const request = ++trafficRequest;
      try {
        const data = await api.get(`/1688/traffic/overview?days=${days}`, { skipHydrate: true });
        if (request !== trafficRequest || store.activeNav !== "dashboard") return;
        store.trendDays = store.trafficDays = days;
        store.trafficOverview = data;
      } catch {
        toast("未能切换趋势区间，请重试", "err");
        return;
      }
      renderActiveView();
      return;
    }

    // Products filters & actions
    const pf = e.target.closest("[data-prod-filter]");
    if (pf) { store.productFilter = pf.dataset.prodFilter; await loadProducts({ page: 0 }); renderActiveView(); return; }
    const pp = e.target.closest("[data-prod-plat]");
    if (pp) { store.productPlatform = pp.dataset.prodPlat; renderActiveView(); return; }
    const pPage = e.target.closest("[data-prod-page]");
    if (pPage) { await loadProducts({ page: Number(pPage.dataset.prodPage) }); renderActiveView(); return; }
    const openProd = e.target.closest("[data-open-prod]");
    if (openProd) { await openProductDetail(openProd.dataset.openProd); return; }
    const delProd = e.target.closest("[data-del-prod]");
    if (delProd) {
      if (!confirm("确认删除该商品？")) return;
      const pKey = delProd.dataset.delProd;
      const sep = pKey.indexOf(":");
      await api.delete(`/products/${encodeURIComponent(pKey.slice(0, sep))}/${encodeURIComponent(pKey.slice(sep + 1))}`);
      await loadProducts();
      renderActiveView();
      toast("商品已删除");
      return;
    }

    // Sourcing template actions
    const tplCat = e.target.closest("[data-tpl-cat]");
    if (tplCat) { store.templateCategoryFilter = tplCat.dataset.tplCat; renderActiveView(); return; }
    const runTpl = e.target.closest("[data-run-tpl]");
    if (runTpl) {
      try {
        await api.post(`/1688/scrape-templates/${runTpl.dataset.runTpl}/run`, {}, { skipHydrate: true });
        toast("采集任务已启动");
        await load1688Data();
        renderActiveView();
      } catch (err) { toast(err.message || "启动采集失败", "err"); }
      return;
    }
    const editTpl = e.target.closest("[data-edit-tpl]");
    if (editTpl) {
      const tpl = store.scrapeTemplates.find(t => t.id === Number(editTpl.dataset.editTpl));
      if (tpl) openModalHtml(renderScrapeTemplateModal(tpl));
      return;
    }
    const delTpl = e.target.closest("[data-del-tpl]");
    if (delTpl) {
      if (!confirm("取消关注后停止后续定时检查，保留历史记录和已入库商品。确定取消关注？")) return;
      try {
        await api.delete(`/1688/scrape-templates/${delTpl.dataset.delTpl}`);
      } catch (err) { toast(err.message || "取消关注失败", "err"); return; }
      store.templateCategoryFilter = "全部";
      store.selectedTemplateIds.delete(Number(delTpl.dataset.delTpl));
      await load1688Data();
      renderActiveView();
      toast("已取消关注，历史商品已保留");
      return;
    }
    const company = e.target.closest("[data-view-company]");
    if (company) {
      try {
        await loadCompanyOffers(company.dataset.viewCompany);
        await navigate("sourcing");
        main.querySelector(".ov-offer-grid")?.scrollIntoView({ block: "center" });
      } catch (err) { toast(err.message || "读取竞对商品失败", "err"); }
      return;
    }
    const historyButton = e.target.closest("[data-offer-filter],[data-offer-page]");
    if (historyButton && store.activeCompany) {
      const { offerFilter, offerPage } = historyButton.dataset;
      try {
        await loadCompanyOffers(store.activeCompany.id, offerFilter || store.competitorHistory.filter, Number(offerPage || 1));
        renderActiveView();
      } catch (err) { toast(err.message || "新品查询失败", "err"); }
      return;
    }
    const pickCo = e.target.closest("[data-pick-company]");
    if (pickCo) {
      await loadCompanyOffers(pickCo.dataset.pickCompany).catch(err => toast(err.message, "err"));
      renderActiveView();
      return;
    }
    // 1688 Shops & Publish
    const browserSettings = e.target.closest("[data-shop-cdp]");
    if (browserSettings) {
      const shop = store.shops.find(s=>s.id === Number(browserSettings.dataset.shopCdp));
      if (shop) openModalHtml(renderShopModal("cdp",shop));
      return;
    }
    const loginBtn = e.target.closest("[data-shop-login]");
    if (loginBtn) {
      loginBtn.disabled = true;
      try {
        await openBrowserLogin(loginBtn.dataset.shopLogin);
      } catch(err) { toast(err.message || "窗口打开失败","err"); }
      finally { loginBtn.disabled = false; }
      return;
    }
    const qrBtn = e.target.closest("[data-shop-qr]");
    if (qrBtn) { await openShopQrModal(qrBtn.dataset.shopQr); return; }
    const ckBtn = e.target.closest("[data-shop-ck]");
    if (ckBtn) {
      const s = store.shops.find(x => x.id === Number(ckBtn.dataset.shopCk));
      if (s) openModalHtml(renderShopModal("ck", s));
      return;
    }
    const cfgBtn = e.target.closest("[data-shop-cfg]");
    if (cfgBtn) {
      const s = store.shops.find(x => x.id === Number(cfgBtn.dataset.shopCfg));
      if (s) openModalHtml(renderShopModal("cfg", s));
      return;
    }
    const chkBtn = e.target.closest("[data-shop-check]");
    if (chkBtn) {
      try {
        const checked = await api.get(`/1688/shops/${chkBtn.dataset.shopCheck}/status`, { skipHydrate: true });
        await load1688Data();
        renderActiveView();
        if (checked.status?.is_logged_in) toast("店铺账号已核验");
        else toast(checked.status?.message || "请在本店窗口登录后重新核验", "warn");
      } catch (err) { toast(err.message || "校验失败", "err"); }
      return;
    }
    const delShop = e.target.closest("[data-shop-del]");
    if (delShop) {
      if (!confirm("确认删除该 1688 店铺？")) return;
      await api.delete(`/1688/shops/${delShop.dataset.shopDel}`);
      await load1688Data();
      renderActiveView();
      toast("店铺已移除");
      return;
    }
    const action = e.target.closest("[data-matrix-approve],[data-matrix-check]");
    if (action) {
      if (action.disabled) return;
      action.disabled = true;
      try {
        const id = action.dataset.matrixApprove;
        if (id) {
          const t = store.publishTasks.find(t => t.id === id);
          const shop = store.shops.find(s => s.id === t.shop_id);
          const p = t.payload;
          const details = p.sku.map(s => [s.sku_id, s.SubSku1, s.SubSku2, "¥" + s.sku_price, "库存 " + s.sku_stock].filter(Boolean).join(" · "));
          if (!window.confirm([`仅批准并正式提交 ${shop.name} · ${shop.login_username}？`,
            `${t.cargo_number} · v${p.product_version} · 草稿 ${t.draft_id}`, p.title, ...details,
            `起订 ${p.min_order ?? "未知"} · 主图 ${p.gallery_image_urls.length} · 详情 ${p.detail_image_urls.length}`,
            `模板 ${p.shop_config.template_shop || "未设置"} · 运费 ${p.shop_config.freight_template || "未设置"}`].join("\n"))) return;
          await api.post("/1688/publish/approve", { task_id:id, shop_id:t.shop_id, draft_id:t.draft_id,
            version:p.product_version, request_key:"approve-"+id, confirm:true }, { skipHydrate:true });
          toast("已接收本店审批，请等待平台回执");
        } else {
          const filter = store.publisher.scope === "all" ? {} : { shop_id: Number(store.publisher.scope) };
          const result = await api.post("/1688/publish-batches/"+encodeURIComponent(action.dataset.matrixCheck)+"/reconcile", filter, {skipHydrate:true});
          toast(`已核实在售 ${result.counts.verified} · 已核验草稿 ${result.counts.verified_drafts}`);
        }
        await load1688Data();
        renderActiveView();
      } catch (err) { toast(err.message || "请核对原批次", "err"); }
      finally { action.disabled = false; }
      return;
    }
    const checkout = e.target.closest("[data-delivery],[data-verify-offer]");
    if (checkout) {
      if (checkout.disabled) return;
      checkout.disabled = true;
      try {
        const { delivery, verifyOffer } = checkout.dataset;
        if (verifyOffer) {
          const result = await api.post(`/1688/shops/${verifyOffer}/seller/sync`, {}, { skipHydrate: true });
          await load1688Data();
          renderActiveView();
          toast(result.verified ? `本次已核实 ${result.verified} 条上架记录` : "本次未核实新上架商品，请核对卖家后台", result.verified ? "ok" : "warn");
        } else {
          const filter = store.publisher.scope === "all" ? "" : "?shop_id=" + encodeURIComponent(store.publisher.scope);
          const data = await api.get(`/1688/publish-batches/${encodeURIComponent(delivery)}/delivery${filter}`, { skipHydrate: true });
          openDrawerHtml(renderShopDelivery(data));
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
          link.download = "交付单-" + delivery + ".json";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 30000);
          toast(`共 ${data.counts.total} 条，已核实上架 ${data.counts.verified} 条，待处理 ${data.counts.pending} 条`);
        }
      } catch (err) { toast(err.message || "交付核对失败", "err"); }
      finally { checkout.disabled = false; }
      return;
    }
    const retryPub = e.target.closest("[data-retry-pub]");
    if (retryPub) {
      if (retryPub.disabled) return;
      retryPub.disabled = true;
      try {
        const task = store.publishTasks.find(t => t.id === retryPub.dataset.retryPub);
        if (!task) throw new Error("任务已更新，请刷新");
        const live = task.mode === "live";
        if (live && !window.confirm("确认按当前商品资料重新正式上架？")) return;
        const item = { ...task };
        await preparePublishAssets(api, store.profile, [item]);
        await api.post(`/1688/publish-tasks/${encodeURIComponent(task.id)}/retry`, { confirm: live, version: item.version }, { skipHydrate: true });
        await load1688Data();
        renderActiveView();
        toast("已重新提交发品任务");
      } catch (err) { toast(err.message || "重试失败", "err"); }
      finally { retryPub.disabled = false; }
      return;
    }

    // Traffic filters & sync
    const trDays = e.target.closest("[data-tr-days]");
    if (trDays) { store.trafficDays = Number(trDays.dataset.trDays) === 30 ? 30 : 7; await load1688Data(); renderActiveView(); return; }
    const trMetric = e.target.closest("[data-tr-metric]");
    if (trMetric) { store.trafficMetric = trMetric.dataset.trMetric; renderActiveView(); return; }
    const trFilter = e.target.closest("[data-tr-filter]");
    if (trFilter) { store.trafficFilter = trFilter.dataset.trFilter; renderActiveView(); return; }
    const trSort = e.target.closest("[data-tr-sort]");
    if (trSort) { store.trafficSort = trSort.dataset.trSort; renderActiveView(); return; }
    const syncTr = e.target.closest("[data-sync-traffic]");
    if (syncTr) {
      const targetVal = syncTr.dataset.syncTraffic;
      const targets = targetVal === "all"
        ? store.shops
        : store.shops.filter(s => String(s.id) === String(targetVal));
      if (!targets.length) { toast("请先添加 1688 店铺", "warn"); return; }
      store.trafficSyncing = true;
      renderActiveView();
      let okCnt = 0, lastErr = "";
      for (const s of targets) {
        try {
          await api.post(`/1688/shops/${s.id}/traffic/sync`, { days: store.trafficDays }, { skipHydrate: true });
          okCnt++;
        } catch (err) {
          lastErr = err.message || "同步失败";
        }
      }
      store.trafficSyncing = false;
      await load1688Data();
      renderActiveView();
      toast(okCnt ? `已同步 ${okCnt}/${targets.length} 家店铺生意参谋数据` : (lastErr || "同步失败"), okCnt ? "ok" : "err");
      return;
    }

    // Named actions
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    if (act === "new-product-modal") openNewProductModal();
    else if (act === "open-tpl-modal") openModalHtml(renderScrapeTemplateModal(null));
    else if (act === "select-all-tpls") {
      store.scrapeTemplates
        .filter(t => store.templateCategoryFilter === "全部" || t.category === store.templateCategoryFilter)
        .forEach(t => store.selectedTemplateIds.add(t.id));
      renderActiveView();
    } else if (act === "clear-tpl-sel") {
      store.selectedTemplateIds.clear();
      renderActiveView();
    } else if (act === "run-selected-tpls") {
      const ids = [...store.selectedTemplateIds];
      if (!ids.length) return;
      try {
        await api.post("/1688/scrape-templates/run-batch", { template_ids: ids }, { skipHydrate: true });
        store.selectedTemplateIds.clear();
        toast(`已启动 ${ids.length} 家竞对采集任务`);
        await load1688Data();
        renderActiveView();
      } catch (err) { toast(err.message || "批量启动失败", "err"); }
    } else if (act === "save-quick-as-tpl") {
      const url = document.getElementById("ovQuickUrl")?.value?.trim() || "";
      openModalHtml(renderScrapeTemplateModal({ company_url: url, max_pages: 2, max_products: 24, ingest_to_pool: true }));
    } else if (act === "refresh-sourcing" || act === "refresh-publish") {
      await load1688Data();
      renderActiveView();
      toast("已更新");
    } else if (act === "new-shop-modal") openModalHtml(renderShopModal("new"));
    else if (act === "open-traffic-ingest") {
      if (!store.shops.length) { toast("请先添加 1688 店铺", "warn"); return; }
      openModalHtml(renderShopModal("traffic_ingest"));
    }
  });

  main?.addEventListener("change", async e => {
    if (e.target.id === "ovRunShop") {
      store.seller.runShop = e.target.value;
      renderActiveView();
      return;
    }
    const chk = e.target.closest("[data-tpl-check]");
    if (chk) {
      const id = Number(chk.dataset.tplCheck);
      if (chk.checked) store.selectedTemplateIds.add(id);
      else store.selectedTemplateIds.delete(id);
      renderActiveView();
      return;
    }
    if (e.target.id === "ovTrafficShopSelect") {
      store.trafficShopScope = e.target.value;
      await load1688Data();
      renderActiveView();
    }
  });

  main?.addEventListener("input", e => {
    if (e.target.id === "ovProdSearchIn") {
      ++productsRequest;
      clearTimeout(prodSearchTimer);
      const q = e.target.value;
      prodSearchTimer = setTimeout(async () => {
        store.productQuery = q;
        try {
          await loadProducts({ page: 0 });
          if (store.activeNav !== "products" || e.target.value !== q || !e.target.isConnected) return;
          const focused = document.activeElement === e.target;
          const caret = e.target.selectionStart;
          renderActiveView();
          const input = document.getElementById("ovProdSearchIn");
          if (focused && input) {
            input.focus({ preventScroll: true });
            input.setSelectionRange(caret, caret);
          }
        } catch (err) { toast(err.message || "搜索失败", "err"); }
      }, 260);
    }
  });

  // Delegated form submissions (Main + Modal + Drawer)
  document.addEventListener("submit", async e => {
    const form = e.target;
    if (!form?.id?.startsWith("ov")) return;
    e.preventDefault();
    const fd = new FormData(form);
    try {
      if (form.id === "ovQuickScrapeForm") {
        const shopId = Number(fd.get("shop_id") || 0) || undefined;
        await api.post("/1688/company/scrape", {
          shop_id: shopId,
          company_url: String(fd.get("company_url") || "").trim(),
          max_products: Math.max(1, Math.min(100, Number(fd.get("max_products") || 24))),
          ingest_to_pool: form.querySelector("[name=ingest_to_pool]")?.checked !== false
        }, { skipHydrate: true });
        toast("已启动 1688 竞对采集");
        await load1688Data();
        renderActiveView();
      } else if (form.id === "ovScrapeTplForm") {
        const tplId = form.dataset.tplId;
        const interval = Number(fd.get("interval_hours") || 0);
        if (interval && !fd.get("shop_id")) return toast("请指定用于定时检查的店铺账号", "warn");
        const payload = {
          name: String(fd.get("name") || "").trim(),
          interval_hours: interval,
          category: String(fd.get("category") || "").trim(),
          company_url: String(fd.get("company_url") || "").trim(),
          shop_id: fd.get("shop_id") ? Number(fd.get("shop_id")) : null,
          max_pages: Number(fd.get("max_pages") || 2),
          max_products: Number(fd.get("max_products") || 24),
          detail_limit: Number(fd.get("detail_limit") || 5),
          include_details: Boolean(form.querySelector("[name=include_details]")?.checked),
          ingest_to_pool: Boolean(form.querySelector("[name=ingest_to_pool]")?.checked),
          auto_publish_shop_ids: fd.getAll("auto_publish_shop_ids").map(Number).filter(Boolean),
          notes: String(fd.get("notes") || "").trim()
        };
        if (tplId) await api.patch(`/1688/scrape-templates/${tplId}`, payload, { skipHydrate: true });
        else await api.post("/1688/scrape-templates", payload, { skipHydrate: true });
        store.templateCategoryFilter = "全部";
        closeModal();
        await load1688Data();
        renderActiveView();
        toast(tplId ? "竞对设置已更新" : "已关注竞对");
      } else if (form.id === "ovNewProdForm") {
        await api.post("/canvas/products/save", {
          platform: String(fd.get("platform") || "1688"),
          product_name: String(fd.get("product_name") || "").trim(),
          product_category: String(fd.get("product_category") || "").trim(),
          sku: [{
            SubSku1: "款式:默认款",
            sku_price: String(fd.get("sku_price") || ""),
            sku_stock: 0,
            sku_weight: 50
          }]
        });
        closeModal();
        await loadProducts({ page: 0 });
        renderActiveView();
        toast("已保存新商品");
      } else if (form.id === "ovProdEditForm") {
        const pKey = form.dataset.pkey;
        const sep = pKey.indexOf(":");
        const plat = pKey.slice(0, sep);
        const pid = pKey.slice(sep + 1);
        let ver = Number(form.dataset.ver || 1);
        const basicRes = await api.patch(`/products/${encodeURIComponent(plat)}/${encodeURIComponent(pid)}/modules/basic`, {
          version: ver,
          data: {
            product_name: String(fd.get("product_name") || "").trim(),
            product_category: String(fd.get("product_category") || "").trim()
          }
        });
        ver = Number(basicRes?.product?.version || ver + 1);
        form.dataset.ver = String(ver);
        const listingTitle = String(fd.get("listing_title") || "").trim();
        if (listingTitle || store.productDetail?.listing_json?.title) {
          await api.patch(`/products/${encodeURIComponent(plat)}/${encodeURIComponent(pid)}/modules/listing`, {
            version: ver,
            data: { listing_json: { ...(store.productDetail?.listing_json || {}), title: listingTitle } }
          });
        }
        closeDrawer();
        await loadProducts();
        renderActiveView();
        toast("商品信息已保存");
      } else if (form.id === "ovShopCdpForm") {
        await api.post(`/1688/cdp/cdp-${form.dataset.shopId}/config`,{
          ip:String(fd.get("ip")).trim(),port:Number(fd.get("port")),language:fd.get("language"),
          width:Number(fd.get("width")),height:Number(fd.get("height"))
        },{skipHydrate:true});
        closeModal();
        await load1688Data();
        renderActiveView();
        toast("已保存，点击浏览器登录即可打开。");
      } else if (form.id === "ovNewShopForm") {
        const submitterAction = String(e.submitter?.dataset?.connectAction || "");
        const rawCookies = String(fd.get("cookies") || "").trim();
        const mode = submitterAction || (rawCookies ? "cookie" : "qr");
        if (mode === "cookie" && !rawCookies) {
          toast("请先粘贴 1688 Cookie，或点击「直接扫码登录」", "warn");
          return;
        }
        let cookies = rawCookies;
        if (mode === "cookie" && rawCookies.startsWith("[")) {
          try { cookies = JSON.parse(rawCookies); } catch (_) { toast("Cookie JSON 格式错误", "warn"); return; }
        }
        const shopName = String(fd.get("name") || "").trim() || `1688 店铺 ${(store.shops?.length || 0) + 1}`;
        const created = await api.post("/1688/shops", { name: shopName }, { skipHydrate: true });
        const shopId = Number(created?.shop?.id || 0);
        await load1688Data();
        renderActiveView();
        if (mode === "browser" && shopId) {
          closeModal();
          await openBrowserLogin(shopId);
        } else if (mode === "cookie" && shopId) {
          await api.post(`/1688/shops/${shopId}/cookies`, { cookies, verify: true }, { skipHydrate: true });
          closeModal();
          await load1688Data();
          renderActiveView();
          toast("Cookie 已导入并完成登录");
        } else if (shopId) {
          await openShopQrModal(shopId);
        } else {
          closeModal();
        }
      } else if (form.id === "ovShopCkForm") {
        await api.post(`/1688/shops/${form.dataset.shopId}/cookies`, {
          cookies: String(fd.get("cookies") || "").trim(),
          verify: true
        }, { skipHydrate: true });
        closeModal();
        await load1688Data();
        renderActiveView();
        toast("Cookie 已导入并完成验态");
      } else if (form.id === "ovShopCfgForm") {
        await api.patch(`/1688/shops/${form.dataset.shopId}/config`, {
          template_shop: String(fd.get("template_shop") || ""),
          ...(form.elements.default_cat_id.value !== form.elements.default_cat_id.defaultValue
            ? {default_cat_id: String(fd.get("default_cat_id") || "").trim()} : {}),
          send_address: String(fd.get("send_address") || ""),
          freight_template: String(fd.get("freight_template") || ""),
          user_category: String(fd.get("user_category") || "")
        }, { skipHydrate: true });
        closeModal();
        await load1688Data();
        renderActiveView();
        toast("店铺发品模板已保存");
      } else if (form.id === "ovTrafficIngestForm") {
        await api.post("/1688/traffic/ingest", {
          snapshots: [{
            shop_id: Number(fd.get("shop_id")),
            stat_date: String(fd.get("stat_date")),
            uv: Number(fd.get("uv") || 0),
            ctr: Number(fd.get("ctr") || 0),
            inquiry_count: Number(fd.get("inquiry_count") || 0),
            gmv: Number(fd.get("gmv") || 0)
          }]
        }, { skipHydrate: true });
        closeModal();
        await load1688Data();
        renderActiveView();
        toast("流量快照已录入");
      }
    } catch (err) {
      toast(err.message || "操作失败", "err");
    }
  });

  document.getElementById("ovModalBox")?.addEventListener("click", async e => {
    const resetBtn = e.target.closest("[data-shop-reset]");
    if (resetBtn) {
      await api.delete(`/1688/shops/${resetBtn.dataset.shopReset}/cookies`);
      closeModal();
      await load1688Data();
      renderActiveView();
      toast("店铺会话状态已清空");
    }
  });
}

async function boot() {
  document.documentElement.dataset.theme = store.theme;
  const hashNav = String(window.location.hash || "").replace(/^#/, "");
  if (Object.hasOwn(NAV_META, hashNav)) store.activeNav = hashNav;

  const bootText = document.getElementById("ovBootText");
  const resp = await fetch("/config.json", { cache: "no-store" });
  window.APP_CONFIG = resp.ok ? await resp.json() : { apiBaseUrl: "/api/v1" };
  window.APP_CONFIG.studioUi = true;

  await loadClassicScript("/shared/http-client.js");
  await loadClassicScript("/src/auth-bootstrap.js?v=cloud-auth-10");

  let profile = await window.FashionClipAuth.tryRestoreSession();
  if (!profile) {
    if (bootText) bootText.textContent = "请先登录星绘账号…";
    profile = await window.FashionClipAuth.openLoginModal("", { dismissible: false });
  }
  if (!profile) throw new Error("未登录账号");
  store.profile = profile;

  window.addEventListener("fc-profile-updated", ev => {
    if (!ev?.detail?.user) return;
    store.profile = ev.detail;
    syncChrome();
  });

  on("theme-change", () => syncChrome());
  bindEvents();
  syncProductionEvents();
  await refreshAllData();

  document.getElementById("ovBoot").hidden = true;
  document.getElementById("ovApp").hidden = false;
  renderActiveView();

  window.addEventListener("focus", onTaskUpdate);
  window.addEventListener("pageshow", e => { if (e.persisted) location.reload(); });
  window.addEventListener("pagehide", () => {
    store.disposed = true;
    syncProductionEvents();
    window.removeEventListener("focus", onTaskUpdate);
    if (scrapePollTimer) clearTimeout(scrapePollTimer);
    if (pubPollTimer) clearTimeout(pubPollTimer);
    if (qrPollTimer) clearTimeout(qrPollTimer);
    if (prodSearchTimer) clearTimeout(prodSearchTimer);
    disposeOverviewAssets();
  }, { once: true });
}

boot().catch(err => {
  const bootText = document.getElementById("ovBootText");
  if (bootText) bootText.textContent = err?.message || "加载总览失败";
});
