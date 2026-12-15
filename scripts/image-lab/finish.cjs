"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { renderLayout } = require("./layout.cjs");
const { productDraftSchema } = require("../../server/src/schemas/product-draft.schema");

const panels = {main:"主图",sku:"规格图",detail:"详情图"};
let busy = false;
module.exports = async function finish(locals, state, storage, {identity,recipe}) {
  if(busy) throw Error("正在组装，请稍候");
  busy=true;
  try{
    const record=path.join(storage,"assembled.json");
    const {product,tasks,assembled}=state();
    if(assembled) return {version:product.version, reused:true};
    if(tasks.length!==recipe.shots.length || tasks.some(t=>t.job?.status!=="succeeded" || !t.job?.candidates?.[0]?.image_url))
      throw Error("请先核对未完成的场景图，本次不会重新生图。");
    if(product.version!==1) throw Error("商品已有修改，保留当前版本，请核对。");
    const layouts=[];
    for (const [kind,label] of Object.entries(panels)) {
      const scene=recipe.scenes.findIndex(r=>r.kind===kind);
      for (const [sku,{name,size}] of recipe.styles.entries()) {
        const {frame}=recipe.shots.find(x=>x.sku===sku+1&&x.scene===scene+1);
        const t=tasks.find(v=>v.sku===sku && v.scene===scene);
        const candidate=t.job.candidates[0];
        const {buffer:photo}=locals.imageProduction.asset(candidate.image_url);
        const number=String(sku+1).padStart(2,"0");
        const data=await renderLayout({kind,photo,name,number,size:size.replace(/(\d)cm$/i,"$1 cm"),title:recipe.series,frame});
        const image=await locals.images.forTenant().put(data,{},true);
        layouts.push({sku,kind,label:name+" · "+label,url:image.image_url.split("?")[0],sha256:image.sha256,
          candidate_id:candidate.candidate_id,source:t.id,frame});
      }
    }
    const list = kind=>layouts.filter(item=>item.kind===kind).map(item=>item.url);
    const gallery=list("main"),detail=list("detail"),cards=list("sku");
    const draft=productDraftSchema.parse({...identity,version:product.version,
      main_image_url:gallery[0],gallery_image_urls:gallery,detail_image_urls:detail,attributes_json:[],
      sku:product.sku.map((row,i)=>({sku_id:row.sku_id,SubSku1:row.SubSku1,SubSku2:row.SubSku2,
        sku_price:row.sku_price,sku_stock:row.sku_stock,sku_image_url:cards[i],sku_image_urls:[cards[i]]}))});
    const {product:saved}=await locals.products.upsertCanvasProduct(draft,"assemble-product");
    const read=locals.products.getProductView(identity.platform,identity.platform_id);
    const got=[...read.gallery_image_urls,...read.sku.map(s=>s.sku_image_url),...read.detail_image_urls].map(u=>u.split("?")[0]);
    if(read.version!==saved.version || got.length!==tasks.length || layouts.some((l,i)=>l.url!==got[i])) throw Error("商品图片回读不一致");
    fs.writeFileSync(record,JSON.stringify({version:read.version,layouts},null,2),{flag:"wx",mode:0o600});
    return {version:read.version, main:gallery.length, sku:cards.length,detail:detail.length,paid:false};
  } finally { busy=false; }
};
