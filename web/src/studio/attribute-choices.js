import {esc} from "../shared-app/bootstrap.js";
import {categoryId} from "../ali1688/categories.js";
import {CLOSE_X_SVG} from "./state.js";
import {arrow,openPicker} from "./field-picker.js";

export function fieldsFor(state) {
  const {draft:d,workspace}=state;
  const id=String(d.category_id || categoryId(String(d.product_category || "").split(/[>›/]/).pop().trim()));
  const saved=d.attributes_json;
  const parent=saved.find(a=>a.name==="流行元素分类")?.value;
  const cached=id===String(workspace.product.category_id) ? workspace.attribute_options || [] : [];
  const template=state.attributeCatalog?.[id];
  let source=cached.length ? cached : template?.fields || [];
  const groups=source.find(r=>r.name==="风格分类")?.styleGroups;
  if(groups){
    const style=saved.find(a=>a.name==="风格分类")?.value;
    const child=groups.find(g=>g.parents.includes(style));
    source=source.filter(r=>r.name!=="风格");
    if(child)source.splice(source.findIndex(r=>r.name==="风格分类")+1,0,
      {name:"风格",required:true,custom:false,multiple:false,values:child.values});
  }
  const used=new Set();
  const fields=source.filter(r=>!r.parent || r.parent===parent).map(row=>{
    const aliases=row.name==="处理工艺"?["处理工艺","工艺"]:[row.name];
    const matches=aliases.flatMap(key=>saved.filter(a=>a.name===key));
    const existing=matches.find(a=>a.value) || matches[0];
    for (const a of matches) if (!a.value || a.value===existing?.value) used.add(a);
    return {...row,aliases,value:row.name==="货号" ? d.cargo_number ?? existing?.value ?? "" : existing?.value || ""};
  });
  const extra=saved.flatMap((row,index)=>used.has(row) || (!row.value && row.name && ["工艺","材质"].includes(row.name))
    ? [] : [{...row,index}]);
  return {fields,extra,limit:template?.limit ?? 3};
}

const split=value=>String(value).split(/[、，,]/).map(s=>s.trim()).filter(Boolean);
function fieldContent(row) {
  const text=String(row.value || "");
  if (!text) {
    const hint=row.custom ? "如无合适选项可直接输入填写" : "请选择";
    return `<span class="pick-empty">${hint}${row.multiple?"（可多选）":""}</span>`;
  }
  if (!row.multiple) return `<span class="pick-label">${esc(text)}</span>`;
  return split(text).map(v=>`<span class="pick-tag">${esc(v)}<span data-remove="${esc(v)}" title="移除">${CLOSE_X_SVG}</span></span>`).join("");
}

export function renderAttributeFields(root,state,conflictGrades) {
  const {fields,extra,limit}=fieldsFor(state);
  const section=root.closest("#sec-listing");
  const key=state.activeKey+"|"+(state.draft.category_id || "");
  if (section.dataset.collapsed!==key) delete section.dataset.collapsed;
  const expanded=!section.dataset.collapsed;
  const conflict=row=>conflictGrades.length>1 && conflictGrades.some(g=>(row.name+" "+row.value).toUpperCase().includes(g));
  const main=fields.filter(r=>r.required || r.recommended);
  const primary=main.length?main:fields;
  const secondary=main.length?fields.filter(r=>!r.required && !r.recommended):[];
  const visible=expanded?secondary:secondary.filter(r=>r.value);
  // Keep the two main columns in place as extra fields fill the space below each.
  const rows=Math.ceil((primary.length+visible.length)/2);
  const left=Math.ceil(primary.length/2);
  const leftMain=primary.slice(0,left),rightMain=primary.slice(left);
  // A recommendation following an odd number of required fields starts the next left row.
  if (main.filter(r=>r.required).length%2 && rightMain.at(-1)?.recommended && leftMain.length<rows)
    leftMain.push(rightMain.pop());
  const splitAt=rows-leftMain.length;
  const ordered=[...leftMain,...visible.slice(0,splitAt),...rightMain,...visible.slice(splitAt)];
  const marker=row=>row.required?'<em aria-label="必填">*</em>':row.recommended?'<span class="prop-rec" aria-label="推荐">荐</span>':"";
  const renderField=(row,i)=>`<div class="prop-row ${conflict(row)?"is-conflict":""}">
    <label for="stProp${i}">${marker(row)}${esc(row.name)}</label>
    <div class="prop-control">
      ${row.uiType==="input"?`<input type="text" data-property="${esc(row.name)}" id="stProp${i}" maxlength="${Number(row.maxLength)}"
        placeholder="请输入" value="${esc(row.value)}"><small class="prop-count">${row.value.length}/${Number(row.maxLength)}</small>`:`
      <button type="button" class="pick-field" data-property="${esc(row.name)}" id="stProp${i}"
        aria-haspopup="listbox" aria-expanded="false"><span class="pick-value">${fieldContent(row)}</span>${arrow}</button>
      <button type="button" class="pick-clear" aria-label="清空${esc(row.name)}" ${row.value?"":"hidden"}>${CLOSE_X_SVG}</button>`}
    </div></div>`;
  const custom=extra.map(row=>`<div class="prop-row prop-custom ${conflict(row)?"is-conflict":""}">
      <input type="text" data-attr-index="${row.index}" data-attr-part="name" maxlength="120"
        value="${esc(row.name)}" placeholder="属性名" aria-label="自定义属性名">
      <div class="prop-control">
        <input type="text" data-attr-index="${row.index}" data-attr-part="value" maxlength="500"
          value="${esc(row.value)}" placeholder="输入属性值" aria-label="自定义属性值">
        <button type="button" class="pick-clear" data-act="attr-del" data-index="${row.index}" aria-label="删除属性">${CLOSE_X_SVG}</button>
      </div></div>`).join("");
  const add=`<div class="prop-add">
    <button type="button" data-act="attr-add" ${extra.length>=limit?"disabled":""}>＋ 添加自定义属性</button>
    <small>最多支持添加 ${limit} 个自定义属性</small></div>`;
  root.innerHTML=`${rows?`<div class="prop-grid prop-primary" style="--rows:${rows}">
      ${ordered.map(renderField).join("")}${ordered.length%2?add:""}</div>`
      :'<small class="sec-sub">当前类目暂无属性模板，可先填写自定义属性。</small>'}
    ${ordered.length%2?"":`<div class="prop-grid prop-actions">${add}</div>`}
    ${custom?`<div class="prop-grid prop-extras">${custom}</div>`:""}
    ${secondary.some(r=>!r.value)?`<div class="prop-footer"><button type="button" data-more aria-expanded="${expanded}">${expanded?"收起更多属性信息":"展开补充更多属性信息"}${arrow}</button></div>`:""}`;
  const toggle=root.querySelector("[data-more]");
  if (toggle) toggle.onclick=()=>{
    section.dataset.collapsed=expanded?key:"";
    renderAttributeFields(root,state,conflictGrades);
  };
  root.querySelectorAll("[data-property]").forEach((control,i)=>{
    const row=ordered[i],suffix=control.nextElementSibling;
    function change(value) {
      const attrs=state.draft.attributes_json;
      const matches=attrs.filter(a=>row.aliases.includes(a.name) && (!a.value || a.value===row.value));
      const first=matches[0];
      if (row.name==="货号") state.draft.cargo_number=value;
      else if (value && first) Object.assign(first,{name:row.name,value});
      else if (value) attrs.push({name:row.name,value});
      for (const attr of matches) if (attr!==first || !value || row.name==="货号") {
        const index=attrs.indexOf(attr);
        attrs.splice(index,1);
        // Keep custom fields bound to the same rows without replacing the focused input.
        for (const el of root.querySelectorAll(".prop-custom [data-attr-index],.prop-custom [data-index]")) {
          const key=el.hasAttribute("data-index")?"index":"attrIndex";
          if (Number(el.dataset[key])>index) el.dataset[key]=Number(el.dataset[key])-1;
        }
      }
      if(row.styleGroups && value!==row.value)state.draft.attributes_json=attrs.filter(a=>a.name!=="风格");
      row.value=value;
      if (row.uiType==="input") suffix.textContent=value.length+"/"+row.maxLength;
      else {
        control.querySelector(".pick-value").innerHTML=fieldContent(row);
        suffix.hidden=!value;
      }
      control.closest(".prop-row").classList.toggle("is-conflict",conflict(row));
      root.dispatchEvent(new CustomEvent("studio-attribute",{bubbles:true}));
      if (row.styleGroups || row.name==="流行元素分类" || (!expanded && !value)) renderAttributeFields(root,state,conflictGrades);
    }
    if (row.uiType==="input") {
      control.oninput=()=>change(control.value);
      return;
    }
    suffix.onclick=()=>change("");
    control.onclick=e=>{
      const remove=e.target.closest("[data-remove]");
      if (remove) return change(split(row.value).filter(v=>v!==remove.dataset.remove).join("、"));
      openPicker(control,{values:row.values,multiple:row.multiple,custom:row.custom!==false,
        selected:row.multiple?split(row.value):[row.value],change});
    };
  });
}
