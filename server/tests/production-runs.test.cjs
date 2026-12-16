const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");
const { makeLocalCommands } = require("../../cli/local-commands.cjs");

const cargo = "F-00221-镂空四叶草十字架";
const product = { platform: "1688", platform_id: "clover", version: 0, product_name: "四叶草耳钉",
  sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, category_id: "23345", cargo_number: cargo, min_order: 2, unit: "只",
  sku: [{ sku_id: "F0022101", SubSku1: "变色坦桑", SubSku2: "单只装", sku_price: "4.24", sku_stock: 1 }] };
const endpoint = "production/runs";

async function setup(t, persistent = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "production-runs-"));
  const config = makeTestConfig(dir);
  if (persistent) config.storage.privateImagesDirectory = path.join(dir,"private");
  const calls = [];
  let lifecycle, base, app;
  const client = {
    ...require("./mock-draft-shop.cjs").mockDraftShop(),
    async checkLoginStatus(shop) {
      calls.push({ login: shop.id });
      return { is_logged_in: true, username: "fixture" };
    },
    async publishOffer(shop, body) {
      calls.push({ shop: shop.id, body });
      return { task_id: body.task_id, draft_id: "7823" };
    }
  };
  const restart = async () => {
    if (lifecycle) assert.equal((await lifecycle.shutdown()).drained, true);
    app = createApp({ config, autoBanLoopback: false, ali1688ShopClient: client, ali1688ProcessManager: null });
    const server = http.createServer(app);
    lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 3000 });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + server.address().port;
  };
  await restart();
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  async function actor(username, loginName = "fixture") {
    const password = "Production1!";
    await app.locals.authService.createUserWithTenantAsync({ username, password, planCode: "pro", tenantName: username });
    let token = "";
    async function api(route, body, status = 200, key = token) {
      const res = await fetch(base + "/api/v1/" + route, { method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: body && JSON.stringify(body) });
      const json = await res.json();
      assert.equal(res.status, status, route + " " + JSON.stringify(json.error));
      return json.data || json.error;
    }
    token = (await api("auth/login", { username, password, device_fingerprint: "device-" + username })).access_token;
    const shop = (await api("1688/shops", { name: username })).shop;
    app.locals.ali1688.repository.updateShopStatus(shop.id, { login_username: loginName }, shop.tenant_id);
    const issue = async scopes => (await api("auth/api-tokens", { name: "production", scopes }, 201)).plaintext_key;
    const key = await issue(["*"]);
    const cli = async (name, args, isError = false) => {
      const bridge = makeLocalCommands({ STARSPACE_TOKEN: key, STARSPACE_URL: base, STARSPACE_ASSET_DIR: dir });
      const result=await bridge(name,args);
      assert.equal(result.isError, isError, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    async function wait(id, detail = false) {
      for (let i = 0; i < (200); i++) {
        const { run } = await api(endpoint + "/" + id + (detail ? "?detail=1" : ""));
        if (!["queued", "running"].includes(run.status) && run.stage !== "draft_received") return run;
        await delay(10);
      }
      assert.fail("run did not settle");
    }
    const request = { platform: "1688", platform_id: "clover", version: 1, shop_id: shop.id,
      goal: "preflight", request_key: "F00221-shop1-v1-preflight" };
    const submit = async change => (await api(endpoint, { ...request, ...change }, 202)).run;
    return { api, cli, wait, submit, request, shop, issue };
  }
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(path.join(dir, "sample.png"), bytes);
  const { category_id, cargo_number, min_order, product_name, unit } = product;
  fs.writeFileSync(path.join(dir, "商品资料.json"), JSON.stringify({
    sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, category_id, cargo_number, min_order, product_name, unit, gallery: ["sample.png"], details: ["sample.png"],
    sku: [{ ...product.sku[0], sku_image: "sample.png" }]
  }));
  return { actor, client, calls, restart, dir, locals: () => app.locals, sha: createHash("sha256").update(bytes).digest("hex") };
}

test("F-00221 从实际导入到后台预检、CLI 回读、重启恢复和请求去重，全程不访问店铺", async t => {
  const { actor, calls, restart, locals, sha } = await setup(t);
  const a = await actor("run_owner");
  const saved = await a.cli("local_prepare_product", { shop_ids: [a.shop.id] });
  const input = { ...a.request, platform_id: saved.targets.products[0].platform_id };
  const { run } = await a.api(endpoint, input, 202);
  assert.match(run.id, /^run_[0-9a-f]{32}$/);
  assert.equal(run.status, "queued");
  const check = await a.wait(run.id);
  assert.equal(check.status, "completed");
  assert.equal(check.cargo_number, cargo);
  assert.equal(check.stock, 1);
  assert.equal(check.min_order, 2);
  assert.deepEqual(check.unverified, []);
  assert.deepEqual(check.blockers, []);
  assert.ok(check.live_only_blockers.some(b => b.code === "ALI1688_INSUFFICIENT_STOCK"));
  assert.equal(check.can_queue_draft, true);
  assert.equal(check.can_queue_live, false);
  assert.equal(check.preflight, undefined);
  assert.equal(check.cdp_id, "cdp-" + a.shop.id);
  const { run: full } = await a.cli("ali1688_get_production_run", { id: run.id, detail: true });
  assert.equal(full.preflight.local_only, true);
  assert.equal(full.preflight.items[0].cat_id, "23345");
  assert.equal(full.preflight.items[0].detail_images, 1);
  assert.equal(full.preflight.items[0].sku_image_count, 1);
  assert.deepEqual(full.preflight.items[0].prices, ["4.24"]);
  assert.ok(!JSON.stringify(full).includes(sha));
  const { production_runs } = await a.api("1688/seller/overview");
  assert.deepEqual(production_runs, [check]);
  const [{ store }, { renderProductionRuns }] = await Promise.all([
    import("../../web/src/overview/store.js"), import("../../web/src/overview/views-production.js")
  ]);
  store.seller.runs = production_runs;
  const view = renderProductionRuns();
  assert.match(view, /库存 1 · 起订 2/);
  assert.doesNotMatch(view, /包装重量待核实/);
  assert.match(view, /可存草稿，暂不能上架/);
  const replay = await a.cli("ali1688_create_production_run", input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.run.id, run.id);
  await a.api(endpoint, { ...input, goal: "draft" }, 409);
  await a.api(endpoint, { ...input, version: 2 }, 409);
  await restart();
  assert.deepEqual(await a.wait(run.id, true), full);
  assert.equal((await a.submit(input)).id, run.id);
  assert.equal(locals().db.prepare("SELECT COUNT(*) n FROM ali1688_publish_tasks").get().n, 0);
  assert.deepEqual(calls, []);
});

test("同一请求仅写一次，新请求同款同货号直接新建", async t => {
  const { actor, calls, restart, locals, client } = await setup(t);
  const a = await actor("draft_owner");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const input = { ...a.request, goal: "draft", request_key: "draft-1" };
  const [one, two] = await Promise.all([a.cli("ali1688_create_production_run", input), a.api(endpoint, input, 202)]);
  assert.equal(one.run.id, two.run.id);
  assert.equal(Number(one.replayed) + Number(two.replayed), 1);
  const draft = await a.wait(one.run.id);
  assert.equal(draft.status, "draft", JSON.stringify(draft));
  assert.equal(draft.draft_id, "7823");
  assert.match(draft.draft_url, /offerDraftId=7823$/);
  assert.equal(draft.can_queue_live, false);
  assert.equal(draft.task_id, calls[1].body.task_id);
  assert.equal(calls[1].body.product.min_order, 2);
  assert.equal(calls[1].body.product.product_version, 1);
  assert.equal(calls[1].body.cargo_number, cargo);
  assert.equal(calls[1].body.cat_id, product.category_id);
  assert.equal(calls[1].body.mode, "draft");
  assert.equal(calls[1].shop, a.shop.id);
  assert.ok(!calls[1].body.product.gallery_image_urls[0].includes("?"));
  const receipt = await a.api("1688/publish-batches/" + draft.batch_id + "/delivery");
  assert.equal(receipt.items[0].draft_url, draft.draft_url);
  assert.ok(receipt.items[0].progress.stages.receipt>=receipt.items[0].progress.stages.submit_start);
  assert.ok(receipt.items[0].progress.stages.check_finished>=receipt.items[0].progress.stages.receipt);
  assert.equal(receipt.items[0].progress.stages.logistics_check,undefined);
  assert.equal(receipt.items[0].verified, false);
  assert.equal(receipt.counts.verified_drafts, 1);
  assert.equal(draft.stage, "draft_verified");
  assert.ok(draft.draft_check.reopened && draft.draft_check.verified);
  assert.equal(draft.draft_check.source, "created");
  assert.ok(Date.parse(draft.draft_check.checked_at) >= Date.parse(draft.draft_check.received_at));
  assert.ok(!JSON.stringify(draft).includes("payload"));
  assert.deepEqual((await a.api("1688/seller/overview")).production_runs, [draft]);
  const publish=client.publishOffer;
  client.publishOffer=async(...args)=>({...await publish(...args),draft_id:"7824"});
  const next = await a.wait((await a.submit({ ...input, request_key: "different-key" })).id);
  assert.equal(next.status, "draft");
  assert.equal(next.draft_id, "7824");
  assert.equal(next.draft_check.source, "created");
  assert.ok(next.draft_check.verified);
  await restart();
  assert.deepEqual(await a.submit(input), draft);
  assert.equal(locals().db.prepare("SELECT COUNT(DISTINCT draft_id) n FROM ali1688_publish_tasks").get().n, 2);
  assert.equal(calls.filter(c => c.body).length, 2);
  assert.equal(calls.length, 4);
});

test("禁止额外路由、越权草稿、越租户查询和过期版本，店铺和商品权限分别生效", async t => {
  const { actor, calls } = await setup(t);
  const a = await actor("owner_alpha"), b = await actor("owner_beta");
  await a.api("canvas/products/save", product, 201);
  const read = await a.issue(["products:read", "ali1688:read"]);
  const shopOnly = await a.issue(["ali1688:read"]);
  for (const args of [{ cdp_id: "cdp-999" }, { goal: "live" }, { version: 0 }, { min_order: 1 },
    { shop_id: 0 }, { platform_id: "" }, { request_key: " " }, { tenant_id: 2 }]) {
    await a.api(endpoint, { ...a.request, ...args }, 400);
  }
  await a.api(endpoint, { ...a.request, goal: "draft" }, 403, read);
  await a.api(endpoint, a.request, 403, shopOnly);
  const { run } = await a.api(endpoint, a.request, 202, read);
  assert.equal((await a.wait(run.id)).status, "completed");
  assert.equal((await a.api("1688/seller/overview", null, 200, shopOnly)).production_runs, undefined);
  await a.api(endpoint + "/" + run.id, null, 403, shopOnly);
  await b.api(endpoint + "/" + run.id, null, 404);
  assert.equal((await b.cli("ali1688_get_production_run", { id: run.id }, true)).code, "PRODUCTION_RUN_NOT_FOUND");
  const isolated = await b.wait((await b.submit({})).id);
  assert.notEqual(isolated.id, run.id);
  assert.equal(isolated.error_code, "PRODUCT_NOT_FOUND");
  const other = await a.wait((await a.submit({ shop_id: b.shop.id, goal: "draft", request_key: "wrong-shop" })).id);
  assert.ok(other.blockers.some(b => b.code === "ALI1688_SHOP_NOT_FOUND"));
  assert.equal(other.cdp_id, undefined);
  const stale = await a.wait((await a.submit({ version: 2, goal: "draft", request_key: "stale" })).id);
  assert.equal(stale.error_code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(stale.batch_id, null);
  assert.equal(calls.length, 0);
});

test("普通发品按店铺保存默认类目和模板，单款指定优先，清空后重新报告缺项", async t => {
  const {actor,calls}=await setup(t);
  const a=await actor("category_owner");
  const {categories,categoryLabel,shopCategory,activeCategories,categoryOptions}=await import("../../web/src/ali1688/categories.js");
  const {manualTemplate}=await import("../../web/src/studio/listing-import.js");
  const cat=categories.耳饰.耳圈, shop_id=a.shop.id;
  assert.equal(cat,"202032101");
  assert.deepEqual(Object.values(activeCategories).flatMap(Object.keys).sort(),["手链","耳钉","项链","耳环","耳坠"].sort());
  assert.ok(!categoryOptions("").includes("耳圈"));
  assert.ok(categoryOptions(cat).includes('selected value="'+cat+'">耳圈'));
  assert.equal(categoryLabel("122700007"),"耳坠");
  assert.equal(categoryLabel("987654321"),"待确认类目");
  assert.equal(shopCategory(a.shop),"");
  const config=default_cat_id=>a.cli("ali1688_update_shop_config",{shop_id,patch:{default_cat_id}});
  assert.equal(shopCategory((await config(cat)).shop),cat);
  const snapshot=manualTemplate(a.shop.name,cat,"日常耳圈","单只装","风格：简约\n图案:圆形");
  assert.throws(()=>manualTemplate(a.shop.name,cat,"重复","","风格：简约\n风格：其他"),/重复/);
  await a.api("1688/select_listing_template",{shop_id,cat_id:cat,snapshot,expected_version:null,request_key:"manual"});
  await a.api("canvas/products/save",{...product,category_id:undefined,attributes_json:[{name:"风格",value:"日常"}]},201);
  const preview=async patch=>(await a.api("1688/listing_preview",{shop_id,products:[{
    product_platform:"1688",product_platform_id:product.platform_id,version:1,...patch}]})).items[0];
  const before=await preview({});
  assert.equal(before.cat_id,cat);
  assert.equal(before.category_source,"shop");
  assert.equal(before.template_id,"日常耳圈");
  assert.equal(before.fields.find(x=>x.field==="attr.风格").final,"日常");
  assert.equal(before.fields.find(x=>x.field==="attr.图案").final,"圆形");
  const other=await preview({cat_id:"122700007"});
  assert.equal(other.category_source,"override");
  assert.equal(other.cat_id,"122700007");
  assert.equal(other.template_id,undefined);
  assert.equal((await config("")).shop.publish_config.default_cat_id,"");
  assert.ok((await preview({})).blockers.some(x=>x.code==="INVALID_CATEGORY"));
  assert.equal(calls.length,0);
});

test("缺图、无规格、库存未填、无有效类目和错误价格均精确报告，零库存与空值区分", async t => {
  const { actor, calls } = await setup(t);
  const a = await actor("missing_inputs");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  const check = async (version, patch) => {
    const { product: saved } = await a.api("canvas/products/save", { ...product, version, ...patch }, version ? 200 : 201);
    const queued = await a.submit({ version: saved.version, goal: "draft", request_key: "bad-" + version });
    const blocked = await a.wait(queued.id);
    assert.equal(blocked.status, "blocked", JSON.stringify(blocked));
    return blocked;
  };
  const bad = await check(0, { category_id: undefined, sku: [{ sku_price: 0, sku_stock: 0 }],
    detail_image_urls: [image_url.replace(/[a-f0-9]{64}/, "0".repeat(64))] });
  assert.equal(bad.stock, 0);
  for (const code of ["ALI1688_IMAGE_MISSING", "INVALID_CATEGORY", "INVALID_SKU"]) {
    assert.ok(bad.blockers.some(b => b.code === code), JSON.stringify(bad));
  }
  const empty = await check(1, { sku: [{ sku_price: "4.24" }], detail_image_urls: [] });
  assert.equal(empty.stock, null);
  assert.ok(empty.blockers.some(b => b.code === "INVALID_SKU"));
  const missing = await check(2, { sku: [] });
  assert.ok(missing.blockers.some(b => b.code === "NO_SKU"));
  assert.equal(calls.length, 0);
});

test("中断恢复只重做未入队的检查，提交结果未知时保留原批次且不重发", async t => {
  const { actor, client, calls, locals, restart } = await setup(t);
  const a = await actor("interrupted_owner");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  client.publishOffer = async () => {
    calls.push("lost");
    throw Object.assign(new Error("timeout"), { uncertain: true });
  };
  const input = { goal: "draft", request_key: "uncertain" };
  const draft = await a.wait((await a.submit(input)).id);
  assert.equal(draft.status, "unconfirmed");
  assert.equal(draft.draft_id, null);
  const check = await a.wait((await a.submit({})).id);
  // Simulate a process dying after dispatch and another run still doing local checks.
  const { db } = locals();
  db.prepare("UPDATE ali1688_publish_tasks SET status='running',stage='uploading_images' WHERE id=?").run(draft.task_id);
  db.prepare("UPDATE production_runs SET status='running',preflight_json=NULL WHERE id=?").run(check.id);
  await restart();
  const result = await a.wait(draft.id);
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.batch_id, draft.batch_id);
  assert.equal((await a.submit(input)).id, draft.id);
  const recovered = await a.wait(check.id);
  assert.equal(recovered.status, "blocked");
  assert.ok(recovered.blockers.some(b => b.code === "ALI1688_PUBLISH_ACTIVE"));
  assert.equal(calls.length, 2);
});

test("登录暂停后仅有权限的原版本可以重试，恢复复用原图和草稿批次", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("draft_retry");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const login = client.checkLoginStatus;
  client.checkLoginStatus = async () => ({ is_logged_in: false });
  const paused = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(paused.status, "paused_human");
  assert.equal(paused.error_code, "LOGIN_REQUIRED");
  const retry = "1688/publish-tasks/" + paused.task_id + "/retry";
  client.checkLoginStatus = login;
  await a.api(retry, { version: 1 }, 403, await a.issue(["ali1688:publish"]));
  await a.api(retry, { version: 2 }, 409);
  await a.api(retry, {}, 409);
  assert.deepEqual(calls, []);
  await a.api("1688/shops/" + a.shop.id + "/status");
  await a.cli("ali1688_retry_publish_task", { task_id: paused.task_id, version: 1, mode: "draft" });
  const done = await a.wait(paused.id);
  assert.equal(done.status, "draft");
  assert.equal(done.batch_id, paused.batch_id);
  assert.equal(done.task_id, paused.task_id);
  assert.equal(done.error_code, null);
  assert.equal(calls.length, 3);
  const cache = locals().images.forTenant(a.shop.tenant_id);
  const input = cache.entries.get(cache.inputId(image_url));
  assert.equal(input.retainers.size, 0);
  cache.clock = () => input.expiresAt;
  assert.equal(cache.readLocalImage(image_url), null);
});

test("等待店铺登录期间撤销令牌或修改商品，均在写店前拦截", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("before_send");
  await a.api("canvas/products/save", product, 201);
  client.checkLoginStatus = async () => {
    const { authService } = locals();
    const token = authService.listApiTokens(a.shop.tenant_id)[0];
    authService.revokeApiToken(a.shop.tenant_id, token.id);
    return { is_logged_in: true, username: "fixture" };
  };
  const { run } = await a.cli("ali1688_create_production_run", { ...a.request, goal: "draft" });
  assert.equal((await a.wait(run.id)).error_code, "API_TOKEN_INVALID");
  client.checkLoginStatus = async () => {
    await a.api("canvas/products/save", { ...product, version: 1, product_name: "人工修改" });
    return { is_logged_in: true, username: "fixture" };
  };
  const second = await a.submit({ goal: "draft", request_key: "change-during-login" });
  const failed = await a.wait(second.id);
  assert.equal(failed.error_code, "PRODUCT_VERSION_CONFLICT");
  await a.api("1688/publish-tasks/" + failed.task_id + "/retry", { version: 2 }, 409);
  assert.equal(calls.length, 0);
});

test("异步取原图期间变更版本会终止预检，旧入口调低起订量仍无法正式发布", async t => {
  const { actor, locals, calls } = await setup(t);
  const a = await actor("async_check");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const { images } = locals();
  images.readAssetById = async () => {
    await a.api("canvas/products/save", { ...product, version: 1, product_name: "新标题" });
    return images.readLocalImage(image_url);
  };
  const failed = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(failed.error_code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(failed.batch_id, null);
  const rejected = await a.cli("ali1688_publish_batch", {
    shop_ids: [a.shop.id], mode: "publish", confirm: true,
    products: [{ platform: "1688", platform_id: "clover", version: 2, min_order: 1 }]
  }, true);
  assert.equal(rejected.code, "ALI1688_INSUFFICIENT_STOCK");
  assert.deepEqual(calls, []);
});

test("指定草稿号只回查，错号不绑定，可更正，旧 HTTP 接口也不能静默丢号", async t => {
  const { actor, client, calls, restart } = await setup(t);
  const a = await actor("check_known");
  await a.api("canvas/products/save", product, 201);
  const inspected = [];
  const read = client.checkDraft;
  client.checkDraft = async (shop, body) => {
    inspected.push(body.draft_id);
    const result = await read(shop, body);
    if (body.draft_id === "111") result.differences = [{ field: "cargo_number", expected: cargo, actual: "其他货号" }];
    return result;
  };
  const input = { ...a.request, goal: "draft", existing_draft_id: "111" };
  const wrong = await a.wait((await a.submit(input)).id);
  assert.equal(wrong.draft_id, null);
  assert.equal(wrong.draft_check.candidate_id, "111");
  assert.equal(wrong.error_code, "DRAFT_IDENTITY_MISMATCH");
  await a.api(endpoint, { ...input, existing_draft_id: "222" }, 409);
  await a.api(endpoint, { ...input, existing_draft_id: "11&live=1" }, 400);
  const fixed = await a.wait((await a.cli("ali1688_create_production_run",
    { ...input, existing_draft_id: "222", request_key: "fixed" })).run.id);
  assert.equal(fixed.stage, "draft_verified");
  assert.equal(fixed.draft_id, "222");
  assert.equal(fixed.draft_check.source, "existing");
  await restart();
  const items = [{ product_platform: "1688", product_platform_id: "clover", version: 1,
    shop_ids: [a.shop.id], existing_draft_id: "222" }];
  const batch = { items, request_key: "http-check" };
  await a.api("1688/publish/batch", { ...batch, mode: "live", confirm: true }, 400);
  await a.api("1688/publish/batch", { ...batch, draft_id: "333" }, 400);
  const sent = await a.api("1688/publish/batch", batch, 202);
  const replay = await a.api("1688/publish/batch", batch, 202);
  assert.equal(sent.batch_id, replay.batch_id);
  assert.equal(replay.replayed, true);
  assert.deepEqual(inspected, ["111", "222", "222"]);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test("显式提供草稿号后仅按该版本核对，交付单保留字段差异、缺项和时间", async t => {
  const { actor, client, calls, restart } = await setup(t);
  const a = await actor("compare_seller");
  await a.api("canvas/products/save", { ...product, process: "电镀", packed_weight_g: 18,
    sku: [{ ...product.sku[0], sku_weight: 2, sku_length: 4, sku_width: 3, sku_height: 1 }] }, 201);
  const differences = [{ field: "sku_price", expected: "4.24", actual: "4.20" },
    { field: "detail_image_urls[1]", expected: "B", actual: "A" }];
  const read = client.checkDraft;
  client.checkDraft = async (shop, body) => {
    assert.equal(body.cargo_number, cargo);
    assert.equal(body.expected_username, "fixture");
    assert.equal(body.product.process, "电镀");
    assert.equal(body.product.packed_weight_g, undefined);
    assert.equal(body.product.sku[0].sku_weight,2);
    assert.deepEqual(["weight","length","width","height"].map(k => Number(body.product.sku[0]["sku_" + k])), [2,4,3,1]);
    return { ...await read(shop, { ...body, draft_id: "853" }), differences, missing: ["sku_image_urls[0]"] };
  };
  const draft = await a.wait((await a.submit({ goal: "draft", existing_draft_id:"853" })).id);
  assert.equal(draft.stage, "draft_mismatch", JSON.stringify(draft));
  assert.equal(draft.draft_id, "853");
  assert.equal(draft.draft_check.verified, false);
  assert.equal(draft.draft_check.reopened, true);
  assert.deepEqual(draft.draft_check.differences, differences);
  assert.deepEqual(draft.draft_check.missing, ["sku_image_urls[0]"]);
  await restart();
  const receipt = await a.cli("ali1688_get_publish_delivery", { batch_id: draft.batch_id });
  assert.deepEqual(receipt.items[0].draft_check, draft.draft_check);
  assert.equal(receipt.items[0].product_version, 1);
  assert.equal(receipt.items[0].shop_id, a.shop.id);
  assert.equal(receipt.counts.verified_drafts, 0);
  assert.equal(receipt.counts.drafts, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test("指定草稿号缺少证据、返回错店错任务、账号漂移或商品被编辑，均不能写店铺", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("check_guard");
  await a.api("canvas/products/save", product, 201);
  const read = client.checkDraft;
  let index = 0;
  const submit = async () => a.wait((await a.submit({ goal: "draft", existing_draft_id:"7823", request_key: "guard-" + ++index })).id);
  for (const partial of [{ reopened: false }, { missing: null }, { shop_id: 999 },
    { task_id: "other" }, { error: "partial" }, { found: true, draft_id: "555", reopened: true }]) {
    client.checkDraft = async (shop, body) => ({ ...await read(shop, body), ...partial });
    assert.equal((await submit()).error_code, "DRAFT_CHECK_INCOMPLETE");
  }
  client.checkDraft = async (shop, body) => {
    locals().ali1688.repository.updateShopStatus(shop.id, { login_username: "another" }, shop.tenant_id);
    return read(shop, body);
  };
  assert.equal((await submit()).status, "paused_human");
  const status = await a.api("1688/shops/" + a.shop.id + "/status");
  assert.equal(status.shop.login_username, "another");
  assert.equal(status.status.is_logged_in, false);
  assert.equal((await submit()).error_code, "LOGIN_REQUIRED");
  locals().ali1688.repository.updateShopStatus(a.shop.id, { login_username: "fixture" }, a.shop.tenant_id);
  await a.api("1688/shops/" + a.shop.id + "/status");
  const login=client.checkLoginStatus;
  client.checkLoginStatus = async shop => {
    await a.api("canvas/products/save", { ...product, version: 1, product_name: "人工编辑" });
    return login(shop);
  };
  assert.equal((await submit()).error_code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(calls.filter(c => c.body).length, 0);
});

test("收到草稿号后遇验证或重启，保留编辑链接，人工恢复仅回查原任务", async t => {
  const { actor, client, calls, locals, restart } = await setup(t);
  const a = await actor("resume_check");
  await a.api("canvas/products/save", product, 201);
  const read = client.checkDraft;
  client.checkDraft = async (shop, body) => {
    if (body.draft_id) throw Object.assign(new Error("verify"), { code: "VERIFICATION_REQUIRED" });
    return read(shop, body);
  };
  const pending = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(pending.stage, "draft_check_pending");
  assert.equal(pending.status, "draft");
  assert.equal(pending.draft_id, "7823");
  assert.equal(pending.draft_check.reopened, false);
  assert.equal(pending.draft_check.checked_at, null);
  assert.match(pending.draft_url, /offerDraftId=7823$/);
  assert.equal(pending.error_code, "VERIFICATION_REQUIRED");
  await a.api("1688/publish-tasks/" + pending.task_id + "/retry", { version: 1 }, 409);
  locals().db.prepare("UPDATE ali1688_publish_tasks SET stage='draft_received' WHERE id=?").run(pending.task_id);
  await restart();
  assert.equal((await a.wait(pending.id)).stage, "draft_check_pending");
  const route = "1688/publish-batches/" + pending.batch_id + "/reconcile";
  await a.api(route, { existing_draft_id: "123" }, 409);
  await a.api(route, { existing_draft_id: "7823&x" }, 400);
  await a.api(route, {}, 403, await a.issue(["ali1688:read"]));
  const b = await actor("other_shop");
  await b.api(route, {}, 404);
  const interrupted = client.checkDraft;
  client.checkDraft = read;
  const result = await a.api(route, {});
  assert.equal(result.counts.verified_drafts, 1);
  const checked = await a.wait(pending.id);
  assert.equal(checked.draft_check.received_at, pending.draft_check.received_at);
  assert.equal(checked.draft_check.verified, true);
  assert.equal(checked.task_id, pending.task_id);
  client.checkDraft = interrupted;
  const again = await a.cli("ali1688_reconcile_publish_batch", { batch_id: pending.batch_id });
  assert.equal(again.items[0].draft_check.verified, false);
  assert.equal(again.counts.verified_drafts, 0);
  assert.equal(calls.filter(c => c.body).length, 1);
});

test("丢失提交回执后不能重试或换键重发，手动指定原草稿号才回查", async t => {
  const { actor, client, calls } = await setup(t);
  const a = await actor("lost_receipt");
  await a.api("canvas/products/save", product, 201);
  client.publishOffer = async (shop, body) => {
    calls.push({ body });
    throw new Error("connection closed");
  };
  const lost = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(lost.status, "unconfirmed");
  await a.api("1688/publish-tasks/" + lost.task_id + "/retry", { version: 1 }, 409);
  assert.equal((await a.wait((await a.submit({ goal: "draft", request_key: "other" })).id)).status, "blocked");
  const reconcile = () => a.cli("ali1688_reconcile_publish_batch", { batch_id: lost.batch_id });
  assert.equal((await reconcile()).items[0].status, "unconfirmed");
  const read = client.checkDraft;
  client.checkDraft = async (shop, body) => ({ ...await read(shop, body),
    differences: [{ field: "cargo_number", expected: cargo, actual: "其他货号" }] });
  const wrong = await a.cli("ali1688_reconcile_publish_batch", { batch_id: lost.batch_id, existing_draft_id: "123" });
  assert.equal(wrong.items[0].status, "unconfirmed");
  assert.equal(wrong.items[0].draft_check.candidate_id, "123");
  client.checkDraft = async (shop, body) => {
    assert.equal(body.cargo_number, cargo);
    assert.equal(body.draft_id,"612");
    return read(shop, { ...body, draft_id: "612" });
  };
  assert.equal((await reconcile()).checks[0].code,"MANUAL_RECEIPT_REQUIRED");
  const recovered = await a.cli("ali1688_reconcile_publish_batch",{batch_id:lost.batch_id,existing_draft_id:"612"});
  assert.equal(recovered.items[0].draft_id, "612");
  assert.equal(recovered.items[0].draft_check.source, "reconciled");
  assert.ok(recovered.items[0].draft_check.received_at);
  assert.equal(recovered.items[0].draft_check.candidate_id, undefined);
  assert.equal((await a.wait(lost.id)).stage, "draft_verified");
  assert.equal(calls.filter(c => c.body).length, 1);
});

test("F-00221 单店单档保存、重新打开、核验图片顺序、重放与只读复核", async t => {
  const { actor, client, dir, restart } = await setup(t);
  const calls=[];
  const shopClient=client;
  const publish = shopClient.publishOffer;
  const check = shopClient.checkDraft;
  client.checkLoginStatus = async () => ({ is_logged_in: true, username: "test" });
  client.publishOffer = async (shop, body, parts) => {
    calls.push("save");
    assert.equal(parts.size, 2);
    assert.equal(body.product.unit, "只");
    assert.equal(body.product.sku[0].sku_id, "F0022101");
    assert.deepEqual(body.product.detail_image_urls, [body.product.sku[0].sku_image_url, body.product.gallery_image_urls[0]]);
    return publish(shop, body, parts);
  };
  client.checkDraft = async (shop, body) => {
    calls.push(body.draft_id ? "open" : "lookup");
    return check(shop, body);
  };
  const a = await actor("clover_flow", "test");
  const originals = process.env.TEST_1688_SAMPLE_DIR;
  const main = originals ? "main.jpg" : "sample.png";
  if (originals) {
    // Only these two original images enter the temporary offline fixture.
    fs.copyFileSync(path.join(originals, "F-00221-主图.jpg"), path.join(dir, main));
    fs.copyFileSync(path.join(originals, "F0022101-单只规格图.png"), path.join(dir, "sku.png"));
  } else {
    fs.writeFileSync(path.join(dir, "sku.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NMQ0AAAwDoPo33arYsQQMkB6LQCAQCAQCgUAg+BIMi1X0pjxKe0gAAAAASUVORK5CYII=", "base64"));
  }
  fs.writeFileSync(path.join(dir, "商品资料.json"), JSON.stringify({
    sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, cargo_number: cargo, category_id: "1037271", product_name: product.product_name,
    min_order: 2, unit: "只", process: null, packed_weight_g: null,
    gallery: [main], details: ["sku.png", main], sku: [{ ...product.sku[0], sku_image: "sku.png",
      SubSku1: "颜色:F0022101#变色坦桑", SubSku2: "纯度:单只#铜加钛外螺纹#0.8*6mm" }],
    attributes_json: [{ name: "饰头材质", value: "环保铜" }, { name: "杆材质", value: "钛合金" },
      { name: "饰头尺寸", value: "6.9 × 6.7 mm" }, { name: "穿戴规格", value: "0.8 × 6 mm" },
      { name: "螺纹类型", value: "外螺纹" }], listing_json: { description: "单只计价，2 只起批。" }
  }));
  const imported = await a.cli("local_prepare_product", { shop_ids: [a.shop.id] });
  const input = { ...a.request, goal: "draft", request_key: "clover-draft",
    platform_id: imported.targets.products[0].platform_id };
  const first = await a.wait((await a.submit(input)).id);
  assert.equal(first.stage, "draft_verified", JSON.stringify(first));
  assert.equal(first.stock, 1);
  assert.equal(first.min_order, 2);
  assert.equal(first.can_queue_live, false);
  assert.deepEqual(first.unverified, []);
  assert.ok(first.draft_check.reopened);
  await restart();
  const replay = await a.cli("ali1688_create_production_run", input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.run.id, first.id);
  const second = await a.wait((await a.submit({ ...input, existing_draft_id:first.draft_id, request_key: "clover-recheck" })).id);
  assert.equal(second.draft_id, first.draft_id);
  assert.equal(second.stage, "draft_verified");
  assert.equal(second.draft_check.source, "existing");
  assert.deepEqual(calls, ["save", "open", "open"]);
});

test("生产任务接单时已绑定账号，异步读图期间换号不能改写目标", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("switch_before_queue");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const { images, ali1688 } = locals();
  const original = images.readAssetById.bind(images);
  images.readAssetById = async id => {
    ali1688.repository.updateShopStatus(a.shop.id, { login_username: "other" }, a.shop.tenant_id);
    return original(id);
  };
  client.checkLoginStatus = async () => ({ is_logged_in: true, username: "other" });
  const run = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(run.status, "paused_human");
  assert.equal(run.error_code, "LOGIN_REQUIRED");
  assert.deepEqual(calls, []);
});

test("后台连接与登录请求同时到达时，只有显式登录能打开窗口", async () => {
  const { ShopBrowserRouter } = require("../src/services/ali1688-cdp-router");
  const router = new ShopBrowserRouter(os.tmpdir());
  const shop = { id: 5, tenant_id: 12 };
  const calls = [];
  router.open = async (_, interactive) => {
    calls.push(interactive);
    if (!interactive) throw Object.assign(new Error("closed"), { code: "LOGIN_REQUIRED" });
    return { reused: false };
  };
  const status = router.connect(shop);
  const login = router.connect(shop, true);
  await assert.rejects(status, { code: "LOGIN_REQUIRED" });
  assert.deepEqual(await login, { reused: false });
  assert.deepEqual(calls, [false, true]);
  assert.equal(router.pending.size, 0);
});

async function matrixFixture(t) {
  const env = await setup(t, true);
  const a = await env.actor("matrix_owner", "shop-a");
  const b = (await a.api("1688/shops", { name: "B" })).shop;
  const ids = [a.shop.id, b.id], tenant = a.shop.tenant_id;
  const repo = env.locals().ali1688.repository;
  for (const [i, id] of ids.entries()) {
    repo.saveBrowserRoute(id, { ip: "127.0.0.1", port: 9380+i }, tenant);
    repo.updateShopStatus(id, { login_username: i ? "shop-b" : "shop-a" }, tenant);
    repo.updateShopPublishConfig(id, { freight_template: "freight-" + id, template_shop: "shop-" + id }, tenant);
  }
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  const products = [];
  for (const id of ["one","two"]) {
    await a.api("canvas/products/save", { ...product, platform_id: id, cargo_number: "F-"+id,
      process: "电镀", packed_weight_g: 18, gallery_image_urls: [image_url],
      sku: [{sku_id:"gold", SubSku1:"颜色:金", sku_price:"4.24", sku_stock:0},
        {sku_id:"silver", SubSku1:"颜色:银", sku_price:"4.60", sku_stock:12}] }, 201);
    products.push({ platform:"1688", platform_id:id, version:1 });
  }
  const writes = [];
  env.client.checkLoginStatus = async shop => ({ is_logged_in: true, username: shop.id === b.id ? "shop-b" : "shop-a" });
  env.client.publishOffer = async (shop, req) => {
    assert.equal(req.shop_id, shop.id);
    assert.equal(req.product.shop_config.freight_template, "freight-"+shop.id);
    writes.push([shop.id,req.mode,req.cargo_number,req.draft_id]);
    return req.mode === "draft" ? { task_id:req.task_id, draft_id:String(200+writes.length), uploaded_images:1 }
      : { task_id:req.task_id, offer_id:"8555" };
  };
  const waitAll = async () => Promise.all([...env.locals().ali1688.shopPublishQueues.values()]);
  return { ...env, a, b, tenant, writes, waitAll, repo, targets:{products, shop_ids:ids}, ids };
}

test("双店两款按店恢复、重放与逐店审批，原批次只统计最终状态", async t => {
  const { a,b,targets,client,writes,waitAll,locals,restart } = await matrixFixture(t);
  const good = client.checkLoginStatus;
  client.checkLoginStatus = async shop => {
    if (shop.id === b.id) throw Object.assign(new Error("需人工验证"), {code:"VERIFICATION_REQUIRED"});
    return good(shop);
  };
  const preview = await a.cli("ali1688_prepare_publish", targets);
  assert.equal(preview.items.length, 4);
  assert.equal(preview.items[0].skus[0].stock, 0);
  assert.notEqual(preview.items[0].config_version, preview.items[1].config_version);
  const input = {...targets, request_key:"two-by-two", wait_seconds:3};
  const batch = await a.cli("ali1688_publish_batch", input);
  const left = batch.tasks.filter(t=>t.shop_id===a.shop.id), right = batch.tasks.filter(t=>t.shop_id===b.id);
  assert.deepEqual(left.map(t=>t.stage), ["draft_verified","draft_verified"], JSON.stringify(left));
  assert.deepEqual(right.map(t=>t.stage), ["paused_human","paused_human"]);
  assert.equal(writes.length,2);
  await restart();
  client.checkLoginStatus = good;
  await a.api("1688/shops/" + b.id + "/status");
  for (const task of right) await a.api("1688/publish-tasks/"+task.id+"/retry", {version:1},202);
  await waitAll();
  const replay = await a.cli("ali1688_publish_batch", input);
  assert.equal(replay.batch_id,batch.batch_id);
  assert.equal(replay.delivery.counts.verified_drafts,4,JSON.stringify(replay.tasks.map(t=>[t.error_code,t.error_message])));
  assert.equal(new Set(writes.map(JSON.stringify)).size,4);
  assert.equal(writes.length,4);
  const approval = { task_id:left[0].id, shop_id:a.shop.id, draft_id:left[0].draft_id, version:1, confirm:true, request_key:"approve1" };
  await a.api("1688/publish/approve", {...approval,shop_id:b.id},409);
  const token = await a.issue(["ali1688:read","ali1688:publish","products:read"]);
  await a.api("1688/publish/approve",approval,403,token);
  const bypass = await a.cli("ali1688_publish_batch",{...targets,shop_ids:[b.id], mode:"publish",confirm:true},true);
  assert.equal(bypass.code,"SHOP_APPROVAL_REQUIRED");
  const res = await a.cli("ali1688_approve_shop_draft",approval);
  await waitAll();
  assert.equal((await a.api("1688/publish/approve",approval)).task.id,res.task.id);
  assert.deepEqual(writes[4],[a.shop.id,"live","F-one",left[0].draft_id]);
  const delivery = shop_id => a.cli("ali1688_get_publish_delivery",{batch_id:batch.batch_id, shop_id});
  assert.equal((await delivery()).counts.verified,0);
  locals().ali1688.sellerFetcher = async () => ({groups:{shipping:2},items:[{offer_id:"8555",product:{list_filter:"valid",status:"在售"}}]});
  await a.api("1688/shops/"+b.id+"/seller/sync", {});
  assert.equal((await delivery()).counts.verified,0);
  await a.api("1688/shops/"+a.shop.id+"/seller/sync", {});
  const receipt = await delivery();
  const summary = await a.api("1688/matrix/summary",{});
  assert.equal(summary.shops[0].shipping,2);
  assert.equal(summary.totals.shipping,4);
  assert.equal(summary.totals.unpaid,null);
  assert.equal(receipt.counts.total,4);
  assert.equal(receipt.counts.verified,1);
  assert.equal(receipt.counts.drafts,3);
  assert.equal((await delivery(b.id)).counts.drafts,2);
  const afterApproval = await a.cli("ali1688_publish_batch",input);
  assert.equal(afterApproval.tasks.length,4);
  assert.equal(afterApproval.delivery.counts.verified,1);
  assert.equal(writes.length,5);
});

test("同号订单按店和租户隔离，导入去重，登录错误暂停，回执不完整保留原号", async t => {
  const { a,b,ids,targets,actor,repo,tenant,writes,client } = await matrixFixture(t);
  const other = await actor("other_matrix");
  for (const shop_id of ids) {
    const body = {shop_id,orders:[{order_id:"999",snapshot_at:"2026-12-03T01:00:00Z",status:"shipping"}]};
    assert.equal((await a.api("1688/matrix/orders",body)).changed,1);
    assert.equal((await a.cli("ali1688_import_order_summaries",body)).changed,0);
    await other.api("1688/matrix/orders",body,404);
  }
  assert.equal((await a.cli("ali1688_matrix_summary",{order_id:"999"})).matched,2);
  assert.equal((await a.api("1688/matrix/summary",{shop_id:b.id})).matched,1);
  assert.equal((await other.api("1688/matrix/summary",{})).matched,0);
  const read = client.checkDraft;
  client.checkDraft = async (shop,req) => ({ ...await read(shop,req), complete:false });
  const login = client.checkLoginStatus;
  client.checkLoginStatus = async shop => shop.id===b.id ? {is_logged_in:true,username:"shop-a"} : login(shop);
  const batch = await a.cli("ali1688_publish_batch",{...targets,request_key:"test2",wait_seconds:3});
  assert.equal(batch.tasks[0].stage,"draft_check_pending");
  assert.equal(batch.tasks[1].status,"paused_human");
  await a.api("1688/publish-tasks/"+batch.tasks[0].id+"/retry",{version:1},409);
  repo.updateShopPublishConfig(b.id,{freight_template:"changed"},tenant);
  await a.api("1688/publish-tasks/"+batch.tasks[1].id+"/retry",{version:1},409);
  assert.deepEqual(writes.map(w=>w[0]),[a.shop.id,a.shop.id]);
});

test("多店重启只恢复提交前的任务，提交临界点以后只读核对", async t => {
  const {a, b, repo, targets, tenant, waitAll, restart, writes, client} = await matrixFixture(t);
  client.checkLoginStatus = async () => ({is_logged_in:false});
  const input = { ...targets, request_key:"power-loss", wait_seconds:3 };
  const batch = await a.cli("ali1688_publish_batch", input);
  const [first,second] = batch.tasks;
  assert.ok(batch.tasks.every(t => t.status === "paused_human"));
  repo.updatePublishTask(first.id, {status:"running",stage:"connecting"}, tenant);
  repo.updatePublishTask(second.id, {status:"running",stage:"uploading_images"}, tenant);
  client.checkLoginStatus = async shop => ({is_logged_in:true,username:shop.id===b.id ? "shop-b" : "shop-a"});
  await a.api("1688/shops/" + a.shop.id + "/status");
  await restart();
  await waitAll();
  const replay = await a.cli("ali1688_publish_batch",input);
  assert.equal(replay.tasks[0].id,first.id);
  assert.equal(replay.tasks[0].stage,"draft_verified");
  assert.equal(replay.tasks[1].status,"unconfirmed");
  assert.equal(writes.length,1);
  await a.api("1688/publish-tasks/"+second.id+"/retry",{version:1},409);
  assert.equal(writes.length,1);
});

test("跨店铺货分别锁定 SKU 库存和模板，逐店汇总只计一份交付", async t => {
  const {a,b,targets,waitAll,locals,client,writes} = await matrixFixture(t);
  const item = { ...targets.products[0], shop_terms:[{shop_id:b.id,sku_id:"silver",stock:8,price:"4.78"}] };
  const input = { ...targets, products:[item] };
  const check = await a.cli("ali1688_prepare_publish",input);
  assert.deepEqual(check.items.map(r=>r.stock),[12,8]);
  const publish = client.publishOffer;
  client.publishOffer = async (shop,req) => {
    assert.equal(req.product.sku[1].sku_stock, shop.id === b.id ? 8 : 12);
    assert.equal(req.product.shop_config.template_shop, "shop-"+shop.id);
    return publish(shop,req);
  };
  const batch = await a.cli("ali1688_publish_batch",{...input,request_key:"two-shops",wait_seconds:3});
  const [left,right] = batch.tasks;
  assert.equal(right.stage,"draft_verified");
  await a.api("1688/publish/approve",{task_id:left.id,shop_id:a.shop.id,version:1,draft_id:left.draft_id,confirm:true,request_key:"only-a"});
  await waitAll();
  locals().ali1688.sellerFetcher = async () => ({groups:{},items:[{offer_id:"8555",product:{list_filter:"valid",status:"在售"}}]});
  const done = await a.cli("ali1688_reconcile_publish_batch",{batch_id:batch.batch_id});
  assert.deepEqual(done.shops.map(s=>[s.verified,s.drafts]),[[1,0],[0,1]]);
  assert.equal(done.counts.verified,1);
  assert.equal(done.counts.verified_drafts,1);
  assert.equal(done.items[1].offer_id,"");
  assert.equal(writes.length,3);
});

test("多店连接未绑定、端口冲突与只读身份均不能借用其他店会话", async t => {
  const {a, b, targets, client, locals, writes, waitAll, tenant, repo} = await matrixFixture(t);
  const token = await a.issue(["ali1688:read"]);
  const routes = await a.api("1688/cdp", null, 200, token);
  assert.deepEqual(routes.routes[0].config,{bound:true});
  assert.equal(routes.routes[0].profile,undefined);
  const fresh = (await a.api("1688/shops",{name:"C"})).shop;
  repo.updateShopPublishConfig(fresh.id,{freight_template:"freight-"+fresh.id},tenant);
  assert.throws(() => repo.saveBrowserRoute(fresh.id, {ip:"127.0.0.1",port:9381},tenant),{code:"CDP_ENDPOINT_TAKEN"});
  const calls = [];
  const service = locals().ali1688;
  const { ShopBrowserRouter } = require("../src/services/ali1688-cdp-router");
  const router = new ShopBrowserRouter(t.name);
  service.processManager = { router, hasActiveWork:()=>false, closeAll:async()=>router.close(),
    async ensureStarted(shop) {
      calls.push(shop.id);
      if (shop.id === b.id) throw Object.assign(new Error("端口占用"),{code:"CDP_PORT_BUSY"});
      return true;
    }
  };
  const batch = await a.cli("ali1688_publish_batch",{...targets,shop_ids:[...targets.shop_ids,fresh.id],
    products:[targets.products[0]], request_key:"route-guard", wait_seconds:3});
  assert.deepEqual(batch.tasks.map(t=>t.stage),["draft_verified","paused_human","paused_human"]);
  assert.equal(batch.tasks[1].error_code,"CDP_PORT_BUSY");
  assert.equal(batch.tasks[2].error_code,"CDP_UNBOUND");
  assert.ok(!calls.includes(fresh.id));
  assert.equal(writes.length,1);
  repo.saveBrowserRoute(fresh.id,{ip:"127.0.0.1",port:9382},tenant);
  repo.updateShopStatus(fresh.id,{login_username:"shop-c"},tenant);
  client.checkLoginStatus = async () => ({is_logged_in:true,username:"shop-c"});
  await a.api("1688/publish-tasks/"+batch.tasks[2].id+"/retry",{version:1},202);
  await waitAll();
  assert.equal(repo.findPublishTask(batch.tasks[2].id,tenant).stage,"draft_verified");
  assert.equal(writes.length,2);
});

test("多店待提交期间令牌撤销，后续各行不得再写店", async t => {
  const {a, targets, client, locals, writes, tenant} = await matrixFixture(t);
  const check = client.checkLoginStatus;
  let revoked = false;
  client.checkLoginStatus = async (shop, body) => {
    if (!revoked) {
      revoked = true;
      const service = locals().authService;
      const token = service.listApiTokens(tenant)[0];
      service.revokeApiToken(tenant, token.id);
    }
    return check(shop, body);
  };
  const batch = await a.cli("ali1688_publish_batch",{...targets,request_key:"revoke",wait_seconds:3});
  assert.equal(revoked, true);
  assert.ok(batch.tasks.every(row => row.status === "failed"));
  assert.equal(writes.length,0);
});

const singleMatrix = (a, item, request_key) => ({ multi_shop: true, products: [item], shop_ids: [a.shop.id], request_key });
const approveRow = task => ({ task_id: task.id, shop_id: task.shop_id, draft_id: task.draft_id, version: task.payload.product_version,
  confirm: true, request_key: "approve-" + task.id });

test("同店验证跨批暂停草稿和已审批原稿，重启和重试都不能替代账号核验", async t => {
  const { a, targets, client, writes, waitAll, locals, tenant, restart } = await matrixFixture(t);
  const publish = input => a.cli("ali1688_publish_batch", input);
  const [one, two] = targets.products;
  const verified = (await publish({ ...singleMatrix(a, one, "first"), wait_seconds: 3 })).tasks[0];
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, platform_id: "three", cargo_number: "F-three", gallery_image_urls: [image_url] }, 201);
  const check = client.checkLoginStatus;
  client.checkLoginStatus = async () => {
    throw Object.assign(new Error("verify"), { code: "VERIFICATION_REQUIRED" });
  };
  const gate = Promise.withResolvers();
  const tasks = [];
  locals().ali1688._enqueueShopPublishLane(a.shop.id, () => gate.promise);
  try {
    tasks.push((await publish(singleMatrix(a, two, "pause"))).tasks[0]);
    tasks.push((await publish(singleMatrix(a, { ...one, platform_id: "three" }, "behind"))).tasks[0]);
    tasks.push((await a.api("1688/publish/approve", approveRow(verified))).task);
  } finally { gate.resolve(); }
  await waitAll();
  for (const { id } of tasks) {
    const saved = locals().ali1688.repository.findPublishTask(id, tenant);
    assert.equal(saved.status, "paused_human");
    assert.equal(saved.error_code, "VERIFICATION_REQUIRED");
  }
  assert.equal(writes.length, 1);
  client.checkLoginStatus = check;
  // Independent collection can mark a shop online without resolving its publishing challenge.
  locals().ali1688.repository.updateShopStatus(a.shop.id, { login_status: "online" }, tenant);
  await restart();
  const retry = (task, status) => a.api("1688/publish-tasks/" + task.id + "/retry",
    { version: 1, confirm: task.mode === "live" }, status);
  for (const task of tasks) assert.equal((await retry(task, 409)).code, "VERIFICATION_REQUIRED");
  assert.equal(writes.length, 1);
  assert.equal((await a.api("1688/shops/" + a.shop.id + "/status")).shop.login_status, "online");
  await retry(tasks[1], 202);
  await retry(tasks[2], 202);
  await waitAll();
  assert.deepEqual(writes.slice(1), [[a.shop.id, "draft", "F-three", undefined], [a.shop.id, "live", "F-one", verified.draft_id]]);
});

test("正式任务提交前版本失效可重新核验新版，丢失回执仍阻止重发", async t => {
  const { a, targets, client, repo, writes, waitAll, tenant } = await matrixFixture(t);
  const item = targets.products[0];
  const draft = async (version, key) => (await a.cli("ali1688_publish_batch",
    { ...singleMatrix(a, { ...item, version }, key), wait_seconds: 3 })).tasks[0];
  const first = await draft(1, "v1");
  const { image_url } = await a.cli("local_attach_image", { file: "sample.png" });
  const inspect = client.checkDraft;
  client.checkDraft = async (shop, args) => {
    await a.api("canvas/products/save", { ...product, ...item, product_name: "人工更新", cargo_number: "F-one",
      process: "电镀", packed_weight_g: 18, gallery_image_urls: [image_url],
      sku: [{ sku_id: "silver", SubSku1: "颜色:银", sku_price: "4.60", sku_stock: 12 }] });
    return inspect(shop, args);
  };
  const old = (await a.api("1688/publish/approve", approveRow(first))).task;
  await waitAll();
  assert.equal(repo.findPublishTask(old.id, tenant).error_code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(writes.length, 1);
  client.checkDraft = inspect;
  const updated = await draft(2, "v2");
  assert.equal(updated.stage, "draft_verified");
  assert.notEqual(updated.draft_id, first.draft_id);
  let attempts = 0;
  client.publishOffer = async () => { attempts++; throw Object.assign(new Error("unknown"), { code: "ALI1688_CLI_UNREACHABLE" }); };
  const live = (await a.api("1688/publish/approve", approveRow(updated))).task;
  await waitAll();
  assert.equal(repo.findPublishTask(live.id, tenant).status, "unconfirmed");
  const duplicate = await a.cli("ali1688_publish_batch", singleMatrix(a, { ...item, version: 2 }, "another"), true);
  assert.equal(duplicate.code, "ALI1688_PUBLISH_ACTIVE");
  assert.equal(attempts, 1);
});

test("HTTP and CLI replay the same matrix batch across property order, but reject changed shop terms", async t => {
  const { a, targets, writes } = await matrixFixture(t);
  const term = { stock: 0, price: "4.15", sku_id: "gold", shop_id: targets.shop_ids[0] };
  const request_key = "shared-identity";
  const http = await a.api("1688/publish/batch", { request_key, mode: "draft", multi_shop: true,
    items: [{ product_platform: "1688", product_platform_id: "one", version: 1, shop_ids: targets.shop_ids, shop_terms: [term] }] }, 202);
  const replay = stock => ({ request_key, shop_ids: targets.shop_ids, wait_seconds: 3,
    products: [{ ...targets.products[0], shop_terms: [{ ...term, stock }] }] });
  const cli = await a.cli("ali1688_publish_batch", replay(0));
  assert.equal(cli.replayed, true);
  assert.equal(cli.batch_id, http.batch_id);
  assert.deepEqual(cli.tasks.map(task => task.id), http.tasks.map(task => task.id));
  assert.equal((await a.cli("ali1688_publish_batch", replay(1), true)).code, "ALI1688_REQUEST_CONFLICT");
  assert.equal(writes.length, 2);
});

// ---- Consolidated from production-transport.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { CapabilityRegistry } = require("../src/kernel/capability-registry");
const { createExecutionContext } = require("../src/kernel/execution-context");
const { CommandPolicy } = require("../src/kernel/command-policy");
const { createAli1688Module } = require("../src/modules/ali1688/manifest");

const create = "ali1688_create_production_run", get = "ali1688_get_production_run";
const request = { platform: "1688", platform_id: "clover", version: 1, shop_id: 3, goal: "preflight", request_key: "clover-1" };
const run = { id: "run_" + "a".repeat(32), status: "completed", stage: "preflight", goal: "preflight",
  stock: 1, min_order: 2, unverified: ["process", "packed_weight_g"], can_queue_draft: true, can_queue_live: false,
  blockers: [], live_only_blockers: [{ code: "ALI1688_INSUFFICIENT_STOCK", message: "库存低于起订量" }] };

test("生产任务按凭证范围展示和执行，预检权限不能写入店铺", async () => {
  const registry = new CapabilityRegistry();
  const policy = new CommandPolicy();
  const calls = [];
  const production = { create: (...args) => { calls.push(args); return { run }; }, get: () => ({ run }) };
  createAli1688Module({ ali1688Service: { production } }).registerCapabilities(registry);
  const context = (scopes, enabled = true) => createExecutionContext({ tenantId: 7, userId: 2, apiTokenId: 1,
    scopes: ["cli:invoke", ...scopes], features: { allow_1688: enabled }, subscription: { is_active: true } });
  const call = (ctx, name, input) => policy.executeCapability(registry, registry.get(name), input, ctx);
  const read = context(["products:read", "ali1688:read"]);
  const seller = context(["ali1688:read", "ali1688:publish"]);
  const full = context(["ali1688:*", "products:*"]);
  for (const ctx of [seller, context(["*"], false), context(["products:read"])]) {
    assert.ok(!registry.toManifest(ctx).capabilities.some(cap => [create, get].includes(cap.command_name)));
  }
  const goal = ctx => registry.toManifest(ctx).capabilities.find(tool => tool.command_name === create).input_schema.properties.goal;
  assert.deepEqual(goal(read).enum, ["preflight"]);
  assert.deepEqual(goal(full).enum, ["preflight", "draft"]);
  await assert.rejects(call(read, create, { ...request, goal: "draft" }), { code: "SCOPE_INSUFFICIENT" });
  await assert.rejects(call(seller, get, { id: run.id }), { code: "SCOPE_INSUFFICIENT" });
  await assert.rejects(call(context(["*"], false), create, request), { code: "PLAN_UPGRADE_REQUIRED" });
  for (const change of [{ goal: "live" }, { cdp_id: "cdp-1" }, { shop_id: 0 }, { request_key: " " }, { version: 0 }]) {
    await assert.rejects(call(full, create, { ...request, ...change }), { code: "CAPABILITY_VALIDATION_ERROR" });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await call(read, create, request), { run });
  assert.deepEqual(calls[0], [request, 7, read.requestId]);
  await call(full, create, { ...request, goal: "draft" });
  assert.equal(calls.length, 2);
});
})();
