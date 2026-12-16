import {esc} from "../shared-app/bootstrap.js";
import {dispatchOptions,unitsFor} from "../../../shared/ali1688-trade.mjs";

const option=(value,text,current)=>`<option value="${esc(value)}" ${value===current?"selected":""}>${esc(text)}</option>`;

export function salesMarkup(d) {
  const units=unitsFor(d.category_id);
  if (d.unit && !units.includes(d.unit)) units.unshift(d.unit);
  return `<div class="sku-terms">
    <label>计量单位<select class="s-select" data-field="unit">${units.map(u=>option(u,u,d.unit)).join("")}</select></label>
    <label>起订量<input data-field="min_order" inputmode="numeric" placeholder="填写数量" value="${esc(d.min_order ?? "")}"></label>
  </div>`;
}

// Keep product delivery promises independent of the asynchronously loaded shop settings.
export function renderDispatch(root,d,dirty) {
  const terms=d?.sale_terms;
  root.hidden=!terms;
  if (!terms) return;
  const slot=root.querySelector("#stDispatch");
  const legacy=terms.dispatch.length>1 || terms.custom;
  const selected=legacy?"saved":terms.dispatch[0]?.code || "";
  const choices=dispatchOptions.slice(0,4).map(([code,text])=>option(code,text,selected));
  const summary=legacy?terms.dispatch.map(({code})=>dispatchOptions.find(([v])=>v===code)?.[1] || "待填写").join(" / "):"";
  slot.innerHTML=`<label class="trade-label" for="stDispatchTime"><em>*</em>发货时间</label>
    <div class="trade-line"><select id="stDispatchTime" class="s-select" data-trade="code" required>
      ${legacy?option("saved","沿用原发货设置",selected):""}${option("","请选择发货时间",selected)}${choices.join("")}
    </select>${legacy?`<small class="sec-sub">${esc(summary)}，重新选择后统一发货时间</small>`:""}</div>`;
  const select=slot.querySelector("select");
  select.onchange=()=>{
    if (select.value==="saved") return;
    terms.dispatch=[{end:"",code:select.value}];
    terms.custom=false;
    if (legacy) renderDispatch(root,d,dirty);
    dirty();
  };
}
