"use strict";

const {preview,digest} = require("./listing-preview");
const {supportsSkuDraft}=require("./ali1688-sku-categories");
const {styleGroups,withStyle}=require("./listing-style");
const {tradeErrors}=require("../../../shared/ali1688-trade.mjs");

function assemble(product, shop, cat, selected, modules, choice={}) {
  const result=assembleFields(product,shop,cat,selected,modules,choice);
  const {dispatch}=tradeErrors(result.payload.sale_terms);
  if (dispatch) result.blockers.push({code:"TRADE_INVALID",message:dispatch});
  return result;
}

function assembleFields(product, shop, cat, selected, modules, choice) {
  const {category,content,content_id,logistics,parent,linked}=modules;
  const rules=linked || modules.rules || modules.preset;
  const groups=styleGroups(modules.preset || rules);
  const attributesFor=p=>{
    const style=p.attributes_json.find(a=>(a.name??a.Name)==="风格分类");
    return withStyle(rules,groups,style?.value??style?.Value);
  };
  if (!category && !content && !modules.rules && !logistics && !Object.keys(choice).length) {
    const local=preview(product,shop,cat,selected);
    // Use the reference schema for Studio preflight without claiming an online
    // match or changing payloads for historical draft lookups.
    if (rules) {
      local.attributeIssues=[];
      resolveAttributes(attributesFor(local.payload),local.payload,[],(code,message)=>local.attributeIssues.push({code,message}));
    }
    return local;
  }

  const p=structuredClone(product);
  const config={...shop.publish_config};
  const errors=[];
  const fail=(code,message)=>errors.push({code,message});
  const snapshot=selected?.snapshot;
  const fields={...snapshot?.fields};
  const shared=new Set();
  for (const [label,value] of Object.entries(category?.attributes || {})) {
    if (label==="货号") continue;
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
  if(p.white_image_url){
    if(choice.white_index!=null)fail("WHITE_IMAGE_INVALID","已上传独立白底图，请取消主图中的白底图标记。");
    p.gallery_image_urls=p.gallery_image_urls.filter(url=>url!==p.white_image_url);
    if(!p.gallery_image_urls.length)fail("NO_MAIN_IMAGE","请另上传一张商品主图。");
    p.gallery_image_urls.push(p.white_image_url);
  } else if (choice.white_index!=null) {
    const white=p.gallery_image_urls.splice(choice.white_index,1);
    if (!white[0]) fail("WHITE_IMAGE_INVALID","白底图序号已失效，请重新选择。");
    else {
      p.gallery_image_urls.push(...white);
      if(supportsSkuDraft(cat))p.white_image_url=white[0];
    }
  } else if (content?.require_white || (supportsSkuDraft(cat) && modules.rules?.image_limit===5))
    fail("NO_WHITE_IMAGE","请上传白底图。");
  if (p.gallery_image_urls.length>rules?.image_limit) fail("IMAGE_LIMIT","主图含白底图最多 "+rules.image_limit+" 张。");
  if (p.title.length>rules?.title_limit) fail("TITLE_LIMIT","组合标题超过当前类目上限 "+rules.title_limit+"。");

  // Keep the product's sellable subset of the Cartesian product. Never invent
  // price, stock or an additional SKU for a missing combination.
  const images=new Map();
  for (const row of p.sku) {
    for (const [i,axis] of (content?.axes || []).entries()) {
      const spec=String(row["SubSku"+(i+1)] || "").trim();
      const value=spec.replace(/^[^:：]*[:：]/,"").trim();
      const def=rules?.axes?.find(a=>a.label===axis);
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

  const address=choice.address_id || logistics?.address;
  const free=choice.freight_type==="F";
  const shipping=free?undefined:logistics?.freight?.find(f=>f.id===choice.freight_id && f.enabled && !f.removed &&
    (!f.origin || f.origin===address));
  const freightType=free?"F":shipping?.mode || "T";
  if (logistics || choice.freight_id || free || choice.address_id || category || content || modules.rules) {
    delete fields.send_address;
    delete fields.freight_template;
    config.send_address=address || "";
    config.freight_type=freightType;
    config.freight_template=shipping?.id || "";
    if (!logistics?.address || logistics.stale || !modules.rules) fail("LOGISTICS_UNVERIFIED","请用本店账号同步当前类目和物流。");
    if (choice.address_id && !logistics?.addresses?.includes(address)) fail("ADDRESS_INVALID","请重新选择本店发货地址。");
    if (free ? !logistics?.modes?.includes("F") || choice.freight_id : !shipping)
      fail("FREIGHT_REQUIRED","请选择本店有效的运费方式和模板。");
    if (supportsSkuDraft(cat) && p.sku.some(row=>{
      const dims=[row.sku_length,row.sku_width,row.sku_height];
      return dims.some(v=>v!=null && v!=="") && !dims.every(v=>Number.isFinite(+v)&&+v>0);
    })) fail("SKU_DIMENSIONS_INCOMPLETE","请同时填写 SKU 包装长、宽、高，或同时留空。");
    if (shipping?.weight && !p.sku.every(r=>Number(r.sku_weight)>0))
      fail("WEIGHT_REQUIRED","计重运费需要填写每个 SKU 的重量。");
  }
  const binding={category_version:category?.version,content_version:content?.version,content_id,
    rules_digest:modules.rules?.signature,parent,linked_digest:linked?.signature,
    address,freight_type:freightType,freight_id:shipping?.id,rate_digest:shipping?.rate_digest,
    weight:shipping?.weight,white_index:choice.white_index};
  const output=preview(p,{...shop,publish_config:config},cat,{...selected,snapshot:{...snapshot,fields}});
  const {payload,differences}=output;
  for (const d of differences) {
    if (d.source==="离线模板" && shared.has(d.field)) d.source=d.field==="description"?"共用内容模板":"共用类目模板";
  }
  if (parent && !linked) fail("LINKED_ATTRIBUTES_REQUIRED","请刷新流行元素分类对应的子属性。");
  if (payload.attributes_json.some(a=>(a.name ?? a.Name)==="流行元素" && (a.value ?? a.Value)) && !linked?.attributes.some(a=>a.label==="流行元素"))
    fail("LINKED_ATTRIBUTES_INVALID","请核对当前父类目下的流行元素。");
  const active=attributesFor(payload);
  if(groups && payload.attributes_json.some(a=>a.name==="风格" && a.value) && !active.attributes.some(a=>a.label==="风格"))
    fail("LINKED_ATTRIBUTES_INVALID","当前风格分类不含风格，请清除旧值。");
  const mapped=resolveAttributes(active,payload,category?.required,fail);
  payload.listing_modules=binding;
  payload.listing_choice=choice;
  payload.category_values=mapped;
  payload.final_digest=digest([payload.final_digest,binding,mapped]);
  output.blockers.push(...errors);
  return output;
}

function resolveAttributes(rules,payload,extraRequired,fail) {
  const values=new Map(payload.attributes_json.map(a=>[a.name ?? a.Name,a.value ?? a.Value]));
  const required=new Set(extraRequired || []);
  const mapped={};
  // The ordinary form writes p-1398 once through the dedicated product cargo field.
  values.set("货号",payload.cargo_number || "");
  if (rules?.attributes.some(a=>a.label==="处理工艺")) {
    const process=values.get("工艺") || payload.process;
    if (process && values.get("处理工艺") && values.get("处理工艺")!==process)
      fail("ATTRIBUTE_CONFLICT","处理工艺与原工艺不一致，请核对。");
    if (!values.get("处理工艺") && process) values.set("处理工艺",process);
    values.delete("工艺");
    if (required.delete("工艺")) required.add("处理工艺");
  }
  const custom=[...values].filter(([k,v])=>v && k!=="货号" && !rules?.attributes.some(a=>a.label===k));
  if (custom.length>rules?.maxCustomItems)
    fail("CUSTOM_ATTRIBUTE_LIMIT","当前类目最多支持 "+rules.maxCustomItems+" 个自定义属性。");
  for (const a of rules?.attributes || []) {
    if (a.required) required.add(a.label);
    const v=values.get(a.label);
    if (!v) continue;
    if (a.uiType==="input" && String(v).length>a.maxLength)
      fail("ATTRIBUTE_INVALID",a.label+"最多可填写 "+a.maxLength+" 个字符。");
    if (a.id==="p-1398") continue;
    const parts=a.multiple?String(v).split(/[、,，]/).map(x=>x.trim()):[String(v)];
    const resolved=[];
    for (const part of parts) {
      const matches=a.options.filter(([,text])=>text===part);
      if (matches.length===1) resolved.push({value:matches[0][0],text:part});
      else if (matches.length || !a.custom && a.options.length) fail("ATTRIBUTE_INVALID","请重新选择当前类目的"+a.label+"："+part);
      else resolved.push({text:part});
    }
    mapped[a.id]=a.multiple?resolved:resolved[0];
  }
  for (const name of required) if (!String(values.get(name) || "").trim())
    fail("ATTRIBUTE_REQUIRED","请补齐必填属性："+name);
  return mapped;
}
module.exports={assemble};
