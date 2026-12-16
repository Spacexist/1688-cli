import {esc} from "../shared-app/bootstrap.js";

const option=(id,text,selected)=>`<option value="${esc(id)}" ${String(id)===String(selected)?"selected":""}>${esc(text)}</option>`;
const shippingLabel=f=>(f.alias || f.name)+" · "+(f.weight?"计重":f.units?.join("/") || "非计重")+" #"+f.id;
export function freightOptions(modules,selected) {
  const list=modules?.logistics;
  if (!list || list.stale) return option("","物流待同步");
  const rows=list.freight.filter(f=>f.enabled && !f.removed);
  return option("",selected && !rows.some(r=>r.id===selected)?"原运费模板已失效":"选择运费模板")+
    rows.map(f=>option(f.id,shippingLabel(f),selected)).join("");
}

export function modulePanel(m) {
  if (!m) return "";
  const {category:c,content:b,rules,logistics:l}=m;
  const ids=[...new Set(["default",...m.content_ids])];
  const options=id=>ids.map(v=>option(v,v==="default"?"默认内容":v,id)).join("");
  const version=x=>x?"v"+x.version:"未配置";
  return `<section class="ls-modules">
    <div class="ls-line"><b>工作区共用模板</b><button data-op="sync-modules">同步类目与本店物流</button></div>
    <small>${rules?rules.attributes.length+" 项属性 · "+rules.axes.map(a=>esc(a.label)).join(" × ")+" · 主图上限 "+rules.image_limit+" 张":"尚未读取平台类目规则"}</small>
    <details class="ls-manual"><summary>类目与属性　${version(c)}</summary>
      <label>引用的内容模板<select id="lsLink">${options(c?.content_id)}</select></label>
      <label>公用属性，每行一项<textarea id="lsCommon" rows="4" placeholder="风格分类：甜美风">${esc(Object.entries(c?.attributes || {}).map(([k,v])=>k+"："+v).join("\n"))}</textarea></label>
      <label>额外必填属性，逗号分隔<input id="lsRequired" value="${esc(c?.required?.join("，") || "")}"></label>
      <button data-op="save-category">保存共用类目</button>
    </details>
    <details class="ls-manual" id="lsContentEditor"><summary>商品内容　${esc(m.content_id)} · ${version(b)}</summary>
      <label>切换模板<select id="lsContentSelect">${options(m.content_id)}</select></label>
      <label>模板名称，改名另存<input id="lsContentName" maxlength="60" value="${esc(m.content_id)}"></label>
      <label>标题前缀<input id="lsPrefix" maxlength="60" value="${esc(b?.title_prefix || "")}"></label>
      <label>详情缺省说明<textarea id="lsCopy" maxlength="2000">${esc(b?.description || "")}</textarea></label>
      <label>销售单位校验<input id="lsUnit" placeholder="按商品资料" value="${esc(b?.unit || "")}"></label>
      <label>规格维度，按商品列顺序<input id="lsAxes" placeholder="颜色，纯度" value="${esc(b?.axes?.join("，") || "")}"></label>
      <label>复用规格图<select id="lsAxis">${option("","保留原图")}${option(0,"按第一维",b?.image_axis)}${option(1,"按第二维",b?.image_axis)}</select></label>
      <div class="ls-line"><label><input type="checkbox" id="lsWhite" ${b?.require_white?"checked":""}>需要白底图</label>
        <label><input type="checkbox" id="lsDetails" ${b?.require_detail?"checked":""}>需要详情图</label></div>
      <button data-op="save-content">保存共用内容</button>
    </details>
    <h3>本店物流</h3>
    <small>${l?.stale?"同步失败，历史记录仅供核对":l?.address?"默认发货地址 #"+esc(l.address)+" · "+esc(new Date(l.checked_at).toLocaleString()):"核验账号后同步默认发货地址和运费"}</small>
    ${(l?.freight || []).map(f=>`<details class="ls-manual" data-rate="${esc(f.id)}">
      <summary>${esc(shippingLabel(f))}${f.removed?" · 已移除":f.enabled?"":" · 已停用"}</summary>
      <small>平台名称　${esc(f.name)}</small>
      ${f.removed?"":`<label>本店别名<input name="alias" maxlength="60" value="${esc(f.alias)}"></label>
        <label>备注<input name="note" maxlength="160" value="${esc(f.note)}"></label>
        <label><input name="enabled" type="checkbox" ${f.enabled?"checked":""}>允许选择</label>
        <button data-op="save-logistics">保存本店设置</button>`}</details>`).join("")}
  </section>`;
}

export function moduleChange(op,button,m,get) {
  const val=k=>get(k).value.trim();
  const list=k=>val(k).split(/[,，、]/).map(s=>s.trim()).filter(Boolean);
  if (op==="save-category") {
    const attributes=new Map();
    for (const line of val("Common").split(/\r?\n/).filter(s=>s.trim())) {
      const match=/^([^：:]+)[:：](.+)$/.exec(line);
      if (!match || !match[2].trim() || attributes.has(match[1].trim())) throw Error("请逐行填写不重复的属性名和值。");
      attributes.set(match[1].trim(),match[2].trim());
    }
    return {kind:"category",cat_id:m.cat_id,expected_version:m.category?.version ?? null,content_id:val("Link"),
      attributes:Object.fromEntries(attributes),required:list("Required")};
  }
  if (op==="save-content") {
    const id=val("ContentName");
    return {kind:"content",content_id:id,expected_version:id===m.content_id?m.content?.version ?? null:null,
      title_prefix:val("Prefix"),description:val("Copy"),unit:val("Unit"),axes:list("Axes"),
      ...(val("Axis")?{image_axis:Number(val("Axis"))}:{}),require_white:get("White").checked,require_detail:get("Details").checked};
  }
  const row=button.closest("[data-rate]");
  return {kind:"logistics",shop_id:m.shop_id,expected_version:m.logistics.version,freight_id:row.dataset.rate,
    alias:row.querySelector("[name=alias]").value,note:row.querySelector("[name=note]").value,
    enabled:row.querySelector("[name=enabled]").checked};
}
