import {esc} from "../shared-app/bootstrap.js";
import {createScopedApi} from "../shared-app/http.js";
import {categoryLabel} from "../ali1688/categories.js";

export function attributeAssistant(state,redraw,dirty) {
  const api=createScopedApi({getTenantId:()=>state.tenantId,isDisposed:()=>state.disposed});
  const host=()=>document.getElementById("stCategoryRules");
  let shops=[],shop="",enabled=false,initialized=false,info,request=0,signature="",undo,loading=false,message="";
  const find=name=>state.draft.attributes_json.find(a=>a.name===name);
  const current=name=>find(name)?.value?.trim() || info?.category?.attributes?.[name] || "";
  const cat=()=>String(state.draft?.category_id || "").trim();
  const picture=()=>state.draft?.gallery_image_urls?.[0] || state.draft?.main_image_url || "";
  const identity=()=>JSON.stringify([state.tenantId,state.activeKey,state.workspace?.product?.version,
    shop,cat(),picture(),find("流行元素分类")?.value || "",enabled]);
  function paint() {
    const root=host();
    if (!root || !state.draft) return;
    if (!/^[1-9]\d{0,19}$/.test(cat())) { root.replaceChildren(); return; }
    const attrs=(info?.rules?.attributes || []).filter(a=>a.id!=="p-1398");
    const missing=attrs.filter(a=>a.required && !current(a.label));
    const rows=attrs.map((a,i)=>{
      const value=current(a.label),suggestion=info?.suggestions?.find(s=>s.field===a.id);
      const valid=!value || !a.options.length || a.custom || (a.multiple?value.split(/[、,，]/):[value])
        .every(v=>a.options.some(([,text])=>text===v.trim()));
      const control=a.options.length && !a.custom && !a.multiple ?
        `<select data-rule="${i}" aria-label="${esc(a.label)}"><option value="">请选择</option>
          ${!valid?`<option selected>${esc(value)}</option>`:""}
          ${a.options.map(([,text])=>`<option ${value===text?"selected":""}>${esc(text)}</option>`).join("")}</select>` :
        `<input data-rule="${i}" aria-label="${esc(a.label)}" list="stOpts${i}" value="${esc(value)}" placeholder="${a.multiple?"多项用顿号分隔":"填写属性"}">
          <datalist id="stOpts${i}">${a.options.map(([,text])=>`<option value="${esc(text)}">`).join("")}</datalist>`;
      return `<div class="st-prop"><label>${esc(a.label)}${a.required?' <em>*</em>':""}${control}</label>
        ${!valid?'<small class="warn">原值不在当前选项中</small>':value && !find(a.label)?.value?'<small>共用模板</small>':""}
        ${suggestion?`<small>推荐 ${esc(suggestion.values.join("、"))} · ${esc(value?"保留原值":suggestion.reason)}</small>`:""}</div>`;
    });
    const help={awaiting_upload:"待上传后推荐，当前不会上传图片",unavailable:"平台暂未返回推荐，可继续手动填写",
      ready:"已匹配 "+info?.suggestions?.filter(s=>s.valid).length+" / "+info?.suggestions?.length+" 项建议"};
    root.innerHTML=`<section class="st-rule-panel">
      <div class="st-rule-line"><b>${esc(categoryLabel(cat()) || cat())}</b>
        <small>${attrs.length?attrs.length+" 项属性 · "+missing.length+" 项必填待补":"尚无缓存规则"}</small></div>
      <div class="st-rule-line"><select id="stRecShop" aria-label="推荐店铺"><option value="">选择店铺</option>
        ${shops.map(s=>`<option value="${s.id}" ${String(s.id)===shop?"selected":""}>${esc(s.name)}</option>`).join("")}</select>
        <button type="button" class="mini-btn" id="stRuleRefresh" ${!shop || loading?"disabled":""}>读取类目</button>
        <label><input type="checkbox" id="stRecEnabled" ${enabled?"checked":""} ${!shop?"disabled":""}>自动推荐</label>
        <button type="button" class="mini-btn" id="stGetRec" ${!shop || loading?"disabled":""}>获取平台推荐</button>
      </div>
      <small role="status">${esc(loading?"正在读取当前类目…":message || (info?.needs_link?"请读取联动属性":help[info?.status]) || "按已保存的商品版本和平台主图获取建议")}</small>
      ${rows.length?`<div class="st-props">${rows.join("")}</div>`:""}
      ${info?.titles?.length?`<p>候选标题　${esc(info.titles.join(" / "))}</p>`:""}
      ${info?.hot_words?.length?`<p>热词　${esc(info.hot_words.join(" · "))}</p>`:""}
      ${info?.suggestions?.length?`<div class="st-rule-line">
        <button type="button" class="mini-btn accent" id="stApplyRec">仅补空白项</button>
        <button type="button" class="mini-btn" id="stUndoRec" ${undo?"":"disabled"}>撤销推荐</button>
        <small>仅限匹配的风格和造型，保存商品后生效</small></div>`:""}
    </section>`;
    root.onchange=e=>{
      if (e.target.id==="stRecShop") {shop=e.target.value; enabled=false; return refresh(true,shop?"rules":"");}
      if (e.target.id==="stRecEnabled") {enabled=e.target.checked;return refresh(true);}
      if (!e.target.hasAttribute("data-rule")) return;
      const name=attrs[Number(e.target.dataset.rule)].label;
      write(name,e.target.value.trim());
      dirty();
      redraw();
      if (name==="流行元素分类") refresh(true,shop?"rules":"");
      else paint();
    };
    root.onclick=e=>{
      const id=e.target.id;
      if (id==="stRuleRefresh" || id==="stGetRec") return refresh(true,id==="stGetRec"?"recommend":"rules");
      if (id==="stApplyRec") {
        const changes=[];
        for (const s of info.suggestions) if (s.eligible && !current(s.name)) {
          const value=s.values.join("、");
          changes.push({name:s.name,value,previous:find(s.name)?.value});
          write(s.name,value);
        }
        if (changes.length) {undo=changes;dirty();redraw();}
        message="已补 "+changes.length+" 项，未覆盖已有值";
        paint();
      } else if (id==="stUndoRec" && undo) {
        for (const {name,value,previous} of undo) if (find(name)?.value===value) {
          if (previous==null) state.draft.attributes_json.splice(state.draft.attributes_json.indexOf(find(name)),1);
          else write(name,previous);
        }
        undo=null;message="已撤销本次补填";dirty();redraw();paint();
      }
    };
  }
  function write(name,value) {
    const row=find(name);
    if (row) row.value=value;
    else if (value) state.draft.attributes_json.push({name,value});
  }
  async function refresh(force=false,mode="") {
    if (!host() || !state.draft || !(state.profile?.user?.role==="admin" || state.profile?.features?.allow_1688)) return;
    if (!force && signature===identity()) return paint();
    signature=identity();
    const seq=++request,cat_id=cat();
    const valid=()=>seq===request && !state.disposed && state.draft && signature===identity();
    info=undo=null;message="";loading=true;paint();
    try {
      if (!/^[1-9]\d{0,19}$/.test(cat_id)) return;
      const product=state.workspace.product;
      const parent=find("流行元素分类")?.value?.trim() || undefined;
      const [cached,list]=await Promise.all([
        api.post("/1688/listing_attributes",{cat_id,parent}),
        api.get("/1688/shops").catch(()=>({shops:[]}))
      ]);
      if (!valid()) return;
      shops=list.shops;
      if (!initialized || shop && !shops.some(s=>String(s.id)===shop)) {
        shop=shops.length===1?String(shops[0].id):"";
        enabled=!initialized && !!shop && shops[0].login_status==="online";
        initialized=true;
        signature=identity();
      }
      info=cached;
      const normal=String(product.category_id)===cat_id &&
        picture()===(product.gallery_image_urls?.[0] || product.main_image_url || "");
      if (!normal) {message="请先保存新类目或主图，再获取平台推荐";return;}
      if (!shop || (!mode && !enabled)) return;
      if (!mode && shops.find(s=>String(s.id)===shop)?.login_status!=="online") {
        message="请先核验店铺账号，当前展示缓存规则";
        return;
      }
      const ask=(parent,recommend)=>api.post("/1688/recommend_listing",{shop_id:Number(shop),
        cat_id,parent,platform:product.platform,platform_id:String(product.platform_id),version:product.version,recommend});
      const linked=parent || cached.category?.attributes?.["流行元素分类"] || undefined;
      if (linked && !cached.rules) {const base=await ask(undefined,false);if (!valid()) return;info=base;}
      const res=await ask(linked,mode==="recommend" || (!mode && enabled));
      if (valid()) info=res;
    } catch (e) {
      if (valid()) message=e.message || "暂时无法获取推荐，请手动核实";
    } finally {
      if (valid()) {loading=false;paint();}
    }
  }
  return refresh;
}
