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

test("radar detects multi-shop visual/motif resonance and tracks price, MOQ, sales and cover-swap pulses", async t => {
  const { createCanvas } = require("@napi-rs/canvas");
  const { computeCoverDhash, dhashDistance } = require("../src/services/competitor-radar");
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "arrivals-radar-"));
  const dbFilePath = path.join(tmp.path, "archive.db");
  let db = new PermanentProductsStore({ dbFilePath });
  t.after(() => { db.close(); tmp.remove(); });

  function makePatternPng(variant) {
    const c = createCanvas(96, 96);
    const g = c.getContext("2d");
    if (variant === "cloverA" || variant === "cloverB") {
      g.fillStyle = variant === "cloverA" ? "#1a1826" : "#1e1b2c";
      g.fillRect(0, 0, 96, 96);
      g.fillStyle = variant === "cloverA" ? "#e5d5ff" : "#dfd0f8";
      g.fillRect(10, 12, 34, 68);
      g.fillStyle = "#56c9a8";
      g.beginPath(); g.arc(68, 34, 18, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#f2b86d";
      g.fillRect(54, 60, 30, 22);
    } else {
      const grad = g.createLinearGradient(0, 96, 96, 0);
      grad.addColorStop(0, "#ffffff");
      grad.addColorStop(0.5, "#141620");
      grad.addColorStop(1, "#e8ecff");
      g.fillStyle = grad;
      g.fillRect(0, 0, 96, 96);
      g.fillStyle = "#10121a";
      g.fillRect(0, 0, 96, 26);
      g.fillStyle = "#ffffff";
      g.fillRect(28, 36, 40, 24);
    }
    return c.encodeSync("png");
  }

  const coverA = makePatternPng("cloverA");
  const coverB = makePatternPng("cloverB");
  const coverC = makePatternPng("other");
  const hashA = await computeCoverDhash(coverA);
  const hashB = await computeCoverDhash(coverB);
  const hashC = await computeCoverDhash(coverC);
  assert.equal(hashA.length, 16);
  assert.ok(dhashDistance(hashA, hashB) <= 6, `expected visual similarity, got ${dhashDistance(hashA, hashB)}`);
  assert.ok(dhashDistance(hashA, hashC) > 14, `expected visual difference, got ${dhashDistance(hashA, hashC)}`);
  assert.equal(await computeCoverDhash(png), "");

  const imageMap = {
    "https://cbu01.alicdn.com/img/ibank/a1.png": coverA,
    "https://cbu01.alicdn.com/img/ibank/b1.png": coverB,
    "https://cbu01.alicdn.com/img/ibank/c1.png": coverC,
    "https://cbu01.alicdn.com/img/ibank/c2.png": coverC
  };
  const feed = new CompetitorFeed(db, async url => imageMap[url] || png);
  const t1 = Date.parse("2026-12-16T04:00:00Z");

  // 1) Multi-shop visual resonance + 3-shop motif resonance + same-shop non-resonance
  await feed.merge("https://shop-a.1688.com/", "星月饰品公司", [
    { offer_id: "5001", title: "F136钛钢镂空四叶草耳骨钉单只", price: "6.00", moq: "10", sales_count: "5", gmt_create: "2026-12-16 10:00:00", image_url: "https://cbu01.alicdn.com/img/ibank/a1.png" },
    { offer_id: "5099", title: "纯银简约素圈手镯基础款", price: "12.00", moq: "2", sales_count: "1", gmt_create: "2026-12-16 10:05:00", image_url: "https://cbu01.alicdn.com/img/ibank/c1.png" },
    { offer_id: "5098", title: "纯银简约素圈手镯光面款", price: "12.50", moq: "2", sales_count: "1", gmt_create: "2026-12-16 10:06:00", image_url: "https://cbu01.alicdn.com/img/ibank/c2.png" }
  ], () => {}, t1);

  await feed.merge("https://shop-b.1688.com/", "琳琅首饰公司", [
    { offer_id: "5002", title: "小众绿意耳钉新拍图款", price: "4.50", moq: "2", sales_count: "18", gmt_create: "2026-12-16 10:30:00", image_url: "https://cbu01.alicdn.com/img/ibank/b1.png" }
  ], () => {}, t1 + 1000);

  // Before swap, 5001 (coverA) and 5002 (coverB, distinct title) cluster purely via visual dHash
  const preSwap = feed.list({}, t1 + 1500);
  const visualCluster = preSwap.clusters.find(c => c.items.some(i => i.offer_id === "5001") && c.items.some(i => i.offer_id === "5002"));
  assert.ok(visualCluster, "expected visual dHash resonance across shop-a and shop-b");
  assert.equal(visualCluster.match_reason, "visual");

  await feed.merge("https://shop-c.1688.com/", "洛伊饰品公司", [
    { offer_id: "5003", title: "医用F136钛钢镂空四叶草耳骨钉免摘", price: "3.90", moq: "3", sales_count: "30", gmt_create: "2026-12-16 11:00:00", image_url: "https://cbu01.alicdn.com/img/ibank/c1.png" }
  ], () => {}, t1 + 2000);

  // 2) Second scan on shop-a triggers price drop, MOQ drop, sales surge AND cover swap
  const t2 = t1 + 3600000;
  const second = await feed.merge("https://shop-a.1688.com/", "星月饰品公司", [
    { offer_id: "5001", title: "F136钛钢镂空四叶草耳骨钉单只", price: "4.80", moq: "2", sales_count: "47", gmt_create: "2026-12-16 10:00:00", image_url: "https://cbu01.alicdn.com/img/ibank/c1.png" }
  ], () => {}, t2);
  assert.equal(second.stats.changed, 1);
  assert.equal(second.stats.pulse_events, 4);

  // Verify persistence across DB reopen
  db.close();
  db = new PermanentProductsStore({ dbFilePath });
  const reopened = new CompetitorFeed(db, async url => imageMap[url] || png);
  const res = reopened.list({}, t2);

  // Multi-shop cluster includes 5001 (visual/motif), 5002 (visual match via coverB? Wait: 5001 swapped to coverC, 5001+5003 match via motif!)
  assert.ok(res.clusters.length >= 1, "expected cross-shop resonance cluster");
  const cloverCluster = res.clusters.find(c => c.items.some(i => i.offer_id === "5001"));
  assert.ok(cloverCluster && cloverCluster.shop_count >= 2);
  // Same-shop bracelet pair (5098 + 5099 both in shop-a) must NOT form a multi-shop resonance cluster
  assert.ok(!res.clusters.some(c => c.items.some(i => i.offer_id === "5099")));

  const item5001 = res.items.find(i => i.offer_id === "5001");
  assert.equal(item5001.pulse.has_pulse, true);
  assert.deepEqual([...item5001.pulse.types].sort(), ["cover_swapped", "moq_drop", "price_drop", "sales_surge"]);
  assert.equal(item5001.pulse.prev_price, "6.00");
  assert.equal(item5001.pulse.price_delta_pct, -20);
  assert.equal(item5001.pulse.prev_moq, "10");
  assert.equal(item5001.moq, "2");
  assert.equal(item5001.pulse.sales_delta, 42);
  assert.equal(item5001.sales_count, 47);
  assert.ok(item5001.pulse.prev_image.startsWith("/1688/new-arrivals/images/"));
  assert.notEqual(item5001.pulse.prev_image, item5001.image);
  // Both current cover AND previous cover remain servable via feed.file()
  const prevFilename = item5001.pulse.prev_image.split("/").pop();
  const curFilename = item5001.image.split("/").pop();
  assert.ok(fs.existsSync(reopened.file(prevFilename)));
  assert.ok(fs.existsSync(reopened.file(curFilename)));

  // Signal filters work accurately
  const pulseOnly = reopened.list({ signal: "pulse" }, t2);
  assert.equal(pulseOnly.total, 1);
  assert.equal(pulseOnly.items[0].offer_id, "5001");
});

test("tenant-scoped catalog gap and defense alerts isolate workspaces across HTTP and CLI", async t => {
  const { createCanvas } = require("@napi-rs/canvas");
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "arrivals-tenant-gap-"));
  const imgA = createCanvas(48, 48).encodeSync("png");
  const app = createApp({
    config: makeTestConfig(tmp.path),
    autoBanLoopback: false,
    ali1688ProcessManager: null,
    competitorImageReader: async () => imgA
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { authService: auth, ali1688: ali, db } = app.locals;
  t.after(async () => {
    ali.stopCompetitorWatch();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await app.locals.imageCpuPool?.close?.();
    await app.locals.images?.close?.();
    app.locals.permanentProductsDb.close();
    db.close();
    tmp.remove();
  });

  function actor(username) {
    const { user } = auth.createUserWithTenant({ username, password: "Temporary1!", role: "user", planCode: "pro" });
    const { access_token } = auth.login({ username, password: "Temporary1!", deviceFingerprint: "dev-" + username });
    return { user, headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json" } };
  }

  const tenantA = actor("seller_alpha");
  const tenantB = actor("seller_beta");
  const nowIso = new Date().toISOString();
  const todayStr = day(Date.now());

  // Seed Tenant A's own catalog with a higher-priced clover stud (¥6.00)
  db.prepare(
    `INSERT INTO products(tenant_id,platform,platform_id,payload_json,version,created_at,updated_at)
     VALUES (?,?,?,?,1,?,?)`
  ).run(
    tenantA.user.tenant_id, "1688", "OWN-CLOVER-1",
    JSON.stringify({
      platform: "1688",
      platform_id: "OWN-CLOVER-1",
      product_name: "F136钛钢镂空四叶草耳骨钉",
      cargo_number: "HG-SECRET-01",
      sku: [{ sku_id: "S1", sku_price: "6.00" }]
    }),
    nowIso, nowIso
  );

  // Seed shared competitor arrivals: one cheaper clover stud (¥4.50 = -25%), one unrelated blue earring
  await ali.feed.merge("https://rival-1.1688.com/", "星月饰品公司", [
    { offer_id: "8001", title: "F136钛钢镂空四叶草耳骨钉单只", price: "4.50", moq: "2", sales_count: "12", gmt_create: todayStr + " 09:00:00", image_url: photo },
    { offer_id: "8002", title: "法式蓝钻微镶蝴蝶结耳扣", price: "5.20", moq: "2", sales_count: "8", gmt_create: todayStr + " 09:10:00", image_url: photo }
  ], () => {});

  const root = "http://127.0.0.1:" + server.address().port + "/api/v1";

  // Tenant A sees 8001 as threat (-25% cheaper than HG-SECRET-01) and 8002 as gap
  const resA = await (await fetch(root + "/1688/new-arrivals", { headers: tenantA.headers })).json();
  assert.equal(resA.data.signals.threat, 1);
  assert.equal(resA.data.signals.gap, 1);
  const item8001A = resA.data.items.find(i => i.offer_id === "8001");
  assert.equal(item8001A.catalog.status, "threat");
  assert.equal(item8001A.catalog.own_cargo, "HG-SECRET-01");
  assert.equal(item8001A.catalog.price_diff_pct, -25);
  assert.equal(resA.data.items.find(i => i.offer_id === "8002").catalog.status, "gap");

  const threatFilterA = await (await fetch(root + "/1688/new-arrivals?signal=threat", { headers: tenantA.headers })).json();
  assert.equal(threatFilterA.data.total, 1);
  assert.equal(threatFilterA.data.items[0].offer_id, "8001");

  // Tenant B has NO matching product and must NEVER see Tenant A's private cargo or threat
  const resB = await (await fetch(root + "/1688/new-arrivals", { headers: tenantB.headers })).json();
  assert.equal(resB.data.signals.threat, 0);
  assert.equal(resB.data.signals.gap, 2);
  assert.ok(!/HG-SECRET-01|OWN-CLOVER-1|tenant_id|shop_id|sku_rows/.test(JSON.stringify(resB)));

  // Scoped CLI token without products:read must NOT expose Tenant A's private product catalog
  const readOnlyKey = auth.createApiToken(tenantA.user.tenant_id, tenantA.user.id, {
    name: "no-prod-read", scopes: ["cli:invoke", "account:read"]
  });
  const cliNoProd = await (await fetch(root + "/cli/commands/ali1688_new_arrivals", {
    method: "POST",
    headers: { Authorization: "Bearer " + readOnlyKey.plaintext_key, "Content-Type": "application/json" },
    body: JSON.stringify({})
  })).json();
  assert.ok(!/HG-SECRET-01|OWN-CLOVER-1/.test(JSON.stringify(cliNoProd)));

  // Scoped CLI token WITH products:read gets identical threat filtering as HTTP
  const prodReadKey = auth.createApiToken(tenantA.user.tenant_id, tenantA.user.id, {
    name: "with-prod-read", scopes: ["cli:invoke", "account:read", "products:read"]
  });
  const cliWithProd = await (await fetch(root + "/cli/commands/ali1688_new_arrivals", {
    method: "POST",
    headers: { Authorization: "Bearer " + prodReadKey.plaintext_key, "Content-Type": "application/json" },
    body: JSON.stringify({ signal: "threat" })
  })).json();
  assert.equal(cliWithProd.data.total, 1);
  assert.equal(cliWithProd.data.items[0].catalog.own_cargo, "HG-SECRET-01");

  // Individual business legal suffix is preserved while private template labels remain stripped, and share_new defaults max_pages=1
  await ali.feed.merge("https://rival-2.1688.com/", "义乌市姆想电子商务商行(个体工商户)", [
    { offer_id: "8003", title: "PE薄膜悬浮首饰收纳盒", price: "0.76", moq: "2", sales_count: "0", gmt_create: todayStr + " 10:00:00", image_url: photo }
  ], () => {});
  const afterMerge = await (await fetch(root + "/1688/new-arrivals", { headers: tenantB.headers })).json();
  assert.equal(afterMerge.data.items.find(i => i.offer_id === "8003").shop, "义乌市姆想电子商务商行(个体工商户)");
  const tplDefault = ali.createScrapeTemplate({
    name: "轻量新品", company_url: "https://rival-2.1688.com/", share_new: true, interval_hours: 0
  }, tenantA.user.tenant_id);
  assert.equal(tplDefault.max_pages, 1);
  assert.equal(tplDefault.include_details, false);
  assert.equal(tplDefault.ingest_to_pool, false);
  const forcedPage = ali.createScrapeTemplate({
    name: "固定一页", company_url: "https://rival-pages.1688.com/", share_new: true, max_pages: 5, interval_hours: 0
  }, tenantA.user.tenant_id);
  assert.equal(forcedPage.max_pages, 1);
});
