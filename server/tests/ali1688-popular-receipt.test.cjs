"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {newDraftPage, receiptId, watchReceipt} = require("../src/services/ali1688-popular-receipt");

const root = "https://offer-new.1688.com/popular/";
const base = root + "publish.htm?catId=123";
const req = {mode:"draft",cat_id:"123",product:{title:"耳钉",unit:"对",min_order:2,sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},
  sku:[{sku_id:"G",sku_price:"9.99"},{sku_id:"S",sku_price:"6.50"}]},cargo_number:"A01"};
const body = {global:{systemParam:{catId:123,contextPath:"/popular",edit:false,isItemEdit:false},
  renderData:{operator:"new"}},formValues:{title:"耳钉",catProp:{"p-1398":"A01"},cbuUnit:{unit:"对"},
  beginAmount:2,quotationType:{value:1},skuTable:[{sku_cargoNumber:"S",sku_price:6.5},{sku_cargoNumber:"G",sku_price:9.99}],
  buyerProtection:{selectedServices:{dsc:[{logicGroupId:"1",offerMode:"step",steps:[{from:1,value:"ssbxsfh"}]}]}}}};
const draft = {success:true,data:{draftId:"345"}};
const live = {code:0,message:"SUCCESS",data:{offerId:567}};

test("ordinary new draft allows operator=new only once and rejects Excel, edits and ambiguous categories",()=>{
  for (const suffix of ["","&operator=new&channelType=pcDefault&saleChannel=default","&categoryId=123"])
    assert.equal(newDraftPage(new URL(base+suffix),"123"),true);
  for (const suffix of ["&operator=edit","&operator=new&operator=new","&operator=draft2offer","&operator=",
    "&catId=123","&categoryId=456","&edit=true","&isItemEdit=true","&offerId=1","&draftId=",
    "&offerDraftId=1","&channelType=pcExcel"])
    assert.equal(newDraftPage(new URL(base+suffix),"123"),false,suffix);
  assert.equal(newDraftPage(new URL(base.replace("/popular/","/aigc/")),"123"),false);
  assert.equal(newDraftPage(new URL(base),"234"),false);
});

test("network IDs require the matching success envelope and exact integer precision",()=>{
  assert.equal(receiptId(JSON.stringify(draft),"draft"),"345");
  assert.equal(receiptId(JSON.stringify(live),"live"),"567");
  for (const x of [draft,live]) {
    const mode = x===draft ? "draft" : "live";
    assert.equal(receiptId(JSON.stringify(x),mode==="live"?"draft":"live"),"");
    for (const patch of [{success:false},{code:500},{data:{draftId:"1",offerId:"2"}},{data:{}},
      {data:{[x===draft?"draftId":"offerId"]:Number.MAX_SAFE_INTEGER+1}}])
      assert.equal(receiptId(JSON.stringify({...x,...patch}),mode),"");
  }
  assert.equal(receiptId("<html>","live"),"");
  assert.equal(receiptId(JSON.stringify({...live,message:"FAILED"}),"live"),"");
});

function observe(expected=req) {
  const calls=[];
  const page = {href:base,frameId:"top",loaderId:"new",send:async(method,params)=>{
    calls.push([method,params.requestId]);
    return {base64Encoded:true,body:Buffer.from(JSON.stringify(draft)).toString("base64")};
  }};
  const state=watchReceipt(page,expected);
  const url=root+"draftSubmit.htm?catId=123";
  function start(request={},overrides={}) {
    page.onNetwork("Network.requestWillBeSent",{frameId:"top",loaderId:"new",requestId:"1",
      request:{url,method:"POST",postData:JSON.stringify(body),...request},...overrides});
  }
  function finish(requestId="1",status=200) {
    page.onNetwork("Network.responseReceived",{requestId,response:{status,url}});
    page.onNetwork("Network.loadingFinished",{requestId,encodedDataLength:123});
  }
  return {state,start,finish,calls};
}

test("receipt checks SKU prices by merchant code and a single dispatch promise",()=>{
  const expected={...req,modules:{freight_type:"F",address:"1"}};
  const check=mutate=>{
    const data=structuredClone(body);
    const f=data.formValues;
    f.freight={freightType:"F"};
    f.cbuSendAddress={value:1};
    mutate(f);
    const {state,start}=observe(expected);
    start({postData:JSON.stringify(data)});
    return state.conflict;
  };
  assert.equal(check(()=>{}),false);
  for (const change of [
    f=>f.skuTable[1].sku_price=6.50, f=>f.skuTable.reverse().pop(), f=>f.skuTable[0].sku_cargoNumber="G",
    f=>f.quotationType.value=2,f=>f.priceRange=[{beginAmount:1,price:5}],f=>f.freight.freightType="T",
    f=>f.buyerProtection.selectedServices.dsc[0].steps.push({from:2,value:"wtfh"}),
    f=>f.buyerProtection.selectedServices.dsc[0].steps[0].value="essxsfh"
  ]) assert.equal(check(change),true);
});

test("only the current frame, loader and request may supply a receipt",async()=>{
  const {state,start,finish,calls}=observe();
  start({},{frameId:"other"});
  start({},{loaderId:"old"});
  start({url:root+"qualityCal.htm?catId=123"});
  start({url:root.replace("offer-new","other")+"draftSubmit.htm?catId=123"});
  finish();
  assert.deepEqual(calls,[]);
  start();
  finish("other");
  assert.equal(state.pending,true);
  finish();
  await Promise.resolve();
  assert.deepEqual(calls,[["Network.getResponseBody","1"]]);
  assert.deepEqual(state,{pending:false,conflict:false,id:"345"});
});

test("operator=new persists on a saved draft, and a score or update cannot prove creation",async()=>{
  const existing=structuredClone(body);
  existing.global.systemParam.draftId="345";
  const postData=JSON.stringify(existing);
  const savedUrl=base+"&channelType=pcDefault&operator=new&draftId=345";
  assert.equal(newDraftPage(new URL(savedUrl),"123"),false);
  assert.equal(watchReceipt({href:savedUrl},req),null);
  const score={url:root+"qualityCal.htm?catId=123&draftId=345",postData};
  const update={url:root+"draftSubmit.htm?catId=123&draftId=345",postData};
  const ctx=observe();
  ctx.start(score,{requestId:"score"});
  assert.deepEqual(ctx.state,{pending:false,conflict:false,id:""});
  ctx.start();
  ctx.finish();
  await Promise.resolve();
  ctx.start(score,{requestId:"next-score"});
  assert.equal(ctx.state.id,"345");
  ctx.start(update,{requestId:"update"});
  assert.deepEqual(ctx.state,{pending:false,conflict:true,id:""});
  for (const request of [update,{postData},{url:update.url}]) {
    const fresh=observe();
    fresh.start(request);
    assert.equal(fresh.state.conflict,true);
    assert.deepEqual(fresh.calls,[]);
  }
  const pending=observe();
  pending.start();
  pending.finish();
  pending.start(update,{requestId:"update"});
  await Promise.resolve();
  assert.deepEqual(pending.state,{pending:false,conflict:true,id:""});
});

test("mismatched payloads, wrong mode, repeated writes and HTTP errors cannot yield a receipt",()=>{
  for (const change of [
    x=>x.start({url:root+"draftSubmit.htm?catId=456"}),
    x=>x.start({url:root+"submit.htm?catId=123"}),
    x=>x.start({postData:"{}"}),
    x=>x.start({postData:JSON.stringify(body).replace("耳钉","项链")}),
    x=>x.start({postData:JSON.stringify(body).replace("A01","A02")}),
    x=>{x.start();x.start({},{requestId:"2"});},
    x=>{x.start();x.finish("1",403);}
  ]) {
    const ctx=observe();
    change(ctx);
    assert.equal(ctx.state.conflict,true);
    assert.equal(ctx.state.id,"");
    assert.deepEqual(ctx.calls,[]);
  }
});
