"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once, EventEmitter } = require("node:events");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { STUDIO_STEPS } = require("../src/services/studio.service");
const { serializeProductMetadata } = require("../src/storage/image-metadata");
const { makeTestConfig } = require("./temporary-config.cjs");

const key = { platform: "1688", platform_id: "A" };
const route = "/api/v1/studio/products/1688/A";

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-note-"));
  const config = makeTestConfig(dir);
  config.storage.privateImagesDirectory = path.join(dir, "images");
  let app, base, lifecycle;
  async function restart() {
    await lifecycle?.shutdown();
    app = createApp({ config, autoBanLoopback: false, ali1688ProcessManager: null });
    const server = http.createServer(app);
    lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
    await once(server.listen(0, "127.0.0.1"), "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  t.after(async () => {
    await lifecycle?.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await restart();
  async function account(username) {
    const auth = app.locals.authService;
    const { user } = await auth.createUserWithTenantAsync({
      username, password: "Temporary123!", tenantName: username, planCode: "pro"
    });
    const token = scopes => auth.createApiToken(user.tenant_id, user.id, {
      name: username, scopes: ["cli:invoke", ...scopes]
    }).plaintext_key;
    const write = token(["products:read", "products:write"]), read = token(["products:read"]);
    const run = fn => runWithTenantContext({ tenantId: user.tenant_id, userId: user.id }, fn);
    async function request(url, method = "GET", body, authToken = write, expected = 200) {
      const response = await fetch(base + url, {
        method, headers: { Authorization: "Bearer " + authToken, "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      const json = await response.json();
      assert.ok([].concat(expected).includes(response.status), response.status + " " + JSON.stringify(json.error));
      return json.error || json.data || json.result;
    }
    const put = (note, status = 200, authToken) => request(route + "/note", "PUT", note, authToken, status);
    const cli = async(name,args,authToken)=>name?
      {structuredContent:await request("/api/v1/cli/commands/"+name,"POST",args,authToken,[200,400,403])}:
      {tools:(await request("/api/v1/cli/commands","GET",undefined,authToken)).capabilities.map(t=>({name:t.command_name}))};
    const create = (id = "A") => run(async () => {
      const { studio, images } = app.locals;
      const image = (await images.forTenant().put(createCanvas(72, 72).encodeSync("png"))).image_url;
      return studio.initProduct({
        ...key, platform_id: id, product_name: "样品", gallery_image_urls: [image],
        sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] },
        sku: [{ sku_id: "P", sku_price: "3.25", sku_stock: 0, sku_image_url: image }]
      });
    });
    return { run, read, create, request, cli, put };
  }
  return { account, restart, get locals() { return app.locals; } };
}

test("a single note survives restart independently of product edits and approval, including concurrent saves and clearing", async t => {
  const f = await fixture(t);
  const a = await f.account("notes_owner");
  const initial = (await a.create()).review_note;
  assert.deepEqual(initial, { product_id: initial.product_id, text: "", version: 0 });
  assert.ok(Number.isSafeInteger(initial.product_id) && initial.product_id > 0);
  const approved = await a.request(route + "/stages/upload", "POST", { version: 1 });
  // HTTP responses refresh local image signatures. Compare the exact stored state and both unsigned views.
  const readPipeline = () => a.run(() => f.locals.studio.repository.getPipeline(key.platform, key.platform_id));
  const stored = readPipeline();
  assert.equal(stored.stages.upload.status, "approved");
  assert.deepEqual(JSON.parse(serializeProductMetadata(approved.pipeline)), stored);
  const publish = t.mock.method(f.locals.events, "publish");
  for (const bad of [{ text: "" }, { ...initial, text: "超".repeat(601) }, { ...initial, text: null },
    { ...initial, version: -1 }, { ...initial, product_id: "A" }, { ...initial, product_name: "改标题" }]) {
    assert.equal((await a.put(bad, 400)).code, "STUDIO_VALIDATION_ERROR");
  }
  const text = "  价格\n" + "验".repeat(595);
  const first = await a.put({ ...initial, text });
  assert.deepEqual(first, { review_note: { ...initial, text, version: 1 } });
  const writes = await Promise.all(["改价", "换图"].map(text =>
    a.put({ ...first.review_note, text }, [200, 409])));
  const winner = writes.find(w => w.review_note?.version === 2)?.review_note;
  assert.ok(winner);
  assert.equal(writes.filter(w => w.code === "STUDIO_NOTE_VERSION_CONFLICT").length, 1);
  assert.equal((await a.put(first.review_note, 409)).code, "STUDIO_NOTE_VERSION_CONFLICT");
  const ws = await a.request(route);
  assert.deepEqual(ws.review_note, winner);
  assert.equal(ws.product.version, 1);
  assert.equal(ws.studio_status, "approved");
  assert.deepEqual(readPipeline(), stored);
  assert.deepEqual(JSON.parse(serializeProductMetadata(ws.pipeline)), stored);
  assert.deepEqual(ws.revisions, []);
  assert.equal(publish.mock.callCount(), 0);
  await a.request(route, "PUT", { version: 1, product_name: "修改后" });
  await f.restart();
  const reopened = await a.request(route);
  assert.deepEqual(reopened.review_note, winner);
  assert.equal(reopened.product.version, 2);
  const cleared = await a.put({ ...winner, text: "" });
  assert.deepEqual(cleared.review_note, { ...initial, version: 3 });
  assert.equal((await a.put({ ...initial, text: "旧窗口" }, 409)).code, "STUDIO_NOTE_VERSION_CONFLICT");
});

test("Studio and CLI share one note, respect scope and tenant, and reject reuse after deletion", async t => {
  const f = await fixture(t);
  const a = await f.account("notes_left"), b = await f.account("notes_right");
  const first = (await a.create()).review_note;
  const tool = "products_save_review_note";
  const input = { ...key, ...first, text: "独立草稿" };
  assert.equal((await a.put(first, 403, a.read)).code, "SCOPE_INSUFFICIENT");
  assert.equal((await b.put(first, 404)).code, "PRODUCT_NOT_FOUND");
  assert.equal((await a.cli(null, null, a.read)).tools.some(x => x.name === tool), false);
  assert.equal((await a.cli(tool, input, a.read)).structuredContent.code, "SCOPE_INSUFFICIENT");
  assert.equal((await a.cli(tool, { ...input, text: "笔".repeat(601) })).structuredContent.code, "CAPABILITY_VALIDATION_ERROR");
  const saved = (await a.cli(tool, input)).structuredContent.review_note;
  assert.deepEqual(saved, { ...first, text: input.text, version: 1 });
  assert.deepEqual((await a.request(route)).review_note, saved);
  const changed = (await a.put({ ...saved, text: "人工更新" })).review_note;
  const detail = (await a.cli("products_get_detail", { ...key, include_studio: true }, a.read)).structuredContent;
  assert.deepEqual(detail.review_note, changed);
  assert.deepEqual(Object.keys((await a.cli("products_get_detail", key)).structuredContent), ["product"]);
  const other = (await b.create()).review_note;
  assert.notEqual(other.product_id, first.product_id);
  assert.equal((await b.put(first, 409)).code, "STUDIO_NOTE_VERSION_CONFLICT");
  await b.put({ ...other, text: "其他工作区" });
  await a.request("/api/v1/products/1688/A?version=1", "DELETE");
  assert.equal(f.locals.db.prepare("SELECT COUNT(*) n FROM studio_review_notes WHERE product_id=?").get(first.product_id).n, 0);
  const recreated = (await a.create()).review_note;
  assert.equal(recreated.version, 0);
  assert.notEqual(recreated.product_id, first.product_id);
  assert.equal((await a.put({ ...first, text: "同号旧款" }, 409)).code, "STUDIO_NOTE_VERSION_CONFLICT");
  assert.equal((await a.request(route)).review_note.text, "");
  assert.equal((await b.request(route)).review_note.text, "其他工作区");
});

test("sending a product note wakes all steps, and only an explicit changed output or whole-product approval closes it", async t => {
  const f = await fixture(t);
  const a = await f.account("notes_feedback");
  const initial = (await a.create()).review_note;
  const text = "修正售价和名称";
  const send = (version, note) => a.request(route + "/decision", "POST", {
    version, step: "all", decision: "changes_requested", summary: note,
    items: [{ target: "product", kind: "product", label: "商品笔记", note }]
  });
  const waits = STUDIO_STEPS.map(step => a.run(() => f.locals.studio.waitForReview({
    platform: "1688", platformId: "A", step, timeoutMs: 10000
  })));
  const saved = await a.put({ ...initial, text });
  assert.equal((await a.request(route)).agent.count, waits.length);
  const sent = await send(1, text);
  const id = sent.revision.id;
  assert.equal(sent.revision.step, "all");
  assert.equal(sent.studio_status, "rework");
  assert.equal(sent.woke_agents, waits.length);
  assert.equal(sent.pipeline.stages.images.status, "pending_review");
  for (const result of await Promise.all(waits)) {
    assert.equal(result.revision.id, id);
    assert.equal(result.step, "all");
    assert.equal(result.revision.items[0].note, text);
  }
  await a.put({ ...saved.review_note, text: "另一条问题" });
  const feedback = await a.request("/api/v1/studio/revisions/" + id);
  assert.equal(feedback.revision.summary, text);
  const second = await send(1, "另一条问题");
  const updated = await a.request(route + "/stages/listing", "POST", { version: 1, product_name: "独立修改" });
  assert.equal(updated.open_revisions.length, 2);
  await a.request(route + "/stages/upload", "POST", { version: 2 }, undefined, 409);
  const stage = (step, values, status) => a.request(route + "/stages/" + step, "POST", {
    version: 2, revision_id: id, ...values
  }, undefined, status);
  assert.equal((await stage("listing", { product_name: "独立修改" }, 400)).code, "STUDIO_EMPTY_STAGE");
  assert.equal((await stage("images", {}, 400)).code, "STUDIO_EMPTY_STAGE");
  const fixed = await stage("sku", { sku: [{ sku_id: "P", sku_price: "5.20" }] });
  assert.equal(fixed.product.version, 3);
  assert.deepEqual(fixed.open_revisions.map(r => r.id), [second.revision.id]);
  assert.equal((await a.request("/api/v1/studio/revisions/" + id)).revision.status, "resolved");
  const ok = await a.request(route + "/decision", "POST", { version: 3, decision: "approved", step: "all" });
  assert.deepEqual(ok.open_revisions, []);
  assert.equal(ok.revision.step, "all");
  assert.equal(ok.review_note.text, "另一条问题");
});
