/** Lightweight vanilla EventTarget store (zero framework dependencies). */
const bus = new EventTarget();

const initialTheme = (() => {
  try { return localStorage.getItem("fc-standalone-canvas-theme-v2") || "obsidian"; }
  catch (_) { return "obsidian"; }
})();

const initialSidebar = (() => {
  try { return localStorage.getItem("fc-standalone-canvas-sidebar") !== "0"; }
  catch (_) { return true; }
})();

const initialDrawerSide = (() => {
  try { return localStorage.getItem("fc-standalone-canvas-drawer-side") === "right" ? "right" : "left"; }
  catch (_) { return "left"; }
})();

export function createEmptyProductDraft() {
  return {
    platform: "1688",
    platform_id: "",
    version: 0,
    product_name: "",
    product_category: "",
    main_image_url: "",
    gallery_image_urls: [],
    detail_image_urls: [],
    specGroups: [{ name: "款式", values: ["默认款"] }],
    sku: [{
      sku_id: uid("sku"),
      SubSku1: "款式:默认款",
      SubSku2: "",
      spec0: "默认款",
      spec1: "",
      sku_price: "",
      sku_stock: 0,
      sku_length: "10",
      sku_width: "10",
      sku_height: "3",
      sku_weight: 50,
      sku_image_url: "",
      sku_image_urls: []
    }],
    attributes_json: [],
    listing_json: {
      title: "",
      language: "English",
      bullet_points: [],
      description: "",
      keywords: [],
      highlights: []
    },
    dirty: false
  };
}

export const store = {
  theme: initialTheme,
  sidebarOpen: false,
  sidebarTab: "products",
  popTab: "",
  popPinned: false,
  profile: null,
  credits: null,
  rates: { image_cost: 4, brief_cost: 2, listing_cost: 3, canvas_plan_cost: 2, canvas_plan_always: true },
  apiPolicy: { studio_poll_ms: 2500, hidden_poll_ms: 12000, canvas_save_ms: 1200 },
  boards: [],
  activeBoardId: "",
  graphs: Object.create(null),
  versions: Object.create(null),
  conflicts: Object.create(null),
  syncStates: Object.create(null),
  templates: [],
  scenes: [],
  coverCatalog: { stores: [], cover_materials: [], sku_materials: [], main_templates: [], sku_templates: [] },
  queueStatus: { active: 0, per_account_limit: 100, pending: 0, server_active: 0, server_limit: 1000 },
  products: [],
  productSummary: { total: 0 },
  productPagination: { offset: 0, limit: 50, total: 0 },
  productPlatformFilter: "all",
  productQuery: "",
  productLoading: false,
  selectedProductKey: "",
  productDraft: createEmptyProductDraft(),
  productDrawer: {
    open: false,
    minimized: false,
    x: 420,
    y: 62,
    w: 540,
    h: 610,
    saving: false
  },
  disposed: false
};

export function showHoverPreview(src, label, rect) {
  const box = document.getElementById("fcHoverPreview");
  const img = document.getElementById("fcHoverImg");
  const cap = document.getElementById("fcHoverCap");
  if (!box || !img || !src || !rect) return;
  img.src = src;
  if (cap) {
    cap.textContent = label || "";
    cap.hidden = !label;
  }
  const left = rect.left > 240 ? rect.left - 228 : rect.right + 12;
  const top = Math.max(12, Math.min(window.innerHeight - 256, rect.top - 16));
  box.style.left = Math.max(8, Math.min(window.innerWidth - 224, left)) + "px";
  box.style.top = top + "px";
  box.hidden = false;
}

export function hideHoverPreview() {
  const box = document.getElementById("fcHoverPreview");
  if (box) box.hidden = true;
}

export function emit(eventName, detail = null) {
  bus.dispatchEvent(new CustomEvent(eventName, { detail }));
}

export function on(eventName, handler) {
  bus.addEventListener(eventName, handler);
  return () => bus.removeEventListener(eventName, handler);
}

export function activeBoard() {
  return store.boards.find(b => b.id === store.activeBoardId) || null;
}

export function activeGraph() {
  return store.activeBoardId ? (store.graphs[store.activeBoardId] || null) : null;
}

export function setTheme(nextTheme) {
  store.theme = nextTheme === "alabaster" ? "alabaster" : "obsidian";
  document.documentElement.dataset.theme = store.theme;
  try { localStorage.setItem("fc-standalone-canvas-theme-v2", store.theme); } catch (_) {}
  emit("theme-change", store.theme);
}

export function toast(message, kind = "info") {
  const stack = document.getElementById("toastStack");
  if (!stack || !message) return;
  const el = document.createElement("div");
  el.className = `fc-toast ${kind}`;
  el.textContent = String(message);
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, kind === "err" ? 4200 : 2800);
}

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function uid(prefix) {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : (Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
  return `${prefix}-${rand}`;
}
