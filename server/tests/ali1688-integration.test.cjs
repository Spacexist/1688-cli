const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { EventHub } = require("../src/events/event-hub");
const { Ali1688Repository } = require("../src/repositories/ali1688.repository");
const { Ali1688Service, normalize1688CompanyUrl, toCanonical1688CollectSource } = require("../src/services/ali1688.service");

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ali1688-test-"));
  const dbFile = path.join(dir, "test.db");
  const db = openSqliteDatabase(dbFile);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tenants (id, name, status, created_at, updated_at) VALUES (1, 't1', 'active', ?, ?)").run(now, now);
  db.prepare("INSERT INTO tenants (id, name, status, created_at, updated_at) VALUES (2, 't2', 'active', ?, ?)").run(now, now);
  return {
    db,
    cleanup() {
      try { db.close(); } catch (_) {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
  };
}

test("normalize1688CompanyUrl enforces *.1688.com allowlist", () => {
  assert.equal(normalize1688CompanyUrl("hengguang.1688.com"), "https://hengguang.1688.com/");
  assert.equal(
    normalize1688CompanyUrl("http://shop123.1688.com/page/offerlist.htm?a=1"),
    "https://shop123.1688.com/page/offerlist.htm?a=1"
  );
  for (const bad of [
    "",
    "http://127.0.0.1:3000",
    "https://evil1688.com/page/offerlist.htm",
    "https://login.1688.com/member/signin.htm",
    "https://user:pass@shop1.1688.com/"
  ]) {
    assert.throws(() => normalize1688CompanyUrl(bad), { code: "INVALID_TARGET_URL" });
  }
});

test("Ali1688Repository enforces strict tenant isolation and context requirement", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    assert.throws(() => repo.listShops(), /tenantId/);

    const s1 = repo.upsertShop({ shop_key: "main", name: "一店", port: 18071, auth_token: "sec-tok", proxy_url: "http://u:p@1.2.3.4:8080" }, 1);
    assert.equal(s1.has_auth_token, undefined);
    assert.equal(s1.auth_token, undefined);
    assert.equal(s1.proxy_masked, undefined);

    repo.upsertShop({ shop_key: "main", name: "二店", port: 18072 }, 2);
    assert.equal(repo.listShops(1).length, 1);
    assert.equal(repo.listShops(2).length, 1);
    assert.equal(repo.findShopById(s1.id, 2), null);
  } finally {
    cleanup();
  }
});

test("Ali1688Service scrapes company URL, ingests canonical 1688 products, and publishes tenant SSE", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const events = new EventHub();
    const published = [];
    const origPublish = events.publish.bind(events);
    events.publish = (evt, reqId, tid) => {
      published.push({ evt, tid });
      return origPublish(evt, reqId, tid);
    };

    const collected = [];
    const fakeCollection = {
      async collect(payload) {
        collected.push(payload);
        return { product: { platform: "1688", platform_id: String(collected.length) } };
      }
    };
    const fakeCli = {
      async scrapeCompany(shop, payload) {
        assert.equal(payload.company_url, "https://hengguang.1688.com/");
        return {
          fetched_at: "2026-12-14T20:30:00Z",
          company: {
            company_name: "义乌恒光饰品",
            shop_url: "https://hengguang.1688.com",
            offer_list_url: "https://hengguang.1688.com/page/offerlist.htm?sortType=timeup",
            rep_gmv_30d: "250000",
            byr_cnt_90d: "610",
            response_rate: "98%"
          },
          products: [
            {
              offer_id: "99001122",
              title: "法式珍珠胸针",
              url: "https://detail.1688.com/offer/99001122.html",
              price: "8.90",
              image_url: "https://img.alicdn.com/a.jpg",
              gmt_create: "2026-12-14"
            }
          ],
          stats: { pages_visited: 1 }
        };
      }
    };

    const service = new Ali1688Service({
      repository: repo,
      shopClient: fakeCli,
      collection: fakeCollection,
      events
    });

    const job = await runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.startCompanyScrape({ company_url: "https://hengguang.1688.com/" }, 1, "req-1")
    );
    assert.equal(job.status, "running");

    // Wait for background worker loop to commit.
    await new Promise((r) => setTimeout(r, 80));

    const doneJob = repo.findScrapeJob(job.id, 1);
    assert.equal(doneJob.status, "succeeded");
    assert.equal(doneJob.products.length, 1);
    assert.equal(doneJob.company.company_name, "义乌恒光饰品");

    const companies = service.listCompanies(1);
    assert.equal(companies.length, 1);
    assert.equal(companies[0].metrics.rep_gmv_30d, "250000");

    assert.equal(collected.length, 1);
    assert.equal(collected[0].platform, "1688");
    assert.equal(collected[0].source_data.offerId, "99001122");
    assert.deepEqual(collected[0].source_data.galleryImageUrls, ["https://img.alicdn.com/a.jpg"]);
    assert.ok(published.some((p) => p.tid === 1 && p.evt.action === "scrape_completed"));
  } finally {
    cleanup();
  }
});

test("Ali1688Service transitions scrape job to paused_human on VERIFICATION_REQUIRED", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const events = new EventHub();
    const service = new Ali1688Service({
      repository: repo,
      shopClient: {
        async scrapeCompany() {
          throw Object.assign(new Error("触发 1688 滑块"), { code: "VERIFICATION_REQUIRED", statusCode: 429 });
        }
      },
      events
    });

    const job = await runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.startCompanyScrape({ company_url: "https://shop88.1688.com" }, 1, "req-2")
    );
    await new Promise((r) => setTimeout(r, 60));

    const pausedJob = repo.findScrapeJob(job.id, 1);
    assert.equal(pausedJob.status, "paused_human");
    assert.equal(pausedJob.error_code, "VERIFICATION_REQUIRED");
    const shops = service.listShops(1);
    assert.equal(shops[0].login_status, "verification_required");
  } finally {
    cleanup();
  }
});

test("Ali1688Service imports shop cookies transiently, updates shop online status, and avoids sqlite plaintext persistence", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const events = new EventHub();
    const published = [];
    const origPublish = events.publish.bind(events);
    events.publish = (evt, reqId, tid) => {
      published.push({ evt, tid });
      return origPublish(evt, reqId, tid);
    };

    let discarded=false;
    const shopClient={
      async verifyCookies(){return "恒光饰品旗舰";},
      async updateCookies(shop,rows){
        if (!rows.length) {discarded=true;return;}
        assert.equal(rows.length,2);
        assert.equal(rows[0].value,"secret-v");
      },
      async checkLoginStatus(){return {is_logged_in:true,username:"恒光饰品旗舰"};}
    };
    const processManager={nativeClient:shopClient,router:{connect:async()=>{}},ensureStarted:async()=>true};
    const service=new Ali1688Service({repository:repo,processManager,events});
    const shop = service.upsertShop({ shop_key: "hg", name: "恒光", port: 18071 }, 1);
    repo.saveBrowserRoute(shop.id,{ip:"127.0.0.1",port:9222},1);
    const ctx={tenantId:1,userId:10,features:{allow_1688:true}};
    let refreshes=0;
    service.listing.modules.afterLogin=async()=>{refreshes++;return "ready";};
    const out = await runWithTenantContext(ctx, () =>
      service.importShopCookies(shop.id, { cookies: "cookie2=secret-v; lid=恒光饰品旗舰", verify: true }, 1, "req-ck")
    );

    assert.equal(out.shop.login_status, "online");
    assert.equal(out.shop.login_username, "恒光饰品旗舰");
    assert.equal(out.import_result.imported_count, 2);
    assert.equal(out.import_result.logistics_status,"ready");
    const checked=await service.checkShopStatus(shop.id,1);
    assert.equal(refreshes,1);
    assert.ok(published.some((p) => p.tid === 1 && p.evt.action === "shop_status" && p.evt.login_status === "online"));

    const rowJson = JSON.stringify(db.prepare("SELECT * FROM ali1688_shops WHERE id = ?").get(shop.id));
    assert.equal(rowJson.includes("secret-v"), false);
    const login=()=>runWithTenantContext(ctx,()=>service.importShopCookies(shop.id,{cookies:"cookie2=secret-v; lid=test"},1));
    const verified=checked.shop.verified_at;
    assert.ok(verified);
    const verify=shopClient.verifyCookies;
    shopClient.verifyCookies=async()=>{throw Object.assign(Error("invalid"),{code:"LOGIN_REQUIRED"});};
    await assert.rejects(login(),{code:"LOGIN_REQUIRED"});
    assert.equal(repo.findShopById(shop.id,1).verified_at,verified);
    shopClient.verifyCookies=verify;
    shopClient.checkLoginStatus=async()=>({is_logged_in:true,username:"other"});
    await assert.rejects(login(),{code:"LOGIN_REQUIRED"});
    assert.equal(discarded,true);
    assert.equal(repo.findShopById(shop.id,1).login_username,"恒光饰品旗舰");
    assert.equal(repo.findShopById(shop.id,1).login_status,"login_required");
    assert.equal(repo.findShopById(shop.id,1).verified_at,null);
    shopClient.updateCookies=async (s,cookies)=>{assert.equal(s.id,shop.id);assert.equal(cookies,null);};
    await runWithTenantContext(ctx,()=>service.resetShopCookies(shop.id,1));
    assert.equal(repo.findShopById(shop.id,1).login_username,"恒光饰品旗舰");
    assert.ok(!JSON.stringify(published).includes("secret-v"));
  } finally {
    cleanup();
  }
});

test("Cookie changes invalidate both delayed status results and errors without releasing publish holds",async()=>{
  const {db,cleanup}=makeTempDb();
  try {
    const repo=new Ali1688Repository({db});
    const shop=repo.upsertShop({shop_key:"a",name:"a"},1);
    repo.saveBrowserRoute(shop.id,{ip:"127.0.0.1",port:9222},1);
    let updates=0, releases=0;
    const client={updateCookies:async()=>{updates++;},verifyCookies:async()=>"demo"};
    const service=new Ali1688Service({repository:repo,processManager:{
      nativeClient:client,router:{connect:async()=>{}},ensureStarted:async()=>true
    }});
    const denied={tenantId:1,userId:2,features:{allow_1688:false}};
    const allowed=fn=>runWithTenantContext({...denied,features:{allow_1688:true}},fn);
    await assert.rejects(runWithTenantContext(denied,()=>service.resetShopCookies(shop.id,1)),{code:"PLAN_UPGRADE_REQUIRED"});
    assert.equal(updates,0);
    const online={is_logged_in:true,username:"demo"};
    repo.updateShopStatus(shop.id,{login_username:"demo",login_status:"online",verified_at:"old"},1);
    repo.matrix.publishHold=()=>({revision:4});
    repo.matrix.releasePublish=()=>{releases++;};
    const startCheck=async()=>{
      const started=Promise.withResolvers(), pending=Promise.withResolvers();
      client.checkLoginStatus=()=>{started.resolve();return pending.promise;};
      const checked=service.checkShopStatus(shop.id,1);
      await started.promise;
      return {pending,checked};
    };
    const first=await startCheck();
    await allowed(()=>service.resetShopCookies(shop.id,1));
    first.pending.resolve({...online});
    await assert.rejects(first.checked,{code:"CDP_SESSION_CHANGED"});
    assert.equal(repo.findShopById(shop.id,1).login_status,"login_required");
    assert.equal(repo.findShopById(shop.id,1).verified_at,null);
    assert.equal(releases,0);
    const second=await startCheck();
    client.checkLoginStatus=async()=>({...online});
    await allowed(()=>service.importShopCookies(shop.id,{cookies:"sid=fixture"},1));
    second.pending.reject(Error("stale"));
    await assert.rejects(second.checked,{code:"CDP_SESSION_CHANGED"});
    assert.equal(repo.findShopById(shop.id,1).login_status,"online");
    assert.equal(releases,1);
    await allowed(()=>service.importShopCookies(shop.id,{cookies:"sid=new",verify:false},1));
    assert.equal(repo.findShopById(shop.id,1).verified_at,null);
    assert.equal(service.statusChecks.size,0);
  } finally {cleanup();}
});

test("Ali1688Service runs multi-shop publish independently: one shop pause does not block another shop", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const events = new EventHub();
    const shopClient = {
      ...require("./mock-draft-shop.cjs").mockDraftShop(),
      async publishOffer(shop, payload) {
        if (shop.shop_key === "zy") {
          throw Object.assign(new Error("需要滑块验证"), { code: "VERIFICATION_REQUIRED", statusCode: 429 });
        }
        return { task_id: payload.task_id, draft_id: "9001", uploaded_images: 4, mode: payload.mode };
      }
    };
    const service = new Ali1688Service({ repository: repo, shopClient, events,
      products: { getProduct: () => ({ sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] }, sku: [{ sku_price: "4.24", sku_stock: 1 }] }) }
    });
    const shopA = service.upsertShop({ shop_key: "fn2", name: "芙宁娜饰品2店", port: 18071 }, 1);
    const shopB = service.upsertShop({ shop_key: "zy", name: "正樾3店", port: 18072 }, 1);
    for (const shop of [shopA, shopB]) repo.updateShopStatus(shop.id, { login_username: "fixture" }, 1);
    assert.equal(shopA.publish_config.template_shop, "芙宁娜1");
    assert.equal(shopB.publish_config.template_shop, "正樾");

    const send = (shop_ids,mode="draft") => runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.startMultiShopPublish({ mode, confirm: mode === "live", items: [{
        product_platform: "temu", product_platform_id: "prod-1", product_name: "G23蝴蝶结耳钉",
        cat_id: "1037271", cargo_number: "HG-B01", shop_ids
      }] }, 1, "req-pub"));
    await assert.rejects(send([shopA.id, shopB.id],"live"), { code: "SHOP_APPROVAL_REQUIRED" });
    const batches = await Promise.all([send([shopA.id]), send([shopB.id])]);
    assert.equal(batches.flatMap(b => b.tasks).length, 2);
    await new Promise((r) => setTimeout(r, 80));

    const tasks = service.listPublishTasks({}, 1);
    const taskA = tasks.find((t) => t.shop_id === shopA.id);
    const taskB = tasks.find((t) => t.shop_id === shopB.id);
    assert.equal(taskA.status, "draft");
    assert.equal(taskA.draft_id, "9001");
    assert.equal(taskB.status, "paused_human");
    assert.equal(taskB.error_code, "VERIFICATION_REQUIRED");
    assert.equal(repo.findShopById(shopA.id, 1).publish_config.album_used, 4);
    assert.equal(repo.findShopById(shopB.id, 1).login_status, "verification_required");
  } finally {
    cleanup();
  }
});

test("Ali1688Service aggregates multi-shop traffic overview with low-CTR diagnosis and tenant isolation", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const service = new Ali1688Service({ repository: repo, shopClient: {} });
    const s1 = service.upsertShop({ shop_key: "hg", name: "恒光旗舰", port: 18071 }, 1);
    const s2 = service.upsertShop({ shop_key: "yl", name: "夜兰工坊", port: 18072 }, 1);
    const today = new Date().toISOString().slice(0, 10);

    service.ingestTrafficSnapshots({
      snapshots: [
        {
          shop_id: s1.id, stat_date: today, uv: 1000, pv: 2400, ctr: 5.5, inquiry_count: 40, order_count: 18, gmv: 3200,
          items: [{ offer_id: "o1", title: "爆款耳钉", uv: 800, ctr: 6.2, pay_count: 15 }]
        },
        {
          shop_id: s2.id, stat_date: today, uv: 1000, pv: 2100, ctr: 2.0, inquiry_count: 10, order_count: 3, gmv: 600,
          items: [{ offer_id: "o2", title: "低点击耳环", uv: 900, ctr: 1.8, pay_count: 2 }]
        }
      ]
    }, 1, "req-tr");

    const all = service.getTrafficOverview({ days: 7 }, 1);
    assert.equal(all.summary.shop_count, 2);
    assert.equal(all.summary.uv, 2000);
    assert.equal(all.summary.gmv, 3800);
    assert.equal(all.summary.low_ctr_count, 1);
    assert.equal(all.shops.length, 2);

    const onlyYelan = service.getTrafficOverview({ days: 7, shop_id: s2.id }, 1);
    assert.equal(onlyYelan.shops.length, 1);
    assert.equal(onlyYelan.shops[0].template_shop, "夜兰");
    assert.equal(onlyYelan.items[0].ctr, 1.8);

    // Tenant 2 sees zero data from Tenant 1
    const tenant2 = service.getTrafficOverview({ days: 7 }, 2);
    assert.equal(tenant2.summary.shop_count, 0);
    assert.equal(tenant2.summary.uv, 0);

    let fallbackCalled = 0;
    const syncSvc = new Ali1688Service({
      repository: repo,
      shopClient:{},
      trafficFetcher: {
        async fetchShopTraffic({ shop }) {
          fallbackCalled++;
          return {
            source: "sycm_live",
            items_count: 1,
            snapshots: [{
              stat_date: today,
              uv: 731,
              pv: 2437,
              ctr: 12.99,
              inquiry_count: 31,
              order_count: 42,
              gmv: 12106,
              items: [{ offer_id: "1054915123497", title: "316L钛钢耳扣", uv: 16, ctr: 2.1, pay_count: 30, uv_delta_pct: 77.8 }]
            }]
          };
        }
      }
    });
    const syncRes = await syncSvc.syncShopTraffic(s1.id, 7, 1, "req-sync-fallback");
    assert.equal(fallbackCalled, 1);
    assert.equal(syncRes.count, 1);
    assert.equal(syncRes.source, "sycm_live");
    const afterSync = syncSvc.getTrafficOverview({ days: 7, shop_id: s1.id }, 1);
    assert.equal(afterSync.summary.uv, 731);
    assert.equal(afterSync.summary.order_count, 42);
    assert.equal(afterSync.summary.gmv, 12106);
  } finally {
    cleanup();
  }
});

test("Ali1688Service manages tenant-isolated competitor scrape templates and runs single/batch jobs", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Ali1688Repository({ db });
    const events = new EventHub();
    const calls = [];
    const fakeCli = {
      async scrapeCompany(shop, payload) {
        calls.push({ shopId: shop.id, url: payload.company_url, maxProducts: payload.max_products, includeDetails: payload.include_details });
        return {
          fetched_at: "2026-12-14T22:15:00Z",
          company: {
            company_name: payload.company_url.includes("xingying") ? "义乌星映饰品" : "义乌恒光饰品",
            shop_url: payload.company_url
          },
          products: [
            { offer_id: "110022", title: "极简钛钢耳圈", price: "6.50", image_url: "https://img.alicdn.com/b.jpg" },
            { offer_id: "110023", title: "法式贝母耳钉", price: "9.80", image_url: "https://img.alicdn.com/c.jpg" }
          ],
          stats: { pages_visited: 1 }
        };
      }
    };
    const service = new Ali1688Service({ repository: repo, shopClient: fakeCli, events });
    const shop = service.upsertShop({ shop_key: "main", name: "主采店", port: 18071 }, 1);

    assert.throws(() => service.createScrapeTemplate({ name: "非法", company_url: "https://evil.com/x" }, 1), { code: "INVALID_TARGET_URL" });

    const tpl1 = service.createScrapeTemplate({
      name: "星映耳饰日更",
      category: "耳饰",
      company_url: "xingying.1688.com",
      shop_id: shop.id,
      max_pages: 2,
      max_products: 30,
      include_details: true,
      detail_limit: 4,
      ingest_to_pool: false,
      auto_publish_shop_ids: [shop.id],
      notes: "每天重点采耳钉新品"
    }, 1);
    const tpl2 = service.createScrapeTemplate({
      name: "恒光胸针监测",
      category: "胸针",
      company_url: "https://hengguang.1688.com/",
      max_pages: 1,
      max_products: 12,
      ingest_to_pool: false
    }, 1);

    assert.equal(tpl1.company_url, "https://xingying.1688.com/");
    assert.equal(tpl1.include_details, true);
    assert.deepEqual(tpl1.auto_publish_shop_ids, [shop.id]);
    assert.equal(service.listScrapeTemplates(1).length, 2);
    assert.equal(service.listScrapeTemplates(2).length, 0);
    assert.throws(() => service.updateScrapeTemplate(tpl1.id, { name: "越权" }, 2), { code: "ALI1688_TEMPLATE_NOT_FOUND" });

    const updated = service.updateScrapeTemplate(tpl1.id, { max_products: 40 }, 1);
    assert.equal(updated.max_products, 40);

    const batchOut = await runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.runScrapeTemplatesBatch({ template_ids: [tpl1.id, tpl2.id] }, 1, "req-batch-tpl")
    );
    assert.equal(batchOut.jobs.length, 2);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(calls.length, 2);
    assert.equal(calls[0].maxProducts, 40);
    assert.equal(calls[0].includeDetails, true);

    const afterTpls = service.listScrapeTemplates(1);
    const after1 = afterTpls.find((t) => t.id === tpl1.id);
    assert.equal(after1.run_count, 1);
    assert.equal(after1.last_status, "succeeded");
    assert.equal(after1.last_count, 2);

    const jobs = service.listScrapeJobs(10, 1);
    assert.equal(jobs.length, 2);
    assert.equal(service.listScrapeJobs(10, 2).length, 0);

    assert.equal(service.deleteScrapeTemplate(tpl2.id, 1), true);
    assert.equal(service.listScrapeTemplates(1).length, 1);
  } finally {
    cleanup();
  }
});
test("Publish batches are atomic, skip unavailable products and never replay active or finished tasks", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repository = new Ali1688Repository({ db });
    let calls = 0;
    const service = new Ali1688Service({
      repository, events: new EventHub(),
      products: { getProduct: (_, id) => id === "missing" ? null : {
        product_name: id, sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] }, sku: [{ sku_price: "4.24", sku_stock: 1 }]
      } },
      shopClient: { ...require("./mock-draft-shop.cjs").mockDraftShop(), async publishOffer(shop, { product, task_id }) {
        calls++;
        if (product.title === "timeout") throw Object.assign(new Error("timeout"), { code: "ALI1688_CLI_UNREACHABLE" });
        if (product.title === "empty") return {};
        if (product.title === "draft") return { task_id, draft_id: "222" };
        return { task_id, draft_id: String(9000 + calls), uploaded_images: 4 };
      } }
    });
    const shop = service.upsertShop({ shop_key: "audit", name: "Test", port: 18071 }, 1);
    repository.updateShopStatus(shop.id, { login_username: "fixture" }, 1);
    const row = (id, ids = [shop.id]) => ({ product_platform: "1688", product_platform_id: id, shop_ids: ids });
    const batch = (...items) => runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.startMultiShopPublish({ mode: "draft", items }, 1));
    const wait = () => Promise.all(service.shopPublishQueues.values());
    await assert.rejects(batch(row("valid"), row("missing")), { code: "PRODUCT_NOT_FOUND" });
    await assert.rejects(batch(row("valid", [shop.id, 999])), { code: "ALI1688_SHOP_NOT_FOUND" });
    await assert.rejects(batch(row("dup"), row("dup")), { code: "ALI1688_PUBLISH_ACTIVE" });
    assert.equal(service.listPublishTasks({}, 1).length, 0);
    assert.equal(calls, 0);
    const running = batch(row("one"), row("two"));
    await assert.rejects(batch(row("one")), { code: "ALI1688_PUBLISH_ACTIVE" });
    const { tasks } = await running;
    await wait();
    assert.equal(repository.findShopById(shop.id, 1).publish_config.album_used, 8);
    await assert.rejects(service.retryPublishTask(tasks[0].id, 1), { code: "ALI1688_NOT_RETRYABLE" });
    assert.equal(calls, 2);
    const checks = await batch(row("empty"), row("timeout"), row("draft"));
    await wait();
    assert.deepEqual(checks.tasks.map(t => repository.findPublishTask(t.id, 1).status),
      ["unconfirmed", "unconfirmed", "draft"]);
    await assert.rejects(service.retryPublishTask(checks.tasks[0].id, 1), { code: "ALI1688_NOT_RETRYABLE" });
    assert.equal(calls, 5);
  } finally {
    cleanup();
  }
});

test("SKU pricing preserves the minimum for drafts and blocks short stock before queuing live", async () => {
  const { publishBatchSchema } = require("../src/schemas/ali1688.schemas");
  const { db, cleanup } = makeTempDb();
  try {
    const repository = new Ali1688Repository({ db });
    const sent = [];
    const service = new Ali1688Service({
      repository, events: new EventHub(),
      products: { getProduct: () => ({ product_name: "stud", sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] },
        sku: [{ sku_price: "4.24", sku_stock: 1 }] }) },
      shopClient: { ...require("./mock-draft-shop.cjs").mockDraftShop(), async publishOffer(shop, req) {
        sent.push(req.product.min_order);
        return { task_id: req.task_id, draft_id: "222" };
      } }
    });
    const shop = service.upsertShop({ shop_key: "minimum", name: "Test", port: 18071 }, 1);
    repository.updateShopStatus(shop.id, { login_username: "fixture" }, 1);
    const item = { product_platform: "1688", product_platform_id: "stud", min_order: 2, shop_ids: [shop.id] };
    assert.equal(publishBatchSchema.safeParse({ items: [{ ...item, min_order: 0 }] }).success, false);
    const batch = mode => runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.startMultiShopPublish(publishBatchSchema.parse({ mode, confirm: mode === "live", items: [item] }), 1));
    await assert.rejects(batch("live"), { code: "ALI1688_INSUFFICIENT_STOCK" });
    assert.equal(service.listPublishTasks({}, 1).length, 0);
    await batch("draft");
    await Promise.all(service.shopPublishQueues.values());
    assert.deepEqual(sent, [2]);
  } finally {
    cleanup();
  }
});

test("Publisher includes only visible, explicitly selected and available product/shop pairs", async () => {
  const { createPublishDraft, publishPlan } = await import("../../web/src/ali1688/publish.js");
  const draft = createPublishDraft();
  const data = {
    shops: [{ id: 1 }, { id: 2 }],
    products: ["a", "b", "c"].map(platform_id => ({ platform_id, platform: "1688" })),
    publishTasks: [{ status: "running", shop_id: 2, product_platform: "1688", product_platform_id: "a" }]
  };
  const items = () => publishPlan(draft, data).items;
  assert.deepEqual(items(), []);
  draft.targets.set("1688:a", new Set([1, 2, 999]));
  draft.targets.set("1688:b", new Set([2]));
  draft.overrides.set("1688:b", { cat_id: " 987 ", cargo_number: "B2", min_order: " 2 " });
  assert.deepEqual(items().map(i => i.shop_ids), [[1], [2]]);
  draft.scope = "2";
  assert.deepEqual(items(), [{ product_platform: "1688", product_platform_id: "b", product_name: "b",
    cat_id: "987", cargo_number: "B2", min_order: 2, shop_ids: [2] }]);
  draft.scope = "999";
  assert.deepEqual(items(), []);
});
