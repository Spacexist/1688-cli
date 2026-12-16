"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),vm=require("node:vm");
const {publish}=require("../src/services/ali1688-native-offer");
const {formFields}=require("../src/services/ali1688-popular-draft");
const {cacheFile}=require("../src/services/ali1688-private-images");
const {inspectImage}=require("../src/services/image-content");
const {createCanvas}=require("@napi-rs/canvas");

function fixture(t){
  const prior=process.env.STORAGE_ROOT;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"approved-offer-"));
  process.env.STORAGE_ROOT=dir;
  t.after(()=>{
    if(prior===undefined)delete process.env.STORAGE_ROOT;else process.env.STORAGE_ROOT=prior;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const assets=new Map(),images={};
  function image(n){
    const canvas=createCanvas(800+n,800+n);
    const buffer=canvas.toBuffer("image/png"),{sha256}=inspectImage(buffer);
    assets.set(sha256,{buffer});
    const file=cacheFile("binding","album",sha256);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const url="https://cbu01.alicdn.com/img/ibank/sample"+n+".png";
    fs.writeFileSync(file,url);
    const key="/api/v1/cache/image/1/ephemeral/input-"+sha256;
    images[key]={url};
    return key;
  }
  const main=image(1),white=image(2);
  const sku=Array.from({length:6},(_,i)=>({sku_id:"TEST-"+i,sku_price:String(4+i),sku_stock:i+1,
    SubSku1:"颜色:款"+i,sku_image_url:main,sku_weight:6+i,sku_length:8,sku_height:2,sku_width:6}));
  const modules={address:"55",freight_type:"T",freight_id:"22",weight:true};
  const product={sku,title:"模拟耳钉",min_order:2,unit:"只",gallery_image_urls:[main,white],
    detail_image_urls:[main],white_image_url:white,listing_json:{description:"图文详情"},
    sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},
    shop_binding:"binding",shop_config:{album_name:"album"},listing_modules:modules,category_values:{}};
  const shop={id:1,tenant_id:1,login_username:"fixture"};
  const input={mode:"live",confirm:true,expected_username:"fixture",shop_id:1,task_id:"task",
    cat_id:"1037271",draft_id:"345",cargo_number:"TEST",product};
  const saved=formFields({mode:"draft",cargo_number:"TEST",product},modules,{},images);
  const html=saved.content;
  saved.description={detailList:[{content:html}]};
  saved.upshelfTime={value:1};
  saved.primaryPicture.imageList=[main,white].map(key=>({url:new URL(images[key].url).pathname.slice(1)}));
  saved.skuTable.forEach((row,i)=>{
    row.sku_skuId=700+i;row.sku_specId="spec-"+i;
    delete row.key;delete row.values;
  });
  saved.skuTable.reverse();
  const sys={draftId:"345",sameProductOfferId:"345",catId:1037271,contextPath:"/popular",edit:false,memberTag:"test",icmpPageName:"test"};
  const global={systemParam:sys,renderData:{operator:"draft2offer"}};
  const state={input,saved,sys,assets,posts:[],stages:[],onVerify:()=>{},mutate:()=>{}};
  const page={href:"https://offer-new.1688.com/popular/publish.htm?draftId=345&operator=draft2offer",
    loaderId:"document",frameId:"top",navigate:async()=>{},check:async()=>({url:new URL(page.href)}),
    send:async()=>({body:JSON.stringify({code:0,message:"SUCCESS",data:{offerId:state.otherId||567}})}),
    async run(fn,...args){
      const result={global,data:Object.fromEntries(Object.entries(saved).map(([k,value])=>[k,{fields:{value}}]))};
      const document={scripts:[{textContent:"window.context = (function(){return c})({},"+JSON.stringify({result})+");"},
        {textContent:'window.csrfToken = {tokenValue:"mock-token"}'}],
        querySelectorAll:()=>[{src:images[white].url,getClientRects:()=>[1],naturalWidth:802}]};
      const ctx={args,document,URL,location:new URL(page.href),URLSearchParams,AbortSignal,
        DOMParser:class{parseFromString(){return {images:[{getAttribute:()=>images[main].url}],body:{textContent:"图文详情"}};}},
        fetch:async (target,options)=>{
          const url=new URL(target,page.href);
          state.posts.push({url,options});
          const payload=JSON.parse(options.body);
          state.mutate(payload);
          const req={url:url.href,method:"POST",postData:JSON.stringify(payload)};
          const event={requestId:"r",frameId:"top",loaderId:"document"};
          page.onNetwork("Network.requestWillBeSent",{...event,request:req});
          if(state.disconnect)throw Error("interrupted");
          page.onNetwork("Network.responseReceived",{...event,response:{status:200,url:url.href}});
          page.onNetwork("Network.loadingFinished",{...event,encodedDataLength:100});
          return {status:200,json:async()=>({code:0,message:"SUCCESS",data:{offerId:567}})};
        }};
      return JSON.parse(JSON.stringify(await vm.runInNewContext("("+fn+")(...args)",ctx)));
    }};
  state.page=page;
  state.run=()=>publish(page,shop,input,assets,async()=>state.onVerify(),s=>state.stages.push(s));
  return state;
}

test("approved modern draft submits saved identifiers, approved stock and one dispatch exactly once",async t=>{
  const x=fixture(t);
  assert.deepEqual(await x.run(),{shop_id:1,task_id:"task",offer_id:"567",uploaded_images:0});
  assert.equal(x.posts.length,1);
  const [{url,options}]=x.posts;
  assert.equal(url.pathname,"/popular/submit.htm");
  assert.equal(url.searchParams.get("draftId"),"345");
  assert.equal(url.searchParams.get("catId"),"1037271");
  assert.equal(url.searchParams.has("_csrf"),false);
  assert.equal(options.headers["X-XSRF-TOKEN"],"mock-token");
  assert.equal(options.redirect,"error");
  const {formValues:f}=JSON.parse(options.body);
  assert.deepEqual(f.skuTable.map(r=>r.sku_amountOnSale),[6,5,4,3,2,1]);
  assert.deepEqual(f.officialLogistics.skuInfo.map(r=>r.weight),[11,10,9,8,7,6]);
  assert.equal(f.skuTable[0].sku_skuId,705);
  assert.equal(f.skuTable[0].sku_specId,"spec-5");
  assert.equal(f.skuTable[0].key,f.officialLogistics.skuInfo[0].key);
  assert.equal(f.officialLogistics.skuInfo[0].volume,96);
  assert.equal(f.primaryPicture.imageList[4].imageWidth,802);
  assert.deepEqual(f.primaryPicture.imageList[3],{});
  assert.equal(f.description.detailList[0].contentUrl,null);
  assert.match(f.description.detailList[0].content,/sample1.png/);
  assert.equal(f.buyerProtection.selectedServices.dsc[0].steps.length,1);
  assert.equal(f.freight.freightId,22);
  assert.equal(f.priceRange,undefined);
  assert.equal(x.page.onNetwork,null);
});

test("unapproved, zero stock, changed draft or changed document never send a publish request",async t=>{
  const x=fixture(t);
  x.input.confirm=false;
  await assert.rejects(x.run(),{code:"PUBLISH_FORM_INVALID"});
  x.input.confirm=true;
  const stocks=x.input.product.sku.map(s=>s.sku_stock);
  x.input.product.sku.forEach(s=>s.sku_stock=0);
  await assert.rejects(x.run(),{code:"PUBLISH_FORM_INVALID"});
  x.input.product.sku.forEach((s,i)=>s.sku_stock=stocks[i]);
  x.saved.skuTable[0].sku_amountOnSale++;
  await assert.rejects(x.run(),{code:"PUBLISH_FORM_INVALID"});
  x.saved.skuTable[0].sku_amountOnSale--;
  x.onVerify=()=>{x.sys.draftId="999";};
  await assert.rejects(x.run(),{code:"PUBLISH_FORM_INVALID"});
  x.sys.draftId="345";
  x.onVerify=()=>{x.page.loaderId="new";};
  await assert.rejects(x.run(),{code:"PUBLISH_FORM_INVALID"});
  assert.equal(x.posts.length,0);
});

for(const [name,change] of [
  ["interrupted submit",x=>x.disconnect=true],
  ["conflicting receipt",x=>x.otherId=999],
  ["different stock on wire",x=>x.mutate=v=>v.formValues.skuTable[0].sku_amountOnSale++],
  ["different draft on wire",x=>x.mutate=v=>v.global.systemParam.draftId="999"]
])test(name+" remains uncertain and never falls back to another click",async t=>{
  const x=fixture(t);change(x);
  await assert.rejects(x.run(),{uncertain:true});
  assert.equal(x.posts.length,1);
  assert.equal(x.page.onNetwork,null);
});
