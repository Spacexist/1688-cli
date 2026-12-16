"use strict";
const {randomUUID}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const {appError}=require("../kernel/errors");
const {newDraftPage,receiptId,watchReceipt}=require("./ali1688-popular-receipt");
const {uploadImages}=require("./ali1688-private-images");

const root="https://offer-new.1688.com/popular/publish.htm";
const invalid=()=>appError("请检查商品信息、销售规格或店铺物流模板。",409,"PUBLISH_FORM_INVALID");
const uncertain=()=>Object.assign(appError("请在草稿箱核对回执，勿重复提交。",409,"PUBLISH_UNCONFIRMED"),{uncertain:true});
const escape=s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");

// Draft creation owns new specification IDs. Publishing must retain the saved IDs.
function formFields(req,modules,attributes,images) {
  const p=req.product;
  if(req.mode!=="draft"||req.draft_id||!req.cargo_number||!p.min_order||!p.unit||
      !modules?.address||!modules.freight_id||modules.freight_type!=="T"||
      !p.gallery_image_urls?.length||p.gallery_image_urls.length>5||!p.sku.length)throw invalid();
  const catProp={custom:[],spuId:null,"p-1398":req.cargo_number};
  const property=v=>v.value==null?{value:v.text,text:v.text,custom:true}:
    {value:Number.isSafeInteger(+v.value)?+v.value:v.value,text:v.text};
  for(const [k,v] of Object.entries(attributes||{}))catProp[k]=Array.isArray(v)?v.map(property):property(v);
  const saleProp={}, skuTable=[],skuInfo=[];
  const seen=new Set();
  let next=Date.now();
  for(const s of p.sku) {
    const props=[];
    for(const [key,id,label] of [["SubSku1",3216,"颜色"],["SubSku2",557,"纯度"]]){
      if(!s[key])continue;
      const text=s[key].replace(/^[^:：]+[:：]/,"").trim(),name="p-"+id;
      if(!text || !s[key].startsWith(label+":"))throw invalid();
      const choices=saleProp[name]??=[];
      const imgUrl=id===3216&&s.sku_image_url?images[s.sku_image_url].url:null;
      let val=choices.find(c=>c.text===text);
      if(!val){
        val={value:-(next++),text,replaced:true,...(imgUrl?{imgUrl}:{})};
        choices.push(val);
      }
      if((val.imgUrl||null)!==imgUrl)throw invalid();
      props.push({id,name,label,value:val.value,text,pictureUrl:imgUrl});
    }
    const values=props.map(a=>a.value);
    const key="@"+values.map(Math.abs).join("|");
    if(!props.length||seen.has(key)||!s.sku_id)throw invalid();
    seen.add(key);
    const row={sku_status:1,key,values,sku_props:props};
    skuTable.push({...row,sku_cargoNumber:s.sku_id,sku_price:Number(s.sku_price),sku_amountOnSale:Number(s.sku_stock),sku_barcode:""});
    const shipping={...row,weightMeasureImageUrl:null,dimensionMeasureImageUrl:null};
    if(+s.sku_weight>0)shipping.weight=Number(s.sku_weight);
    if(modules.weight && !shipping.weight)throw invalid();
    const dimensions=[s.sku_length,s.sku_width,s.sku_height];
    if(dimensions.some(v=>v!=null && v!=="")){
      if(!dimensions.every(v=>Number.isFinite(+v)&&+v>0))
        throw appError("请同时填写 SKU 包装长、宽、高，或同时留空。",409,"PUBLISH_FORM_INVALID");
      const [length,width,height]=dimensions.map(Number);
      // The platform drops the entire SKU logistics group if volume is absent.
      const volume=Number((length*width*height).toPrecision(15));
      if(!Number.isFinite(volume)||volume<=0)throw invalid();
      Object.assign(shipping,{length,width,height,volume});
    }
    skuInfo.push(shipping);
  }
  const {primaryPicture,content}=mediaFields(p,images);
  return {catProp,saleProp,skuTable,title:p.title,content,beginAmount:p.min_order,cbuUnit:{unit:p.unit,stp:null},
    primaryPicture,supplyType:[1],
    quotationType:{value:1,text:"按产品规格报价"},cbuSendAddress:{value:+modules.address},
    freight:{freightType:"T",freightId:+modules.freight_id,isNeedWeight:modules.weight},
    officialLogistics:{showLogisticsCategory:"sku",skuInfo,measuredImageVerify:false,offerInfo:{weightMeasureImageUrl:null,dimensionMeasureImageUrl:null}},
    buyerProtection:{selectedServices:{dsc:[{logicGroupId:"1",offerMode:"step",offerRapidProcess:false,
      steps:[{from:1,_:randomUUID().slice(0,11),value:p.sale_terms.dispatch[0].code}]}],fenxiao:[]}}};
}

function mediaFields(p,images) {
  const imageList=p.gallery_image_urls.map(key=>({...images[key],key:randomUUID().slice(0,11)}));
  if(p.white_image_url && (imageList.length<2 || p.gallery_image_urls.at(-1)!==p.white_image_url))throw invalid();
  const white=p.white_image_url && imageList.pop();
  while(imageList.length<(white?4:5))imageList.push({key:randomUUID().slice(0,11)});
  if(white)imageList.push(white);
  const listing=p.listing_json;
  const content=[...(listing?.bullet_points||[]),...(listing?.highlights||[]),listing?.description,listing?.keywords]
    .filter(Boolean).map(s=>"<p>"+escape(s)+"</p>").join("")+
    (p.detail_image_urls||[]).map(k=>'<p><img src="'+escape(images[k].url)+'" style="max-width: 100.0%;height: auto;"/></p>').join("");
  return {primaryPicture:{imageList,image34List:[],enableMorden:false},content};
}

// Run only inside the verified seller tab. Fresh page context and CSRF stay in that tab.
async function sendDraft(cat,fields){
  const scripts=[...document.scripts].filter(s=>!s.src).map(s=>s.textContent);
  const init=scripts.find(s=>s.includes("window.context =")&&s.includes('"cbuSendAddress"'));
  const args=init?.match(/return c\}\)\((\{[\s\S]*\})\);?\s*$/);
  const csrf=scripts.map(s=>s.match(/window\.csrfToken\s*=\s*\{[^}]*?\btokenValue["']?\s*:\s*["']([^"']+)["']/)?.[1]).find(Boolean);
  if(!args||!csrf)return null;
  const {global,data}=JSON.parse("["+args[1]+"]")[1].result;
  const sys=global.systemParam;
  if(location.origin!=="https://offer-new.1688.com" || location.pathname!=="/popular/publish.htm" ||
     String(sys.catId)!==cat||sys.edit!==false||sys.isItemEdit!==false||sys.draftId||sys.offerId||
     sys.contextPath!=="/popular"||global.renderData.operator!=="new")return null;
  const get=k=>data[k]?.fields;
  if(!get("cbuSendAddress").dataSource.some(a=>String(a.value)===String(fields.cbuSendAddress.value))||
      !get("quotationType").dataSource.some(a=>a.value===1))return null;
  const {content,...form}=fields;
  const detail=get("description").value;
  if(detail?.detailList?.length!==1)return null;
  form.description={...detail,detailList:[{...detail.detailList[0],content}]};
  form.freight={...get("freight").value,...form.freight};
  for(const k of ["catNamer","operateChannel","upshelfTime","productQualifications"])form[k]=get(k)?.value;
  form.onlineTrade=get("onlineTrade")?.dataSource?.find(x=>x.value===17410) || {value:17410};
  form.invReduce=get("invReduce")?.dataSource?.find(x=>String(x.value)==="1")||{value:"1"};
  form.primaryVideo={mainVideoId:"",introVideoId:""};
  form.batchSale={enable:false};form.mixBatch=[];form.privacy=[];
  const params=new URLSearchParams();
  for(const k of ["memberTag","catId","icmpPageName","edit","isItemEdit","contextPath"])if(sys[k]!=null)params.set(k,String(sys[k]));
  params.set("_csrf",csrf);
  const res=await fetch("/popular/draftSubmit.htm?"+params,{method:"POST",credentials:"same-origin",redirect:"error",
    headers:{"Content-Type":"application/json"},body:JSON.stringify({global,formValues:form}),signal:AbortSignal.timeout(30000)});
  const result=await res.json();
  return {success:result.success,code:result.code,data:{draftId:result.data?.draftId,offerId:result.data?.offerId}};
}

async function saveDraft(page,req,input,images,verify,log){
  const modules=input.product.listing_modules,categoryValues=input.product.category_values;
  const album=input.product.shop_config?.album_name;
  const target=root+"?catId="+req.cat_id+"&operator=new";
  const enter=async()=>{
    const {url}=await page.navigate(target);
    if(!newDraftPage(url,req.cat_id))throw invalid();
  };
  await enter();
  await verify();
  const {mapped,count}=await uploadImages(page,images,album,input.product.shop_binding,verify,log,req.product.white_image_url);
  if(count)await enter();
  log("assemble_form",{images:count});
  const fields=formFields(req,modules,categoryValues,mapped);
  await verify();
  if((await page.check()).url.href!==target)throw invalid();
  const watch=watchReceipt(page,{...req,modules,categoryValues});
  if(!watch)throw invalid();
  try{
    log("draft_request");
    const result=await page.run(sendDraft,req.cat_id,fields);
    if(!result)throw invalid();
    await page.check();
    const id=receiptId(JSON.stringify(result),"draft");
    for(let i=0;i<40&&!watch.conflict&&!watch.id;i++)await delay(100);
    if(!id||watch.conflict||id!==watch.id)throw uncertain();
    return {shop_id:input.shop_id,task_id:req.task_id,draft_id:id,uploaded_images:count};
  }finally{page.onNetwork=null;}
}
module.exports={formFields,mediaFields,saveDraft};
