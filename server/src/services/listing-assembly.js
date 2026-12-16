"use strict";

const {preview,digest} = require("./listing-preview");

function assemble(product, shop, cat, selected, modules, choice={}) {
  const {category,content,content_id,logistics,parent,linked}=modules;
  const rules=linked || modules.rules;
  if (!category && !content && !rules && !logistics && !Object.keys(choice).length)
    return preview(product,shop,cat,selected);

  const p=structuredClone(product);
  const config={...shop.publish_config};
  const errors=[];
  const fail=(code,message)=>errors.push({code,message});
  const values=new Map(p.attributes_json.map(a=>[a.name ?? a.Name,a.value ?? a.Value]));
  const snapshot=selected?.snapshot;
  const fields={...snapshot?.fields};
  const shared=new Set();
  for (const [label,value] of Object.entries(category?.attributes || {})) {
    if (!fields["attr."+label] && value) {
      fields["attr."+label]=value;
      shared.add("attr."+label);
    }
  }
  if (content?.description && !fields.description) {
    fields.description=content.description;
    shared.add("description");
  }
  if (content_id!=="default" && !content) fail("CONTENT_REQUIRED","未找到指定的工作区内容模板。");
  if (content?.title_prefix && !p.title.startsWith(content.title_prefix)) p.title=content.title_prefix+p.title;
  if (content?.unit && p.unit!==content.unit) fail("UNIT_CONFLICT","本款销售单位与内容模板不一致，请核实。");
  if (content?.require_detail && !p.detail_image_urls.length) fail("NO_DETAIL_IMAGE","内容模板要求详情图。");
  if (choice.white_index!=null) {
    const white=p.gallery_image_urls.splice(choice.white_index,1);
    if (!white[0]) fail("WHITE_IMAGE_INVALID","白底图序号已失效，请重新选择。");
    else p.gallery_image_urls.push(...white);
  } else if (content?.require_white) fail("NO_WHITE_IMAGE","请标记本款白底图。");
  if (p.gallery_image_urls.length>rules?.image_limit) fail("IMAGE_LIMIT","主图含白底图最多 "+rules.image_limit+" 张。");
  if (p.title.length>rules?.title_limit) fail("TITLE_LIMIT","组合标题超过当前类目上限 "+rules.title_limit+"。");

  // Keep the product's sellable subset of the Cartesian product. Never invent
  // price, stock or an additional SKU for a missing combination.
  const images=new Map();
  for (const row of p.sku) {
    for (const [i,axis] of (content?.axes || []).entries()) {
      const spec=String(row["SubSku"+(i+1)] || "").trim();
      const value=spec.replace(/^[^:：]*[:：]/,"").trim();
      const def=rules?.axes.find(a=>a.label===axis);
      if (!value || (rules && !def) || (/[:：]/.test(spec) && spec.split(/[:：]/)[0].trim()!==axis))
        fail("SKU_AXIS","SKU "+row.sku_id+" 请核对销售规格 "+axis);
      else row["SubSku"+(i+1)]=axis+":"+value;
      if (content.image_axis!==i) continue;
      const url=row.sku_image_url || row.sku_image_urls?.[0];
      if (!url) continue;
      if (def && !def.image || images.has(value) && images.get(value)!==url)
        fail("SKU_IMAGE_CONFLICT","规格图不匹配，请核对 "+axis+" "+value);
      else images.set(value,url);
    }
  }
  if (images.size) for (const row of p.sku) {
    const value=row["SubSku"+(content.image_axis+1)]?.replace(/^[^:：]*[:：]/,"").trim();
    if (!row.sku_image_url && images.has(value)) row.sku_image_url=images.get(value);
  }

  const shipping=logistics?.freight?.find(f=>f.id===choice.freight_id && f.enabled && !f.removed);
  if (logistics || choice.freight_id || category || content || rules) {
    delete fields.send_address;
    delete fields.freight_template;
    config.send_address=logistics?.address || "";
    config.freight_template=shipping?.id || "";
    if (!logistics?.address || logistics.stale || !rules) fail("LOGISTICS_UNVERIFIED","请用本店账号同步当前类目和物流。");
    if (!shipping) fail("FREIGHT_REQUIRED","请选择本店有效的运费模板。");
    if (shipping?.weight && !(Number(p.packed_weight_g)>0) && !p.sku.every(r=>Number(r.sku_weight)>0))
      fail("WEIGHT_REQUIRED","计重运费需要商品包装重量或各规格重量。");
  }
  const binding={category_version:category?.version,content_version:content?.version,content_id,
    rules_digest:modules.rules?.signature,parent,linked_digest:linked?.signature,
    address:logistics?.address,freight_id:shipping?.id,rate_digest:shipping?.rate_digest,
    weight:shipping?.weight,white_index:choice.white_index};
  const output=preview(p,{...shop,publish_config:config},cat,{...selected,snapshot:{...snapshot,fields}});
  const {payload,differences}=output;
  for (const d of differences) {
    if (d.source==="离线模板" && shared.has(d.field)) d.source=d.field==="description"?"共用内容模板":"共用类目模板";
    if (d.field.startsWith("attr.")) values.set(d.field.slice(5),d.final);
  }
  const required=new Set(category?.required || []);
  const mapped={};
  if (parent && !linked) fail("LINKED_ATTRIBUTES_REQUIRED","请刷新流行元素分类对应的子属性。");
  if (values.get("流行元素") && !linked?.attributes.some(a=>a.label==="流行元素"))
    fail("LINKED_ATTRIBUTES_INVALID","请核对当前父类目下的流行元素。");
  for (const a of rules?.attributes || []) {
    if (a.id==="p-1398") continue;
    if (a.required) required.add(a.label);
    const v=values.get(a.label);
    if (!v) continue;
    const parts=a.multiple?String(v).split(/[、,，]/).map(x=>x.trim()):[String(v)];
    const resolved=[];
    for (const part of parts) {
      const matches=a.options.filter(([,text])=>text===part);
      if (matches.length===1) resolved.push({value:matches[0][0],text:part});
      else if (matches.length || a.options.length && !a.custom) fail("ATTRIBUTE_INVALID","请重新选择当前类目的"+a.label+"："+part);
      else resolved.push({text:part});
    }
    mapped[a.id]=a.multiple?resolved:resolved[0];
  }
  for (const name of required) if (!String(values.get(name) || "").trim())
    fail("ATTRIBUTE_REQUIRED","请补齐必填属性："+name);
  payload.listing_modules=binding;
  payload.listing_choice=choice;
  payload.category_values=mapped;
  payload.final_digest=digest([payload.final_digest,binding,mapped]);
  output.blockers.push(...errors);
  return output;
}
module.exports={assemble};
