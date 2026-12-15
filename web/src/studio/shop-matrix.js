import { createScopedApi } from "../shared-app/http.js";
import { esc } from "../shared-app/bootstrap.js";
import { bindPublisher, createPublishDraft, rememberPublisher, renderPublisher } from "../ali1688/publish.js";
import { preparePublishAssets } from "../ali1688/publish-assets.js";
import { panelHead } from "./panel-head.js";

const status = {online:"已连接", login_required:"需登录", verification_required:"等待验证", offline:"未连接"};
const safeUrl = url => /^(?:https:\/\/|\/api\/v1\/cache\/image\/)/.test(url) ? url : "";

export function setupMatrix({state, back}) {
  const root = document.getElementById("matrix");
  const api = createScopedApi({getTenantId:()=>state.tenantId,isDisposed:()=>state.disposed});
  const draft = {...createPublishDraft(), matrix:true};
  let data, tab, loading = false;
  const message = text => { root.querySelector("output").textContent = text; };
  const post = (route,input) => api.post(route,input,{skipHydrate:true});
  const pane = document.createElement("section");
  pane.className = "shop-content";
  function render() {
    if (!root.open || !data) return;
    root.toggleAttribute("aria-busy", draft.busy || loading);
    const restore = rememberPublisher(pane);
    root.querySelectorAll("[data-tab]").forEach(btn => btn.setAttribute("aria-pressed",String(btn.dataset.tab===tab)));
    if (tab==="publish") {
      pane.innerHTML = renderPublisher(draft,data,{esc,safeUrl});
      restore?.();
      return;
    }
    pane.innerHTML = `<form id="newShop"><input name="name" placeholder="输入新店铺名称" aria-label="店铺名称" required maxlength="60"><button class="primary">添加店铺</button></form>
      <div class="shop-list">${data.shops.map(s=>`<article class="shop-card">
      <div><span class="shop-brand">1688</span><strong>${esc(s.name)}</strong>
      <span class="connection ${s.login_status==="online"?"ok":""}">${status[s.login_status] || "待核对"}</span></div>
      <small>${esc(s.login_username || "尚未绑定账号")} · ${esc(s.publish_config?.freight_template || "运费未设置")}</small>
      <div><button data-status="${s.id}">检查账号</button><button data-login="${s.id}">打开登录窗口</button></div>
      </article>`).join("") || '<p class="shop-wait">尚未绑定店铺。添加店铺后，在对应窗口核对账号。</p>'}</div>`;
  }
  async function refresh() {
    const [shops,tasks] = await Promise.all([api.get("/1688/shops"),api.get("/1688/publish-tasks?limit=120")]);
    data = {shops:shops.shops, publishTasks:tasks.tasks, products:state.queue};
  }
  function stores() { tab = "shops"; render(); }
  bindPublisher(pane,draft,{data:()=>data, render, post, refresh, toast:message,
    prepare: items=>preparePublishAssets(api,state.profile,items), setup:stores, verify:stores});
  async function perform(fn) {
    if (draft.busy || loading) return;
    loading = true;
    root.setAttribute("aria-busy","true");
    message("");
    try { await fn(); }
    catch(error) { message(error.message || "读取失败，请稍后刷新。"); }
    finally { loading=false; root.removeAttribute("aria-busy"); render(); }
  }
  root.addEventListener("submit",e=>{
    if (e.target.id !== "newShop") return;
    e.preventDefault();
    const name = new FormData(e.target).get("name")?.trim();
    if (!name) return;
    perform(async()=>{ await post("/1688/shops",{name}); message("已添加店铺，请核对账号。"); await refresh(); });
  });
  root.addEventListener("click",e=>{
    const btn=e.target.closest("button");
    if (!btn || loading || draft.busy || btn.closest(".pub-panel")) return;
    const d=btn.dataset;
    if (d.op==="back") return back();
    if (d.op==="refresh") return perform(refresh);
    if (d.tab && data) { tab=d.tab; render(); }
    if (d.status) perform(async()=>{
      const result=await api.get("/1688/shops/"+d.status+"/status");
      message(result.status?.is_logged_in ? "已核对店铺账号。" : "请在该店窗口完成验证。");
      await refresh();
    });
    if (d.login) perform(async()=>{
      await post("/1688/cdp/cdp-"+d.login+"/login",{});
      message("请在该店的浏览器窗口登录，完成后检查账号。");
      await refresh();
    });
  });
  return {
    open() {
      data=null;
      Object.assign(draft,createPublishDraft(),{matrix:true,preview:null});
      tab="shops";
      root.innerHTML=panelHead("多店管理",'<button data-op="refresh">刷新</button>',root.classList.contains("is-wide"))+
        '<div class="shop-switch"><button data-tab="shops">店铺连接</button><button data-tab="publish">分店铺货</button>'+
        '<a href="/overview#publish" target="_blank" rel="noopener">审批与交付 ↗</a></div><output role="status"></output>';
      pane.innerHTML='<p class="shop-wait">正在读取店铺…</p>';
      root.append(pane);
      root.show();
      return perform(refresh);
    },
    close() {root.close(); data=null; pane.replaceChildren();}
  };
}
