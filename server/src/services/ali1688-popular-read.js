"use strict";
const fs=require("node:fs");
const {cacheFile}=require("./ali1688-private-images");

// The editor stores the uploaded URL against the colour, and serves detail HTML separately.
// Match the URLs to receipts keyed by shop, album and original SHA-256, never by filename.
function expectedPictures(product){
  const urls=[...product.gallery_image_urls,...product.detail_image_urls,...product.sku.map(s=>s.sku_image_url).filter(Boolean)];
  const mapped={};
  for(const key of new Set(urls)){
    const hash=key.match(/\/(?:input|result)-([a-f0-9]{64})(?:\?|$)/)?.[1];
    const file=hash&&cacheFile(product.shop_binding,product.shop_config.album_name,hash);
    if(file && fs.existsSync(file))mapped[key]=fs.readFileSync(file,"utf8");
  }
  return mapped;
}

async function readSaved(req,modules,attributes,pictures){
  const {draft_id,product:p}=req;
  const url=new URL(location.href);
  if(url.origin!=="https://offer-new.1688.com"||url.pathname!=="/popular/publish.htm" ||
      url.searchParams.get("operator")!=="draft2offer" || url.searchParams.get("draftId")!==draft_id)return null;
  const init=[...document.scripts].find(s=>!s.src&&s.textContent.includes("window.context =")&&s.textContent.includes('"cbuSendAddress"'));
  const args=init?.textContent.match(/return c\}\)\((\{[\s\S]*\})\);?\s*$/);
  if(!args)return null;
  const r=JSON.parse("["+args[1]+"]")[1].result;
  const sys=r.global.systemParam;
  if(String(sys.draftId)!==draft_id||String(sys.catId)!==req.cat_id)return null;
  const get=k=>r.data[k]?.fields?.value;
  const missing=[],differences=[];
  const compare=(field,expected,actual,numeric=false)=>{
    if(actual==null||actual===""||expected==null)missing.push(field);
    else if(numeric?Number(expected)!==Number(actual):String(expected)!==String(actual))
      differences.push({field,expected,actual});
  };
  const image=(field,source,actual)=>{
    const wanted=pictures[source];
    if(!actual||!wanted)missing.push(field);
    else {
      // Main and colour images reopen as "img/ibank/..." while rich text keeps the full CDN URL.
      const path=new URL(wanted).pathname;
      if(wanted!==actual && !(path.startsWith("/img/ibank/") && (actual===path || actual===path.slice(1))))
        differences.push({field,expected:"已上传原图",actual:"图片不一致"});
    }
  };
  compare("cargo_number",req.cargo_number,get("catProp")?.["p-1398"]);
  compare("title",p.title,get("title"));
  compare("unit",p.unit,get("cbuUnit")?.unit);
  compare("min_order",p.min_order,get("beginAmount"),true);
  compare("quotationType",1,get("quotationType")?.value,true);
  compare("send_address",modules.address,get("cbuSendAddress")?.value);
  compare("freight_template",modules.freight_id,get("freight")?.freightId);
  compare("freight_type",modules.freight_type,get("freight")?.freightType);
  const groups=get("buyerProtection")?.selectedServices?.dsc?.filter(g=>String(g.logicGroupId)==="1");
  const steps=groups?.length===1&&groups[0].steps;
  if(steps?.length!==1 || +steps[0].from!==1 || steps[0].end)missing.push("dispatch");
  else compare("dispatch",p.sale_terms.dispatch[0].code,steps[0].value);
  for(const [name,v] of Object.entries(attributes)){
    const actual=[get("catProp")?.[name]].flat();
    const wanted=[v].flat();
    if(actual.length!==wanted.length||wanted.some(w=>!actual.some(a=>a?.text===w.text&&(w.value==null||String(a.value)===String(w.value)))))
      missing.push("attributes_json."+name);
  }
  const slots=get("primaryPicture")?.imageList||[];
  if(p.white_image_url){
    // Saved drafts compact empty positions. Verify the editor actually rendered this
    // original in its dedicated white-background slot, even with fewer than four mains.
    const selector=".picture-wbp-wrapper .picture-sort-item img";
    let shown;
    for(let i=0;i<25;i++){
      const visible=[...document.querySelectorAll(selector)].filter(el=>el.getClientRects().length && el.naturalWidth>0);
      if(visible.length===1){shown=visible[0].src;break;}
      if(visible.length>1)break;
      await new Promise(resolve=>setTimeout(resolve,160));
    }
    image("white_image_url",p.white_image_url,shown);
  }
  for(const a of r.data.catProp?.fields?.dataSource||[]){
    if(!a.required || !a.name?.startsWith("p-"))continue;
    const raw=get("catProp")?.[a.name];
    if(raw==null || raw==="" || (Array.isArray(raw) && !raw.length))missing.push("attributes_json."+a.name);
  }
  const main=slots.filter(e=>e.url);
  compare("gallery_count",p.gallery_image_urls.length,main.length);
  p.gallery_image_urls.forEach((src,i)=>image("gallery["+i+"]",src,main[i]?.url));
  const rows=(get("skuTable")||[]).filter(s=>Number(s.sku_status)===1);
  compare("sku_count",p.sku.length,rows.length);
  for(const [index,item] of p.sku.entries()){
    const prefix="sku["+index+"].";
    const matches=rows.filter(s=>s.sku_cargoNumber===item.sku_id);
    if(matches.length!==1){missing.push(prefix+"sku_id");continue;}
    const row=matches[0];
    compare(prefix+"sku_price",item.sku_price,row.sku_price,true);
    compare(prefix+"sku_stock",item.sku_stock,row.sku_amountOnSale,true);
    const specs=[item.SubSku1,item.SubSku2].filter(Boolean);
    compare(prefix+"spec_count",specs.length,row.sku_props?.length);
    for(const [j,spec] of specs.entries()){
      const prop=row.sku_props?.[j];
      compare(prefix+"spec"+j,spec,prop&&prop.label+":"+prop.text);
      if(j===0&&item.sku_image_url){
        const option=get("saleProp")?.[prop?.name]?.find(c=>c.text===prop.text);
        image(prefix+"image",item.sku_image_url,option?.imgUrl||prop?.pictureUrl);
      }
    }
    const shipping=get("officialLogistics")?.skuInfo||[];
    const ship=shipping.length===1&&rows.length===1?shipping[0]:shipping.find(s=>s.sku_props?.length===specs.length&&
      s.sku_props.every((v,j)=>v.text===row.sku_props[j]?.text));
    for(const key of ["weight","width","height","length"])if(item["sku_"+key])
      compare(prefix+key,item["sku_"+key],ship?.[key],true);
    if(+item.sku_length && +item.sku_width && +item.sku_height){
      const volume=Number((item.sku_length*item.sku_width*item.sku_height).toPrecision(15));
      compare(prefix+"volume",volume,ship?.volume,true);
    }
  }
  const detail=get("description")?.detailList?.[0];
  let html=detail?.content;
  if(!html&&/^https:\/\/itemcdn\.tmall\.com\/1688offer\/[A-Za-z0-9_.-]+$/.test(detail?.contentUrl)){
    const res=await fetch(detail.contentUrl,{credentials:"omit",redirect:"error",signal:AbortSignal.timeout(12000)});
    if(res.ok){
      const source=(await res.text()).trim().replace(/^var\s+offer_details\s*=\s*/,"").replace(/;\s*$/,"");
      html=JSON.parse(source).content;
    }
  }
  const doc=new DOMParser().parseFromString(html||"","text/html");
  const details=[...doc.images].map(i=>i.getAttribute("src"));
  compare("details_count",p.detail_image_urls.length,details.length);
  p.detail_image_urls.forEach((src,i)=>image("details["+i+"]",src,details[i]));
  const listing=p.listing_json;
  for(const text of [...(listing?.bullet_points||[]),...(listing?.highlights||[]),listing?.description,listing?.keywords])
    if(text&&!doc.body.textContent.includes(String(text)))missing.push("description");
  const result={draft_id,reopened:true,missing,differences,originals:[]};
  // Only validated business fields leave the tab. Never return global or session data.
  if(req.mode==="live" && req.confirm===true && !missing.length && !differences.length){
    const keys=["catNamer","supplyType","operateChannel","title","catProp","saleProp","onlineTrade",
      "cbuUnit","quotationType","beginAmount","skuTable","invReduce","upshelfTime","buyerProtection",
      "cbuSendAddress","freight","officialLogistics","productQualifications","description","primaryPicture"];
    result.saved=Object.fromEntries(keys.map(k=>[k,get(k)]));
  }
  return result;
}
module.exports={expectedPictures,readSaved};
