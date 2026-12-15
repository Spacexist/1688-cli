const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");

const { makeTestConfig } = require("./temporary-config.cjs");

test("Overview static routes, dashboard APIs, and templatized 1688 scraping work end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-overview-http-"));
  const fakeMcpClient = {
    async checkLoginStatus() { return { is_logged_in: true, username: "fixture" }; },
    async scrapeCompany(_shop, payload) {
      return {
        fetched_at: "2026-12-14T22:30:00Z",
        company: {
          company_name: "义乌星映饰品测试店",
          shop_url: payload.company_url,
          location: "浙江金华",
          rep_gmv_30d: "180000"
        },
        products: [
          {
            offer_id: "77889900",
            title: "法式钛钢耳圈",
            price: "7.80",
            image_url: "https://img.alicdn.com/test1.jpg",
            gmt_create: new Date().toISOString().slice(0, 10)
          }
        ],
        stats: { pages_visited: 1 }
      };
    }
  };

  const app = createApp({
    config: makeTestConfig(tmpDir),
    autoBanLoopback: false,
    ali1688McpClient: fakeMcpClient,
    ali1688ProcessManager: null
  });

  const server = http.createServer(app);
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Static HTML & JS/CSS routes
    const ovRes = await fetch(`${baseUrl}/overview`);
    assert.equal(ovRes.status, 200);
    const ovHtml = await ovRes.text();
    assert.match(ovHtml, /星绘空间 · 经营总览/);
    assert.match(ovHtml, /src="\.\/src\/overview\/main\.js/);

    assert.doesNotMatch(ovHtml, /href="\/canvas|进入画布|自由画布/);
    const home = await (await fetch(baseUrl + "/")).text();
    assert.match(home, /StarSpace CLI 下载/);
    assert.match(home, /href="\/cli\/starspace.tgz"/);
    assert.equal(await (await fetch(baseUrl + "/cli")).text(), home);
    const manifest = await (await fetch(baseUrl + "/cli/manifest.json")).json();
    assert.match(await (await fetch(baseUrl + manifest.instructions)).text(), /--help --json/);
    const archive = await fetch(baseUrl + manifest.download);
    assert.match(archive.headers.get("content-disposition"), /attachment.*starspace\.tgz/);
    const bytes = Buffer.from(await archive.arrayBuffer());
    assert.equal(bytes.length, manifest.size);
    assert.equal(require("node:crypto").createHash("sha256").update(bytes).digest("hex"), manifest.sha256);
    for (const url of ["/canvas", "/canvas/", "/canvas.html", "/canvas?board=old", "/overview/"]) {
      const legacy = await fetch(baseUrl + url, { redirect: "manual" });
      assert.equal(legacy.status, 302);
      assert.equal(legacy.headers.get("location"), "/overview");
    }

    for (const asset of [
      "/overview.css",
      "/src/overview/seller.css",
      "/src/overview/views-seller.js",
      "/src/overview/seller.js",
      "/src/overview/main.js",
      "/src/overview/views-dashboard.js",
      "/src/overview/views-sourcing.js",
      "/src/overview/views-shops.js",
      "/src/overview/views-products.js"
    ]) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.equal(r.status, 200, `${asset} should return 200`);
      if (asset.endsWith(".js")) {
        assert.doesNotMatch(await r.text(), /href="\/canvas|data-create-board|\/canvas\/boards|进画布/);
      }
    }

    // 2. Create two tenants with pro features (allow_1688, allow_toolbox) and login
    const authService = app.locals.authService;
    await authService.createUserWithTenantAsync({
      username: "ov_user1",
      password: "Password123!",
      tenantName: "OverviewTenant1",
      planCode: "pro"
    });
    await authService.createUserWithTenantAsync({
      username: "ov_user2",
      password: "Password123!",
      tenantName: "OverviewTenant2",
      planCode: "pro"
    });

    const login = async (username) => {
      const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Device-Fingerprint": `fp-${username}` },
        body: JSON.stringify({ username, password: "Password123!" })
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      return j.data.access_token;
    };

    const tok1 = await login("ov_user1");
    const tok2 = await login("ov_user2");
    const authHeaders = (tok) => ({ Authorization: `Bearer ${tok}`, "Content-Type": "application/json" });

    // 3. Dashboard core APIs respond cleanly
    for (const p of [
      "/api/v1/auth/me",
      "/api/v1/auth/billing?limit=20",
      "/api/v1/auth/usage?range=7d&category=all",
      "/api/v1/workbench?view=summary&limit=20",
      "/api/v1/canvas/boards",
      "/api/v1/canvas/queue",
      "/api/v1/dev3d/schemes"
    ]) {
      const r = await fetch(`${baseUrl}${p}`, { headers: authHeaders(tok1) });
      assert.equal(r.status, 200, `${p} should return 200`);
    }

    // 4. Create shop + templatized competitor scrape + batch run + tenant isolation
    const shopRes = await fetch(`${baseUrl}/api/v1/1688/shops`, {
      method: "POST",
      headers: authHeaders(tok1),
      body: JSON.stringify({ name: "恒光一店", shop_key: "hg1" })
    });
    assert.equal(shopRes.status, 200);
    const shopId = (await shopRes.json()).data.shop.id;
    const cdpRoute = baseUrl+"/api/v1/1688/cdp/cdp-"+shopId;
    const setRoute = (token,ip) => fetch(cdpRoute+"/config",{method:"POST",headers:authHeaders(token),
      body:JSON.stringify({ip,port:9327})});
    const { ShopBrowserRouter } = require("../src/services/ali1688-cdp-router");
    const router = new ShopBrowserRouter(tmpDir);
    app.locals.ali1688.processManager = {router,hasActiveWork:()=>false};
    assert.equal((await setRoute(tok1,"0.0.0.0")).status,400);
    assert.equal((await setRoute(tok2,"127.0.0.1")).status,404);
    const configured = await setRoute(tok1,"127.0.0.2");
    assert.equal(configured.status,200);
    assert.equal((await configured.json()).data.config.port,9327);
    const routes = await fetch(baseUrl+"/api/v1/1688/cdp",{headers:authHeaders(tok1)});
    const route = (await routes.json()).data.routes[0];
    assert.equal(route.id,"cdp-"+shopId);
    assert.equal(route.config.ip,"127.0.0.2");
    await assert.rejects(router.connect({tenant_id:1,id:shopId,cdp:route.config}),{code:"LOGIN_REQUIRED"});
    router.connect = async (shop,interactive)=>{ assert.equal(interactive,true);return {reused:true}; };
    const loginWindow=await fetch(cdpRoute+"/login",{method:"POST",headers:authHeaders(tok1),body:"{}"});
    assert.equal((await loginWindow.json()).data.status,"window_ready");
    app.locals.ali1688.processManager = null;

    const sellerUrl = baseUrl + "/api/v1/1688/shops/" + shopId;
    assert.equal((await fetch(sellerUrl + "/offers")).status, 401);
    assert.equal((await fetch(sellerUrl + "/offers?filter=invalid", { headers: authHeaders(tok1) })).status, 400);
    assert.equal((await fetch(sellerUrl + "/offers", { headers: authHeaders(tok2) })).status, 404);
    assert.equal((await fetch(sellerUrl + "/seller/sync", { method: "POST", headers: authHeaders(tok2) })).status, 404);
    assert.equal((await fetch(baseUrl + "/api/v1/1688/shops/0/seller/sync", { method: "POST", headers: authHeaders(tok1) })).status, 400);
    const summary = await fetch(baseUrl + "/api/v1/1688/seller/overview", { headers: authHeaders(tok1) });
    assert.equal(summary.status, 200);
    assert.deepEqual((await summary.json()).data.shops, []);

    app.locals.ali1688.sellerFetcher = async () => ({
      groups: { shipping: 2, urgent: 0 },
      items: [{ offer_id: "3001", product: { title: "样品", stock: 6 }, metrics: { exposure: 2, gmv: 0 } }]
    });
    const beforeLogin = await fetch(sellerUrl + "/seller/sync", { method: "POST", headers: authHeaders(tok1), body: "{}" });
    assert.equal(beforeLogin.status, 409);
    const identity = await fetch(sellerUrl + "/status", { headers: authHeaders(tok1) });
    const verified = (await identity.json()).data.shop;
    assert.equal(verified.login_username, "fixture");
    assert.ok(verified.verified_at);
    const synced = await fetch(sellerUrl + "/seller/sync", { method: "POST", headers: authHeaders(tok1), body: "{}" });
    assert.equal(synced.status, 200);
    assert.equal((await synced.json()).data.updated, 1);
    const items = await fetch(sellerUrl + "/offers?filter=unconverted", { headers: authHeaders(tok1) });
    assert.equal((await items.json()).data.items[0].offer_id, "3001");
    const other = await fetch(baseUrl + "/api/v1/1688/seller/overview", { headers: authHeaders(tok2) });
    assert.deepEqual((await other.json()).data.shops, []);

    const createTplRes = await fetch(`${baseUrl}/api/v1/1688/scrape-templates`, {
      method: "POST",
      headers: authHeaders(tok1),
      body: JSON.stringify({
        name: "星映耳饰模板",
        category: "耳饰",
        company_url: "xingying.1688.com",
        shop_id: shopId,
        max_pages: 2,
        max_products: 20,
        include_details: false,
        ingest_to_pool: true
      })
    });
    assert.equal(createTplRes.status, 201);
    const tplId = (await createTplRes.json()).data.template.id;

    // Tenant 2 cannot see or edit Tenant 1's template
    const t2List = await (await fetch(`${baseUrl}/api/v1/1688/scrape-templates`, { headers: authHeaders(tok2) })).json();
    assert.equal(t2List.data.templates.length, 0);
    const t2Patch = await fetch(`${baseUrl}/api/v1/1688/scrape-templates/${tplId}`, {
      method: "PATCH",
      headers: authHeaders(tok2),
      body: JSON.stringify({ name: "越权修改" })
    });
    assert.equal(t2Patch.status, 404);

    // Run batch template scrape & poll until completion
    const runRes = await fetch(`${baseUrl}/api/v1/1688/scrape-templates/run-batch`, {
      method: "POST",
      headers: authHeaders(tok1),
      body: JSON.stringify({ template_ids: [tplId] })
    });
    assert.equal(runRes.status, 202);

    let jobsJson = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 120));
      jobsJson = await (await fetch(`${baseUrl}/api/v1/1688/scrape-jobs?limit=10`, { headers: authHeaders(tok1) })).json();
      if (jobsJson.data.jobs[0]?.status !== "running") break;
    }
    assert.equal(jobsJson.data.jobs.length, 1);
    assert.equal(jobsJson.data.jobs[0].status, "succeeded");
    assert.equal(jobsJson.data.jobs[0].products.length, 1);

    const companiesJson = await (await fetch(`${baseUrl}/api/v1/1688/companies`, { headers: authHeaders(tok1) })).json();
    assert.equal(companiesJson.data.companies.length, 1);
    assert.equal(companiesJson.data.companies[0].company_name, "义乌星映饰品测试店");

    const coProdsJson = await (await fetch(`${baseUrl}/api/v1/1688/companies/${companiesJson.data.companies[0].id}/products`, { headers: authHeaders(tok1) })).json();
    assert.equal(coProdsJson.data.products.length, 1);
    assert.equal(coProdsJson.data.products[0].offer_id, "77889900");

    // Save product to workbench pool and verify summary view
    const saveProdRes = await fetch(`${baseUrl}/api/v1/canvas/products/save`, {
      method: "POST",
      headers: authHeaders(tok1),
      body: JSON.stringify({
        platform: "temu",
        product_name: "法式钛钢耳圈",
        product_category: "耳饰",
        sku: [{ SubSku1: "款式:银色", sku_price: "19.90", sku_stock: 100, sku_weight: 25 }]
      })
    });
    assert.ok(saveProdRes.status === 200 || saveProdRes.status === 201);

    const wbAfter = await (await fetch(`${baseUrl}/api/v1/workbench?view=summary&limit=20`, { headers: authHeaders(tok1) })).json();
    assert.equal(wbAfter.data.summary.total, 2);
    assert.equal(wbAfter.data.records[1].platform, "1688");
    assert.equal(wbAfter.data.records[0].platform, "temu");

    const delRes = await fetch(`${baseUrl}/api/v1/1688/scrape-templates/${tplId}`, {
      method: "DELETE",
      headers: authHeaders(tok1)
    });
    assert.equal(delRes.status, 200);
  } finally {
    await lifecycle.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});
