"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { collectCompany } = require("../src/services/ali1688-native-company");
const { jsonList, parseList, parseSku, requestFor } = require("../src/services/ali1688-company-data");
const { SellerSnapshot } = require("../src/services/ali1688-seller-data");
const { readDimensions } = require("../src/services/ali1688-seller.fetcher");
const { parseRankings } = require("../src/services/ali1688-traffic.fetcher");
const { offersFor } = require("../src/services/shop-tasks");

const ok = data => ({ret:["SUCCESS::ok"],data});
const incomplete = {code:"COLLECTION_INCOMPLETE"};
const memberId = "sample";
const listApi = "mtop.alibaba.alisite.cbu.server.moduleasyncservice";
const skuApi = "mtop.1688.wosc.queryofferskuselectormodel";
const listRequest = {componentKey:"wp_pc_new_product_list",params:JSON.stringify({
  memberId,appdata:{pageIndex:1,sortType:"gmt_create"}
})};
function request(api,data) {
  const params = new URLSearchParams({data:JSON.stringify(data)});
  return {url:"https://h5api.m.1688.com/h5/"+api+"/1.0/?"+params,method:"GET"};
}
function list(ids,index=1,hasMore=false) {
  return ok({success:true,data:{appdata:{pageIndex:index,hasMore},offerModuleList:ids.map(id=>({
    id,subject:"Offer "+id,offerPrice:"9.50",quantityBegin:2,saleQuantity:0,
    offerImages:[{imageURI:"img/ibank/a.jpg"},{imageURI:"https://example.org/no.jpg"}]
  }))}});
}
function model(offerId) {
  return ok({skuSelectorBizModel:{
    skuSelectorModel:{offerId,mainImageList:[{imageURI:"img/ibank/b.jpg"}]},
    skuProps:[{prop:"Color",value:[{name:"Red",imageUrl:"//cbu01.alicdn.com/red.jpg"}]},{prop:"Size"}],
    skuInfoMap:{"Red&gt;S":{skuId:77,price:12,canBookCount:0},"Red&gt;L":{skuId:78,discountPrice:9}},
    originalSkuInfoMap:{old:{skuId:77,canBookCount:999}}
  }});
}

test("only current 1688 list and SKU requests are selected",()=>{
  const r=request(listApi,listRequest);
  assert.deepEqual(requestFor(r),{memberId});
  assert.equal(requestFor({...r,url:r.url.replace(".com/",".com.invalid/")}),undefined);
  assert.equal(requestFor(request(listApi,{...listRequest,componentKey:"ads"})),undefined);
  assert.equal(requestFor(request(skuApi,{offerId:123}),"456"),undefined);
  assert.deepEqual(requestFor({url:request(skuApi,{}).url,method:"POST",
    postData:new URLSearchParams({data:'{"offerId":123}'}).toString()},"123"),{offerId:"123"});
});

test("JSON and JSONP capture uses current frames, paginates, deduplicates and skips the DOM",async()=>{
  const bodies=new Map();
  const prior=()=>{};
  const page={
    onNetwork:prior,frameId:"main",loaderId:"new",check:async()=>{},
    run(){assert.fail("unexpected DOM read")},
    async navigate(href) {
      this.href=href;
      const emit=(id,req,body,frameId="main",loaderId="new")=>{
        bodies.set(id,body);
        this.onNetwork("Network.requestWillBeSent",{requestId:id,request:req,frameId,loaderId});
        this.onNetwork("Network.responseReceived",{requestId:id,response:{status:200}});
        this.onNetwork("Network.loadingFinished",{requestId:id,encodedDataLength:300});
      };
      if (href.includes("detail.1688.com")) {
        emit("panel",request(skuApi,{offerId:123}),model(123),"panel","active");
        emit("stale",request(skuApi,{offerId:123}),model(888),"panel","old");
        emit("ad",request(skuApi,{offerId:123}),model(888),"other","active");
      } else {
        assert.equal(new URL(href).pathname,"/page/newofferlist.htm");
        for (const id of ["first","second"]) emit(id,request(listApi,listRequest),list([123,124],1,"true"));
      }
      return {url:new URL(href)};
    },
    async send(method,p) {
      if(method==="Page.getFrameTree") return {frameTree:{
        frame:{id:"main",loaderId:"new",url:this.href},childFrames:[
          {frame:{id:"panel",loaderId:"active",url:"https://air.1688.com/app/upkg-solution/od-panel/sku-panel.html?x=1"}},
          {frame:{id:"other",loaderId:"active",url:"https://air.1688.com/other"}}
        ]}};
      if(method==="Network.getResponseBody") {
        const json=JSON.stringify(bodies.get(p.requestId));
        return p.requestId==="panel" ? {body:Buffer.from(json).toString("base64"),base64Encoded:true} :
          {body:"mtopjsonp1("+json+");"};
      }
      if(method==="Runtime.evaluate") return {result:{objectId:"win"}};
      if(method==="Runtime.callFunctionOn") {
        assert.deepEqual(p.arguments.map(a=>a.value),[this.href,listApi,listRequest.componentKey,memberId,2]);
        return {result:{value:list([124,125],2)}};
      }
      assert.equal(method,"Runtime.releaseObject");
    }
  };
  const r=await collectCompany(page,{company_url:"https://sample.1688.com/",max_pages:2,include_details:true,detail_limit:1});
  assert.equal(page.onNetwork,prior);
  assert.deepEqual(r.stats,{pages_visited:2,source:"shop_json"});
  assert.deepEqual(r.products.map(p=>p.offer_id),["123","124","125"]);
  const first=r.products[0];
  assert.equal(first.sales_count,"0");
  assert.equal(first.price,"9.50");
  assert.equal(first.image_url,"https://cbu01.alicdn.com/img/ibank/a.jpg");
  assert.equal(first.sku_source,"shop_json");
  assert.equal(first.sku_rows[0].stock,"0");
  assert.equal(first.sku_rows[0].subSku2,"Size:S");
  assert.equal(first.sku_rows[0].imageUrl,"https://cbu01.alicdn.com/red.jpg");
  assert.equal(first.sku_rows[1].stock,"");
  assert.equal(first.sku_rows[1].discountPrice,"9");
});

test("wrong shop, unsafe IDs, wrong page or SKU and business failures never become valid products",async()=>{
  await assert.rejects(jsonList({},[{match:{memberId},body:list([123])}],"other",1,5),incomplete);
  assert.throws(()=>parseList(list([Number.MAX_SAFE_INTEGER+1])),incomplete);
  assert.throws(()=>parseList(list([123],2)),incomplete);
  assert.throws(()=>parseSku(model(321),"123"),incomplete);
  assert.throws(()=>parseList(ok({...list([123]).data,success:false})),incomplete);
  for(const [ret,code] of [["FAIL_SYS_SESSION_EXPIRED","LOGIN_REQUIRED"],["FAIL_SYS_USER_VALIDATE","VERIFICATION_REQUIRED"],
    ["FAIL_SYS_TRAFFIC_LIMIT","RATE_LIMIT"]]) assert.throws(()=>parseList({ret:[ret]}),{code});
});

test("seller itemNumber is available in operations but stays separate from verified cargoNumber",()=>{
  const s=new SellerSnapshot();
  s.accept({kind:"offers",filter:"valid"},ok({items:[
    {offerId:123,subject:"A",itemNumber:"A12",availableStock:0},
    {offerId:124,subject:"B",itemNumber:"B12",cargoNumber:"real"}
  ]}));
  const {items}=s.finish();
  assert.equal(items[0].product.cargo_number,undefined);
  const seller=()=>items.map(i=>({offer_id:i.offer_id,...i.product,source:"live"}));
  const rows=offersFor({list:()=>[],seller},[]);
  assert.equal(rows[0].cargo,"A12");
  assert.equal(rows[0].stock,0);
  assert.equal(rows[1].cargo,"real");
  assert.equal(offersFor({list:()=>[{offer_id:"123",cargo:"manual"}],seller},[])[0].cargo,"manual");
});

test("seller requests only missing metrics and stops on login errors",async()=>{
  const s=new SellerSnapshot();
  s.groups.day={gmv:{current:0}};
  const keys=[];
  let releases=0;
  const send=async(method,p)=>{
    if(method==="Runtime.evaluate")return {result:{objectId:"win"}};
    if(method==="Runtime.releaseObject"){ releases++;return; }
    const key=p.arguments[1].value;
    keys.push(key);
    const data={visitor:{current:[0,3]}};
    const value=ok({CDT_3cjGp3:{values:{[key]:{value:{data}}}}});
    return {result:{value:keys.length===1?value:{ret:["FAIL_SYS_SESSION_EXPIRED"]}}};
  };
  await readDimensions(send,"test",s,()=>{});
  await readDimensions(send,"test",s,()=>{});
  assert.deepEqual(keys,["queryHourDimension"]);
  assert.deepEqual(s.groups.hour.uv.current,[0,3]);
  assert.equal(s.groups.day.gmv.current,0);
  await assert.rejects(readDimensions(send,"test",new SellerSnapshot(),()=>{}),{code:"LOGIN_REQUIRED"});
  assert.equal(keys.length,2);
  assert.equal(releases,2);
});

test("SYCM business errors are distinct from empty rankings and preserve successful lists",()=>{
  const {items,rankingErrors}=parseRankings([
    {code:0,rows:[{item:{offerId:"123"},uv:{value:7}}]},
    {code:"1002",rows:[{item:{offerId:"456"}}]},
    {code:"0",rows:[]}
  ]);
  assert.deepEqual(rankingErrors,{revealCnt:"1002"});
  assert.deepEqual(items.map(i=>[i.offer_id,i.uv]),[["123",7]]);
});

test("collectCompany defaults to max_pages=1 and resolves detail.1688.com/offer URLs to shop newofferlist",async()=>{
  const bodies=new Map();
  const visited=[];
  let paginated=false;
  const page={
    onNetwork:null,frameId:"main",loaderId:"l1",check:async()=>{},
    async run() {
      return {
        href:"https://shop39m4498202091.1688.com/page/newofferlist.htm",
        source:"script_url",
        company_name:"义乌市祥源饰品有限公司",
        top:[{raw:"https://shop39m4498202091.1688.com/",score:175,source:"script_url"}]
      };
    },
    async navigate(href) {
      visited.push(href);
      this.href=href;
      if (href.startsWith("https://shop39m4498202091.1688.com/page/newofferlist.htm")) {
        bodies.set("p1",list([201,202],1,"true"));
        this.onNetwork?.("Network.requestWillBeSent",{requestId:"p1",request:request(listApi,listRequest),frameId:"main",loaderId:"l1"});
        this.onNetwork?.("Network.responseReceived",{requestId:"p1",response:{status:200}});
        this.onNetwork?.("Network.loadingFinished",{requestId:"p1",encodedDataLength:200});
      }
      return {url:new URL(href)};
    },
    async send(method,p) {
      if(method==="Page.getFrameTree") return {frameTree:{frame:{id:"main",loaderId:"l1",url:this.href},childFrames:[]}};
      if(method==="Network.getResponseBody") return {body:JSON.stringify(bodies.get(p.requestId))};
      if(method==="Runtime.callFunctionOn") paginated=true;
      return {result:{}};
    }
  };
  const r=await collectCompany(page,{company_url:"https://detail.1688.com/offer/1052316181279.html?spm=test"});
  assert.deepEqual(visited,[
    "https://detail.1688.com/offer/1052316181279.html",
    "https://shop39m4498202091.1688.com/page/newofferlist.htm"
  ]);
  assert.equal(paginated,false,"default max_pages=1 should stop after page 1 even when hasMore=true");
  assert.deepEqual(r.stats,{pages_visited:1,source:"shop_json"});
  assert.equal(r.company.company_name,"义乌市祥源饰品有限公司");
  assert.equal(r.company.shop_url,"https://shop39m4498202091.1688.com/page/newofferlist.htm");
  assert.deepEqual(r.products.map(p=>p.offer_id),["201","202"]);
});

test("collectCompany throws SHOP_URL_NOT_FOUND with Agent remediation when detail page exposes no shop URL",async()=>{
  const page={
    onNetwork:null,frameId:"main",loaderId:"l1",check:async()=>{},
    async navigate(href){ this.href=href; return {url:new URL(href)}; },
    async run(){ return {href:"",source:"",company_name:"",top:[]}; }
  };
  // Use a short fake timer or stub settled? wait: settled waits up to 5s when ready(s) is false; let's verify!
  // Instead, return a non-empty detail.1688.com href to hit the immediate non-shop guard without waiting 5s!
  page.run = async () => ({href:"https://detail.1688.com/offer/999.html",source:"dom_link",company_name:"",top:[]});
  await assert.rejects(
    collectCompany(page,{company_url:"https://detail.1688.com/offer/1052316181279.html"}),
    err => err.code === "SHOP_URL_NOT_FOUND" && /Agent 修正方式/.test(err.message)
  );
});
