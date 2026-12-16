import {esc} from "../shared-app/bootstrap.js";
import {activeCategories as categories,categoryLabel,categoryPath} from "../ali1688/categories.js";

const icon=path=>`<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
export const arrow=icon('<path d="m6 9 6 6 6-6"/>');
const check=icon('<path d="m5 12 4 4 10-10"/>');
const search=icon('<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>');
const all=Object.entries(categories).flatMap(([group,items])=>
  Object.entries(items).map(([name,id])=>({group,name,id})));
const groups=Object.keys(categories);

function categoryText(id) {
  const leaf=categoryLabel(id);
  if (!leaf) return '<span class="pick-empty">请选择商品类目</span>';
  const row=all.find(item=>item.id===String(id));
  return row?`<span class="pick-parent">${row.group}</span>${icon('<path d="m9 6 6 6-6 6"/>')}<strong>${row.name}</strong>`:esc(leaf);
}

export function categoryPicker(id,value="") {
  return `<button type="button" id="${id}" class="pick-field pick-category" data-category-picker
    value="${esc(value)}" aria-label="商品类目" aria-haspopup="listbox" aria-expanded="false">
    <span class="pick-path">${categoryText(value)}</span>${arrow}</button>`;
}

export function bindCategory(button,onChange) {
  button.onclick=()=>openPicker(button,{
    category:true,selected:[button.value],
    change(id) {
      button.value=id;
      button.querySelector(".pick-path").innerHTML=categoryText(id);
      onChange?.(id);
    }
  });
}

let dismiss;
export function openPicker(button,{category=false,selected,values=[],multiple=false,custom=true,change}) {
  if (button.getAttribute("aria-expanded")==="true") return dismiss?.();
  dismiss?.();
  const panel=document.createElement("div");
  panel.className="pick-popup"+(category?" pick-category-menu":"");
  panel.setAttribute("popover","manual");
  panel.innerHTML=`<label class="pick-search">${search}
    <input type="text" autocomplete="off" role="combobox" aria-expanded="true" aria-controls="stPickList"
      aria-label="${category?"搜索类目":"搜索属性值"}" placeholder="${category?"搜索商品类目":custom?"搜索或输入自定义值":"搜索选项"}">
    </label><div class="pick-body"><div class="pick-groups"></div>
    <div id="stPickList" class="pick-options" role="listbox" aria-multiselectable="${multiple}"></div></div>`;
  document.body.append(panel);
  const input=panel.querySelector("input"),list=panel.querySelector(".pick-options"),nav=panel.querySelector(".pick-groups");
  const active=new Set(selected);
  let group=all.find(row=>active.has(row.id))?.group || groups[0],rows=[],cursor=-1;
  const controller=new AbortController();
  const {signal}=controller;
  function close(focus=false) {
    controller.abort();
    observer.disconnect();
    button.setAttribute("aria-expanded","false");
    panel.remove();
    dismiss=null;
    if (focus && button.isConnected) button.focus({preventScroll:true});
  }
  function position() {
    const rect=button.getBoundingClientRect();
    const vh=window.visualViewport?.height || innerHeight;
    const vw=document.documentElement.clientWidth;
    const above=rect.top-12,below=vh-rect.bottom-12;
    const up=below<255 && above>below;
    const width=Math.min(vw-24,category?400:Math.max(235,rect.width));
    panel.style.width=width+"px";
    panel.style.left=Math.max(12,Math.min(vw-width-12,rect.left))+"px";
    panel.style.maxHeight=Math.max(100,Math.min(330,up?above:below))+"px";
    panel.style.top=(up?Math.max(6,rect.top-panel.offsetHeight-6):rect.bottom+6)+"px";
  }
  function highlight(index) {
    cursor=index;
    const item=list.children[index];
    list.querySelector(".is-active")?.classList.remove("is-active");
    if (!item || !rows.length) return input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-activedescendant",item.id);
    item.classList.add("is-active");
    if (item.offsetTop<list.scrollTop) list.scrollTop=item.offsetTop;
    else if (item.offsetTop+item.offsetHeight>list.scrollTop+list.clientHeight)
      list.scrollTop=item.offsetTop+item.offsetHeight-list.clientHeight;
  }
  function paint() {
    const text=input.value.trim(),q=text.toLowerCase();
    nav.hidden=!category || !!q;
    if (!nav.hidden) nav.innerHTML=groups.map(g=>`<button type="button" tabindex="-1" data-group="${g}"
      aria-pressed="${group===g}">${g}${icon('<path d="m9 6 6 6-6 6"/>')}</button>`).join("");
    rows=category ? all.filter(r=>q?(r.group+r.name).includes(q):r.group===group) :
      values.filter(v=>v.toLowerCase().includes(q)).map(v=>({id:v,name:v}));
    if (!category && custom && text && !values.includes(text)) rows.push({id:text,name:text,custom:true});
    list.classList.toggle("is-grid",category && !q);
    list.innerHTML=rows.map((r,i)=>`<button type="button" role="option" id="stOpt${i}" tabindex="-1"
      data-index="${i}" aria-selected="${active.has(r.id)}">
      <span>${r.custom?"使用「"+esc(r.name)+"」":esc(category && q?categoryPath(r.id):r.name)}</span>${active.has(r.id)?check:""}</button>`).join("")
      || `<div class="pick-none">${category?"没有匹配的类目":custom?"输入后按回车确认":"没有匹配的选项"}</div>`;
    list.scrollTop=0;
    position();
    highlight(q?0:rows.findIndex(r=>active.has(r.id)));
  }
  function select(i) {
    const row=rows[i];
    if (!row) return;
    if (!multiple) { close(true); change(row.id); return; }
    if (active.has(row.id)) active.delete(row.id);
    else active.add(row.id);
    change([...active].join("、"));
    input.value="";
    paint();
    highlight(rows.findIndex(r=>r.id===row.id));
  }
  const observer=new MutationObserver(()=>{if (!button.isConnected) close();});
  observer.observe(document.body,{subtree:true,childList:true});
  dismiss=close;
  panel.onmousedown=e=>{if (e.target.closest("button")) e.preventDefault();};
  panel.onclick=e=>{
    const target=e.target.closest("button");
    if (!target) return;
    if (target.dataset.group) {group=target.dataset.group;paint();}
    else select(Number(target.dataset.index));
  };
  input.oninput=paint;
  input.onkeydown=e=>{
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key==="Escape") { e.preventDefault();close(true);return; }
    if (e.key==="Tab") {close(true);return;}
    const step=list.classList.contains("is-grid")?2:1;
    const offset={ArrowDown:step,ArrowUp:-step,...(step===2?{ArrowRight:1,ArrowLeft:-1}:{})}[e.key];
    if (offset && rows.length) {
      e.preventDefault();
      highlight(cursor<0?(offset>0?0:rows.length-1):(cursor+offset+rows.length)%rows.length);
    }
    if (e.key==="Enter") {e.preventDefault();select(cursor);}
  };
  document.addEventListener("pointerdown",e=>{
    if (!panel.contains(e.target) && !button.contains(e.target)) close();
  },{capture:true,signal});
  document.addEventListener("scroll",e=>{if (!panel.contains(e.target)) close();},{capture:true,signal});
  window.addEventListener("resize",position,{signal});
  window.visualViewport?.addEventListener("resize",position,{signal});
  button.setAttribute("aria-expanded","true");
  panel.showPopover();
  paint();
  input.focus({preventScroll:true});
}
