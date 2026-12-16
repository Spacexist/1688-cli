"use strict";

const {randomUUID}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const {appError}=require("../kernel/errors");
const {inspectImage}=require("./image-content");
const {mediaFields}=require("./ali1688-popular-draft");
const {receiptId,watchReceipt}=require("./ali1688-popular-receipt");

const invalid=()=>appError("新版草稿、规格、原图或发布上下文已变化，请重新核对并审批。",409,"PUBLISH_FORM_INVALID");
const uncertain=()=>Object.assign(appError("正式提交结果待核实，请回查本店，勿重复提交。",409,"PUBLISH_UNCONFIRMED"),{uncertain:true});

// Use the original album receipts and file dimensions without uploading again.
function approvedImages(product,pictures,assets){
  const images={};
  for(const [ref,url] of Object.entries(pictures)){
    if(!/^https:\/\/cbu\d+\.alicdn\.com\/[A-Za-z0-9/_.!-]+$/.test(url))throw invalid();
    images[ref]={url};
  }
  for(const ref of product.gallery_image_urls){
    const sha=ref.match(/\/(?:input|result)-([a-f0-9]{64})(?:\?|$)/)?.[1];
    const asset=sha && assets?.get(sha);
    if(!asset || !images[ref])throw invalid();
    const {width,height}=inspectImage(asset.buffer,{sha256:sha});
    Object.assign(images[ref],{imageWidth:width,imageHeight:height,scale:1});
  }
  return images;
}

// The editor normalizes the saved rows on reopening. Their platform IDs, option
// values and keys must stay paired, even if the seller changed the row order.
function liveForm(req,saved,modules,images){
  const p=req.product;
  if(req.mode!=="live" || req.confirm!==true || !req.draft_id || !saved ||
     saved.title!==p.title || saved.catProp?.["p-1398"]!==req.cargo_number ||
     saved.cbuUnit?.unit!==p.unit || Number(saved.beginAmount)!==p.min_order ||
     String(saved.freight?.freightId)!==modules.freight_id || saved.freight?.freightType!==modules.freight_type ||
     String(saved.cbuSendAddress?.value)!==modules.address ||
     saved.quotationType?.value!==1 || saved.upshelfTime?.value!==1 ||
     saved.description?.detailList?.length!==1 || saved.skuTable?.length!==p.sku.length ||
     saved.officialLogistics?.skuInfo?.length!==p.sku.length || p.gallery_image_urls.length>5)throw invalid();
  const {primaryPicture,content}=mediaFields(p,images);
  primaryPicture.imageList=primaryPicture.imageList.map(v=>v.url?v:{});
  const saleProp={"p-3216":[],"p-557":[]},skuTable=[],skuInfo=[],used=new Set();
  const ids=new Set(),keys=new Set();
  for(const row of saved.skuTable){
    const item=p.sku.find(i=>i.sku_id===row.sku_cargoNumber);
    if(!item || ids.has(item.sku_id) || row.sku_status!==1 || !row.sku_specId || !row.sku_skuId ||
       row.sku_amountOnSale==null || Number(row.sku_amountOnSale)!==Number(item.sku_stock) ||
       Number(row.sku_price)!==Number(item.sku_price))throw invalid();
    ids.add(item.sku_id);
    const specs=[item.SubSku1,item.SubSku2].filter(Boolean);
    if(!specs.length || specs.length!==row.sku_props?.length)throw invalid();
    const props=row.sku_props.map((prop,j)=>{
      const name=j===0?"p-3216":"p-557";
      if(prop.name!==name || prop.label+":"+prop.text!==specs[j] || !Number.isSafeInteger(prop.value))throw invalid();
      const options=saved.saleProp?.[name]?.filter(c=>c.text===prop.text && c.value===prop.value);
      if(options?.length!==1)throw invalid();
      const imgUrl=j===0 && item.sku_image_url?images[item.sku_image_url]?.url:null;
      if(j===0 && item.sku_image_url && !imgUrl)throw invalid();
      const choice=saleProp[name].find(c=>c.value===prop.value);
      if(choice && (choice.text!==prop.text || (choice.imgUrl||null)!==imgUrl))throw invalid();
      if(!choice){
        const option={...options[0]};
        if(imgUrl)option.imgUrl=imgUrl;
        else delete option.imgUrl;
        saleProp[name].push(option);
      }
      return {...prop,pictureUrl:imgUrl};
    });
    const values=props.map(a=>a.value),key="@"+values.map(Math.abs).join("|");
    if(keys.has(key))throw invalid();
    keys.add(key);
    const shipping=saved.officialLogistics.skuInfo.filter(s=>s.sku_props?.length===props.length &&
      props.every((v,i)=>s.sku_props[i].value===v.value && s.sku_props[i].name===v.name && s.sku_props[i].text===v.text));
    if(shipping.length!==1 || used.has(shipping[0]) || (modules.weight && !(shipping[0].weight>0)))throw invalid();
    used.add(shipping[0]);
    const common={sku_status:1,sku_props:props,key,values};
    skuTable.push({...row,...common,sku_categorize:null});
    skuInfo.push({...shipping[0],...common,weightMeasureImageUrl:null,dimensionMeasureImageUrl:null});
  }
  const groups=saved.buyerProtection?.selectedServices?.dsc;
  if(!Array.isArray(groups))throw invalid();
  const dsc=groups.map(group=>({...group,steps:(group.steps||[]).map(step=>({...step,_:randomUUID().slice(0,11)}))}));
  const service=dsc.filter(g=>String(g.logicGroupId)==="1");
  if(service.length!==1 || service[0].offerMode!=="step" || service[0].steps.length!==1 ||
      service[0].steps[0].value!==p.sale_terms.dispatch[0].code || +service[0].steps[0].from!==1 ||
      service[0].steps[0].end)throw invalid();
  const desc=saved.description;
  return {...saved,primaryPicture,globalMessage:null,primaryVideo:{mainVideoId:"",introVideoId:""},
    saleProp,skuTable,productBarcode:null,batchSale:{enable:false},mixBatch:[],blockTradeInfoHidden:null,
    buyerProtection:{suggestBuyerProtectionReturn:"",suggestBuyerProtectionDeliveryTime:"",selectedServices:{dsc,fenxiao:[]}},
    privacy:[],freight:{...saved.freight,isNeedWeight:modules.weight},
    officialLogistics:{skuInfo,showLogisticsCategory:"sku",measuredImageVerify:false,
      offerInfo:{weightMeasureImageUrl:null,dimensionMeasureImageUrl:null}},
    description:{...desc,detailList:[{...desc.detailList[0],content,contentUrl:null}],
      smartDesignInfo:{...desc.smartDesignInfo,schemaJson:desc.smartDesignInfo?.schemaJson||"{}"}},
    detailVideo:null,userCategory:null,submit:null};
}

// Run in the authorized tab. No tokens, headers or raw upstream responses leave it.
async function sendApproved(cat,id,saved,formValues){
  const url=new URL(location.href),q=url.searchParams;
  if(url.origin!=="https://offer-new.1688.com" || url.pathname!=="/popular/publish.htm" ||
     q.getAll("operator").length!==1 || q.get("operator")!=="draft2offer" ||
     q.getAll("draftId").length!==1 || q.get("draftId")!==id || q.has("offerId") || q.has("offerDraftId"))return null;
  const scripts=[...document.scripts].filter(s=>!s.src).map(s=>s.textContent);
  const init=scripts.find(s=>s.includes("window.context =")&&s.includes('"cbuSendAddress"'));
  const args=init?.match(/return c\}\)\((\{[\s\S]*\})\);?\s*$/);
  const csrf=scripts.map(s=>s.match(/window\.csrfToken\s*=\s*\{[^}]*?\btokenValue["']?\s*:\s*["']([^"']+)["']/)?.[1]).find(Boolean);
  if(!args || !csrf)return null;
  const {global,data}=JSON.parse("["+args[1]+"]")[1].result;
  const sys=global.systemParam;
  const stable=(_,value)=>value && typeof value==="object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value;
  if(String(sys.catId)!==cat || String(sys.draftId)!==id || sys.edit!==false || sys.isItemEdit || sys.offerId ||
     sys.contextPath!=="/popular" || global.renderData.operator!=="draft2offer" ||
     (sys.sameProductOfferId && String(sys.sameProductOfferId)!==id) ||
     Object.entries(saved).some(([key,v])=>JSON.stringify(data[key]?.fields?.value,stable)!==JSON.stringify(v,stable)))return null;
  const params=new URLSearchParams();
  for(const key of ["sameProductOfferId","memberTag","catId","icmpPageName","draftId","edit","contextPath"])
    if(sys[key]!=null)params.set(key,String(sys[key]));
  const body=JSON.stringify({global,formValues});
  if(body.length>2000000)return null;
  const res=await fetch("/popular/submit.htm?"+params,{method:"POST",credentials:"same-origin",redirect:"error",
    headers:{"Content-Type":"application/json;charset=UTF-8","X-Requested-With":"XMLHttpRequest","X-XSRF-TOKEN":csrf},
    body,signal:AbortSignal.timeout(30000)});
  if(res.status!==200)return "";
  const result=await res.json();
  return JSON.stringify({code:result.code,message:result.message,success:result.success,error:!!result.error,
    data:{offerId:result.data?.offerId,draftId:result.data?.draftId}});
}

async function submitApproved(page,req,input,check,assets,verify,log){
  const {listing_modules:modules,category_values:categoryValues}=input.product;
  log("assemble_form",{skus:req.product.sku.length});
  const fields=liveForm(req,check.saved,modules,approvedImages(req.product,check.pictures,assets));
  await verify();
  await page.check();
  if(!check.documentId || page.loaderId!==check.documentId)throw invalid();
  const watch=watchReceipt(page,{...req,modules,categoryValues,approvedForm:fields});
  if(!watch)throw invalid();
  try{
    log("live_request");
    const response=await page.run(sendApproved,req.cat_id,req.draft_id,check.saved,fields)
      .catch(error=>{error.uncertain=true;throw error;});
    if(response===null && !watch.pending && !watch.id && !watch.conflict)throw invalid();
    const id=receiptId(response,"live");
    for(let i=0;i<40 && id && !watch.id && !watch.conflict;i++)await delay(100);
    if(!id || watch.conflict || watch.id!==id)throw uncertain();
    return {shop_id:input.shop_id,task_id:req.task_id,offer_id:id,uploaded_images:0};
  }finally{page.onNetwork=null;}
}
module.exports={liveForm,sendApproved,submitApproved};
