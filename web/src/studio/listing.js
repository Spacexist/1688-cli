import { panelHead } from "./panel-head.js";
import { esc } from "../shared-app/bootstrap.js";
import { manualTemplate, snapshotChoices } from "./listing-import.js";
import {modulePanel,moduleChange,freightOptions,shippingLabel} from "./listing-modules.js";
import { createScopedApi } from "../shared-app/http.js";
import { categoryLabel, categoryId, categoryOptions, commonCategories, shopCategory } from "../ali1688/categories.js";
import { labels, key, time, btn, listingTable, detail, templatePanel } from "./listing-view.js";

const tabs = {upload:"商品预检", approval:"上架审批", delivery:"交付中心", template:"店铺模板"};
const emptyFilters = () => ({query:"",status:"",batch_id:"",from:"",to:""});
const identity = r => ({product_platform:r.platform,product_platform_id:r.platform_id,version:r.version});

export function installListing(shared) {
  const { state, back } = shared;
  const root = document.getElementById("listing");
  const api = createScopedApi({getTenantId:()=>state.tenantId,isDisposed:()=>state.disposed});
  const get = id => root.querySelector("#ls"+id);
  let imports = [], shops = [], shop, records = [], center, rows = [], focus, templates;
  const choices=new Map();
  let modules;
  const optionsFor=r=>{
    const choice=r.listing_choice || choices.get(key(r));
    return choice && Object.keys(choice).length?{listing_options:{[shop.id]:choice}}:{};
  };
  function options(r) {
    const choice=choices.get(key(r)) || {};
    const sellerPays=choice.freight_id===undefined && modules?.product_shipping?.[key(r)]?.freight_type==="F";
    const galleryCount=r.main_images ?? r.gallery_count ?? r.gallery_image_urls?.length ?? (r.main_image_url?1:0);
    return `<div class="ls-extra ls-line">
      ${modules?.logistics?`<select aria-label="本款运费" data-choice="freight_id">${freightOptions(modules,choice.freight_id,sellerPays)}</select>`:""}
      ${modules?.content_ids?.length?`<select aria-label="本款内容" data-choice="content_id"><option value="">跟随类目</option>
        ${modules.content_ids.map(id=>`<option ${id===choice.content_id?"selected":""} value="${esc(id)}">${esc(id)}</option>`).join("")}</select>`:""}
      <select data-choice="white_index" aria-label="本款白底图"><option value="">未标白底图</option>
        ${Array.from({length:galleryCount},(_,i)=>`<option value="${i}" ${choice.white_index===i?"selected":""}>第 ${i+1} 张排最后</option>`).join("")}
      </select></div>`;
  }
  let tab = "upload", filters = emptyFilters(), busy = false, previews = new Map(), timer;
  const post = (path,body) => api.post("/1688/"+path,body);
  const request = () => crypto.randomUUID();
  // Retain a key across uncertain HTTP outcomes, including a tab reload.
  async function publish(body) {
    const bytes=new TextEncoder().encode(JSON.stringify([state.tenantId,state.profile.user.id,body]));
    const id="listing:"+Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))).join(".");
    let request_key=request();
    try {
      request_key=sessionStorage.getItem(id) || request_key;
      sessionStorage.setItem(id,request_key);
    } catch { /* Server-side deduplication also checks active tasks and known drafts. */ }
    const result=await post("publish/batch",{...body,request_key});
    try { sessionStorage.removeItem(id); } catch {}
    return result;
  }
  const selected = () => focus ? [focus] : [...root.querySelectorAll(".ls-entry input:checked")].map(el=>rows[el.value]);
  const notify = message => { get("Message").textContent = message; };
  const close = () => { focus = null; get("Drawer").close(); };
  const uploads = () => records.filter(p => !center.items.some(t => key(t)===key(p) && t.version===p.version &&
    t.approval!=="expired" && t.approval!=="returned" && t.stage!=="draft_mismatch"));
  const filter = () => {
    const query = {shop_id:shop.id};
    for (const [k,v] of Object.entries(filters)) {
      if (v) query[k] = ["from","to"].includes(k) ? new Date(v+(k==="to"?"T23:59:59.999":"T00:00:00")).toISOString() : v;
    }
    return query;
  };
  const read = () => post("delivery_center",{shop_id:shop.id});
  async function products() {
    const all = [];
    let offset = 0;
    do {
      const page = await api.get("/studio/products?limit=100&offset="+offset);
      all.push(...page.items);
      offset = page.next_offset;
    } while (offset != null);
    return all;
  }

  function shell() {
    root.innerHTML = panelHead("单店上传", btn("refresh","刷新"), root.classList.contains("is-wide")) +
      `<div class="ls-layout"><main>
        <div class="ls-line shop-bar"><select id="lsShop" aria-label="当前店铺"></select><small id="lsAccount"></small>
        ${btn("status","检查账号")}${btn("login","登录")}</div>
        <p id="lsMessage" role="status">正在读取店铺…</p>
        <div id="lsBody"></div>
      </main></div><dialog id="lsDrawer" aria-label="商品核对"></dialog>`;
    get("Drawer").oncancel = () => { focus=null; };
  }

  function tableLabels(parent) {
    for (const table of parent.querySelectorAll("table")) {
      const names = [...table.querySelectorAll("th")].map(th=>th.textContent);
      for (const td of table.querySelectorAll("td")) td.dataset.label=names[td.cellIndex];
    }
  }
  function draw(row) {
    focus=row;
    const bound=row.listing_modules,info=modules?.logistics;
    const rate=bound?.freight_id && info?.freight?.find(f=>f.id===bound.freight_id && f.rate_digest===bound.rate_digest);
    const address=info?.locations?.find(a=>a.id===bound?.address)?.label || (bound?.address && bound.address===info?.address?info.region:"");
    get("Drawer").innerHTML=detail(row,tab==="upload",{freight:bound?.freight_type==="F"?"卖家承担运费":rate?shippingLabel(rate):"",address});
    tableLabels(get("Drawer"));
    if (!get("Drawer").open) get("Drawer").showModal();
  }

  async function refresh() {
    clearTimeout(timer);
    previews.clear();
    close();
    get("Body").innerHTML="";
    [records,center,modules] = await Promise.all([products(),read(),post("listing_modules",{shop_id:shop.id})]);
    for (const [id,freight_id] of Object.entries(modules.product_freight || {})) {
      if (freight_id && !choices.has(id)) choices.set(id,{freight_id});
    }
    await render();
    if (center.items.some(t=>["queued","running"].includes(t.status) || t.stage==="draft_received")) {
      timer=setTimeout(()=> {
        if (root.open && !focus && !busy && tab==="delivery" && !selected().length) run(refresh);
      },2500);
    }
  }

  async function render() {
    const up = tab==="upload", delivery = tab==="delivery", count = center.counts;
    const cards = {upload:uploads().length,approval:count.approval,check:count.check,attention:count.attention};
    const nav = `<div class="ls-metrics">${Object.entries(cards).map(([k,n])=>
      `<button data-op="card-${k}" class="${k===filters.status || k===tab && !filters.status?"active":""}">${labels[k]}<b>${n}</b></button>`).join("")}</div>
      <div class="ls-tabs">${Object.entries(tabs).map(([k,v])=>`<button class="${tab===k?"active":""}" data-op="tab-${k}">${v}</button>`).join("")}</div>`;
    if (tab==="template") {
      const preferred=shopCategory(shop);
      const cat=templates?.cat_id || preferred || state.workspace?.product?.category_id || "";
      get("Body").innerHTML=nav+`
        <div class="ls-cats">
          <div class="ls-line"><strong id="lsDefault">本店默认类目　${esc(categoryLabel(preferred) || "未设置")}</strong>
            <button type="button" data-op="clear-cat" ${preferred ? "" : "hidden"}>清空默认</button></div>
          <small>仅在商品没有类目时使用。切换下方类目可查看各自的模板。</small>
          <div class="ls-line" aria-label="常用类目">${commonCategories.map(name=>
            `<button type="button" data-op="category" data-id="${categoryId(name)}" aria-pressed="${categoryId(name)===cat}">${name}</button>`).join("")}</div>
          <div class="ls-line"><select id="lsCategory" aria-label="选择饰品类目">${categoryOptions(cat)}</select>
            <input id="lsCat" type="hidden" value="${esc(cat)}">
            ${btn("templates","读取模板")}${btn("default-cat","设为本店默认",true)}</div>
        </div><section id="lsTemplate"></section>`;
      if (get("Cat").value) await loadTemplates();
      return;
    }
    const result = delivery && Object.values(filters).some(Boolean) ? await post("delivery_center",filter()) : center;
    if (up) rows = (filters.status==="upload" ? uploads() : records).filter(r=>
      [r.product_name,r.cargo_number,r.platform_id].some(v=>String(v||"").includes(filters.query)))
      .map(r=>({...r,...previews.get(key(r))}));
    else rows = result.items.filter(r=>delivery || r.stage==="draft_verified" && (!filters.status || r.group===filters.status));
    const bulk=up && modules?.logistics?`<select id="lsFreight" aria-label="批量运费">${freightOptions(modules)}</select>${btn("apply-rate","仅填所选空白项")}`:"";
    const actions = up ? bulk+btn("preview","本地预检",true)+btn("draft","保存并核验草稿") :
      delivery ? btn("export","导出 CSV")+btn("reconcile","只读回查") : btn("approve","批准所选")+btn("return","退回")+btn("publish","正式上架",true);
    const filterBar = `<div class="ls-line"><input id="lsSearch" maxlength="120" placeholder="货号、商品名${delivery?"、任务号或平台编号":""}" value="${esc(filters.query)}">
      ${delivery ? `<select id="lsStatus" aria-label="状态"><option value="">全部状态</option>${["approval","approved","returned","attention","check","paused_human","draft_mismatch","unconfirmed","failed","submitted","delivered"].map(k=>
        `<option value="${k}" ${k===filters.status?"selected":""}>${labels[k]}</option>`).join("")}</select>
        <input id="lsFrom" type="date" aria-label="开始日期" value="${filters.from}"><input id="lsTo" type="date" aria-label="结束日期" value="${filters.to}">` : ""}
      ${btn("filter","筛选")}${btn("clear","重置")}</div>`;
    const batches = delivery ? `<details><summary>${result.batches.length} 个批次 · ${result.counts.total} 款 · 已核实在售 ${result.counts.verified} 款</summary>
      ${result.batches.map(b=>`<p><button data-op="batch" data-id="${esc(b.batch_id)}">${esc(b.batch_id)}</button>　${b.total} 款 / ${b.sku_count} SKU　已核实 ${b.verified}　异常 ${b.exceptions}　${time(b.updated_at)}</p>`).join("")}</details>` : "";
    get("Body").innerHTML=nav+(up || delivery ? filterBar : "")+batches+
      `<div class="ls-line"><span id="lsCount">共 ${rows.length} 款</span>${actions}</div>`+listingTable(rows,up,options);
  }

  function syncCategory() {
    const id=get("Cat").value.trim();
    get("Category").value=id;
    if (get("Category").selectedIndex<0) get("Category").value="";
    for (const b of root.querySelectorAll('[data-op="category"]')) b.setAttribute("aria-pressed",String(b.dataset.id===id));
    get("Template").replaceChildren();
    imports=[];
    templates=null;
  }
  function selectedCategory() {
    const id=get("Cat").value.trim();
    if (!/^[1-9]\d{0,19}$/.test(id)) throw Error("请先选择商品类目。");
    return id;
  }
  async function loadTemplates() {
    const cat_id=selectedCategory();
    imports=[];
    const data=await post("listing_templates",{shop_id:shop.id,cat_id});
    if (get("Cat")?.value.trim()!==cat_id || data.shop_id!==shop.id || data.cat_id!==cat_id) return;
    templates=data;
    modules=data.modules;
    get("Template").innerHTML=modulePanel(modules)+templatePanel(templates);
    tableLabels(get("Template"));
  }
  async function selectShop(id) {
    shop = shops.find(s=>s.id===Number(id));
    choices.clear();
    modules=null;
    clearTimeout(timer);
    templates=null;
    filters=emptyFilters();
    tab="upload";
    get("Account").textContent=shop?.login_username || "未绑定账号";
    get("Body").innerHTML="";
    if (!shop) {
      if (!shops.length) get("Body").innerHTML='<div class="ls-empty">尚未绑定店铺。<button data-shop-setup type="button">添加店铺</button></div>';
      return notify(shops.length ? "请选择本次操作的店铺。" : "请在多店管理中添加店铺并核对账号。");
    }
    shared.select(shop.id);
    get("Shop").value=String(shop.id);
    notify("默认止于草稿核验。正式上架须逐款审批并再次确认。");
    await refresh();
  }
  async function open() {
    shell();
    root.show();
    shops=(await api.get("/1688/shops")).shops;
    get("Shop").innerHTML='<option value="">选择店铺</option>'+shops.map(s=>`<option value="${s.id}">${esc(s.name)}</option>`).join("");
    await selectShop(shops.find(s=>s.id===shared.shopId)?.id ?? (shops.length===1 ? shops[0].id : null));
  }
  async function run(action) {
    if (busy) return;
    busy=true;
    root.setAttribute("aria-busy","true");
    try { await action(); }
    catch (err) {
      if (get("Drawer")?.open) close();
      notify(err.message || "操作失败，请按原任务号检查结果。");
    } finally {
      busy=false;
      root.removeAttribute("aria-busy");
    }
  }
  root.oninput=e=>{
    if (e.target===get("Cat")) syncCategory();
  };
  root.onchange=e=>{
    if (e.target===get("ContentSelect")) return run(async()=>{
      const data=await post("listing_modules",{shop_id:shop.id,cat_id:templates.cat_id,content_id:e.target.value});
      if (templates?.cat_id!==data.cat_id) return;
      templates.modules=modules=data;
      get("Template").innerHTML=modulePanel(modules)+templatePanel(templates);
      get("ContentEditor").open=true;
    });
    if (e.target.dataset.choice) {
      const r=rows[e.target.closest("[data-row]").dataset.row];
      const choice={...choices.get(key(r))},name=e.target.dataset.choice;
      if (e.target.value==="" && name==="freight_id") choice.freight_id=null;
      else if (e.target.value==="") delete choice[name];
      else choice[name]=name==="white_index"?Number(e.target.value):e.target.value;
      choices.set(key(r),choice);
      previews.delete(key(r));
      return run(()=>redrawSelected(selected()));
    }
    if (e.target===get("Category")) {
      get("Cat").value=e.target.value;
      syncCategory();
      if (!get("Cat").value) return get("Cat").focus();
      return run(loadTemplates);
    }
    if (e.target===get("Shop")) {
      if (busy) { e.target.value=shop?.id || ""; return; }
      return run(()=>selectShop(e.target.value));
    }
    if (e.target===get("File")) return run(async()=>{
      imports=[];
      get("Import").innerHTML="";
      const file=e.target.files[0];
      if (!file || file.size>4*1024*1024) return notify("请选择 4 MB 以内的快照 JSON。");
      imports=snapshotChoices(JSON.parse(await file.text()),shop.name,templates.cat_id);
      get("Import").innerHTML=imports.map((s,i)=>`<option value="${i}">${esc(s.id)} · ${esc(s.modified)}</option>`).join("");
      notify("读取到 "+imports.length+" 个候选模板。请选择一个，导入后再预检。");
    });
    if (e.target.type!=="checkbox" || tab==="template") return;
    if (e.target===get("All")) root.querySelectorAll(".ls-entry input").forEach(el=>{ el.checked=e.target.checked; });
    get("Count").textContent="已选 "+selected().length+" 款";
  };
  root.onclick=e=>{
    if (e.target.closest("[data-shop-setup]")) return shared.stores();
    const button=e.target.closest("[data-op]");
    if (!button || busy) return;
    const op=button.dataset.op;
    run(()=>handle(op,button));
  };

  async function redrawSelected(list) {
    const saved=new Set(list.map(key));
    await render();
    for (const box of root.querySelectorAll(".ls-entry input")) box.checked=saved.has(key(rows[box.value]));
    get("Count").textContent="已选 "+selected().length+" 款";
  }
  async function handle(op,button) {
    if (op==="back") return back();
    if (op==="close") return close();
    if (op==="refresh") return openShops();
    if (!shop) return notify("请先选择一家店铺。");
    if (op==="detail") return draw(rows[button.closest("[data-row]").dataset.row]);
    if (op.startsWith("tab-") || op.startsWith("card-")) {
      const k=op.split("-")[1];
      tab=tabs[k]?k:"delivery";
      filters=emptyFilters();
      if (op.startsWith("card-")) filters.status=k;
      return render();
    }
    if (op==="clear" || op==="batch" || op==="filter") {
      if (op==="clear") filters=emptyFilters();
      if (op==="batch") filters.batch_id=button.dataset.id;
      if (op==="filter") Object.assign(filters,{query:get("Search").value.trim(),status:get("Status")?.value || "",
        from:get("From")?.value || "",to:get("To")?.value || ""});
      return render();
    }
    if (op==="export") {
      const data = await post("delivery_center",{...filter(),csv:true});
      const a=document.createElement("a");
      a.href=URL.createObjectURL(new Blob(["\uFEFF",data.csv],{type:"text/csv;charset=utf-8"}));
      a.download="交付单-"+shop.id+".csv";
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),2000);
      return;
    }
    if (op==="category") {
      get("Cat").value=button.dataset.id;
      syncCategory();
      return loadTemplates();
    }
    if (op==="default-cat" || op==="clear-cat") {
      const cat=op==="clear-cat" ? "" : selectedCategory();
      if (cat===shopCategory(shop)) return notify("该类目已是本店默认。");
      if (!cat && !confirm("确认清空"+shop.name+"的默认类目？已保存的类目模板会保留。")) return;
      const result=await api.patch("/1688/shops/"+shop.id+"/config",{default_cat_id:cat});
      if (result.shop?.id!==shop.id || shopCategory(result.shop)!==cat) throw Error("未能核对店铺配置，请刷新后检查。");
      Object.assign(shop,result.shop);
      previews.clear();
      get("Default").textContent="本店默认类目　"+(categoryLabel(cat) || "未设置");
      root.querySelector('[data-op="clear-cat"]').hidden=!cat;
      if (cat && !templates) await loadTemplates();
      return notify(shop.name+" 的默认类目"+(cat?"已保存为"+categoryLabel(cat):"已清空")+"，请重新预检。");
    }
    if (op==="templates") return loadTemplates();
    if (["sync-modules","save-content","save-category","save-logistics"].includes(op)) {
      if (!templates || templates.cat_id!==selectedCategory()) return notify("请重新读取模板。");
      if (op==="sync-modules") {
        await post("sync_listing_modules",{shop_id:shop.id,cat_id:templates.cat_id,refresh_rules:true,parent:get("Parent")?.value || undefined});
      } else {
        const data=moduleChange(op,button,templates.modules,get);
        if (data.kind!=="logistics" && !confirm("确认更新当前工作区共用模板？相关商品需重新预检。")) return;
        await post("save_listing_module",data);
      }
      previews.clear();
      await loadTemplates();
      return notify("模板已更新，请重新预检相关商品。");
    }
    if (op==="choose" || op==="import" || op==="manual") {
      if (!templates || templates.cat_id!==get("Cat").value.trim()) return notify("请重新读取当前类目。");
      const snapshot=op==="manual" ? manualTemplate(shop.name,templates.cat_id,get("Name").value,get("Desc").value,get("Attrs").value) :
        op==="import"?imports[get("Import").value]:templates.versions[get("Version").value]?.snapshot || null;
      if (op==="import" && !snapshot) return notify("请先读取快照文件并选择模板。");
      if (!confirm(`${shop.name} · ${categoryLabel(templates.cat_id)} · ${snapshot?.id || "取消选用"}，确认更新本店模板？更新后需要重新预检。`)) return;
      await post("select_listing_template",{shop_id:shop.id,cat_id:templates.cat_id,snapshot,
        expected_version:templates.versions[0]?.event_id ?? null,request_key:request()});
      notify("模板已更新，请重新预检受影响商品。");
      return refresh();
    }
    if (op==="status") {
      const result = await api.get("/1688/shops/"+shop.id+"/status");
      await openShops();
      const status={ready:"已核对账号并同步本店物流。",category_required:"已核对账号，请选择类目后同步本店物流。",
        refresh_required:"已核对账号，物流同步失败，请检查店铺模板。",rules_changed:"已同步物流，类目规则有变化，请刷新模板。"};
      return notify(result.status.is_logged_in?status[result.status.logistics_status] || "已核对平台账号。":"请完成登录或平台验证。");
    }
    if (op==="login") {
      close();
      if (shop.cdp) {
        await post("cdp/cdp-"+shop.id+"/login",{});
        return notify("请在店铺窗口登录，完成后点击检查账号。");
      }
      const login=await post("shops/"+shop.id+"/qrcode",{});
      if (/^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(login.img)) {
        get("Drawer").innerHTML=btn("close","关闭")+`<p>请扫码登录，完成后点击检查账号。</p><img class="ls-qr" src="${esc(login.img)}">`;
        return get("Drawer").showModal();
      }
      return notify("请点击检查账号确认登录状态。");
    }
    const list=selected();
    if (!list.length || list.length>50) return notify("请选择 1 至 50 款商品。");
    const scope = shop.name+" · "+(shop.login_username || "未绑定账号")+"\n"+list.map(r=>(r.cargo_number || r.platform_id)+" v"+r.version).join("、");
    if (op==="apply-rate") {
      const freight_id=get("Freight").value;
      if (!freight_id) return notify("请先选择本店运费模板。");
      for (const r of list) if (!choices.get(key(r))?.freight_id && modules?.product_shipping?.[key(r)]?.freight_type!=="F") {
        choices.set(key(r),{...choices.get(key(r)),freight_id});
        previews.delete(key(r));
      }
      return redrawSelected(list);
    }
    if (op==="preview") {
      const result=await post("listing_preview",{shop_id:shop.id,products:list.map(r=>({...identity(r),...optionsFor(r)}))});
      for (const r of result.items) previews.set(key(r),r);
      close();
      await render();
      notify("本地预检完成，未写入平台。请逐项核对字段与缺项。");
      const selectedKeys = new Set(list.map(key));
      for (const checkbox of root.querySelectorAll(".ls-entry input")) checkbox.checked=selectedKeys.has(key(rows[checkbox.value]));
      get("Count").textContent="已选 "+selected().length+" 款";
      if (list.length===1) draw({...list[0],...result.items[0]});
      return;
    }
    if (op==="approve" || op==="return") {
      if (list.some(r=>r.stage!=="draft_verified")) throw Error("仅可审批已核验的草稿。");
      const reason=op==="return"?prompt(scope+"\n填写退回原因")?.trim():"";
      if (op==="return" && !reason || op==="approve" && !confirm(scope+"\n确认批准这些版本？本次仅记录审批。")) return;
      await post("review_listing",{shop_id:shop.id,request_key:request(),rows:list.map(r=>({
        task_id:r.task_id,final_digest:r.final_digest,decision:op==="approve"?"approved":"returned",reason}))});
      notify("已记录审批结论。");
    } else if (op==="draft" || op==="publish") {
      const live=op==="publish";
      if (list.some(r=>live?r.approval!=="approved":!r.final_digest || r.blockers?.length)) throw Error("请先完成所选款的预检或审批。");
      if (!confirm(scope+"\n"+(live?"确认正式上架所选商品？":"仅保存并重开核验草稿，已知草稿只回查。"))) return;
      const result=await publish({mode:live?"live":"draft",confirm:live,items:list.map(r=>({
        ...identity(r),...optionsFor(r),cat_id:r.cat_id,final_digest:r.final_digest,shop_ids:[shop.id],...(live?{min_order:r.min_order,cargo_number:r.cargo_number}:{})}))});
      tab="delivery";
      filters=emptyFilters();
      notify("已接单 · "+result.batch_id);
    } else if (op==="receipt") {
      const r=list[0];
      const offer_id=prompt(scope+"\n请填写在卖家后台核对过的商品号。人工补录后仍需回查。")?.trim();
      if (!offer_id) return;
      await post("record_listing_receipt",{shop_id:shop.id,task_id:r.task_id,final_digest:r.final_digest,offer_id,request_key:request()});
      notify("已记录人工回执，待平台回查。");
    } else if (op==="retry") {
      const r=list[0];
      if (!confirm(scope+"\n确认恢复"+(r.mode==="live"?"正式上架":"草稿任务")+"？")) return;
      await post("publish-tasks/"+encodeURIComponent(r.task_id)+"/retry",{version:r.version,confirm:r.mode==="live"});
      notify("已恢复原任务。");
    } else if (op==="reconcile") {
      const results=[];
      for (const batch of new Set(list.map(r=>r.batch_id))) {
        const result=await post("publish-batches/"+encodeURIComponent(batch)+"/reconcile",{});
        results.push(...result.checks);
      }
      notify(results.some(r=>r.code==="MANUAL_RECEIPT_REQUIRED")?"请在卖家后台核对商品号，再补录并回查。":
        results.some(r=>r.synced===false || r.code)?"回查未完成，请查看异常并核对登录。":"已按原批次回查，请核对最新状态。");
    }
    await refresh();
  }
  async function openShops() {
    const id=shop?.id;
    shops=(await api.get("/1688/shops")).shops;
    get("Shop").innerHTML='<option value="">选择店铺</option>'+shops.map(s=>`<option value="${s.id}">${esc(s.name)}</option>`).join("");
    if (shops.some(s=>s.id===id)) {
      get("Shop").value=String(id);
      shop=shops.find(s=>s.id===id);
      get("Account").textContent=shop.login_username || "未绑定账号";
      return refresh();
    }
    await selectShop(null);
  }
  return { open:()=>run(open), close:()=>{ clearTimeout(timer); close(); root.close(); } };
}
