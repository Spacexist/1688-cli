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
const { makeBridge } = require("../../tools/starspace-mcp.cjs");

const cargo = "F-00221-镂空四叶草十字架";
const product = { platform: "1688", platform_id: "clover", version: 0, product_name: "四叶草耳钉",
  category_id: "23345", cargo_number: cargo, min_order: 2, unit: "只",
  sku: [{ sku_id: "F0022101", SubSku1: "变色坦桑", SubSku2: "单只装", sku_price: "4.24", sku_stock: 1 }] };
const endpoint = "production/runs";

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "production-runs-"));
  const config = makeTestConfig(dir);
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
    app = createApp({ config, autoBanLoopback: false, ali1688McpClient: client, ali1688ProcessManager: null });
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
    const mcp = async (name, args, isError = false) => {
      const bridge = makeBridge({ STARSPACE_TOKEN: key, STARSPACE_URL: base, STARSPACE_ASSET_DIR: dir });
      const { result } = await bridge({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      assert.equal(result.isError, isError, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    async function wait(id, detail = false) {
      for (let i = 0; i < (process.env.STARSPACE_TEST_SHOP ? 1600 : 100); i++) {
        const { run } = await api(endpoint + "/" + id + (detail ? "?detail=1" : ""));
        if (!["queued", "running"].includes(run.status) && run.stage !== "draft_received") return run;
        await delay(10);
      }
      assert.fail("run did not settle");
    }
    const request = { platform: "1688", platform_id: "clover", version: 1, shop_id: shop.id,
      goal: "preflight", request_key: "F00221-shop1-v1-preflight" };
    const submit = async change => (await api(endpoint, { ...request, ...change }, 202)).run;
    return { api, mcp, wait, submit, request, shop, issue };
  }
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(path.join(dir, "sample.png"), bytes);
  const { category_id, cargo_number, min_order, product_name, unit } = product;
  fs.writeFileSync(path.join(dir, "商品资料.json"), JSON.stringify({
    category_id, cargo_number, min_order, product_name, unit, gallery: ["sample.png"], details: ["sample.png"],
    sku: [{ ...product.sku[0], sku_image: "sample.png" }]
  }));
  return { actor, client, calls, restart, dir, locals: () => app.locals, sha: createHash("sha256").update(bytes).digest("hex") };
}

test("F-00221 从实际导入到后台预检、MCP 回读、重启恢复和请求去重，全程不访问店铺", async t => {
  const { actor, calls, restart, locals, sha } = await setup(t);
  const a = await actor("run_owner");
  const saved = await a.mcp("local_prepare_product", { shop_ids: [a.shop.id] });
  const input = { ...a.request, platform_id: saved.targets.products[0].platform_id };
  const { run } = await a.api(endpoint, input, 202);
  assert.match(run.id, /^run_[0-9a-f]{32}$/);
  assert.equal(run.status, "queued");
  const check = await a.wait(run.id);
  assert.equal(check.status, "completed");
  assert.equal(check.cargo_number, cargo);
  assert.equal(check.stock, 1);
  assert.equal(check.min_order, 2);
  assert.deepEqual(check.unverified, ["process", "packed_weight_g"]);
  assert.deepEqual(check.blockers, []);
  assert.ok(check.live_only_blockers.some(b => b.code === "ALI1688_INSUFFICIENT_STOCK"));
  assert.equal(check.can_queue_draft, true);
  assert.equal(check.can_queue_live, false);
  assert.equal(check.preflight, undefined);
  assert.equal(check.cdp_id, "cdp-" + a.shop.id);
  const { run: full } = await a.mcp("ali1688_get_production_run", { id: run.id, detail: true });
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
  assert.match(view, /处理工艺、包装重量待核实/);
  assert.match(view, /可存草稿，暂不能上架/);
  const replay = await a.mcp("ali1688_create_production_run", input);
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

test("同款草稿单独授权，重复提交只发一次，已知草稿先核对", async t => {
  const { actor, calls, restart, locals } = await setup(t);
  const a = await actor("draft_owner");
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const input = { ...a.request, goal: "draft", request_key: "draft-1" };
  const [one, two] = await Promise.all([a.mcp("ali1688_create_production_run", input), a.api(endpoint, input, 202)]);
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
  assert.equal(receipt.items[0].verified, false);
  assert.equal(receipt.counts.verified_drafts, 1);
  assert.equal(draft.stage, "draft_verified");
  assert.ok(draft.draft_check.reopened && draft.draft_check.verified);
  assert.equal(draft.draft_check.source, "created");
  assert.ok(Date.parse(draft.draft_check.checked_at) >= Date.parse(draft.draft_check.received_at));
  assert.ok(!JSON.stringify(draft).includes("payload"));
  assert.deepEqual((await a.api("1688/seller/overview")).production_runs, [draft]);
  const next = await a.wait((await a.submit({ ...input, request_key: "different-key" })).id);
  assert.equal(next.status, "draft");
  assert.equal(next.existing_draft_id, "7823");
  assert.equal(next.draft_check.source, "existing");
  assert.ok(next.draft_check.verified);
  await restart();
  assert.deepEqual(await a.submit(input), draft);
  assert.equal(locals().db.prepare("SELECT COUNT(DISTINCT draft_id) n FROM ali1688_publish_tasks").get().n, 1);
  assert.equal(calls.filter(c => c.body).length, 1);
  assert.equal(calls.length, 3);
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
  assert.equal((await b.mcp("ali1688_get_production_run", { id: run.id }, true)).code, "PRODUCTION_RUN_NOT_FOUND");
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

test("缺图、无规格、库存未填、无有效类目和错误价格均精确报告，零库存与空值区分", async t => {
  const { actor, calls } = await setup(t);
  const a = await actor("missing_inputs");
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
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
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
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
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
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
  await a.mcp("ali1688_retry_publish_task", { task_id: paused.task_id, version: 1, mode: "draft" });
  const done = await a.wait(paused.id);
  assert.equal(done.status, "draft");
  assert.equal(done.batch_id, paused.batch_id);
  assert.equal(done.task_id, paused.task_id);
  assert.equal(done.error_code, null);
  assert.equal(calls.length, 2);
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
  const { run } = await a.mcp("ali1688_create_production_run", { ...a.request, goal: "draft" });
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
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
  await a.api("canvas/products/save", { ...product, gallery_image_urls: [image_url] }, 201);
  const { images } = locals();
  images.readAssetById = async () => {
    await a.api("canvas/products/save", { ...product, version: 1, product_name: "新标题" });
    return images.readLocalImage(image_url);
  };
  const failed = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(failed.error_code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(failed.batch_id, null);
  const rejected = await a.mcp("ali1688_publish_batch", {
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
  const blocked = await a.wait((await a.submit({ goal: "draft", request_key: "blocked" })).id);
  assert.ok(blocked.blockers.some(b => b.code === "DRAFT_IDENTITY_MISMATCH"));
  const fixed = await a.wait((await a.mcp("ali1688_create_production_run",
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

test("同店完整货号在草稿箱命中后仅按该版本核对，交付单保留字段差异、缺项和时间", async t => {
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
    assert.equal(body.product.packed_weight_g, 18);
    assert.deepEqual(["weight","length","width","height"].map(k => Number(body.product.sku[0]["sku_" + k])), [2,4,3,1]);
    return { ...await read(shop, { ...body, draft_id: "853" }), differences, missing: ["sku_image_urls[0]"] };
  };
  const draft = await a.wait((await a.submit({ goal: "draft" })).id);
  assert.equal(draft.stage, "draft_mismatch", JSON.stringify(draft));
  assert.equal(draft.draft_id, "853");
  assert.equal(draft.draft_check.verified, false);
  assert.equal(draft.draft_check.reopened, true);
  assert.deepEqual(draft.draft_check.differences, differences);
  assert.deepEqual(draft.draft_check.missing, ["sku_image_urls[0]"]);
  await restart();
  const receipt = await a.mcp("ali1688_get_publish_delivery", { batch_id: draft.batch_id });
  assert.deepEqual(receipt.items[0].draft_check, draft.draft_check);
  assert.equal(receipt.items[0].product_version, 1);
  assert.equal(receipt.items[0].shop_id, a.shop.id);
  assert.equal(receipt.counts.verified_drafts, 0);
  assert.equal(receipt.counts.drafts, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test("查重缺少证据、返回错店错任务、账号漂移或商品被编辑，均不能写店铺", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("check_guard");
  await a.api("canvas/products/save", product, 201);
  const read = client.checkDraft;
  let index = 0;
  const submit = async () => a.wait((await a.submit({ goal: "draft", request_key: "guard-" + ++index })).id);
  for (const partial of [{ complete: false }, { missing: ["cargo_number"] }, { shop_id: 999 },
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
  client.checkDraft = async (shop, body) => {
    await a.api("canvas/products/save", { ...product, version: 1, product_name: "人工编辑" });
    return read(shop, body);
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
  const again = await a.mcp("ali1688_reconcile_publish_batch", { batch_id: pending.batch_id });
  assert.equal(again.items[0].draft_check.verified, false);
  assert.equal(again.counts.verified_drafts, 0);
  assert.equal(calls.filter(c => c.body).length, 1);
});

test("丢失提交回执后不能重试或换键重发，按完整货号找回唯一草稿", async t => {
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
  const reconcile = () => a.mcp("ali1688_reconcile_publish_batch", { batch_id: lost.batch_id });
  assert.equal((await reconcile()).items[0].status, "unconfirmed");
  const read = client.checkDraft;
  client.checkDraft = async (shop, body) => ({ ...await read(shop, body),
    differences: [{ field: "cargo_number", expected: cargo, actual: "其他货号" }] });
  const wrong = await a.mcp("ali1688_reconcile_publish_batch", { batch_id: lost.batch_id, existing_draft_id: "123" });
  assert.equal(wrong.items[0].status, "unconfirmed");
  assert.equal(wrong.items[0].draft_check.candidate_id, "123");
  client.checkDraft = async (shop, body) => {
    assert.equal(body.cargo_number, cargo);
    assert.ok(!body.draft_id);
    return read(shop, { ...body, draft_id: "612" });
  };
  const recovered = await reconcile();
  assert.equal(recovered.items[0].draft_id, "612");
  assert.equal(recovered.items[0].draft_check.source, "reconciled");
  assert.ok(recovered.items[0].draft_check.received_at);
  assert.equal(recovered.items[0].draft_check.candidate_id, undefined);
  assert.equal((await a.wait(lost.id)).stage, "draft_verified");
  assert.equal(calls.filter(c => c.body).length, 1);
});

test("F-00221 单店单档保存、重新打开、核验图片顺序、重放与只读复核", async t => {
  const { actor, client, dir, restart } = await setup(t);
  const endpoint = process.env.STARSPACE_TEST_SHOP;
  const calls = [];
  let shopClient = client;
  if (endpoint) {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
    const { Ali1688McpClient } = require("../src/services/ali1688-mcp.client");
    const sidecar = new Ali1688McpClient();
    const route = { mcp_url: endpoint, auth_token: "test-key" };
    shopClient = {
      checkDraft: (_, body) => sidecar.checkDraft(route, body),
      publishOffer: (_, body, parts) => sidecar.publishOffer(route, body, parts)
    };
  }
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
  const originals = endpoint && process.env.TEST_1688_SAMPLE_DIR;
  const main = originals ? "main.jpg" : "sample.png";
  if (originals) {
    // Only these two original images enter the temporary offline fixture.
    fs.copyFileSync(path.join(originals, "F-00221-主图.jpg"), path.join(dir, main));
    fs.copyFileSync(path.join(originals, "F0022101-单只规格图.png"), path.join(dir, "sku.png"));
  } else {
    fs.writeFileSync(path.join(dir, "sku.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NMQ0AAAwDoPo33arYsQQMkB6LQCAQCAQCgUAg+BIMi1X0pjxKe0gAAAAASUVORK5CYII=", "base64"));
  }
  fs.writeFileSync(path.join(dir, "商品资料.json"), JSON.stringify({
    cargo_number: cargo, category_id: "1037271", product_name: product.product_name,
    min_order: 2, unit: "只", process: null, packed_weight_g: null,
    gallery: [main], details: ["sku.png", main], sku: [{ ...product.sku[0], sku_image: "sku.png",
      SubSku1: "颜色:F0022101#变色坦桑", SubSku2: "纯度:单只#铜加钛外螺纹#0.8*6mm" }],
    attributes_json: [{ name: "饰头材质", value: "环保铜" }, { name: "杆材质", value: "钛合金" },
      { name: "饰头尺寸", value: "6.9 × 6.7 mm" }, { name: "穿戴规格", value: "0.8 × 6 mm" },
      { name: "螺纹类型", value: "外螺纹" }], listing_json: { description: "单只计价，2 只起批。" }
  }));
  const imported = await a.mcp("local_prepare_product", { shop_ids: [a.shop.id] });
  const input = { ...a.request, goal: "draft", request_key: "clover-draft",
    platform_id: imported.targets.products[0].platform_id };
  const first = await a.wait((await a.submit(input)).id);
  assert.equal(first.stage, "draft_verified", JSON.stringify(first));
  assert.equal(first.stock, 1);
  assert.equal(first.min_order, 2);
  assert.equal(first.can_queue_live, false);
  assert.deepEqual(first.unverified, ["process", "packed_weight_g"]);
  assert.ok(first.draft_check.reopened);
  await restart();
  const replay = await a.mcp("ali1688_create_production_run", input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.run.id, first.id);
  const second = await a.wait((await a.submit({ ...input, request_key: "clover-recheck" })).id);
  assert.equal(second.draft_id, first.draft_id);
  assert.equal(second.stage, "draft_verified");
  assert.equal(second.draft_check.source, "existing");
  assert.deepEqual(calls, ["lookup", "save", "open", "open"]);
});

test("生产任务接单时已绑定账号，异步读图期间换号不能改写目标", async t => {
  const { actor, client, calls, locals } = await setup(t);
  const a = await actor("switch_before_queue");
  const { image_url } = await a.mcp("local_attach_image", { file: "sample.png" });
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
