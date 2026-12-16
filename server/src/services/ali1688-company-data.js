"use strict";

const {setTimeout:wait} = require("node:timers/promises");
const {appError} = require("../kernel/errors");
const {publicationDate} = require("../repositories/competitor-watch.repository");
const {parseSellerBody, checkMtopStatus} = require("./ali1688-seller-data");

const listApi = "mtop.alibaba.alisite.cbu.server.moduleasyncservice";
const skuApi = "mtop.1688.wosc.queryofferskuselectormodel";
const component = "wp_pc_new_product_list";
const incomplete = () => appError("未能核实店铺、商品编号或接口数据，请检查采集结果。",409,"COLLECTION_INCOMPLETE");
const idOf = v => (typeof v==="string" || Number.isSafeInteger(v)) && /^[1-9]\d{0,23}$/.test(v) ? String(v) : "";
const text = (v,n=240) => typeof v==="string" || Number.isFinite(v) ? String(v).trim().slice(0,n) : "";
const decimal = v => /^\d+(?:\.\d+)?$/.test(text(v)) ? text(v) : "";

function publicImage(src) {
  if (typeof src!=="string" || !src) return "";
  try {
    const normalized = src.replace(/^\/?(img\/ibank\/)/,"https://cbu01.alicdn.com/$1");
    const url = new URL(normalized.startsWith("//") ? "https:"+normalized : normalized);
    if (url.protocol==="https:" && !url.port && !url.username && !url.password &&
        /\.(?:alicdn|aliimg)\.com$/.test(url.hostname)) return url.href;
  } catch {}
  return "";
}

function requestFor(request,offerId) {
  try {
    const url=new URL(request.url);
    if (url.origin!=="https://h5api.m.1688.com" || url.username || url.password || !["GET","POST"].includes(request.method)) return;
    const api=offerId?skuApi:listApi;
    if (url.pathname.toLowerCase()!=="/h5/"+api+"/1.0/") return;
    const params=new URLSearchParams(request.postData || url.search);
    const data=JSON.parse(params.get("data"));
    if (offerId) return idOf(data?.offerId)===offerId ? {offerId} : undefined;
    if (data?.componentKey!==component) return;
    const {memberId,appdata}=JSON.parse(data.params);
    if (typeof memberId!=="string" || !memberId || memberId.length>180) return;
    if (appdata && (+appdata.pageIndex!==1 || appdata.sortType!=="gmt_create")) return;
    return {memberId};
  } catch {}
}

function responseData(body) {
  checkMtopStatus(body);
  if (!/^SUCCESS::/.test(body?.ret?.[0]) || !body.data || [false,"false"].includes(body.data.success)) throw incomplete();
  return body.data;
}

function parseList(body,index=1) {
  const data=responseData(body).data;
  const rows=data?.offerModuleList;
  if (!Array.isArray(rows) || (data.appdata?.pageIndex!=null && +data.appdata.pageIndex!==index)) throw incomplete();
  const products=[];
  for (const row of rows) {
    const offer_id=idOf(row?.id), title=text(row?.subject,400);
    if (!offer_id || !title) continue;
    const gallery=Array.isArray(row.offerImages) ? row.offerImages.map(img=>publicImage(img?.imageURI)).filter(Boolean).slice(0,40) : [];
    products.push({offer_id,title,url:"https://detail.1688.com/offer/"+offer_id+".html",
      price_text:text(row.offerPrice),price:decimal(row.offerPrice),image_url:gallery[0] || "",
      gallery_image_urls:[...new Set(gallery)],moq:decimal(row.quantityBegin),sales_count:decimal(row.saleQuantity),
      gmt_create:text(row.gmtCreate,48)});
  }
  if (rows.length && !products.length) throw incomplete();
  return {products,more:[true,"true"].includes(data.appdata?.hasMore)};
}

function parseSku(body,offerId) {
  const biz=responseData(body).skuSelectorBizModel;
  const model=biz?.skuSelectorModel;
  if (!offerId || idOf(model?.offerId)!==offerId) throw incomplete();
  const source=biz.skuInfoMap;
  if (!source || Array.isArray(source) || typeof source!=="object") throw incomplete();
  const props=Array.isArray(biz.skuProps)?biz.skuProps:[];
  const sku=[],seen=new Set();
  for(const [key,row] of Object.entries(source)) {
    const skuId=idOf(row?.skuId);
    if (!skuId || seen.has(skuId)) continue;
    seen.add(skuId);
    const values=text(row.specAttrs || key,600).split(/&gt;|>/).map(v=>v.trim());
    const spec=i=>values[i] ? [text(props[i]?.prop,60),values[i]].filter(Boolean).join(":") : "";
    const choices=props[0]?.value;
    const imageUrl=publicImage(Array.isArray(choices) && choices.find(v=>v?.name===values[0])?.imageUrl);
    const discountPrice=decimal(row.discountPrice);
    sku.push({skuId,sku_id:skuId,specId:text(row.specId),subSku1:spec(0),subSku2:spec(1),
      price:decimal(row.price),...(discountPrice?{discountPrice}:{}),stock:decimal(row.canBookCount),imageUrl});
    if(sku.length===200)break;
  }
  const gallery=Array.isArray(model.mainImageList) ? model.mainImageList.map(img=>
    publicImage(img?.fullPathImageURI) || publicImage(img?.imageURI)).filter(Boolean).slice(0,40) : [];
  return {sku,gallery};
}

// The SKU selector can be an embedded 1688 panel. Match its live frame and loader
// under this offer's top document in addition to the requested and returned offerId.
function framesFor(tree,offerId) {
  const frames=new Map([[tree.frame.id,tree.frame.loaderId]]);
  if (offerId) {
    const visit=frame=>{
      if (frame.frame.url.split(/[?#]/)[0]==="https://air.1688.com/app/upkg-solution/od-panel/sku-panel.html")
        frames.set(frame.frame.id,frame.frame.loaderId);
      for (const child of frame.childFrames || [])visit(child);
    };
    visit(tree);
  }
  return frames;
}

// Only the two named business responses are retained for the duration of this navigation.
async function capture(page,target,offerId) {
  const requests=new Map(),reads=[];
  const previous=page.onNetwork;
  page.onNetwork=(method,p)=>{
    previous?.(method,p);
    const id=p.requestId;
    if(method==="Network.requestWillBeSent"){
      requests.delete(id);
      const match=requestFor(p.request,offerId);
      if(match && !p.redirectResponse && requests.size<12)requests.set(id,{match,frame:p.frameId,loader:p.loaderId});
      return;
    }
    const record=requests.get(id);
    if(!record)return;
    if(method==="Network.responseReceived")record.ok=p.response.status===200;
    if(method!=="Network.loadingFinished"&&method!=="Network.loadingFailed")return;
    requests.delete(id);
    if(reads.length>=12)return;
    reads.push(record);
    record.body=record.ok && method==="Network.loadingFinished" && p.encodedDataLength<=3000000 ?
      page.send("Network.getResponseBody",{requestId:id},5000).then(r=>parseSellerBody(
        r.base64Encoded ? Buffer.from(r.body,"base64").toString("utf8") : r.body)).catch(()=>null) : null;
  };
  try {
    const {url}=await page.navigate(target);
    const {loaderId,frameId}=page;
    const currentFrames=async()=>{
      const {frameTree}=await page.send("Page.getFrameTree");
      if(frameTree.frame.id!==frameId||frameTree.frame.loaderId!==loaderId)throw incomplete();
      return framesFor(frameTree,offerId);
    };
    const initial=await currentFrames();
    const belongs=r=>initial.has(r.frame)&&initial.get(r.frame)===r.loader;
    const deadline=Date.now()+4000;
    let settle;
    while(Date.now()<deadline) {
      if(reads.some(belongs) && ![...requests.values()].some(belongs)){
        settle??=Date.now()+350;
        if(Date.now()>=settle)break;
      }else settle=null;
      await wait(100);
    }
    const latest=await currentFrames();
    const active=r=>latest.has(r.frame)&&latest.get(r.frame)===r.loader;
    const entries=await Promise.all(reads.filter(active).map(async r=>({match:r.match,body:await r.body})));
    for(const entry of entries)checkMtopStatus(entry.body);
    await page.check();
    if(page.loaderId!==loaderId || page.href!==url.href || [...requests.values()].some(active))throw incomplete();
    return {url,entries};
  }finally{page.onNetwork=previous}
}

// Use the store's current page client for additional read-only pages. Do not store
// request URLs, signing parameters, cookies, or raw responses.
async function nextPage(page,memberId,pageIndex,href) {
  await page.check();
  if(page.href!==href)throw incomplete();
  const win=await page.send("Runtime.evaluate",{expression:"window"});
  const objectId=win.result?.objectId;
  if(!objectId)throw incomplete();
  const query=async function(href,api,componentKey,memberId,pageIndex){
    if(location.href!==href || typeof window.lib?.mtop?.request!=="function")return null;
    const appdata={pageIndex,count:20,sortType:"gmt_create"};
    try{
      const r=await window.lib.mtop.request({api,v:"1.0",type:"GET",dataType:"jsonp",timeout:8000,
        data:{componentKey,params:JSON.stringify({memberId,appdata})}});
      return {ret:r.ret,data:{success:r.data?.success,data:r.data?.data}};
    }catch(e){return {ret:e?.ret}}
  };
  try{
    const r=await page.send("Runtime.callFunctionOn",{objectId,functionDeclaration:query.toString(),
      arguments:[href,listApi,component,memberId,pageIndex].map(value=>({value})),awaitPromise:true,returnByValue:true},12000);
    await page.check();
    if(page.href!==href)throw incomplete();
    const data=r.result?.value;
    const parsed=parseList(data,pageIndex);
    if(+data.data.data.appdata?.pageIndex!==pageIndex)throw incomplete();
    return parsed;
  }finally{await page.send("Runtime.releaseObject",{objectId}).catch(()=>{})}
}

async function jsonList(page,entries,member,max,limit,since) {
  const products=new Map();
  const merge=rows=>{
    for(const row of rows){
      if(products.size>=limit)break;
      if(!products.has(row.offer_id))products.set(row.offer_id,row);
    }
  };
  let more=false,pages=1;
  for(const {match,body} of entries) {
    if(member && member!==match.memberId)throw incomplete();
    member=match.memberId;
    const part=parseList(body);
    merge(part.products);
    more=part.more;
  }
  while(more && products.size<limit && pages<max){
    if(since){
      const dates=[...products.values()].map(p=>publicationDate(p.gmt_create));
      if(dates.length && dates.every((d,i)=>d && (!i || dates[i-1]>=d)) && dates.at(-1)<since)break;
    }
    const before=products.size;
    const part=await nextPage(page,member,pages+1,page.href);
    merge(part.products);
    pages++;
    if(more && products.size===before && part.products.length)throw incomplete();
    more=part.more;
  }
  return {member,products:[...products.values()],pages};
}

module.exports={capture,jsonList,parseList,parseSku,publicImage,requestFor};
