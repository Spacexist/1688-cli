import { installListing } from "./listing.js";
import { setupOperations } from "./operations.js";
import { setupMatrix } from "./shop-matrix.js";
import { installProductLogistics } from "./product-logistics.js";
import { installQuickPublish } from "./quick-publish.js";

export function installShopPanels({state, notes, showToast, saveBeforePublish, reloadProduct}) {
  const byId = id => document.getElementById(id);
  const rail = byId("shopRail"), grid = byId("workspaceGrid");
  const user = state.profile.user;
  const queueVisible = () => matchMedia("(max-width: 960px)").matches ? grid.dataset.pane === "queue" : !state.railCollapsed;
  const enabled = user?.role === "admin" || state.profile.features?.allow_1688;
  if (!enabled) {
    byId("queueToggle").onclick = () => byId("btnToggleRail").click();
    byId("btnToggleRail").addEventListener("click",()=>byId("queueToggle").setAttribute("aria-pressed",String(queueVisible())));
    return;
  }
  rail.querySelectorAll("[data-panel],.fc-rail-sep").forEach(el => { el.hidden = false; });
  const shared = {
    shopId: null, state, back, logisticsSnapshot: null, onLogisticsUpdate: null,
    select(id) { this.shopId = id || null; },
    stores() { activate("matrix"); }
  };
  if (user?.role === "operator") {
    rail.querySelectorAll('[data-panel]:not([data-panel="ops"])').forEach(el=>{el.hidden=true;});
  }
  const panels = {listing:installListing(shared), ops:setupOperations(shared), matrix:setupMatrix(shared)};
  const logistics=user?.role!=="operator" && installProductLogistics(byId("stShipping"),shared,showToast);
  const quickPublish=user?.role!=="operator" && installQuickPublish({
    barRoot: byId("sec-publish-bar"),
    dialogRoot: byId("quickPublishDialog"),
    shared, state, showToast, saveBeforePublish, reloadProduct,
    refreshLogistics: () => logistics && logistics()
  });
  shared.onLogisticsUpdate = () => quickPublish && quickPublish.refreshBar();
  let active = "", opening = false;
  const busy = () => active && byId(active).hasAttribute("aria-busy");
  function paint() {
    grid.inert = Boolean(active);
    byId("stApp").querySelector(".topbar").inert = Boolean(active);
    byId("stShade").hidden = !active;
    rail.querySelectorAll("[data-panel]").forEach(btn => btn.setAttribute("aria-pressed", String(btn.dataset.panel === active)));
    byId("queueToggle").setAttribute("aria-pressed", String(!active && queueVisible()));
  }
  function dismiss() {
    if (!active) return;
    const old = active;
    panels[old].close();
    active = "";
    paint();
    if (logistics) logistics();
    rail.querySelector('[data-panel="'+old+'"]').focus({preventScroll:true});
  }
  function back() {
    if (history.state?.shopPanel) history.back();
    else dismiss();
  }
  async function activate(name, restore = false) {
    if (opening || busy() || !Object.hasOwn(panels,name) || (user?.role==="operator" && name!=="ops")) return;
    if (active === name) return back();
    opening = true;
    try {
      if (!active && (state.saving || state.dirty || !await notes.sync() || state.dirty || state.saving)) {
        if (restore) history.replaceState(null,"",location.pathname+location.search);
        return showToast("请先保存当前商品和笔记。","warn");
      }
      const replace = Boolean(active);
      dismiss();
      active = name;
      if (!restore) history[replace ? "replaceState" : "pushState"]({shopPanel:name},"","#"+name);
      paint();
      await panels[name].open();
    } catch (error) {
      showToast(error.message,"err");
      if (active === name) back();
    } finally { opening = false; }
  }
  byId("queueToggle").onclick = () => {
    if (busy()) return;
    if (active) {
      if (state.railCollapsed) byId("btnToggleRail").click();
      return back();
    }
    byId("btnToggleRail").click();
  };
  byId("btnToggleRail").addEventListener("click",paint);
  byId("stShade").onclick = () => { if (!busy()) back(); };
  rail.querySelectorAll("[data-panel]").forEach(el => el.onclick = () => activate(el.dataset.panel));
  document.addEventListener("click",e => {
    const control = e.target.closest("[data-panel-expand]");
    if (!control) return;
    const wide = control.closest("dialog").classList.toggle("is-wide");
    control.setAttribute("aria-pressed",String(wide));
    control.title = wide ? "收窄面板" : "展开面板";
  });
  window.addEventListener("popstate",() => {
    const next = history.state?.shopPanel;
    if (!next) return dismiss();
    if (active !== next) activate(next,true);
  });
  document.addEventListener("keydown",e => {
    if (e.key !== "Escape" || !active || document.querySelector("#lsDrawer[open]")) return;
    e.preventDefault();
    if (busy()) return;
    if (active === "ops" && byId("ops").querySelector(".drawer")) panels.ops.closeDrawer();
    else back();
  });
  paint();
  if (logistics) logistics();
  if (history.state?.shopPanel) activate(history.state.shopPanel,true);
  return {
    refreshLogistics: () => { if (logistics) logistics(); },
    refreshPublishBar: () => { if (quickPublish) quickPublish.refreshBar(); },
    getShopId: () => shared.shopId || shared.logisticsSnapshot?.shop?.id || null
  };
}
