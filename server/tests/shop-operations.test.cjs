const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { randomUUID } = require("node:crypto");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { Ali1688Repository } = require("../src/repositories/ali1688.repository");
const { Ali1688Service } = require("../src/services/ali1688.service");
const { AuthService } = require("../src/services/auth.service");
const { createExecutionContext } = require("../src/kernel/execution-context");
const { ShopRecords } = require("../src/repositories/shop-operations.repository");
const { schema } = require("../src/schemas/shop-operations");
const { makeTestConfig } = require("./temporary-config.cjs");
const { createApp } = require("../src/app");
const { execute } = require("../../cli/commands.cjs");
const date = "2026-10-30",
  captured_at = date + "T01:00:00Z";
const range = { start: date, end: "2026-11-02", period: "day" };
const page = { date, pages: 1, page: 1, captured_at };
const offer = {
  offer_id: "123",
  title: "耳钉",
  status: "live",
  cargo: "A",
  listed: date,
  skus: [
    { code: "G", price: 10, stock: 0, local_sku: "gold" },
    { code: "S", stock: 12, local_sku: "silver" },
    { code: "U", stock: null }
  ]
};
const change = { kind: "change", offer_id: "123", patch: { skus: [{ code: "S", stock: 8 }] } };
const price = { kind: "change", offer_id: "123", patch: { skus: [{ code: "G", price: 7 }] } };
const order = {
  order_id: "o",
  line_id: "line",
  updated: captured_at,
  status: "paid",
  sku: "S",
  offer_id: "123",
  qty: 4
};
function setup(t, reader) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "ops-store-"));
  const db = openSqliteDatabase(path.join(tmp.path, "test.db"));
  t.after(() => {
    db.close();
    tmp.remove();
  });
  const auth = new AuthService({ db });
  const { user } = auth.createUserWithTenant({
    username: "operator-test",
    password: "example-1688",
    role: "admin",
    planCode: "pro"
  });
  const ali = new Ali1688Service({
    repository: new Ali1688Repository({ db }),
    authService: auth,
    operationsReader: reader,
    mcpClient: {}
  });
  const tenantId = user.tenant_id;
  const shop = ali.upsertShop({ name: "demo" }, tenantId);
  ali.repository.updateShopStatus(shop.id, { login_status: "online", login_username: "demo" }, tenantId);
  const store = new ShopRecords(db, tenantId, shop.id);
  const ctx = createExecutionContext({ userId: user.id, tenantId, role: "admin", scopes: ["*"] });
  const run = (op, input = {}, who = ctx) =>
    ali.operations.run(
      op,
      schema[op].parse({
        shop_id: shop.id,
        ...(["import", "submit", "update", "select", "todo", "policy"].includes(op)
          ? { request_key: randomUUID() }
          : {}),
        ...input
      }),
      who
    );
  return { run, store, ctx, ali };
}
test("lost receipt: one manual task, optimistic lock and precise online readback; zero SKU and draft intact", async (t) => {
  let current = structuredClone(offer);
  const { run, store, ali } = setup(t, { read: async () => ({ row: current, account: "demo", shop_id: 1 }) });
  ali.repository.createPublishTask(
    { id: "draftB", shop_id: 1, mode: "draft", status: "draft", product_platform_id: "B", draft_id: "234" },
    store.tenant
  );
  const plan = await run("preview", { intent: change });
  assert.deepEqual(plan.diff, [{ sku: "S", field: "stock", before: 12, after: 8 }]);
  const input = { intent: change, version: plan.version, confirm: true, request_key: "once" };
  current.title = "平台更新";
  await assert.rejects(run("submit", input), { code: "STALE_PREVIEW" });
  current.title = offer.title;
  const task = await run("submit", input);
  assert.equal((await run("submit", input)).id, task.id);
  await assert.rejects(run("submit", { ...input, intent: price }), { code: "REQUEST_CONFLICT" });
  await assert.rejects(run("submit", { ...input, request_key: "another" }), { code: "UNRESOLVED_OPERATION" });
  const check = { task_id: task.id, action: "recheck", confirm: true };
  assert.equal((await run("update", check)).state, "checking");
  current.skus[1].stock = 8;
  current.skus.reverse();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await run("update", check)).state, "completed");
  const view = await run("board", range);
  assert.equal(view.tasks.length, 1);
  assert.equal(view.offers[0].skus.find((s) => s.code === "G").stock, 0);
  assert.equal(view.uploads[0].status, "draft");
});
test("three pages, timeout on page 2, checkpoint retry, rerun and unknown stock", async (t) => {
  const seen = [];
  const { run } = setup(t, {
    page: async ({ page }) => {
      seen.push(page);
      if (page === 2 && seen.length === 2) throw Error("timeout");
      return { account: "demo", shop_id: 1, pages: 3, rows: [{ ...offer, offer_id: String(page) }] };
    }
  });
  const params = { date, dataset: "offers", source: "seller" };
  const first = await run("sync", params);
  assert.equal(first.covered, 2);
  assert.deepEqual(first.missing, [2]);
  assert.equal((await run("sync", params)).complete, true);
  assert.deepEqual(seen, [1, 2, 3, 2]);
  await run("sync", params);
  const b = await run("board", range);
  assert.equal(b.offers.length, 3);
  assert.deepEqual(
    b.offers[0].skus.map((x) => x.stock),
    [0, 12, null]
  );
});
test("cross-month metrics preserve gaps, zeroes, exact cargo and deduplicated optimisation", async (t) => {
  const { run } = setup(t);
  await run("import", { dataset: "offers", ...page, rows: [offer, { ...offer, offer_id: "456", cargo: "AA" }] });
  const day = {
    dataset: "metrics",
    ...page,
    rows: [
      { gmv: 0, orders: 0, visitors: 2 },
      { offer_id: "123", orders: 0, exposure: 5 },
      { offer_id: "456", orders: 1, exposure: 6 }
    ]
  };
  await run("import", day);
  await run("import", day);
  await run("import", {
    ...day,
    date: "2026-11-01",
    pages: 2,
    rows: [
      { gmv: 30, orders: 2 },
      { offer_id: "123", orders: 0, exposure: 7 }
    ]
  });
  for (const period of ["day", "week", "month"]) {
    const r = (await run("board", { ...range, period })).report;
    assert.equal(
      r.periods.reduce((n, x) => n + (x.gmv || 0), 0),
      30
    );
    assert.deepEqual(
      r.daily.map((x) => x.gmv),
      [0, null, 30, null]
    );
    assert.equal(r.analysis[0].current.reason, "missing");
  }
  const exact = { ...range, end: date, cargo: "A" };
  const result = (await run("board", exact)).report;
  assert.equal(result.analysis.length, 1);
  assert.equal(result.analysis[0].current.reason, "unconverted");
  const todo = {
    ...exact,
    offer_id: "123",
    assignee: "A",
    review: "2026-11-07",
    due: "2026-10-31",
    reason: "unconverted"
  };
  assert.equal((await run("todo", todo)).id, (await run("todo", todo)).id);
});
test("two competitor baselines, three sources, one tentative group, no duplicate production", async (t) => {
  const { run } = setup(t);
  for (const source of ["A", "B"]) {
    const row = { source, title: "旧款", offer_id: "100" };
    const add = (rows) => run("import", { ...page, source, dataset: "competitors", rows });
    await add([row]);
    const next = [row, { ...row, offer_id: "101", title: "同款", spec: "S" }];
    if (source === "B") next.push({ ...row, offer_id: "102", title: "不同款" });
    await add(next);
    await add(next);
  }
  const { competitors } = await run("board", range);
  assert.equal(competitors.rows.length, 3);
  assert.equal(competitors.matches.length, 1);
  for (let n = 0; n < 2; n++)
    await run("select", { keys: competitors.rows.map((x) => x.key), decision: "production" });
  assert.equal((await run("board", range)).tasks.length, 3);
});
test("order isolation, split shipment and refund checks, manual evidence is not online proof", async (t) => {
  const { run, store } = setup(t);
  await run("import", { ...page, dataset: "offers", rows: [offer] });
  for (let n = 0; n < 2; n++) await run("import", { ...page, dataset: "orders", rows: [order] });
  const data = await run("board", range);
  assert.equal(data.orders.length, 1);
  assert.equal(data.picking.items[0].qty, 4);
  const intent = { kind: "ship", order_id: "o", line_id: "line", qty: 2, carrier: "SF", tracking: "ABC" };
  await assert.rejects(run("preview", { intent: { ...intent, qty: 5 } }));
  const plan = await run("preview", { intent });
  const task = await run("submit", { intent, version: plan.version, confirm: true });
  const receipt = { action: "receipt", task_id: task.id, confirm: true, receipt: "receipt01" };
  assert.equal((await run("update", receipt)).state, "checking");
  await run("import", {
    ...page,
    dataset: "orders",
    rows: [{ ...order, status: "partial", parcels: [{ qty: 2, carrier: "SF", tracking: "ABC" }] }]
  });
  assert.equal((await run("update", { ...receipt, action: "recheck" })).state, "checking");
  assert.equal((await run("board", range)).picking.items.length, 0);
  const restricted = createExecutionContext({
    tenantId: store.tenant,
    userId: 1,
    role: "admin",
    scopes: ["operations:read", "operations:orders"]
  });
  await assert.rejects(
    run(
      "preview",
      { intent: { kind: "refund", order_id: "o", line_id: "line", amount: 1, refund_id: "R", reason: "退货" } },
      restricted
    ),
    { statusCode: 403 }
  );
  assert.equal(store.list("audit")[0].outcome, "SHOP_FORBIDDEN");
  assert.equal(
    schema.import.safeParse({
      shop_id: 1,
      ...page,
      request_key: "x",
      dataset: "orders",
      rows: [{ ...order, phone: "private" }]
    }).success,
    false
  );
});
test("HTTP, CLI and MCP share risk rules and identity; approval and revocation are checked on the server", async (t) => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "ops-http-"));
  const app = createApp({
    config: makeTestConfig(tmp.path),
    ali1688ProcessManager: null,
    ali1688McpClient: {},
    autoBanLoopback: false
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await app.locals.imageCpuPool?.close?.();
    app.locals.images?.close?.();
    app.locals.permanentProductsDb?.close?.();
    app.locals.db.close();
    tmp.remove();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const auth = app.locals.authService,
    ali = app.locals.ali1688;
  const password = "Example-test-789";
  const { user } = auth.createUserWithTenant({ username: "manager", password, role: "admin", planCode: "pro" });
  const tenant = user.tenant_id,
    shop_id = ali.upsertShop({ name: "demo" }, tenant).id;
  ali.upsertShop({ name: "other" }, tenant);
  const login = (username) =>
    auth.login({ username, password, deviceFingerprint: "device-" + username }).access_token;
  const root = login("manager");
  const post = async (op, input = {}, token = root, status = 200) => {
    const resp = await fetch(url + "/api/v1/1688/operations/" + op, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(op === "shops" ? {} : { shop_id, ...input })
    });
    const result = await resp.json();
    assert.equal(resp.status, status, JSON.stringify(result.error));
    return result.data;
  };
  const add = async (username, actions) =>
    post("account", {
      username,
      actions,
      password,
      status: "active",
      revision: 0,
      shops: [shop_id],
      request_key: randomUUID()
    });
  const a = await add("viewer", ["read"]);
  await add("approver", ["read", "approve"]);
  const viewer = login("viewer"),
    approver = login("approver");
  const key = auth.createApiToken(tenant, a.id, { name: "reader" }).plaintext_key;
  assert.equal((await post("shops", {}, key)).shops.length, 1);
  await post("board", { ...range, shop_id: 2 }, viewer, 403);
  await post("admin", {}, viewer, 403);
  await post("import", { ...page, dataset: "offers", rows: [offer], request_key: "offers" });
  const settings = (await post("admin")).policy;
  const rules = { ...settings.rules, drop: 20 };
  const trial = await post("policy", { rules, version: 0, request_key: "test" });
  await post("policy", { rules, version: 0, request_key: "save", trial: trial.trial });
  const plan = await post("preview", { intent: price });
  const input = { shop_id, intent: price, version: plan.version, confirm: true, request_key: "price" };
  const file = path.join(tmp.path, "input.json");
  fs.writeFileSync(file, JSON.stringify(input));
  const created = (await execute(["ops", "--action", "submit", "--file", file, "--url", url, "--token", root])).data;
  assert.equal(created.state, "review");
  assert.equal((await post("submit", input)).id, created.id);
  const mcpKey = auth.createApiToken(tenant, user.id, { name: "ops" }).plaintext_key;
  const res = await fetch(url + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + mcpKey },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ali1688_ops_submit", arguments: input }
    })
  });
  assert.equal((await res.json()).result.structuredContent.id, created.id);
  const approval = { task_id: created.id, action: "approve", confirm: true, request_key: "review" };
  await post("update", approval, viewer, 403);
  assert.equal((await post("update", approval, approver)).state, "pending");
  assert.equal((await post("board", range)).offers[0].skus[0].price, 10);
  const revert = await post("policy", { rules: settings.rules, version: 1, request_key: "test2" });
  await post("policy", { rules: settings.rules, version: 1, trial: revert.trial, request_key: "rollback" });
  assert.equal((await post("admin")).audit.find((e) => e.request === "price").version, 1);
  await post("account", {
    user_id: a.id,
    revision: a.revision,
    actions: ["read"],
    shops: [shop_id],
    status: "disabled",
    request_key: "disable"
  });
  await post("shops", {}, viewer, 401);
  assert.throws(() => auth.verifyBearerRequest("Bearer " + key));
  assert.equal((await post("shops")).shops.length, 2);
});

test("limits survive retries and cannot be lifted by operators; source failures preserve successful snapshot", async (t) => {
  const { run, store, ali } = setup(t);
  const { rules } = (await run("admin")).policy;
  rules.sources.seller.daily = 1;
  const { trial } = await run("policy", { rules, version: 0 });
  await run("policy", { rules, version: 0, trial });
  const guard = ali.operations.guard;
  guard.start(store.tenant, store.shop, "seller")(null, { rows: 2 });
  assert.throws(() => guard.start(store.tenant, store.shop, "seller"), { statusCode: 429 });
  const traffic = guard.start(store.tenant, store.shop, "traffic");
  assert.throws(() => guard.start(store.tenant, store.shop, "traffic"), { statusCode: 429 });
  traffic({ code: "RATE_LIMIT", retryAfter: 120 });
  assert.ok(store.get("source", "traffic").resume > Date.now() + 110000);
  const peer = guard.start(store.tenant, store.shop, "competitors");
  peer({ code: "LOGIN_REQUIRED" });
  assert.throws(() => guard.start(store.tenant, store.shop, "competitors"), { statusCode: 429 });
  assert.equal(store.get("source", "seller").rows, 2);
  assert.equal(store.list("audit")[0].version, 1);
});
test("a late collection success cannot clear verification or an upstream cooldown", async t => {
  const { run, store, ali } = setup(t);
  const { rules } = (await run("admin")).policy;
  rules.sources.traffic.concurrency = 2;
  rules.sources.seller.concurrency = 2;
  rules.maximum = 10;
  const { trial } = await run("policy", { rules, version: 0 });
  await run("policy", { rules, version: 0, trial });
  const guard = ali.operations.guard;
  for (const [source, error] of [["traffic", {statusCode:429, retryAfter:180}], ["seller", {code:"VERIFICATION_REQUIRED"}]]) {
    const start = () => guard.start(store.tenant, store.shop, source);
    const first = start(), second = start();
    first(error);
    second();
    assert.throws(start, { code:"COLLECTION_PAUSED" });
  }
  assert.ok(store.get("source","traffic").resume > Date.now() + 175000);
  assert.equal(store.get("source","seller").paused,true);
  guard.publish(store.tenant,store.shop,"live",{sku:[{sku_price:"4.24"}]});
  assert.throws(() => guard.publish(store.tenant,store.shop,"draft",{sku:[{sku_price:"11.00"}]}), {code:"SHOP_PRODUCT_REVIEW"});
});
test("changing the seller account cannot carry previous shop operations into a new preview", async t => {
  const { run, store, ali } = setup(t);
  await run("import",{...page,dataset:"offers",rows:[offer]});
  ali.repository.updateShopStatus(store.shop,{login_status:"online",login_username:"other"},store.tenant);
  await assert.rejects(run("preview",{intent:price}), {code:"SESSION_CHANGED"});
  await assert.rejects(run("board",range), {code:"SESSION_CHANGED"});
});
test("workspace and shop line IDs stay isolated, manual parcel followed by verified partial shipment", async (t) => {
  let remote = structuredClone(order);
  const { run, store, ali } = setup(t, { read: async () => ({ shop_id: 1, account: "demo", row: remote }) });
  const s2 = ali.upsertShop({ name: "other" }, store.tenant);
  await run("import", { ...page, dataset: "orders", shop_id: s2.id, rows: [{ ...order, qty: 100 }] });
  const foreign = ali.operations.auth.createUserWithTenant({
    username: "other",
    password: "Isolated-123",
    planCode: "pro"
  });
  const other = createExecutionContext({ tenantId: foreign.user.tenant_id, userId: foreign.user.id, role: "owner" });
  await assert.rejects(run("board", range, other), { statusCode: 403 });
  const intent = { kind: "ship", order_id: "o", line_id: "line", qty: 2, carrier: "SF", tracking: "ABC" };
  const { version } = await run("preview", { intent });
  const task = await run("submit", { intent, version, confirm: true });
  await new Promise((r) => setTimeout(r, 5));
  remote = { ...order, parcels: [{ carrier: "SF", tracking: "ABC", qty: 2 }], status: "partial" };
  assert.equal((await run("update", { action: "recheck", task_id: task.id, confirm: true })).state, "completed");
  assert.equal((await run("board", range)).orders[0].qty, 4);
  assert.equal((await run("board", { ...range, shop_id: s2.id })).orders[0].qty, 100);
  await assert.rejects(run("preview", { intent }));
});
test("flat-account migration reconciles only a private backup and preserves the payer", async (t) => {
  const { rehearse } = require("../../scripts/rehearse-shop-accounts.cjs");
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "shop-migration-"));
  const file = path.join(tmp.path, "source.db");
  const db = openSqliteDatabase(file);
  t.after(() => {
    db.close();
    tmp.remove();
  });
  const auth = new AuthService({ db });
  const owner = auth.createUserWithTenant({
    username: "member-root",
    password: "Password-123",
    planCode: "pro",
    maxSubAccounts: 3
  });
  const child = auth.createSubAccount(owner.user.tenant_id, owner.user.id, {
    username: "member-two",
    password: "Password-456"
  });
  const target = path.join(tmp.path, "private");
  const result = await rehearse(file, target);
  assert.equal(result.accounts, 2);
  assert.equal(result.credits, db.prepare("SELECT SUM(credits_balance) n FROM tenants").get().n);
  const mapping = JSON.parse(fs.readFileSync(path.join(target, "mapping.json"), "utf8"));
  assert.equal(mapping.tenants.find((t) => t.id === child.user.tenant_id).payer, owner.user.tenant_id);
  assert.equal(
    db.prepare("SELECT parent_user_id FROM users WHERE id=?").get(child.user.id).parent_user_id,
    owner.user.id
  );
  await assert.rejects(rehearse(file, target), { code: "EEXIST" });
});
