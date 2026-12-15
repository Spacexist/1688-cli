import { store, toast } from "./store.js";
import { api } from "./api.js";
import { sellerDetail } from "./views-seller.js";

const state = store.seller;
const options = { skipHydrate: true };
let catalogRequest = 0;
let summaryRequest = 0;

function resetList() {
  ++catalogRequest;
  Object.assign(state, { list: null, page: 1, query: "", filter: "all", error: "", loading: false });
}

export async function loadSellerSummary() {
  const seq = ++summaryRequest;
  try {
    const result = await api.get("/1688/seller/overview", options);
    if (seq !== summaryRequest) return;
    state.summaries = result.shops;
    state.runs = result.production_runs || [];
    if (!state.runs.some(r => String(r.shop_id) === state.runShop)) state.runShop = "all";
    state.summaryError = "";
  } catch (err) {
    if (seq !== summaryRequest) return;
    state.summaries = [];
    state.runs = [];
    state.summaryError = err.message || "暂时无法读取卖家数据";
  }
}

export async function loadSellerOffers() {
  const id = state.shopId;
  const seq = ++catalogRequest;
  state.error = "";
  state.list = null;
  state.loading = Boolean(id);
  if (!id) return;
  const params = new URLSearchParams({ page: state.page, filter: state.filter, query: state.query });
  try {
    const list = await api.get(`/1688/shops/${id}/offers?${params}`, options);
    if (seq === catalogRequest && list.shop_id === id) state.list = list;
  } catch (err) {
    if (seq === catalogRequest) state.error = err.message || "无法读取商品";
  } finally {
    if (seq === catalogRequest) state.loading = false;
  }
}

export function selectSellerShop(id) {
  if (state.shopId !== id) {
    resetList();
    state.shopId = id;
    state.metric = "uv";
  }
}

export async function reconcileSellerShop() {
  if (!store.shops.some(s => s.id === state.shopId)) selectSellerShop(store.shops[0]?.id || null);
  if (store.activeNav === "seller") await loadSellerOffers();
}

export function bindSeller(main, { render, navigate, drawer }) {
  const redraw = () => { if (!store.disposed && store.activeNav === "seller") render(); };
  const reload = async () => {
    const work = loadSellerOffers();
    redraw();
    await work;
    redraw();
  };
  function showHour(input, hour) {
    const plot = input.closest(".sl-plot");
    const text = JSON.parse(input.dataset.readings)[hour];
    input.value = hour;
    input.setAttribute("aria-valuetext", text);
    plot.style.setProperty("--hour", hour);
    plot.querySelector("output").textContent = text;
  }
  main.addEventListener("pointermove", e => {
    if (e.pointerType !== "mouse" || !e.target.matches("[data-readings]")) return;
    const rect = e.target.getBoundingClientRect();
    const hour = Math.max(0, Math.min(23, Math.round(23 * (e.clientX - rect.left) / rect.width)));
    if (e.target.valueAsNumber !== hour) showHour(e.target, hour);
  });
  main.addEventListener("input", e => {
    if (e.target.matches("[data-readings]")) showHour(e.target, e.target.valueAsNumber);
  });
  main.addEventListener("change", e => {
    if (e.target.matches("[data-seller-shop]")) {
      selectSellerShop(Number(e.target.value));
      reload();
    }
  });
  main.addEventListener("submit", e => {
    if (!e.target.matches("[data-seller-search]")) return;
    e.preventDefault();
    state.query = e.target.elements.query.value.trim();
    state.page = 1;
    reload();
  });
  main.addEventListener("click", async e => {
    const button = e.target.closest("[data-seller-action]");
    if (!button) return;
    const { sellerAction: action, value } = button.dataset;
    if (action === "open") {
      selectSellerShop(Number(value));
      await navigate("seller");
    } else if (action === "detail") {
      const row = state.list?.items.find(item => item.offer_id === value);
      if (row) drawer(sellerDetail(row));
    } else if (action === "metric") {
      state.metric = value;
      redraw();
    } else if (action === "sync") {
      const id = state.shopId;
      if (!id || state.busy.has(id)) return;
      const shopName = store.shops.find(s => s.id === id)?.name || "";
      state.busy.add(id);
      redraw();
      try {
        const result = await api.post(`/1688/shops/${id}/seller/sync`, {}, options);
        await loadSellerSummary();
        if (result.verified) {
          const refreshed = await api.get("/1688/publish-tasks?limit=120", options).catch(() => null);
          if (refreshed?.tasks) store.publishTasks = refreshed.tasks;
        }
        if (id === state.shopId && store.activeNav === "seller") await loadSellerOffers();
        const partial = !result.fields.includes("shipping") || !result.fields.includes("valid");
        toast(`${shopName} · ${partial ? "部分数据未返回，" : ""}更新 ${result.updated} 款商品，${result.fields.length} 项统计`, partial ? "warn" : "ok");
      } catch (err) {
        toast(shopName + " · " + (err.message || "同步失败，已保留上次数据"), "err");
      } finally {
        state.busy.delete(id);
        redraw();
        if (!store.disposed && store.activeNav === "dashboard") render();
      }
    } else {
      if (action === "filter") state.filter = value;
      if (action === "clear") resetList();
      state.page = action === "page" ? Number(value) : 1;
      await reload();
      if (action === "page") main.querySelector(".sl-catalog")?.scrollIntoView({ block: "start" });
    }
  });
}
