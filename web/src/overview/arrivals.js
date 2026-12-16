import {api,apiBase} from "./api.js";
import {store,esc} from "./store.js";

const filters = {period:"recent",source:"",q:"",page:1};
let current=null, error="", request=0, reading;
export const browsing = () => store.activeNav==="sourcing" && !store.manageSources;
export async function loadArrivals(patch={}) {
  Object.assign(filters,{page:1},patch);
  const seq=++request;
  reading?.abort();
  reading=new AbortController();
  try {
    const response=await api.get("/1688/new-arrivals?"+new URLSearchParams(filters),{skipHydrate:true,signal:reading.signal});
    if(seq!==request || store.disposed) return;
    current=response;
    error="";
  } catch(e) {
    if(seq===request) { current=null; error=e.status===404?"请重启星绘后端以启用共享新品。":e.message || "加载失败"; }
  }
}
const periods=[["recent","近两天"],["today","今天"],["yesterday","昨天"],["history","全部历史"]];
function product(row){
  const d=row.published.slice(0,10);
  const label=d===current.today?"今天":d===current.yesterday?"昨天":d;
  return `<a class="ar-item" href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">
    <div class="ar-photo">
      <span>${row.image?"":"暂无主图"}</span>
      ${row.image?`<img data-cover="${esc(row.image)}" loading="lazy" decoding="async" alt="" referrerpolicy="no-referrer">`:""}
      <time>${esc(label+row.published.slice(10))}</time>
      <i aria-hidden="true">↗</i>
    </div>
    <div class="ar-text">
      <div class="ar-title" title="${esc(row.listing)}">${esc(row.listing)}</div>
      <div class="ar-line"><strong>${row.price?`<small>¥</small>${esc(row.price)}`:"询价"}</strong>
        <span class="ov-ellipsis" title="${esc(row.shop)}">${esc(row.shop.replace(/^(义乌市|广州市|深圳市)|有限公司$/g,""))}</span></div>
    </div></a>`;
}
export function renderArrivals(){
  const {counts={},sources=[],items=[],total=0,limit=30,today=""}=current||{};
  const {period,source,q,page}=filters;
  const pages=Math.ceil(total/limit);
  return `<div class="ar-panel">
    <header class="ar-head">
      <div><div class="ar-label"><span></span> 全站共享　/　${esc(today.replaceAll("-","."))}</div>
        <h1>竞对上新 <sup>${total} 款</sup></h1>
      </div>
      <button type="button" class="ov-btn-secondary" data-ar-manage>管理竞对 <span>→</span></button>
    </header>
    <div class="ar-tools">
      <div class="ar-tabs" role="group" aria-label="上新日期">
        ${periods.map(([key,label])=>`<button type="button" data-ar-period="${key}" aria-pressed="${period===key}">${label} <b>${counts[key]??0}</b></button>`).join("")}
      </div>
      <select class="ov-select" data-ar-shop aria-label="竞对店铺"><option value="">全部店铺</option>
        ${sources.map(s=>`<option value="${esc(s.source)}" ${s.source===source?"selected":""}>${esc(s.shop)}</option>`).join("")}
      </select>
    </div>
    ${q?`<button type="button" class="ar-key" data-ar-clear>搜索「${esc(q)}」　×</button>`:""}
  </div>
  ${error?`<div class="ov-empty">${esc(error)} <button class="ov-btn-secondary" data-ar-page="${page}">重试</button></div>`:
    items.length?`<section class="ar-grid" aria-label="竞对商品">${items.map(product).join("")}</section>`:
    `<div class="ov-empty ar-empty"><strong>${source||q||period!=="recent"?"没有找到符合条件的新品":"近两天暂无新品"}</strong>
    <p>${source||q||period!=="recent"?"试试其他日期或清除筛选":"采集完成后，新品会显示在这里。可在管理竞对中设置采集店铺。"}</p>
    <button type="button" class="ov-btn-secondary" data-ar-clear>查看全部历史</button></div>`}
  ${pages>1?`<div class="ar-pages"><button class="ov-btn-secondary" data-ar-page="${page-1}" ${page===1?"disabled":""}>上一页</button>
     ${page} / ${pages}<button class="ov-btn-secondary" data-ar-page="${page+1}" ${page>=pages?"disabled":""}>下一页</button></div>`:""}
  <div class="ar-foot">按北京时间上新日期排序 · 列表报价以商品页为准</div>`;
}

let dispose=()=>{};
export function observeCovers(main) {
  dispose();
  if(!browsing()) return;
  const controller=new AbortController(), urls=[], queue=new Set();
  let active=0;
  const observer=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries) {
      if(isIntersecting) queue.add(target);
      else queue.delete(target);
    }
    pump();
  },{root:main,rootMargin:"120px 0px"});
  async function show(img) {
    const src=img.dataset.cover;
    if(src.startsWith("/1688/new-arrivals/images/")) {
      const response=await window.FashionClipAuth.fetch(apiBase()+src,{signal:controller.signal,cache:"default"});
      if(!response.ok) throw Error();
      const data=await response.blob();
      if(controller.signal.aborted || !img.isConnected) return;
      img.src=URL.createObjectURL(data);
      urls.push(img.src);
    } else if(/^https:\/\/[\w.-]+\.alicdn\.com\//.test(src)) img.src=src;
    else throw Error();
    await img.decode();
    img.classList.add("ready");
  }
  function pump() {
    while(!controller.signal.aborted && active<4 && queue.size) {
      const img=queue.values().next().value;
      queue.delete(img);
      observer.unobserve(img);
      active++;
      show(img).catch(()=>{
        if(img.isConnected) img.previousElementSibling.textContent="图片暂不可用";
      }).finally(()=>{active--;pump();});
    }
  }
  main.querySelectorAll("img[data-cover]").forEach(img=>observer.observe(img));
  dispose=()=>{
    observer.disconnect();
    controller.abort();
    queue.clear();
    urls.forEach(url=>URL.revokeObjectURL(url));
    dispose=()=>{};
  };
}
export function disposeArrivals(){dispose(); reading?.abort();request++;}
export function bindArrivals(main,render,manage) {
  async function update(patch) {
    await loadArrivals(patch);
    if(browsing()) { main.scrollTop=0; render(); }
  }
  main.addEventListener("click",e=>{
    const el=e.target.closest("button");
    if(!el) return;
    if(el.hasAttribute("data-ar-manage")) return manage(true);
    if(el.hasAttribute("data-ar-return")) return manage(false);
    if(el.hasAttribute("data-ar-clear")) {
      document.getElementById("ovGlobalSearch").value="";
      return update({q:"",source:"",period:"history"});
    }
    if(el.dataset.arPeriod) update({period:el.dataset.arPeriod});
    if(el.dataset.arPage) update({page:+el.dataset.arPage});
  });
  main.addEventListener("change",e=>{
    if(e.target.matches("[data-ar-shop]")) update({source:e.target.value});
  });
}
