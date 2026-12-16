const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");

const listen = async server => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
};

async function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-business-"));
  const calls = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
  const sha = createHash("sha256").update(png).digest("hex");
  const client={
    ...require("./mock-draft-shop.cjs").mockDraftShop(),
    checkLoginStatus:async()=>({is_logged_in:true,username:"test"}),
    async scrapeCompany(shop,body) {
      calls.push({path:"/api/v1/company/scrape",body});
      return {company:{company_name:"Fixture",shop_url:body.company_url},
        products:[{offer_id:"77889900",title:"银戒指",image_url:"https://img.alicdn.com/example.png",
          sku_rows:[{sku_id:"variant",subSku1:"银",price:"83.23",stock:"31"}]}]};
    },
    async publishOffer(shop, body, assets) {
      calls.push({path:"/api/v1/offer/publish",body,image:assets?.get(sha)?.buffer});
      if (body.product.title==="reject" || body.product.title==="live reject" && body.mode==="live")
        throw Object.assign(Error("rejected"),{code:"PUBLISH_FORM_INVALID",statusCode:422});
      if (body.product.title==="mismatch") return {task_id:"wrong",draft_id:"345"};
      if (body.product.title==="uncertain") throw Object.assign(Error("disconnected"),{uncertain:true});
      return {task_id:body.task_id,...(body.mode==="live"?{offer_id:"123",status:"pending_review"}:{draft_id:"456"})};
    }
  };
  const app = createApp({ config: makeTestConfig(tmp), autoBanLoopback: false, ali1688ShopClient: client, ali1688ProcessManager: null });
  const server = http.createServer(app);
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
  const base = await listen(server);
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const wait = async () => {
    const svc = app.locals.ali1688;
    // The isolated Chrome fixture runs a full browser form and receipt readback.
    // Give it the same allowance as the production-run fixture on shared CI machines.
    const attempts = 200;
    for (let i = 0; i < attempts && (svc.hasActiveWork() || svc.shopPublishQueues.size); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(svc.runningJobs.size + svc.shopPublishQueues.size, 0);
  };
  async function actor(username, scopes = ["*"]) {
    const password = "Temporary1!";
    await app.locals.authService.createUserWithTenantAsync({ username, password, planCode: "pro", tenantName: username });
    const login = await fetch(base + "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, device_fingerprint: "fp-" + username }) });
    const auth = { Authorization: "Bearer " + (await login.json()).data.access_token };
    const api = async (path, body, status = 200, method = body ? "POST" : "GET") => {
      const resp = await fetch(base + "/api/v1/" + path, { method, headers: { ...auth, "Content-Type": "application/json" },
        body: body && JSON.stringify(body) });
      const result = await resp.json();
      assert.equal(resp.status, status, path + " " + JSON.stringify(result.error));
      return result.data || result.error;
    };
    const shop = (await api("1688/shops", { name: username })).shop.id;
    await api("1688/shops/" + shop + "/status");
    const key = (await api("auth/api-tokens", { name: "test", scopes }, 201)).plaintext_key;
    const cli = async (name, args, error = false) => {
      const result=await require("../../cli/local-commands.cjs").makeLocalCommands({STARSPACE_URL:base,STARSPACE_TOKEN:key})(name,args);
      assert.equal(result.isError, error, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    const upload = async () => {
      const res = await fetch(base + "/api/v1/cache/assets", { method: "POST", headers: { ...auth,
        "Content-Type": "image/png", "X-Image-Sha256": sha, "X-Image-Bytes": String(png.length) }, body: png });
      assert.equal(res.status, 200);
      return (await res.json()).data.image_url;
    };
    return { api, cli, shop, upload, bridgeEnv: { STARSPACE_URL: base, STARSPACE_TOKEN: key, STARSPACE_ASSET_DIR: tmp } };
  }
  return { app, actor, calls, wait, png };
}

test("Local CLI product folder and template snapshot prepare a versioned product without a shop submission", async t => {
  const { actor, calls, png } = await setup(t);
  const a = await actor("folder_owner");
  const root = a.bridgeEnv.STARSPACE_ASSET_DIR;
  const snapshot = path.join(root, "templates.json");
  fs.writeFileSync(snapshot, JSON.stringify({ category_id: "1037271", groups: [{ name: "基础", category_id: "1037271", templates: [
    { subject: "铜钛", comps: { title: "F136 外螺纹", catProp: { material: { text: "G23" } } } }
  ] }, { type: "description-smartdesign", category_id: "0", templates: [{ subject: "详情", comps: {} }] }] }));
  fs.writeFileSync(path.join(root, "耳钉.png"), png);
  fs.writeFileSync(path.join(root, "商品资料.json"), JSON.stringify({
    cargo_number: "F-00221", product_name: "耳钉", category_id: "1037271", min_order: 2,
    sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] },
    gallery: ["耳钉.png"], sku: [{ sku_price: 4.24, sku_stock: 1, sku_image: "耳钉.png" }]
  }));
  const { makeLocalCommands } = require("../../cli/local-commands.cjs");
  const bridge = makeLocalCommands({ ...a.bridgeEnv, STARSPACE_TEMPLATE_FILE: snapshot });
  const call = async (name,args)=>(await bridge(name,args)).structuredContent;
  const templates = await call("local_list_publish_templates", { category_id: "1037271" });
  assert.match(templates.templates[0].warnings[0], /F136.*G23/);
  assert.equal(templates.templates.length, 2);
  const {snapshotChoices} = await import("../../web/src/studio/listing-import.js");
  const local = {...templates,shop:"S",captured:"2026-12-15"};
  assert.throws(()=>snapshotChoices(local,"other","1037271"));
  assert.throws(()=>snapshotChoices(local,"S","777"));
  assert.deepEqual(snapshotChoices(local,"S","1037271")[0].fields,{title:"F136 外螺纹","attr.material":"G23"});
  assert.deepEqual((await call("local_list_publish_templates", { category_id: "777" })).templates, []);
  const prepare = expected_version => call("local_prepare_product", { shop_ids: [a.shop], expected_version });
  const initial = await prepare(0);
  assert.equal(initial.saved, true, JSON.stringify(initial));
  assert.equal(initial.attached, 1);
  assert.equal(initial.preflight.can_queue_draft, true);
  assert.equal(initial.preflight.can_queue_live, false);
  assert.equal((await prepare(0)).code, "PRODUCT_VERSION_CONFLICT");
  assert.equal((await prepare(1)).targets.products[0].version, 2);
  assert.equal(calls.length, 0);
});

test("CLI-only operator attaches originals, patches canvas, preflights and recovers one draft", async t => {
  const { actor, calls, app, wait, png } = await setup(t);
  const a = await actor("operator_one");
  const b = await actor("operator_two", ["cli:invoke", "ali1688:read"]);
  const { makeLocalCommands } = require("../../cli/local-commands.cjs");
  const bridge = makeLocalCommands(a.bridgeEnv);
  const run=bridge;
  const tools=await bridge("list");
  for (const name of ["local_attach_image", "products_get_detail", "ali1688_prepare_publish", "ali1688_publish_batch"]) {
    assert.ok(tools.find(tool => tool.name === name)?.inputSchema.required.length);
  }
  assert.ok(!(await makeLocalCommands(b.bridgeEnv)("list")).some(t => t.name === "local_attach_image"));
  fs.writeFileSync(path.join(a.bridgeEnv.STARSPACE_ASSET_DIR, "耳钉.png"), png);
  assert.equal((await run("local_attach_image", { file: "../secret.png" })).isError, true);
  const attached = (await run("local_attach_image", { file: "耳钉.png" })).structuredContent;
  assert.equal(attached.bytes, png.length, JSON.stringify(attached));
  const { board } = await a.cli("canvas_create_board", { title: "耳钉" });
  const key = { board_id: board.id, version: board.version };
  const edit = { ...key, add: [{ id: "img", type: "image", img: attached.image_url, x: 80, y: 90 },
    { id: "prompt", type: "prompt", prompt: "耳钉", x: 330, y: 90 }], connect: [{ from: "img", to: "prompt" }] };
  const patched = await a.cli("canvas_patch_board", edit);
  assert.equal(patched.edges, 1);
  assert.equal((await a.cli("canvas_patch_board", edit, true)).code, "CANVAS_VERSION_CONFLICT");
  await a.cli("canvas_patch_board", { ...key, version: patched.version, connect: [{ from: "prompt", to: "img" }] }, true);
  await a.cli("canvas_patch_board", { ...key, version: patched.version, update: [{ id: "prompt", x: 400 }] });
  const graph = (await a.cli("canvas_get_board", { board_id: board.id })).graph;
  assert.deepEqual(graph.nodes.map(n => n.x), [80, 400]);
  const { shop } = await a.cli("ali1688_create_shop", { name: "测试店" });
  await b.cli("ali1688_update_shop_config", { shop_id: shop.id, patch: { freight_template: "X" } }, true);
  const config = await a.cli("ali1688_update_shop_config", { shop_id: shop.id, patch: { freight_template: "中通" } });
  assert.equal(config.shop.publish_config.freight_template, "中通");
  assert.ok(!tools.some(t=>t.name==="ali1688_get_login_qr"));
  await a.cli("ali1688_get_shop_status", { shop_id: shop.id });
  const product = (await a.cli("canvas_save_product_draft", { platform: "1688", product_name: "耳钉",
    sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, main_image_url: attached.image_url, sku: [{ sku_price: "4.24", sku_stock: 1 }] })).product;
  const targets = { shop_ids: [shop.id], products: [{ platform: "1688", platform_id: product.platform_id,
    version: product.version, min_order: 2, cargo_number: "F-00221" }] };
  const check = await a.cli("ali1688_prepare_publish", targets);
  assert.equal(check.can_queue_draft, true);
  assert.equal(check.can_queue_live, false);
  assert.equal(check.items[0].live_only_blockers[0].code, "ALI1688_INSUFFICIENT_STOCK");
  assert.equal(calls.length, 0);
  const submission = { ...targets, request_key: "same-draft" };
  const sent = await a.cli("ali1688_publish_batch", { ...submission, wait_seconds: 5 });
  assert.equal(sent.delivery.counts.drafts, 1);
  assert.match(sent.delivery.items[0].draft_url, /offerDraftId=456$/);
  assert.equal(sent.delivery.items[0].url, null);
  await wait();
  const repeated = await a.cli("ali1688_publish_batch", submission);
  assert.equal(repeated.batch_id, sent.batch_id);
  assert.equal(repeated.replayed, true);
  assert.equal(repeated.tasks[0].draft_id, "456");
  const mismatch = await a.cli("ali1688_publish_batch", { ...submission, shop_ids: [a.shop] }, true);
  assert.equal(mismatch.code, "ALI1688_REQUEST_CONFLICT");
  const done = await a.cli("ali1688_reconcile_publish_batch", { batch_id: sent.batch_id });
  assert.equal(done.counts.drafts, 1);
  assert.equal(done.checks[0].stage, "draft_verified");
  assert.deepEqual(calls[0].image, png);
  assert.equal(calls.length, 1);
});

test("competitor CLI and overview share schedules, incremental receipts and per-tenant history", async t => {
  const { app, actor, wait } = await setup(t);
  const a = await actor("watch_one"), b = await actor("watch_two");
  const reader = await actor("watch_reader", ["cli:invoke","ali1688:read"]);
  const input = { name: "竞对", shop_id: a.shop, company_url: "sample.1688.com", interval_hours: 1 };
  assert.equal((await reader.cli("ali1688_add_competitor", input, true)).code, "SCOPE_INSUFFICIENT");
  await a.cli("ali1688_add_competitor", { ...input, shop_id: null }, true);
  assert.equal((await a.cli("ali1688_list_competitors", {})).competitors.length, 0);
  const { competitor: first } = await a.cli("ali1688_add_competitor", input);
  const id = first.id;
  assert.equal(first.interval_hours, 1);
  assert.equal((await a.api("1688/scrape-templates")).templates[0].id, id);
  assert.deepEqual((await b.cli("ali1688_list_competitors", {})).competitors, []);
  await b.cli("ali1688_remove_competitor", { id }, true);
  await b.cli("ali1688_update_competitor", { id, patch: {name:"no"} }, true);
  const { competitor } = await a.cli("ali1688_update_competitor", { id, patch: {name:"耳饰上新"} });
  assert.equal(competitor.company_url, first.company_url);
  const service = app.locals.ali1688;
  const now = Date.parse(competitor.next_at);
  const tick = ts => service.checkDueCompetitor(app.locals.authService, ts);
  const date = days => new Date(Date.now()+8*3600000-86400000*days).toISOString().slice(0,10);
  const item = (offer_id, days) => ({ offer_id, title: "耳饰"+offer_id, gmt_create: days===null ? "" : date(days) });
  let rows = [item("1001",6),item("1002",7),item("1001",6)];
  service.shopClient.scrapeCompany = async () => ({
    company: { shop_url: first.company_url, company_name: "竞对" }, products: rows
  });
  assert.equal(await tick(now-1),null);
  const initial = await tick(now);
  assert.ok(initial?.job);
  assert.equal(await tick(now),null);
  await wait();
  const job = (await a.cli("ali1688_get_scrape_job", { job_id: initial.job.id })).job;
  await b.cli("ali1688_get_scrape_job", { job_id: initial.job.id }, true);
  assert.equal(job.progress.scheduled,true);
  assert.equal(job.progress.baseline,true);
  assert.equal(job.progress.ingested_count,2);
  const company_id = job.company_id;
  const history = q => a.cli("ali1688_get_company_products", { company_id,...q });
  const firstItem = job.products[0];
  const product = { platform:"1688", platform_id:firstItem.platform_id };
  await a.cli("canvas_save_product_draft", { ...product, version:firstItem.version, product_name:"保留人工改名" });
  rows = [item("1001",6),item("1003",0),item("1004",null)];
  const { jobs } = await a.cli("ali1688_check_competitors", { template_ids:[id,id] });
  assert.equal(jobs.length,1);
  await wait();
  const second = (await a.api("1688/scrape-jobs/"+jobs[0].id)).job;
  assert.equal(second.progress.new_count,2);
  assert.equal(second.progress.skipped_count,1);
  assert.equal((await a.cli("products_get_detail", product)).product.product_name,"保留人工改名");
  assert.equal((await history({view:"history"})).total,4);
  assert.equal((await history({view:"new"})).total,2);
  assert.equal((await history({days:1})).total,1);
  assert.equal((await history({days:7})).total,2);
  assert.equal((await history({days:30})).total,3);
  assert.equal((await history({days:30})).unknown_dates,1);
  await b.cli("ali1688_get_company_products", { company_id,view:"history" },true);
  const path = "1688/companies/"+company_id+"/products";
  assert.equal((await a.api(path+"?days=7")).total,2);
  await a.api(path+"?days=0",null,400);
  await a.cli("ali1688_remove_competitor",{id});
  assert.equal(await tick(now+7200000),null);
  assert.equal((await history({view:"history"})).total,4);
  assert.equal((await a.cli("products_get_detail",product)).product.product_name,"保留人工改名");
});

test("web competitor watch checks device revocation before scheduled execution", async t => {
  const { app, actor, wait } = await setup(t);
  const { api,shop } = await actor("watch_web");
  const {template} = await api("1688/scrape-templates", {
    shop_id:shop, company_url:"test.1688.com", name:"test", interval_hours:6, ingest_to_pool:false
  },201);
  const tick = now => app.locals.ali1688.checkDueCompetitor(app.locals.authService, now);
  assert.ok((await tick(Date.parse(template.next_at)))?.job);
  await wait();
  const w = app.locals.db.prepare("SELECT * FROM ali1688_competitor_watch WHERE template_id=?").get(template.id);
  const {device} = JSON.parse(w.actor_json);
  app.locals.db.prepare("UPDATE user_devices SET revoked_at=? WHERE id=?").run(new Date().toISOString(),device);
  assert.equal(await tick(Date.parse(w.next_at)),null);
  assert.equal(app.locals.db.prepare("SELECT COUNT(*) n FROM ali1688_scrape_jobs").get().n,1);
});

test("competitor frontend renders interval settings, date ranges and cancellation", async () => {
  const { store } = await import("../../web/src/overview/store.js");
  const {renderScrapeTemplateModal,renderSourcingView} = await import("../../web/src/overview/views-sourcing.js");
  const tpl = {id:2, name:"耳饰", company_url:"https://sample.1688.com/", interval_hours:6};
  store.scrapeTemplates=[tpl];
  store.activeCompany={ id:1, company_name:"耳饰" };
  store.companies=[store.activeCompany];
  assert.match(renderScrapeTemplateModal(tpl),/value="6" selected/);
  const view=renderSourcingView();
  for(const term of ["取消关注","本次新增","近 7 天","近 30 天","全部历史","每 6 小时"]) assert.ok(view.includes(term),term);
});

test("CLI job pagination keeps the authenticated tenant, maps scrape options and honours preview", async t => {
  const { actor, wait, calls } = await setup(t);
  const a = await actor("first_owner"), b = await actor("other_owner");
  for (const u of [a,b,b]) {
    await u.cli("ali1688_scrape_company", { shop_id: u.shop, company_url: "https://sample.1688.com/",
      limit: 1, include_detail: true, import_to_products: false });
    await wait();
  }
  assert.equal(calls[0].body.max_products, 1);
  assert.equal(calls[0].body.include_details, true);
  assert.equal((await a.cli("products_list_summary", {})).records.length, 0);
  for (const limit of [1, 2, 30]) {
    const result = await a.cli("ali1688_list_scrape_jobs", { limit });
    assert.deepEqual(result.jobs.map(j => j.shop_id), [a.shop]);
  }
  assert.equal((await b.cli("ali1688_list_scrape_jobs", { limit: 1 })).jobs.length, 1);
  assert.equal((await b.cli("ali1688_list_scrape_jobs", {})).jobs.length, 2);
});

test("CLI and HTTP share lossless draft edits, explicit zero, empty arrays and atomic version checks", async t => {
  const { actor, app } = await setup(t);
  const { api, cli } = await actor("draft_owner");
  const product = { platform: "1688", product_name: "Ring", sku: [{ sku_price: "83.23", sku_stock: 31, SubSku1: "款式:银" }],
    attributes_json: [{ name: "材质", value: "银" }], listing_json: { description: "details", bullet_points: ["A"] } };
  const first = (await cli("canvas_save_product_draft", product)).product;
  const id = { platform: "1688", platform_id: first.platform_id };
  const read = async () => (await api("products/1688/" + id.platform_id)).product;
  const patch = { ...id, version: first.version, product_name: "New" };
  const second = (await cli("canvas_save_product_draft", patch)).product;
  assert.equal(second.product_name, "New");
  assert.equal(second.sku[0].sku_price, "83.23");
  assert.equal(second.sku[0].sku_stock, 31);
  assert.deepEqual(second.attributes_json, product.attributes_json);
  assert.equal(second.listing_json.description, "details");
  assert.equal((await cli("canvas_save_product_draft", { ...patch, wrongSKU: [] }, true)).code, "CAPABILITY_VALIDATION_ERROR");
  await api("canvas/products/save", patch, 409);
  await api("canvas/products/save", { ...id, product_name: "old" }, 409);
  const changeStock = sku_stock => ({ ...id, version: 2, sku: [{ sku_id: second.sku[0].sku_id, sku_stock }] });
  await api("canvas/products/save", changeStock(-1), 400);
  await api("canvas/products/save", changeStock(1.5), 400);
  const zero = (await api("canvas/products/save", { ...changeStock(0), attributes_json: [] })).product;
  assert.equal(zero.sku[0].sku_price, "83.23");
  assert.equal(zero.sku[0].SubSku1, second.sku[0].SubSku1);
  assert.equal(zero.sku[0].sku_stock, 0);
  assert.deepEqual(zero.attributes_json, []);
  const cleared = await cli("canvas_save_product_draft", { ...id, version: 3, sku: [] });
  assert.deepEqual(cleared.product.sku, []);
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const images = app.locals.images;
  const cache = images.cacheEditableRecordImages.bind(images);
  images.cacheEditableRecordImages = async record => {
    if (record.product_name === "late") { started.resolve(); await gate.promise; }
    return cache(record);
  };
  const late = api("canvas/products/save", { ...id, version: 4, product_name: "late" }, 409);
  await started.promise;
  await api("canvas/products/save", { ...id, version: 4, product_name: "winner" });
  gate.resolve();
  await late;
  assert.equal((await read()).product_name, "winner");
  await api("products/1688/" + id.platform_id, null, 200, "DELETE");
  await api("canvas/products/save", { ...id, version: 5, product_name: "late" }, 409);
  await api("products/1688/" + id.platform_id, undefined, 404);
});

async function approveDraft(cli, shop) {
  const center = await cli("ali1688_delivery_center", {shop_id:shop});
  const {task_id,final_digest} = center.items[0];
  await cli("ali1688_review_listing", {shop_id:shop,request_key:"approve-" + task_id,
    rows:[{task_id,final_digest,decision:"approved"}]});
}

test("Company scrape → stored ID → product edit → multipart draft → confirmed live receipt", async t => {
  const { app, actor, calls, wait, png } = await setup(t);
  const { api, cli, shop, upload } = await actor("seller_owner");
  const scrape = () => cli("ali1688_scrape_company", { shop_id: shop, company_url: "https://example.1688.com/" });
  await scrape();
  await wait();
  const job = (await cli("ali1688_list_scrape_jobs", {})).jobs[0];
  assert.equal(job.progress.ingested_count, 1);
  const pid = job.products[0].platform_id;
  assert.ok(pid && pid !== job.products[0].offer_id);
  await scrape();
  await wait();
  const list = await api("workbench?view=summary&limit=50");
  assert.equal(list.summary.total, 1);
  assert.equal(String(list.records[0].platform_id), pid);
  assert.equal(list.records[0].sku_count, 1);
  assert.equal(list.records[0].gallery_count, 1);
  const id = { platform: "1688", platform_id: pid };
  const image = await upload();
  const edited = (await api("canvas/products/save", { ...id, version: list.records[0].version,
    sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, cargo_number: "Fixture-100", unit: "只", min_order: 2, process:"镀银", packed_weight_g:6,
    product_name: "Edited", attributes_json: [{ name: "材质", value: "925银" }], gallery_image_urls: [image], listing_json: { description: "shop details" } })).product;
  await api("canvas/products/save", { platform: "temu", product_name: "Other" }, 201);
  await api("canvas/products/save", { platform: "1688", product_name: "Other 1688" }, 201);
  const page = await cli("products_list_summary", { platform: "1688", limit: 1, page: 2 });
  assert.equal(String(page.records[0].platform_id), pid);
  assert.equal(page.pagination.total, 2);
  const args = { products: [{ ...id, version: edited.version }], shop_ids: [shop] };
  const draft = await cli("ali1688_publish_batch", args);
  await wait();
  const last = async () => (await api("1688/publish-tasks")).tasks[0];
  const checked = await last();
  assert.equal(checked.draft_id, "456", JSON.stringify(checked));
  assert.equal(checked.stage, "draft_verified", JSON.stringify(checked.draft_check));
  const sent = calls.at(-1);
  assert.equal(sent.body.task_id, draft.tasks[0].id);
  assert.equal(sent.body.product.listing_json.description, "shop details");
  assert.equal(sent.body.product.sku[0].sku_price, "83.23");
  assert.equal(Number(sent.body.product.sku[0].sku_stock), 31);
  assert.deepEqual(sent.image, png);
  assert.ok(!JSON.stringify(await last()).includes(png.toString("base64")));
  const live = { ...args, mode: "publish" };
  assert.equal((await cli("ali1688_publish_batch", live, true)).code, "EXTERNAL_ACTION_CONFIRMATION_REQUIRED");
  const items = [{ product_platform: "1688", product_platform_id: pid, shop_ids: [shop] }];
  await api("1688/publish/batch", { mode: "live", items }, 403);
  await api("1688/publish/batch", { mode: "draft", items:[{...items[0],existing_draft_id:checked.draft_id}] }, 202);
  await wait();
  assert.equal((await last()).draft_check.source, "existing");
  assert.equal(calls.filter(c => c.path === "/api/v1/offer/publish").length, 1);
  await upload();
  assert.equal((await cli("ali1688_publish_batch", { ...live, confirm:true },true)).code,"LISTING_APPROVAL_REQUIRED");
  await approveDraft(cli,shop);
  const receipt = await cli("ali1688_publish_batch", { ...live, confirm: true });
  await wait();
  assert.equal((await last()).offer_id, "123");
  assert.equal(calls.at(-1).body.mode, "live");
  assert.equal(calls.at(-1).body.draft_id,"456");
  assert.equal(calls.at(-1).body.confirm, true);
  assert.equal((await last()).status, "submitted");
});

test("Publication retries use corrected data and never replay unknown results", async t => {
  const { actor, calls, wait } = await setup(t);
  const { api, cli, shop } = await actor("publish_owner");
  const save = async (title, id) => (await api("canvas/products/save", {
    platform: "1688", product_name: title, sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, sku:[{sku_price:"3.50",sku_stock:2}], ...(id ? { platform_id: id, version: 1 } : {})
  }, id ? 200 : 201)).product;
  const last = async () => (await api("1688/publish-tasks")).tasks[0];
  for (const title of ["reject", "mismatch", "uncertain"]) {
    const p = await save(title);
    const items = [{ product_platform: "1688", product_platform_id: p.platform_id, shop_ids: [shop], min_order: 2 }];
    await api("1688/publish/batch", { items }, 202);
    await wait();
    const task = await last();
    const retry = "1688/publish-tasks/" + task.id + "/retry";
    if (title === "reject") {
      assert.equal(task.status, "failed");
      await save("fixed", p.platform_id);
      const input = { mode: "publish", version: 2, task_id: task.id };
      assert.equal((await cli("ali1688_retry_publish_task", input, true)).code, "EXTERNAL_ACTION_CONFIRMATION_REQUIRED");
      assert.equal((await cli("ali1688_retry_publish_task", { ...input, confirm: true }, true)).code, "ALI1688_MODE_MISMATCH");
      await cli("ali1688_retry_publish_task", { ...input, mode: "draft" });
      await wait();
      assert.equal(calls.at(-1).body.product.title, "fixed");
      assert.equal(calls.at(-1).body.product.min_order, 2);
      assert.equal((await last()).status, "draft");
    } else {
      assert.equal(task.status, "unconfirmed");
      await api(retry, {}, 409);
    }
  }
  assert.equal(calls.length, 4);
});

test("Scrape receipts report partial ingestion and do not turn failed writes into successes", async t => {
  const { actor, app, wait } = await setup(t);
  const { api, shop } = await actor("collector");
  const service = app.locals.ali1688;
  let failAll = false;
  service.shopClient.scrapeCompany = async () => ({
    company: { shop_url: "https://fixture.1688.com", company_name: "Two products" },
    products: [{ offer_id: failAll ? "102" : "100", title: "First" }, { offer_id: "101", title: "Second" }]
  });
  const collect = service.collection.collect.bind(service.collection);
  service.collection.collect = async (...args) => {
    if (failAll || args[0].source_data.offerId === "101") throw new Error("fixture storage failure");
    return collect(...args);
  };
  for (const expected of ["partial", "failed"]) {
    const { job } = await api("1688/company/scrape", { shop_id: shop, company_url: "https://fixture.1688.com" }, 202);
    await wait();
    const { job: result } = await api("1688/scrape-jobs/" + job.id);
    assert.equal(result.status, expected);
    assert.equal(result.progress.ingested_count, failAll ? 0 : 1);
    assert.equal(result.progress.failed_count, failAll ? 2 : 1);
    assert.equal(result.products[1].platform_id, undefined);
    assert.equal(result.products[1].ingest_error, "COLLECTION_FAILED");
    failAll = true;
  }
});

test("HTTP live retry requires fresh confirmation, and assets cannot be taken from another workspace", async t => {
  const { actor, wait, calls } = await setup(t);
  const a = await actor("asset_source"), b = await actor("asset_target");
  const url = await a.upload();
  const { product } = await b.api("canvas/products/save", { platform: "1688", product_name: "Other", gallery_image_urls: [url] }, 201);
  const body = { mode: "live", confirm: true, items: [{ product_platform: "1688", product_platform_id: product.platform_id, shop_ids: [b.shop] }] };
  await b.api("1688/publish/batch", body, 400);
  assert.equal(calls.length, 0);
  const sku = [{ sku_price: "1.20", sku_stock: 11 }];
  const saved = await a.api("canvas/products/save", { platform: "1688", sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, product_name: "live reject", cargo_number:"X", process:"镀银", packed_weight_g:6, unit:"只", min_order:1, gallery_image_urls: [url], sku }, 201);
  body.items[0] = { ...body.items[0], product_platform_id: saved.product.platform_id, shop_ids: [a.shop] };
  await a.api("1688/publish/batch",{...body,mode:"draft"},202);
  await wait();
  await approveDraft(a.cli,a.shop);
  await a.upload();
  const queued = await a.api("1688/publish/batch", body, 202);
  await wait();
  const path = "1688/publish-tasks/" + queued.tasks[0].id + "/retry";
  await a.api(path, {}, 403);
  assert.equal(calls.length, 2);
  await a.api(path,{version:1,confirm:true},202);
  await wait();
  assert.equal(calls.length,3);
  await a.api("canvas/products/save", { platform: "1688", platform_id: saved.product.platform_id, version: 1, product_name: "fixed" });
  await a.upload();
  await a.api(path, { version: 2, confirm: true }, 409);
  assert.equal(calls.length,3);
});

test("seller CLI only delivers after a later, same-tenant, same-shop, exact-ID listing check", async t => {
  const { app, actor, wait, calls } = await setup(t);
  const a = await actor("seller_one");
  const b = await actor("seller_two", ["cli:invoke", "ali1688:read"]);
  const c = await actor("seller_three", ["cli:invoke", "ali1688:traffic"]);
  const other = (await a.api("1688/shops", { name: "second shop" })).shop.id;
  let id = "123", status = "上架中";
  app.locals.ali1688.sellerFetcher = async () => ({
    groups: { shipping: 2, valid: 18 },
    items: [{ offer_id: id, product: { title: "样品", list_filter: "all", status, stock: 2 }, metrics: { exposure: 0 } }]
  });
  const sync = shop_id => a.cli("ali1688_sync_seller", { shop_id });
  for (const u of [b,c]) {
    assert.equal((await u.cli("ali1688_sync_seller", { shop_id: u.shop }, true)).code, "SCOPE_INSUFFICIENT");
  }
  await sync(a.shop);
  const p = (await a.cli("canvas_save_product_draft", { platform: "1688", sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, product_name: "样品", cargo_number:"Y", process:"镀银", packed_weight_g:6, unit:"只", min_order:2,
    sku: [{ sku_price: "11.80", sku_stock: 3 }], main_image_url: await a.upload() })).product;
  const args = { products: [{ platform: "1688", platform_id: p.platform_id, version: p.version, min_order: 2 }],
    shop_ids: [a.shop], mode: "publish", confirm: true };
  const short = await a.cli("ali1688_publish_batch", { ...args, products: [{ ...args.products[0], min_order: 4 }] }, true);
  assert.equal(short.code, "ALI1688_INSUFFICIENT_STOCK");
  let checks = 0;
  const fetchPage = app.locals.ali1688.sellerFetcher;
  app.locals.ali1688.sellerFetcher = async () => { checks++; throw new Error("shop offline"); };
  await a.cli("ali1688_publish_batch",{...args,mode:"draft"});
  await wait();
  await approveDraft(a.cli,a.shop);
  await a.upload();
  calls.length = 0;
  const { batch_id } = await a.cli("ali1688_publish_batch", { ...args, verify_after_submit: true });
  await wait();
  assert.equal(checks, 1);
  assert.equal(calls.at(-1).body.product.min_order, 2);
  const offline = await a.cli("ali1688_reconcile_publish_batch", { batch_id });
  assert.equal(offline.checks[0].synced, false);
  assert.equal(offline.counts.verified, 0);
  assert.equal(calls.length, 1);
  app.locals.ali1688.sellerFetcher = fetchPage;
  const delivery = () => a.cli("ali1688_get_publish_delivery", { batch_id });
  const pending = await delivery();
  assert.equal(pending.items[0].status, "submitted");
  assert.equal(pending.items[0].url, null);
  assert.equal(pending.counts.pending, 1);
  assert.equal((await a.cli("ali1688_publish_batch", args, true)).code, "ALI1688_PUBLISH_ACTIVE");
  assert.equal((await b.cli("ali1688_get_publish_delivery", { batch_id }, true)).code, "PUBLISH_BATCH_MISSING");
  const path = "1688/publish-batches/" + batch_id + "/delivery";
  await b.api(path, null, 404);
  await b.api("1688/shops/" + a.shop + "/offers/123", null, 404);
  await sync(other);
  assert.equal((await delivery()).counts.verified, 0);
  id = "1234";
  await sync(a.shop);
  assert.equal((await delivery()).counts.verified, 0);
  id = "123"; status = "审核中";
  assert.equal((await sync(a.shop)).verified, 0);
  const read = () => a.cli("ali1688_get_seller_offer", { shop_id: a.shop, offer_id: id });
  assert.equal((await read()).item.status, "审核中");
  assert.equal((await a.cli("ali1688_list_seller_offers", { shop_id: a.shop, filter: "unseen" })).total, 2);
  assert.equal((await a.cli("ali1688_seller_overview", {})).shops.length, 2);
  assert.equal((await b.cli("ali1688_seller_overview", {})).shops.length, 0);
  status = "上架中";
  const verified = await a.cli("ali1688_reconcile_publish_batch", { batch_id });
  assert.equal(verified.counts.verified, 1);
  assert.equal(verified.checks.length, 1);
  assert.deepEqual((await a.cli("ali1688_reconcile_publish_batch", { batch_id })).checks, []);
  assert.equal((await sync(a.shop)).verified, 0);
  const done = await delivery();
  assert.deepEqual(await a.api(path), done);
  assert.deepEqual(await a.api("1688/shops/" + a.shop + "/offers/123"), await read());
  assert.equal(done.items[0].url, "https://detail.1688.com/offer/123.html");
  assert.equal(done.counts.verified, 1);
  assert.ok(!JSON.stringify(done).includes("shop_config"));
  assert.equal(calls.length, 1);
});

async function singleShop(t,count) {
  const {app,actor,wait} = await setup(t);
  const {api,cli,shop,bridgeEnv} = await actor("listing_owner");
  const seller = app.locals.ali1688, sent = [];
  seller.shopClient.publishOffer = async (_,req) => {
    const n = Number(req.cargo_number.slice(1));
    sent.push(req);
    if (req.mode === "draft") return {task_id:req.task_id,draft_id:String(1000+n)};
    assert.equal(req.draft_id,String(1000+n));
    if (n === 8) throw new Error("no response");
    return {task_id:req.task_id,offer_id:String(2000+n)};
  };
  seller.sellerFetcher = async () => ({groups:{},items:Array.from({length:7},(_,i) => ({
    offer_id:String(2001+i),product:{list_filter:"all",status:i<5?"在售":"审核中"}
  }))});
  const products = [];
  const image = n => "https://img.alicdn.com/" + n + ".jpg";
  for (let i=1;i<=count;i++) {
    const {product} = await api("canvas/products/save",{platform:"1688",product_name:"饰品" + i,cargo_number:"A" + i,
      sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, category_id:"333",min_order:2,unit:"只",process:"电镀",packed_weight_g:6,
      gallery_image_urls:[image(1)],detail_image_urls:[image(2),image(3)],
        sku:[{sku_id:"gold",SubSku1:"颜色:金色",sku_price:"4.24",sku_stock:0,sku_weight:5,sku_image_url:image(4)},
          {sku_id:"silver",SubSku1:"颜色:银色",sku_price:"4.60",sku_stock:12,sku_weight:6,sku_image_url:image(5)}]},201);
    products.push({product_platform:"1688",product_platform_id:product.platform_id,version:1});
  }
  const center = (opts={}) => api("1688/delivery_center",{shop_id:shop,...opts});
  const submit = async (mode,items,key=mode) => {
    const result = await api("1688/publish/batch",{request_key:key,mode,confirm:mode==="live",
      items:items.map(p => ({...p,shop_ids:[shop]}))},202);
    await wait();
    return result;
  };
  const decide = async n => {
    const rows = (await center()).items.map(({task_id,final_digest,cargo_number}) => ({
      task_id,final_digest,decision:Number(cargo_number.slice(1)) <= n ? "approved" : "returned",reason:"核对库存"
    }));
    const body = {shop_id:shop,request_key:"review",rows};
    const result = await cli("ali1688_review_listing",body);
    assert.equal(result.events.length,count);
    assert.equal((await api("1688/review_listing",body)).replayed,true);
    await api("1688/review_listing",{...body,rows:[{...rows[0],reason:"changed"}]},409);
  };
  return {seller,shop,products,api,cli,center,submit,decide,sent,actor,bridgeEnv};
}

test("CLI release uses real approval, delivery and submit services once for a single authorized version",async t=>{
  const {shop,products,cli,sent,bridgeEnv}=await singleShop(t,1);
  const target={platform:"1688",platform_id:products[0].product_platform_id,version:1};
  const prepared=await cli("ali1688_prepare_publish",{shop_ids:[shop],products:[target]});
  const file=path.join(bridgeEnv.STARSPACE_ASSET_DIR,"release.json");
  fs.writeFileSync(file,JSON.stringify({shop_ids:[shop],products:[{...target,final_digest:prepared.items[0].final_digest}],
    approve_verified_draft:true,confirm:true,request_key:"authorized-release"}));
  const run=()=>require("../../cli/commands.cjs").execute(["listing","--action","release","--apply","--file",file,
    "--url",bridgeEnv.STARSPACE_URL,"--token",bridgeEnv.STARSPACE_TOKEN,"--json"],{studioOnly:true});
  const {data}=await run();
  assert.equal(data.draft_id,"1001");
  assert.equal(data.delivery.items[0].offer_id,"2001");
  assert.equal(data.delivery.items[0].status,"submitted");
  assert.deepEqual(sent.map(r=>r.mode),["draft","live"]);
  // A second invocation must not cause a new draft or publish action.
  try{assert.equal((await run()).data.stopped_at,"draft");}
  catch(error){assert.equal(error.code,"CLI_ARGUMENTS");}
  assert.equal(sent.length,2);
});

test("five category drafts share one shop, respect the admin cap and preserve category receipts",async t=>{
  const {seller,shop,products,cli}=await singleShop(t,7);
  const open=seller.shopClient.publishOffer;
  const cats=["1037268","1037271","1037275","122700006","122700007"];
  const targets=products.map((p,i)=>({platform:p.product_platform,platform_id:p.product_platform_id,version:p.version,cat_id:cats[i%cats.length]}));
  const batch={shop_ids:[shop],products:targets,mode:"draft",request_key:"five-mixed",wait_seconds:3};
  const active=new Set(),seen=[];
  let peak=0;
  seller.shopClient.publishOffer=async(s,req)=>{
    active.add(req.task_id);
    peak=Math.max(peak,active.size);
    seen.push([req.cargo_number,req.cat_id]);
    try{
      await new Promise(resolve=>setTimeout(resolve,60));
      return await open(s,req);
    }finally{active.delete(req.task_id);}
  };
  assert.equal(seller.draftLimit(),5);
  const result=await cli("ali1688_publish_batch",batch);
  assert.equal(peak,5);
  assert.equal(result.delivery.counts.verified_drafts,7);
  assert.deepEqual(seen.sort(),targets.map((p,i)=>["A"+(i+1),p.cat_id]));
  for(const row of result.tasks)assert.equal(row.draft_id,String(1000+Number(row.cargo_number.slice(1))));
  seller.production.auth.updateDraftConcurrency(3,1);
  peak=0;
  const next=await cli("ali1688_publish_batch",{...batch,request_key:"limited",draft_concurrency:5});
  assert.equal(next.delivery.counts.verified_drafts,7);
  assert.equal(peak,3);
  peak=0;
  await cli("ali1688_publish_batch",{...batch,request_key:"lower",draft_concurrency:1});
  assert.equal(peak,1);
});

test("two single-shop draft workers overlap, preserve receipts and keep live operations serial",async t=>{
  const {seller,shop,products,cli,sent}=await singleShop(t,4);
  const original=seller.shopClient.publishOffer;
  let active=0,peak=0;
  seller.shopClient.publishOffer=async(...args)=>{
    peak=Math.max(peak,++active);
    try{
      await new Promise(resolve=>setTimeout(resolve,40));
      return await original(...args);
    }finally{active--;}
  };
  const input={shop_ids:[shop],request_key:"concurrency-two",mode:"draft",draft_concurrency:2,wait_seconds:3,
    products:products.map(p=>({platform:p.product_platform,platform_id:p.product_platform_id,version:p.version}))};
  const batch=await cli("ali1688_publish_batch",input);
  assert.equal(peak,2);
  assert.equal(sent.length,4);
  assert.equal(batch.delivery.counts.verified_drafts,4);
  for(const row of batch.delivery.items)assert.equal(row.draft_id,String(1000+Number(row.cargo_number.slice(1))));
  assert.equal((await cli("ali1688_publish_batch",input)).replayed,true);
  assert.equal(sent.length,4);
  const live=await cli("ali1688_publish_batch",{...input,mode:"publish",confirm:true,request_key:"not-allowed"},true);
  assert.equal(live.code,"DRAFT_CONCURRENCY_INVALID");
  assert.equal(sent.length,4);
});

test("same shop approves A only, binds version and never resubmits the draft or live offer",async t => {
  const {shop,products,api,cli,center,submit,decide,sent,actor} = await singleShop(t,2);
  const draft = await submit("draft",products);
  assert.equal((await center()).counts.approval,2);
  await decide(1);
  const live = {mode:"live",confirm:true,items:products.map(p=>({...p,shop_ids:[shop]}))};
  await api("1688/publish/batch",live,409);
  const other = await actor("listing_other",["cli:invoke","ali1688:read","products:read"]);
  await other.api("1688/delivery_center",{shop_id:shop},404);
  assert.equal((await other.cli("ali1688_review_listing",{shop_id:shop,request_key:"x",rows:[
    {task_id:draft.tasks[0].id,final_digest:"0".repeat(64),decision:"approved"}]},true)).code,"SCOPE_INSUFFICIENT");
  const batch = await submit("live",products.slice(0,1));
  assert.equal((await center()).counts.verified,0);
  assert.equal((await submit("live",products.slice(0,1))).replayed,true);
  await cli("ali1688_reconcile_publish_batch",{batch_id:batch.batch_id});
  const done = await center({batch_id:draft.batch_id});
  assert.equal(done.counts.verified,1);
  assert.equal(done.items.find(r=>r.cargo_number==="A2").status,"draft");
  assert.equal(done.items.find(r=>r.cargo_number==="A1").history.length,2);
  await api("1688/publish/batch",{...live,items:live.items.slice(0,1)},409);
  assert.equal(sent.length,3);
});

test("ten products reconcile to five live, two pending, one unknown, two returned, including CSV",async t => {
  const {products,api,center,submit,decide,sent,seller,shop} = await singleShop(t,10);
  await submit("draft",products);
  await decide(8);
  const batch = await submit("live",products.slice(0,8));
  for (let i=0;i<2;i++) await api("1688/publish-batches/" + batch.batch_id + "/reconcile",{});
  const result = await center({csv:true});
  assert.equal(result.counts.total,10);
  assert.equal(result.counts.verified,5);
  assert.equal(result.counts.unconfirmed,1);
  assert.equal(result.batches.length,1);
  assert.equal(result.batches[0].sku_count,20);
  assert.equal(result.csv.split("\r\n").length,11);
  assert.equal((await center({status:"submitted"})).counts.total,2);
  assert.equal((await center({status:"attention"})).counts.total,2);
  assert.equal((await center({query:"2001",csv:true})).csv.split("\r\n").length,2);
  const unknown = result.items.find(r=>r.status==="unconfirmed");
  const candidate = {shop_id:shop,task_id:unknown.task_id,final_digest:unknown.final_digest,
    request_key:"manual",offer_id:"2008"};
  await api("1688/record_listing_receipt",candidate);
  assert.equal((await api("1688/record_listing_receipt",candidate)).replayed,true);
  await api("1688/publish-tasks/"+unknown.task_id+"/retry",{confirm:true,version:1},409);
  const reconcile = () => api("1688/publish-batches/" + batch.batch_id + "/reconcile",{});
  await reconcile();
  assert.equal((await center()).counts.verified,5);
  seller.sellerFetcher = async()=>({groups:{},items:[{offer_id:"2008",product:{list_filter:"valid",status:"在售"}}]});
  await reconcile();
  assert.equal((await center()).counts.verified,5,"a number alone is insufficient for a manual receipt");
  const {SellerSnapshot}=require("../src/services/ali1688-seller-data");
  const page = (cargoNumber,subject) => {
    const snapshot = new SellerSnapshot();
    snapshot.accept({kind:"offers",filter:"valid"},{ret:["SUCCESS::ok"],data:{items:[
      {offerId:"2008",subject,cargoNumber,statusName:"在售"}
    ]}});
    return snapshot.finish();
  };
  seller.sellerFetcher = async()=>page("OTHER",unknown.title);
  await reconcile();
  assert.equal((await center()).counts.verified,5,"a different cargo number must not match");
  seller.sellerFetcher = async()=>page(unknown.cargo_number,"另一款");
  await reconcile();
  assert.equal((await center()).counts.verified,5,"a conflicting seller title must not match");
  const candidateAfter = (await center()).items.find(r=>r.task_id===unknown.task_id);
  assert.equal(candidateAfter.stage,"manual_pending");
  assert.equal(candidateAfter.url,null);
  seller.sellerFetcher = async()=>page(unknown.cargo_number,unknown.title);
  await reconcile();
  assert.equal((await center()).counts.verified,6);
  assert.equal(sent.length,18);
});

test("conflicting automatic receipts cannot deliver multiple products from one seller offer",async t => {
  const {products,api,center,submit,decide,seller,shop} = await singleShop(t,3);
  await submit("draft",products);
  await decide(3);
  seller.shopClient.publishOffer=async (_,row)=>({task_id:row.task_id,offer_id:"2400"});
  const batch=await submit("live",products);
  seller.sellerFetcher=async()=>({groups:{},items:[{offer_id:"2400",product:{list_filter:"valid",status:"在售"}}]});
  await api("1688/shops/"+shop+"/seller/sync",{});
  const delivery=await api("1688/publish-batches/"+batch.batch_id+"/delivery");
  assert.equal(delivery.counts.verified,0);
  assert.equal(delivery.items.length,3);
  for (const row of delivery.items) {
    assert.equal(row.status,"unconfirmed");
    assert.equal(row.error_code,"OFFER_ID_CONFLICT");
    assert.equal(row.conflicting_offer_id,"2400");
    assert.equal(row.url,null);
  }
  assert.equal((await center()).counts.verified,0);
});

test("explicit delisting clears current delivery while retaining the original verification",async t => {
  const {products,api,center,submit,decide,seller,shop,sent} = await singleShop(t,1);
  await submit("draft",products);
  await decide(1);
  const batch=await submit("live",products);
  const sync=async status=>{
    seller.sellerFetcher=async()=>({groups:{},items:status ? [
      {offer_id:"2001",product:{list_filter:"all",status,cargo_number:"A1"}}
    ] : []});
    await new Promise(resolve=>setTimeout(resolve,5));
    return api("1688/shops/"+shop+"/seller/sync",{});
  };
  const delivery=()=>api("1688/publish-batches/"+batch.batch_id+"/delivery");
  await sync("在售");
  const first=(await center()).items[0];
  assert.ok(first.verified && first.url && first.first_verified_at);
  await sync(null);
  assert.equal((await delivery()).counts.verified,1,"partial pages do not prove delisting");
  await sync("已下架");
  const removed=await center({csv:true});
  assert.equal(removed.counts.verified,0);
  assert.equal(removed.items[0].platform_status,"已下架");
  assert.equal(removed.items[0].group,"attention");
  assert.equal(removed.items[0].stage,"seller_offline");
  assert.equal(removed.items[0].url,null);
  assert.equal(removed.items[0].first_verified_at,first.first_verified_at);
  assert.ok(removed.csv.includes(first.first_verified_at));
  const receipt=await delivery();
  assert.equal(receipt.counts.verified,0);
  assert.equal(receipt.items[0].url,null);
  assert.equal(receipt.items[0].first_verified_at,first.first_verified_at);
  await sync("在售");
  assert.equal((await center()).counts.verified,1);
  assert.equal((await delivery()).items[0].first_verified_at,first.first_verified_at);
  assert.equal(sent.length,2);
});

test("database attribute templates work offline and distinguish stud earrings from drops",async t=>{
  const {actor,calls}=await setup(t);
  const {api,shop}=await actor("attribute_owner");
  const {product}=await api("canvas/products/save",{platform:"1688",product_name:"耳饰",category_id:"1037271",
    attributes_json:[{name:"工艺",value:"电镀"}]},201);
  const path="studio/products/1688/"+product.platform_id+"?attr_catalog=1";
  const page=await api(path);
  const fields=page.attribute_options;
  assert.deepEqual(fields.filter(f=>f.required).map(f=>f.name),
    ["耳针材质","上市年份/季节","风格分类","材质","造型","流行元素分类","处理工艺","产地","品牌"]);
  assert.equal(fields[0].custom,false);
  assert.equal(fields[0].values.length,23);
  assert.equal(fields[3].values.length,328);
  assert.ok(fields[4].custom && fields[4].multiple);
  assert.equal(fields[6].values.length,122);
  assert.equal(page.attribute_catalog["1037271"].limit,3);
  const expected={"1037268":[14,8],"1037271":[15,9],"1037275":[23,10],"122700006":[17,8],"122700007":[14,6]};
  assert.deepEqual(Object.keys(page.attribute_catalog).sort(),Object.keys(expected).sort());
  for (const [id,{fields,limit}] of Object.entries(page.attribute_catalog)) {
    assert.deepEqual([fields.length,fields.filter(f=>f.required).length],expected[id]);
    assert.equal(limit,3);
    assert.ok(!fields.some(f=>f.name==="包装重量"));
    assert.deepEqual(fields.filter(f=>f.name==="货号").map(f=>[f.uiType,f.maxLength,f.required]),[["input",50,false]]);
  }
  const drops=page.attribute_catalog["122700007"].fields;
  assert.ok(!drops.some(f=>f.name==="耳针材质"));
  assert.deepEqual(drops.filter(f=>f.recommended).map(f=>f.name),["品牌"]);
  assert.deepEqual(drops.filter(f=>f.uiType==="input").map(f=>[f.name,f.maxLength]),[["佩戴方式",50],["珍珠类型",50],["货号",50]]);
  const platform=drops.find(f=>f.name==="主要下游平台");
  assert.ok(platform.multiple && platform.custom && platform.values.length===17);
  assert.equal(drops.find(f=>f.name==="IP名称").values.length,912);
  assert.equal(page.attribute_catalog["1037268"].fields.find(f=>f.name==="材质").values.length,761);
  const check=await api("1688/listing_preview",{shop_id:shop,products:[{product_platform:"1688",
    product_platform_id:product.platform_id,version:product.version}]});
  const missing=check.items[0].blockers.filter(b=>b.code==="ATTRIBUTE_REQUIRED");
  assert.equal(missing.length,8);
  assert.ok(!missing.some(b=>b.message.endsWith("处理工艺")));
  assert.deepEqual((await api("1688/listing_attributes",{cat_id:"1037271"})).rules.attributes.map(a=>a.label),
    fields.map(f=>f.name));
  const {cloneProductToDraft,buildSavePayload}=await import("../../web/src/studio/state.js");
  const save=async(workspace,cargo)=>{
    const draft=cloneProductToDraft(workspace.product);
    draft.cargo_number=cargo;
    draft.sku=[{sku_id:"SKU-GOLD",sku_stock:2}];
    return api(path.split("?")[0],buildSavePayload({draft,workspace}),200,"PUT");
  };
  const saved=await save(page,"STYLE-01");
  assert.equal(saved.product.cargo_number,"STYLE-01");
  assert.equal(saved.product.sku[0].sku_id,"SKU-GOLD");
  assert.ok(!saved.product.attributes_json.some(a=>a.name==="货号"));
  const preview=await api("1688/listing_preview",{shop_id:shop,products:[{product_platform:"1688",
    product_platform_id:product.platform_id,version:saved.product.version}]});
  assert.equal(preview.items[0].cargo_number,"STYLE-01");
  const cleared=await save(saved,"");
  assert.ok(!cleared.product.cargo_number);
  assert.equal(cleared.product.sku[0].sku_id,"SKU-GOLD");
  const inspect=async p=>(await api("1688/listing_preview",{shop_id:shop,products:[{product_platform:"1688",
    product_platform_id:p.platform_id,version:p.version}]})).items[0];
  const legacy={mode:"quantity",custom:true,prices:[{from:"2",price:"8.50"}],
    dispatch:[{end:"50",code:"ssbxsfh"},{end:"",code:"wtfh"}]};
  assert.ok((await inspect(cleared.product)).blockers.some(b=>b.code==="TRADE_INVALID"));
  const draft=cloneProductToDraft({...cleared.product,sale_terms:legacy});
  assert.equal(draft.sale_terms.mode,"sku");
  assert.equal(draft.sale_terms.dispatch[0].code,"");
  assert.equal(draft.sale_terms.prices,undefined);
  draft.sale_terms.dispatch[0].code="ssbxsfh";
  for (const sale_terms of [legacy,{...draft.sale_terms,dispatch:legacy.dispatch},{...draft.sale_terms,prices:legacy.prices}])
    await api(path.split("?")[0],{version:cleared.product.version,sale_terms},400,"PUT");
  draft.sku=[{sku_id:"SKU-GOLD",SubSku1:"颜色:金",sku_price:"9.99",sku_stock:2},{sku_id:"SKU-SILVER",SubSku1:"颜色:银",sku_price:"6.50",sku_stock:5}];
  draft.min_order=3;
  const edited=await api(path.split("?")[0],buildSavePayload({draft,workspace:cleared}),200,"PUT");
  const actual=await inspect(edited.product);
  assert.deepEqual(actual.sku.map(r=>r.sku_price),["9.99","6.50"]);
  assert.deepEqual(actual.sale_terms,draft.sale_terms);
  assert.equal(actual.min_order,3);
  assert.ok(!actual.blockers.some(b=>b.code==="TRADE_INVALID" || b.code==="TIER_CONFLICT"));
  assert.ok(!calls.some(c=>c.body));
});

test("shared category and content, explicit shop freight and rate changes bind the approved draft",async t=>{
  const {seller,shop,products,api,cli,center,submit,decide,sent,actor}=await singleShop(t,1);
  const target={shop_id:shop,cat_id:"333"};
  const rules={title_limit:60,image_limit:5,axes:[{label:"颜色",image:true}],
    attributes:[{label:"风格分类",id:"p-3",fid:"3",required:true,options:[["7","简约"]]}]};
  let rate="one",broken=false;
  seller.listing.modules.read=async(_,s,cat,selected,opt)=>{
    assert.equal(cat,"333");
    if (broken) throw Error("unavailable");
    return {rules,address:s.id===shop?"21":"22",addresses:["21","22"],modes:["T","F"],freight:[
      {id:s.id===shop?"31":"32",name:"同名",weight:true,rate_digest:rate}]};
  };
  const sync=()=>api("1688/sync_listing_modules",target);
  await sync();
  const cached=await cli("ali1688_listing_attributes",{cat_id:"333"});
  assert.deepEqual(cached.rules.attributes[0].options,[["7","简约"]]);
  const workspace=await api("studio/products/1688/"+products[0].product_platform_id);
  assert.deepEqual(workspace.attribute_options,[{name:"风格分类",values:["简约"],multiple:false,required:true,custom:false}]);
  const content={kind:"content",content_id:"饰品",expected_version:null,axes:["颜色"],title_prefix:"新款",
    description:"内容模板",image_axis:0,require_white:false,require_detail:true};
  await cli("ali1688_save_listing_module",content);
  await api("1688/save_listing_module",content,409);
  await api("1688/save_listing_module",{kind:"category",cat_id:"333",content_id:"饰品",
    attributes:{"风格分类":"简约"},expected_version:null});
  const other=(await api("1688/shops",{name:"second_shop"})).shop.id;
  await api("1688/shops/"+other+"/status");
  const b=await api("1688/sync_listing_modules",{...target,shop_id:other});
  assert.equal(b.content.title_prefix,"新款");
  assert.equal(b.logistics.address,"22");
  const foreign=await actor("separate_owner");
  assert.equal((await foreign.api("1688/listing_attributes",{cat_id:"333"})).category,undefined);
  const preview=async(product,shop_id=shop)=>(await api("1688/listing_preview",{shop_id,products:[product]})).items[0];
  const [base]=products;
  assert.ok((await preview(base)).blockers.some(b=>b.code==="FREIGHT_REQUIRED"));
  assert.deepEqual(await api("1688/listing_modules",{archive:true}),{archive:null});
  const local=await api("1688/listing_modules",target);
  const preference={kind:"product_freight",shop_id:shop,product_platform_id:base.product_platform_id,
    product_version:base.version,expected_version:local.logistics.version,previous_id:null,freight_id:"31"};
  await api("1688/save_listing_module",{...preference,freight_id:"32"},409);
  await api("1688/save_listing_module",{...preference,product_version:base.version+1},409);
  await api("1688/save_listing_module",preference);
  await api("1688/save_listing_module",preference,409);
  assert.equal((await api("1688/listing_modules",target)).product_freight["1688:"+base.product_platform_id],"31");
  assert.equal((await preview(base)).listing_modules.freight_id,"31");
  assert.ok((await preview({...base,listing_options:{[shop]:{freight_id:null}}})).blockers.some(b=>b.code==="FREIGHT_REQUIRED"));
  assert.ok((await preview(base,other)).blockers.some(b=>b.code==="FREIGHT_REQUIRED"));
  await api("1688/save_listing_module",{...preference,previous_id:"31",freight_id:null});
  assert.ok((await preview(base)).blockers.some(b=>b.code==="FREIGHT_REQUIRED"));
  await api("1688/save_listing_module",{...preference,address_id:"23"},409);
  await api("1688/save_listing_module",{...preference,address_id:"22",freight_type:"F",freight_id:null});
  const free=await preview(base);
  assert.equal(free.listing_modules.address,"22");
  assert.equal(free.listing_modules.freight_type,"F");
  assert.deepEqual(free.blockers,[]);
  await api("1688/save_listing_module",{...preference,previous_address:"22",previous_type:"F",freight_id:null});
  assert.ok((await preview({...base,listing_options:{[other]:{freight_id:"31"}}},other)).blockers.some(b=>b.code==="FREIGHT_REQUIRED"));
  const item={...base,listing_options:{[shop]:{freight_id:"31"}}};
  const row=await preview(item);
  assert.deepEqual(row.blockers,[]);
  assert.equal(row.title,"新款饰品1");
  assert.equal(row.listing_modules.address,"21");
  // The cached snapshot is sufficient, even if the refresh endpoint is unavailable.
  broken=true;
  await submit("draft",[{...item,final_digest:row.final_digest}]);
  broken=false;
  assert.equal(sent.length,1);
  assert.equal(sent[0].product.shop_config.freight_template,"31");
  assert.deepEqual(sent[0].product.sku.map(r=>r.sku_price),["4.24","4.60"]);
  assert.deepEqual(sent[0].product.sale_terms,{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]});
  assert.equal(sent[0].product.category_values["p-3"].value,"7");
  await decide(1);
  await sync();
  assert.equal((await center()).items[0].approval,"approved");
  rate="two";
  await sync();
  assert.equal((await center()).items[0].approval,"expired");
  await api("1688/publish/batch",{mode:"live",confirm:true,items:[{...item,shop_ids:[shop]}]},409);
  broken=true;
  await api("1688/sync_listing_modules",target,409);
  const old=(await api("1688/listing_modules",target)).logistics;
  assert.ok(old.stale);
  assert.equal(old.freight[0].id,"31");
  assert.equal(sent.length,1);
});

test("offline template conflicts, required data and approval invalidation are scoped to the shop and category",async t => {
  const {shop,products,api,center,submit,decide,sent} = await singleShop(t,1);
  const target = {shop_id:shop,cat_id:"333"};
  const snapshot = {id:"base",cat_id:"333",shop:"listing_owner",captured:"2026-01-01",modified:"2025-12-31",
    fields:{title:"F136","attr.牌号":"G23",unit:"对",description:"店铺说明",related_offers:"other"}};
  const select = { ...target,snapshot,expected_version:null,request_key:"select" };
  await api("1688/select_listing_template",{...select,snapshot:{...snapshot,shop:"elsewhere"}},409);
  const v = (await api("1688/select_listing_template",select)).events[0].event_id;
  const check = (await api("1688/listing_preview",{shop_id:shop,products})).items[0];
  assert.equal(check.sku[0].sku_stock,0);
  assert.equal(check.fields.find(f=>f.field==="attr.牌号").reason,"材质牌号冲突");
  assert.equal(check.fields.find(f=>f.field==="unit").final,"只");
  assert.equal(check.fields.find(f=>f.field==="description").final,"店铺说明");
  assert.equal(sent.length,0);
  await submit("draft",products);
  assert.equal(sent[0].product.listing_json.description,"店铺说明");
  assert.equal((await api("products/1688/"+products[0].product_platform_id)).product.version,1);
  await decide(1);
  await api("1688/select_listing_template",{...select,expected_version:v,request_key:"select2",
    snapshot:{...snapshot,required:["attr.牌号"]}});
  assert.equal((await center()).items[0].approval,"expired");
  await api("1688/publish/batch",{mode:"live",confirm:true,items:[{...products[0],shop_ids:[shop]}]},409);
  assert.equal(sent.length,1);
});

test("queued live work rejects changed freight and only the changed product loses approval",async t=>{
  const {shop,products,api,center,submit,decide,sent,seller} = await singleShop(t,2);
  await submit("draft",products);
  await decide(2);
  await api("canvas/products/save",{platform:"1688",platform_id:products[0].product_platform_id,version:1,product_name:"changed"});
  const states=(await center()).items;
  assert.equal(states.find(r=>r.cargo_number==="A1").approval,"expired");
  assert.equal(states.find(r=>r.cargo_number==="A2").approval,"approved");
  let unblock;
  const gate = new Promise(resolve=>{unblock=resolve;});
  seller._enqueueShopPublishLane(shop,()=>gate);
  try {
    await api("1688/publish/batch",{mode:"live",confirm:true,items:[{...products[1],shop_ids:[shop]}]},202);
    await api("1688/shops/"+shop+"/config",{freight_template:"changed"},200,"PATCH");
  } finally { unblock(); }
  await Promise.all(seller.shopPublishQueues.values());
  assert.equal(sent.length,2);
  const failed=(await center()).items.find(r=>r.cargo_number==="A2");
  assert.equal(failed.error_code,"LISTING_APPROVAL_REQUIRED");
  await api("1688/publish-tasks/"+failed.task_id+"/retry",{version:1,confirm:true},409);
});
