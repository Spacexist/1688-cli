const test = require("node:test");
const assert = require("node:assert/strict");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { Ali1688Repository } = require("../src/repositories/ali1688.repository");
const { Ali1688Service } = require("../src/services/ali1688.service");
const { sellerRequest, parseSellerBody, SellerSnapshot } = require("../src/services/ali1688-seller-data");
const { readSellerPage } = require("../src/services/ali1688-seller.fetcher");

const ok = data => ({ ret: ["SUCCESS::调用成功"], data });
const offer = "https://h5api.m.1688.com/h5/mtop.1688.offermanage.offerlistquery/1.0/";
const post = data => new URLSearchParams({ data: JSON.stringify(data) }).toString();
const query = post({ lifePeriod: "all", showType: "valid", isFromSearch: false, isSellOut: false });
const first = { at: "2026-12-15T01:00:00.000Z", source: "live" };

function database(t) {
  const tmp = require("node:fs").mkdtempDisposableSync(require("node:path").join(require("node:os").tmpdir(), "seller-"));
  const db = openSqliteDatabase(require("node:path").join(tmp.path, "seller.db"));
  t.after(() => { db.close(); tmp.remove(); });
  for (const id of [1,2]) db.prepare("INSERT INTO tenants (id,name,status,created_at,updated_at) VALUES (?,?,'active',?,?)")
    .run(id, "tenant " + id, first.at, first.at);
  const repo = new Ali1688Repository({ db });
  for (const id of [1,2]) repo.upsertShop({ shop_key: "store", name: "store", port: 18100 + id }, id);
  return repo;
}

test("seller allowlist accepts only aggregate orders and unfiltered offer requests", () => {
  assert.equal(sellerRequest(offer.replace("1688.com","1688.com.invalid"), query), null);
  assert.equal(sellerRequest(offer, post({ showType:"valid", isFromSearch:true })), null);
  const order = offer.replace("offermanage.offerlistquery","trading.dataline.service");
  assert.equal(sellerRequest(order, post({ serviceId: "OrderListDataLineService.sellerOrderList" })), null);
  assert.deepEqual(sellerRequest(order, post({ serviceId: "OrderListDataLineService.sellerOrderStat" })), { kind: "orders" });
  assert.deepEqual(parseSellerBody('mtopjsonp22({"x":1});'), { x: 1 });
  assert.equal(parseSellerBody('cb({"x":1});alert(1)'), null);
});

test("partial WorkDior failures, deduplicated tasks, unknown sales, and zero GMV remain distinct", () => {
  const s = new SellerSnapshot();
  s.accept({kind:"orders"}, ok({data:{ waitSellerSendGoodsCount:"2",waitBuyerPayCount:"",waitSellerRatedCount:"0" }}));
  s.accept({kind:"orders"}, ok({data:{ waitSellerSendGoodsCount:"2" }}));
  s.accept({kind:"work"},ok({
    CDT_3cjGp3:{ values:{ queryDayDimension:{success:true,value:{localizedMessage:"ResourceExhausted",data:{visitor:{current:33}}}} }},
    CDT_7vffcX:{ values:{ GetWorkOrderData:{success:true,value:{tradeCnt:{refundingCount:1, waitSellerSendGoodsCount:9}}} }}
  }));
  s.accept({kind:"flow"},ok({susccess:true,data:{"123":[{fieldName:"7天搜索曝光",value:6},{fieldName:"30天GMV",value:0},{fieldName:"销量"}]}}));
  s.accept({kind:"tasks"},ok({data:{degraded:false,itemTaskMap:{"123":{taskList:[{taskName:"建议"},{taskName:"建议"}]}}}}));
  const req = sellerRequest(offer,query);
  s.accept(req,ok({totalCount:12,items:[{offerId:123,subject:"耳饰",secret:"private",availableStock:0}]}));
  s.accept(req,ok({success:false,totalCount:0,items:[]}));
  s.accept(req,{ret:["FAIL::错误"],data:{totalCount:0,items:[]}});
  const result = s.finish();
  assert.deepEqual(result.groups, { shipping:2, rating:0, refunds:1, valid:12 });
  assert.equal(result.items.length,1);
  assert.deepEqual(result.items[0].metrics,{exposure:6,gmv:0,sales:null});
  assert.deepEqual(result.items[0].tasks,["建议"]);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("store snapshots isolate tenants, retain missing pages and prevent archive/live mixing", t => {
  const r = database(t);
  const items = Array.from({length:23}, (_, i) => ({
    offer_id:String(i+10), product:{title:"耳饰"+i,stock:i}, metrics:{exposure:i,gmv:0}, tasks:["完善标题"]
  }));
  r.saveSellerSnapshot(1,{groups:{shipping:2},items},first,1);
  assert.throws(()=>r.saveSellerSnapshot(1,{groups:{},items},first,2),{statusCode:404});
  assert.deepEqual(r.sellerSummaries(2),[]);
  assert.throws(()=>r.saveSellerSnapshot(1,{groups:{},items}, {...first,source:"archive"},1),{statusCode:409});
  const later = { ...first,at:"2026-12-15T02:00:00.000Z" };
  r.saveSellerSnapshot(1,{groups:{refunds:1},items:[{offer_id:"10",product:{title:"新标题",stock:0}}]},later,1);
  assert.equal(r.sellerSummaries(1)[0].groups.shipping.at,first.at);
  assert.equal(r.sellerSummaries(1)[0].groups.refunds.at,later.at);
  const list = (filter, page=1, query="")=>r.sellerOffers(1,{filter,page,query},1);
  assert.equal(list("all",2).items.length,3);
  assert.equal(list("unseen").items[0].metrics.at,first.at);
  assert.equal(list("stock").total,1);
  assert.equal(list("suggestions").total,23);
  assert.equal(list("unconverted").total,22);
  assert.equal(list("all",1,"新标题").items[0].offer_id,"10");
  assert.equal(list("all",1,"%' OR 1=1").total,0);
  assert.throws(()=>r.saveSellerSnapshot(1,{groups:{},items},first,1),{statusCode:409});
  r.deleteShop(1,1);
  assert.equal(r.sellerSummaries(1).length,0);
  assert.equal(list("all").total,0);
});

test("same-store sync coalesces and leaves data intact after upstream error", async t => {
  const repository = database(t);
  let calls=0;
  const service = new Ali1688Service({repository,sellerFetcher:async()=>{
    calls++;
    if(calls>1) throw Error("offline");
    return {groups:{urgent:0},items:[]};
  }});
  await Promise.all([service.syncSeller(1,1),service.syncSeller(1,1)]);
  assert.equal(calls,1);
  await assert.rejects(service.syncSeller(1,2),{statusCode:404});
  await assert.rejects(service.syncSeller(1,1),/offline/);
  assert.equal(service.hasActiveWork(),false);
  assert.equal(service.sellerOverview(1).shops[0].groups.urgent.value,0);
});

test("page reader ignores other sessions and cleans up the temporary tab", async () => {
  const ss = new SellerSnapshot();
  const calls=[];
  const client = { async send(method,params) {
    calls.push(method);
    if (method==="Target.createTarget") return {targetId:"test"};
    if (method==="Target.attachToTarget") return {sessionId:"shop"};
    if (method==="Network.getResponseBody") return {body:JSON.stringify(ok({items:[],totalCount:9}))};
    if (method==="Page.navigate") {
      for (const sessionId of ["other","shop"]) {
        for (const name of ["Network.requestWillBeSent","Network.loadingFinished","Page.loadEventFired"]) {
          this.onEvent({sessionId,method:name,params:{requestId:"1",request:{url:offer,postData:query}}});
        }
      }
    }
  }};
  await readSellerPage(client,"https://offer.1688.com/",ss);
  assert.equal(ss.finish().groups.valid,9);
  assert.equal(calls.filter(c=>c==="Network.getResponseBody").length,1);
  assert.equal(calls.at(-1),"Target.closeTarget");
});
