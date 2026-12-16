"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {once}=require("node:events");
const {setTimeout:delay}=require("node:timers/promises");
const {createApp}=require("../src/app");
const {makeTestConfig}=require("./temporary-config.cjs");
const {CompetitorFeed,coverUrl}=require("../src/services/competitor-feed");
const {PermanentProductsStore}=require("../src/db/permanent-products-db");
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const site="https://shop123.1688.com/";
const photo="https://cbu01.alicdn.com/img/ibank/example_!!123.png";
const item=(n,date)=>({offer_id:String(n),title:"耳钉"+n,price:"1.00",gmt_create:date,image_url:photo+"?secret=hidden",sku_rows:[{stock:7}],private:"hidden"});
const day=ms=>new Date(ms+28800000).toISOString().slice(0,10);

test("permanent feed uses Beijing dates, deduplicates, limits origin requests and persists changes",async t=>{
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),"arrivals-"));
  const dbFilePath=path.join(tmp.path,"archive.db");
  let db=new PermanentProductsStore({dbFilePath});
  t.after(()=>{db.close();tmp.remove()});
  let running=0,peak=0,calls=0;
  const load=async url=>{
    assert.ok(!url.includes("?"));
    calls++;peak=Math.max(peak,++running);await delay(4);running--;return png;
  };
  const feed=new CompetitorFeed(db,load);
  const now=Date.parse("2026-12-15T16:01:00Z");
  const rows=Array.from({length:38},(_,i)=>({...item(i+1,i<20?"2026-12-15 21:50:00":"2026-12-16 00:01:00"),
    image_url:photo.replace("123",String(i))}));
  const merge=(rows,ms=now)=>feed.merge(site,"测试公司",rows,()=>{},ms);
  const [a,b]=await Promise.all([merge(rows.slice(0,19)),merge(rows.slice(19))]);
  assert.equal(a.stats.added+b.stats.added,38);
  assert.equal(peak,4);
  assert.equal(feed.list({},now).items.length,30);
  assert.equal(feed.list({page:2},now).items.length,8);
  const again=await merge([...rows,rows[0],item(90,""),item(91,"2026-12-14"),item(92,"2026-12-17")]);
  assert.equal(again.stats.added+again.stats.changed,0);
  assert.equal(again.stats.missing_date,1);
  assert.equal(calls,38);
  assert.deepEqual({...feed.list({},now).counts},{today:18,yesterday:20,history:38,recent:38});
  assert.equal((await merge([{...rows[0],price:"0"}],now+1)).stats.changed,1);
  assert.equal(feed.list({q:"耳钉1"},now+1).items.find(r=>r.offer_id==="1").price,"0");
  assert.equal(feed.list({period:"history"},now+3*86400000).total,38);
  assert.equal(feed.list({},now+3*86400000).total,0);
  for(const bad of ["https://evil.com/img/a.png","https://cbu01.alicdn.com.evil.com/img/a.jpg","http://cbu01.alicdn.com/img/a.png"])
    assert.equal(coverUrl(bad),"");
  db.close();db=new PermanentProductsStore({dbFilePath});
  const reopened=new CompetitorFeed(db,load);
  assert.equal(reopened.list({},now).total,38);
  assert.ok(!JSON.stringify(reopened.list({},now)).includes("hidden"));
  await assert.rejects(reopened.merge(site,"测试公司",[item(99,"2026-12-15")],()=>{throw Error("cancelled")},now),/cancelled/);
  assert.equal(reopened.list({q:"99"},now).total,0);
});

test("startup runs scheduled checks only once, ordinary accounts read shared listings without private data", async t=>{
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),"arrivals-web-"));
  let calls=0;
  const app=createApp({config:makeTestConfig(tmp.path),autoBanLoopback:false,ali1688ProcessManager:null,
    competitorImageReader:async()=>png,ali1688ShopClient:{async scrapeCompany(shop,x){
      calls++;
      assert.equal(x.include_details,false);
      assert.equal(x.recent_since,day(Date.now()-86400000));
      return {company:{shop_url:site,company_name:"测试饰品公司"},products:[item(123,day(Date.now())),item(123,day(Date.now())),item(456,day(Date.now()-86400000)),item(789,"2020-01-01")]};
    }}});
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  const {authService:auth,ali1688:ali,db}=app.locals;
  t.after(async()=>{
    ali.stopCompetitorWatch();server.closeAllConnections();await new Promise(r=>server.close(r));
    await app.locals.imageCpuPool?.close?.();app.locals.images?.close?.();app.locals.permanentProductsDb.close();db.close();tmp.remove();
  });
  function actor(username) {
    const {user}=auth.createUserWithTenant({username,password:"Temporary1!",role:"user",planCode:"pro"});
    const {access_token}=auth.login({username,password:"Temporary1!",deviceFingerprint:"device-"+username});
    return {user,headers:{Authorization:"Bearer "+access_token,"Content-Type":"application/json"}};
  }
  const a=actor("owner123"),b=actor("reader456");
  const root="http://127.0.0.1:"+server.address().port+"/api/v1";
  const url=root+"/1688/new-arrivals";
  const id=ali.upsertShop({name:"hidden"},a.user.tenant_id).id;
  ali.repository.updateShopStatus(id,{login_status:"online",login_username:"hidden"},a.user.tenant_id);
  const save=await fetch(root+"/1688/scrape-templates",{method:"POST",headers:a.headers,
    body:JSON.stringify({shop_id:id,company_url:site,name:"hidden",notes:"hidden",share_new:true,interval_hours:1})});
  assert.equal(save.status,201);
  db.prepare("UPDATE ali1688_competitor_watch SET next_at=?").run(new Date(Date.now()+3600000).toISOString());
  ali.startCompetitorWatch(auth);
  for(let n=0;n<80&&(!calls||ali.hasActiveWork());n++) await delay(10);
  assert.equal(calls,1);
  assert.equal(await ali.checkDueCompetitor(auth),null);
  const jobs=ali.listScrapeJobs(1,a.user.tenant_id);
  assert.equal(jobs[0].status,"succeeded",jobs[0].error_message);
  assert.equal(jobs[0].progress.ingest_enabled,false);
  assert.equal(jobs[0].products.length,2);
  assert.equal(ali.listScrapeTemplates(b.user.tenant_id).length,0);
  assert.equal((await fetch(url)).status,401);
  const result=await (await fetch(url,{headers:b.headers})).json();
  assert.equal(result.data.total,2);
  assert.ok(!/hidden|tenant_id|shop_id|sku_rows/.test(JSON.stringify(result)));
  const img=root+result.data.items[0].image;
  assert.equal((await fetch(img)).status,401);
  const response=await fetch(img,{headers:b.headers});
  assert.equal(response.status,200);
  assert.match(response.headers.get("cache-control"),/private/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
  const key=auth.createApiToken(b.user.tenant_id,b.user.id,{name:"reader",scopes:["cli:invoke","account:read"]});
  const cli=await fetch(root+"/cli/commands/ali1688_new_arrivals",{method:"POST",headers:{...b.headers,Authorization:"Bearer "+key.plaintext_key},body:'{"period":"yesterday"}'});
  assert.equal((await cli.json()).data.total,1);
  assert.equal(calls,1);
});

test("upgrade preserves manual and import settings, startup checks only scheduled list-only templates", t=>{
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),"watch-migration-"));
  const file=path.join(tmp.path,"business.db");
  const {openSqliteDatabase}=require("../src/db/sqlite");
  const {Ali1688Repository}=require("../src/repositories/ali1688.repository");
  const {AuthService}=require("../src/services/auth.service");
  const {runWithTenantContext}=require("../src/db/tenant-context");
  let db=openSqliteDatabase(file);
  t.after(()=>{db.close();tmp.remove()});
  const auth=new AuthService({db});
  const {user}=auth.createUserWithTenant({username:"migrationcheck",password:"Temporary1!",role:"admin",planCode:"pro"});
  const repo=new Ali1688Repository({db}), tenant=user.tenant_id;
  const shop=repo.upsertShop({name:"fixture",shop_key:"shop1"},tenant);
  const token=auth.createApiToken(tenant,user.id,{name:"check",scopes:["ali1688:scrape"]});
  const ctx=auth.verifyBearerRequest("Bearer "+token.plaintext_key,"127.0.0.1");
  runWithTenantContext(ctx,()=>{
    for (const [name,interval_hours,ingest_to_pool] of [["manual",0,false],["automatic",1,false],["import",6,true]]) {
      repo.saveCompetitor(null,{name,interval_hours,ingest_to_pool,shop_id:shop.id,company_url:site},tenant);
    }
  });
  db.exec("ALTER TABLE ali1688_scrape_templates DROP COLUMN share_new");
  db.close();
  db=openSqliteDatabase(file);
  const r=new Ali1688Repository({db});
  assert.deepEqual(r.listScrapeTemplates(tenant).filter(v=>v.share_new).map(v=>v.name),["automatic"]);
  r.watch.startup();
  assert.equal(r.findScrapeTemplateById(r.watch.claim(Date.now()).template_id,tenant).name,"automatic");
  assert.equal(r.watch.claim(Date.now()),null);
});
