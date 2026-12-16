import { createPublishDraft } from "../ali1688/publish.js";
/** Lightweight reactive store for the SaaS Overview console (shares theme & auth with /canvas). */
const bus = new EventTarget();

const THEME_KEY = "fc-standalone-canvas-theme-v2";
const COLLAPSE_KEY = "fc-saas-overview-rail-v2";

function readInitialTheme() {
  try { return localStorage.getItem(THEME_KEY) || "obsidian"; }
  catch (_) { return "obsidian"; }
}

function readInitialCollapsed() {
  try { return localStorage.getItem(COLLAPSE_KEY) !== "0"; }
  catch (_) { return true; }
}

export const store = {
  disposed: false,
  theme: readInitialTheme(),
  sidebarCollapsed: readInitialCollapsed(),
  activeNav: "dashboard",
  globalSearch: "",

  // Auth & Account
  profile: null,
  billing: null,
  usageToday: null,
  usage7d: null,
  usage30d: null,
  subAccounts: null,
  apiTokens: [],
  clientPackages: [],

  // Overview Preferences
  trendTab: "gmv", // "gmv" | "uv" | "reveal" | "orders"
  trendDays: 7, // 7 | 30
  opsMode: "all", // "all" | "shop"
  opsShopId: null,
  opsOverview: null,

  // Products
  products: [],
  productSummary: { total: 0, scored: 0, unscored: 0, unbound: 0, risk: 0, ready: 0 },
  productPagination: { offset: 0, limit: 50, total: 0 },
  productFilter: "all", // all | ready | unbound | risk | unscored
  productPlatform: "all", // all | temu | tiktok | shein | 1688
  productQuery: "",
  productDetail: null,

  // Queue summaries
  queueStatus: { active: 0, per_account_limit: 100, pending: 0, server_active: 0, server_limit: 1000 },
  recentBatches: [],

  // 1688 Matrix & Templatized Sourcing
  seller: {
    summaries: [], shopId: null, metric: "uv", busy: new Set(), list: null,
    runs: [], runShop: "all",
    filter: "all", page: 1, query: "", loading: false, error: "", summaryError: ""
  },
  shops: [],
  companies: [],
  activeCompany: null,
  companyProducts: [],
  competitorHistory: { filter: "latest", page: 1, total: 0, limit: 100 },
  scrapeTemplates: [],
  selectedTemplateIds: new Set(),
  templateCategoryFilter: "全部",
  scrapeJobs: [],
  publisher: { ...createPublishDraft(), matrix: true },
  publishTasks: [],
  trafficDays: 7,
  trafficShopScope: "all",
  trafficTab: "own", // "own" | "comp"
  trafficMetric: "uv", // "uv" | "gmv" | "reveal" | "pv" | "orders" | "ctr"
  trafficFilter: "all", // "all" | "paid" | "low_ctr" | "rising"
  trafficSort: "uv", // "uv" | "pay_amt" | "reveal_cnt" | "ctr_asc"
  trafficSyncing: false,
  trafficOverview: null,

  // Operations, Pricing & 3D Schemes
  opsSettings: { fxRate: 7.24, logisticsPerKg: 60, adRate: 0.05, expenses: [], inventory: [], productPricing: {} },
  pricingProducts: [],

  // Standalone Hot-Product Derivations
  derivations: { rows: [], total: 0, pickedOnly: false, q: "", loading: false, summary: { rows: 0, items: 0, picked: 0 } },

  // Dual-Folder Product × Scene Batch Swap
  sceneSwap: {
    batches: [], activeBatchId: null, defaultPrompt: "",
    draftProducts: [], draftScenes: [], draftMode: "matrix", draftPrompt: "",
    uploading: false, submitting: false
  },
};

export function on(type, fn) {
  bus.addEventListener(type, fn);
  return () => bus.removeEventListener(type, fn);
}

export function emit(type, detail) {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}

export function setTheme(next) {
  const theme = next === "alabaster" ? "alabaster" : "obsidian";
  store.theme = theme;
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
  emit("theme-change", theme);
}

export function toggleSidebarCollapsed() {
  store.sidebarCollapsed = !store.sidebarCollapsed;
  try { localStorage.setItem(COLLAPSE_KEY, store.sidebarCollapsed ? "1" : "0"); } catch (_) {}
  emit("layout-change");
}

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtNum(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? v.toLocaleString("zh-CN") : "0";
}

export function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const pad = v => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function toast(message, type = "ok") {
  const stack = document.getElementById("ovToastStack");
  if (!stack || !message) return;
  const el = document.createElement("div");
  el.className = `ov-toast ${type}`;
  el.textContent = String(message);
  stack.appendChild(el);
  setTimeout(() => { el.remove(); }, 3400);
}
