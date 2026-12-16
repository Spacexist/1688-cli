"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { execFile } = require("node:child_process");
const { createCanvas } = require("@napi-rs/canvas");
const { normalizeSku, parseSkuCsv, listingFields, applyVersion } = require("../../cli/studio-input.cjs");
const { executeStudio } = require("../../cli/studio.cjs");
const { parse, isLegacy } = require("../../cli/commands.cjs");

const invalid = { code: "CLI_ARGUMENTS" };

test("Studio CLI keeps leaf category IDs separate from display paths",()=>{
  for (const action of [["product","update"],["gen","listing"],["init"]]) {
    const {values}=parse([...action,"--id","one","--category-id","122700007","--category","耳饰"]);
    const body={};
    listingFields(body,values);
    assert.deepEqual(body,{category_id:"122700007",product_category:"耳饰"});
    assert.throws(()=>listingFields({category_id:"333"},values),invalid);
  }
  assert.throws(()=>listingFields({},{"category-id":"0"}),invalid);
});

test("Studio CSV preserves quoted fields, stock 0, unverified stock and omitted values", () => {
  const rows = parseSkuCsv('\uFEFFSKU编码,规格1,规格2,价格,库存\r\nP-G,"颜色:红,蓝",36,4.24,58\r\nP-Y,"颜色:""奶黄""\n大号",38,5.5,0\r\nP-W,白,39,5,');
  normalizeSku(rows);
  assert.deepEqual(rows[0], { sku_id: "P-G", SubSku1: "颜色:红,蓝", SubSku2: "36", sku_price: "4.24", sku_stock: 58 });
  assert.equal(rows[1].SubSku1, '颜色:"奶黄"\n大号');
  assert.equal(rows[1].sku_stock, 0);
  assert.equal(rows[2].sku_stock, null);
  const partial = parseSkuCsv("sku_id,sku_price,sku_image_url\nP-Y,4.21,");
  normalizeSku(partial);
  assert.deepEqual(partial, [{ sku_id: "P-Y", sku_price: "4.21" }]);
});

test("Studio rejects malformed CSV, bad stock, duplicate codes and invalid attributes", () => {
  for (const text of [
    "sku_id,sku_price", "sku_id,库存\nP-G", "sku_id,库存\nP-G,1,2", 'sku_id,库存\n"P-G,1',
    'sku_id,库存\n"P-G"abc,2', "sku_id,库存,sku_stock\nP-G,1,2", "sku_id,库存错误\nP-G,2"
  ]) assert.throws(() => parseSkuCsv(text), invalid);
  for (const stock of [-1, 2.5, "bad", false, {}, 1e20]) {
    assert.throws(() => normalizeSku([{ sku_id: "P-G", sku_stock: stock }]), invalid);
  }
  for (const rows of [null, [{}], [{ sku_id: "A" }, { sku_id: " A" }], Array(201).fill({ sku_id: "A" })]) {
    assert.throws(() => normalizeSku(rows), invalid);
  }
  for (const attrs of ["材质", "材质:G23;无效", "材质:", "{}", '[{"value":"G23"}]', '{"形状":{}}']) {
    assert.throws(() => listingFields({}, { attrs }), invalid);
  }
  const data = {};
  listingFields(data, { attrs: "材质:帆布；产地：义乌" });
  assert.deepEqual(data.attributes_json, [{ name: "材质", value: "帆布" }, { name: "产地", value: "义乌" }]);
  assert.throws(() => applyVersion({ version: 3 }, "2"), invalid);
});

test("Status aliases select Studio only with a product ID", () => {
  for (const args of [["status"], ["task", "status"]]) {
    assert.equal(parse(args).kind, "task status");
    assert.equal(parse([...args, "--id", "P-A"]).kind, "product get");
    assert.equal(isLegacy([...args, "--id=P-A"]), false);
  }
  assert.equal(isLegacy(["status", "--json"]), true);
});

async function mockStudio(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-input-"));
  const calls = [];
  const product = { platform: "1688", platform_id: "P-A", version: 8 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const image = req.url === "/api/v1/cache/assets";
    const body = chunks.length && !image ? JSON.parse(Buffer.concat(chunks)) : null;
    calls.push({ url: req.url, method: req.method, body });
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url.endsWith("/WRITE-ONLY")) {
      res.writeHead(403);
      return res.end(JSON.stringify({ ok: false, error: { code: "SCOPE_INSUFFICIENT", message: "只写" } }));
    }
    if (req.method === "DELETE" && req.url.endsWith("?version=7")) {
      res.writeHead(409);
      return res.end(JSON.stringify({ ok: false, error: {
        code: "PRODUCT_VERSION_CONFLICT", message: "版本已变化", details: { current_version: 8 }
      }}));
    }
    const data = image ? { image_url: "/api/v1/cache/image/" + req.headers["x-image-sha256"] }
      : req.method === "DELETE" ? { records: [{ platform_id: "unrelated" }] }
      : { product, validation: { ready_for_upload: true }, image_storage: { mode: "local", label: "仅本机可用" } };
    res.end(JSON.stringify({ ok: true, data }));
  });
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const run = (kind, opts = {}) => executeStudio(kind, { url, token: "test-only", json: true, ...opts });
  async function file(name, data) {
    const filename = path.join(dir, name);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, Buffer.isBuffer(data) ? data : JSON.stringify(data));
    return filename;
  }
  return { dir, calls, run, file, url };
}

test("Studio maps portable exports, local main/SKU images, lineage and slot replacement exactly once per digest", async t => {
  const { file, calls, run } = await mockStudio(t);
  const img = createCanvas(64, 64);
  const png = img.encodeSync("png");
  await file("bundle/主图.png", png);
  img.getContext("2d").fillRect(2, 2, 10, 10);
  await file("bundle/详情.png", img.encodeSync("png"));
  const input = await file("bundle/商品资料.json", {
    version: 5, gallery: ["主图.png"], main_image_url: "主图.png", details: ["详情.png"],
    sku: [{ sku_id: "A", sku_image: "主图.png" }, { sku_id: "B", sku_image_urls: ["详情.png", "主图.png"] }]
  });
  const created = await run("init", { file: input });
  assert.deepEqual(created.image_storage, { mode: "local", label: "仅本机可用" });
  assert.equal(calls.length, 3);
  const init = calls.at(-1).body;
  const [main] = init.gallery_image_urls;
  const [detail] = init.detail_image_urls;
  assert.match(main, /^\/api\/v1\/cache\/image\//);
  assert.notEqual(main, detail);
  assert.equal(init.main_image_url, main);
  assert.equal(init.sku[0].sku_image_url, main);
  assert.deepEqual(init.sku[1].sku_image_urls, [detail, main]);
  for (const key of ["version", "gallery", "details"]) assert.ok(!(key in init));

  const replacement = await file("bundle/images.json", {
    version: 8, replace_slots: [{ group: "gallery", index: 0, url: "详情.png", original_url: "主图.png" }],
    lineage: [{ result_url: "详情.png", previous_url: "主图.png", reference_url: "主图.png" }]
  });
  await run("gen images", { file: replacement, id: "P-A" });
  const saved = calls.at(-1).body;
  assert.equal(saved.version, 8);
  assert.deepEqual(saved.replace_slots, [{ group: "gallery", index: 0, url: detail, original_url: main }]);
  assert.deepEqual(saved.lineage, [{ result_url: detail, previous_url: main, reference_url: main }]);
  await run("gen detail", { id: "P-A", replace: "0:" + path.join(path.dirname(input), "详情.png") });
  assert.equal(calls.at(-3).method, "GET");
  assert.equal(calls.at(-1).body.version, 8);
  assert.deepEqual(calls.at(-1).body.replace_slots, [{ group: "detail", index: 0, url: detail }]);

  const partial = await file("bundle/patch.json", { version: 3, sku: [{ sku_id: "A", sku_image: "主图.png" }] });
  await run("product update", { id: "P-A", file: partial });
  assert.equal(calls.at(-1).body.version, 3);
  await run("init", { file: partial });
  assert.equal(calls.at(-1).body.version, 3);
});

test("Bad CLI input and a portable export escaping its folder do not write to Studio", async t => {
  const { dir, file, calls, run } = await mockStudio(t);
  const id = "P-A";
  await fs.mkdir(path.join(dir, "empty"));
  await file("outside.png", createCanvas(64, 64).encodeSync("png"));
  const escaped = await file("bundle/商品资料.json", { gallery: ["../outside.png"] });
  const wrong = await file("wrong.json", { rows: [] });
  for (const [kind, opts] of [
    ["init", { file: escaped }], ["gen sku", { file: wrong }], ["gen sku", {}],
    ["gen images", {}], ["gen images", { folder: path.join(dir, "empty") }], ["gen listing", { attrs: "bad" }],
    ["review wait", { timeout: "not-a-number" }], ["gen listing", { title: "a", wait: true, timeout: "NaN" }],
    ["product delete", { id: ".." }], ["product delete", { platform: "platform" }]
  ]) await assert.rejects(run(kind, { id, ...opts }), invalid);
  assert.deepEqual(calls, []);
});

test("Product and feedback commands keep platform, pagination, row omissions, version and conflict details", async t => {
  const { dir, file, calls, run, url } = await mockStudio(t);
  const id = "P-A";
  await run("product list", { platform: "temu", status: "pending", q: "包", limit: "3", offset: "6" });
  const query = () => Object.fromEntries(new URL(calls.at(-1).url, url).searchParams);
  assert.deepEqual(query(), { platform: "temu", status: "pending", q: "包", limit: "3", offset: "6" });
  await run("feedback", { platform: "temu", pending: true, limit: "7", offset: "21" });
  assert.deepEqual(query(), { platform: "temu", status: "open", limit: "7", offset: "21" });
  const changes = { sku: [{ sku_id: "A", sku_price: "4.24" }], version: 3 };
  await run("gen sku", { id, file: await file("rows.json", changes) });
  assert.deepEqual(calls.at(-1).body, changes);
  await run("gen listing", { id: "WRITE-ONLY", title: "标题" });
  assert.deepEqual(calls.at(-1).body, { product_name: "标题" });
  await assert.rejects(run("product update", { id: "WRITE-ONLY", title: "标题" }), { code: "SCOPE_INSUFFICIENT" });
  await run("product update", { id, title: "包" });
  assert.equal(calls.at(-2).method, "GET");
  assert.deepEqual(calls.at(-1), { method: "PUT", url: "/api/v1/studio/products/1688/P-A", body: { version: 8, product_name: "包" } });
  assert.deepEqual(await run("product delete", { id }), { deleted: true, version: 8, platform: "1688", platform_id: id });
  assert.equal(calls.at(-2).method, "GET");
  assert.equal(calls.at(-1).url, "/api/v1/products/1688/P-A?version=8");

  const entry = path.resolve(__dirname, "../../tools/starspace.cjs");
  const count = calls.length;
  const args = ["product", "delete", "--id", id, "--version", "7", "--url", url, "--token", "test-only", "--json"];
  const response = await new Promise((resolve, reject) => {
    execFile(process.execPath, [entry, ...args], { cwd: dir, windowsHide: true, timeout: 15000,
      env: { ...process.env, STARSPACE_CLI_CONFIG: path.join(dir, "none.json") } }, (error, stdout) => {
      if (error?.code !== 1) return reject(error || Error("Expected conflict"));
      resolve(JSON.parse(stdout));
    });
  });
  assert.equal(calls.length, count + 1);
  assert.equal(response.error.code, "PRODUCT_VERSION_CONFLICT");
  assert.deepEqual(response.error.details, { current_version: 8 });
});

// ---- Consolidated from studio-upload-retry.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createHash } = require("node:crypto");
const http = require("node:http");
const timers = require("node:timers/promises");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createCanvas } = require("@napi-rs/canvas");
const { executeStudio } = require("../../cli/studio.cjs");

const assetRoute = "/api/v1/cache/assets";
const busy = { ok: false, data: null, error: { code: "IMAGE_CPU_BUSY", message: "繁忙" } };
const ok = { ok: true, data: { image_url: "/api/v1/cache/image/example" } };
const product = { ok: true, data: { product: { platform: "1688", platform_id: "fixture", version: 1 } } };

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-cli-retry-"));
  const saved = process.env.STARSPACE_CLI_CONFIG;
  process.env.STARSPACE_CLI_CONFIG = path.join(tmp, "empty.json");
  const calls = [];
  const replies = [], pauses = [];
  t.mock.method(timers, "setTimeout", async ms => { pauses.push(ms); });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ route: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
    const [status, data, headers] = replies.shift() || [500, { ok: false }];
    if (status === "disconnect") return res.destroy();
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(data));
  });
  t.after(async () => {
    if (saved === undefined) delete process.env.STARSPACE_CLI_CONFIG;
    else process.env.STARSPACE_CLI_CONFIG = saved;
    await server[Symbol.asyncDispose]();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const png = createCanvas(64, 64).encodeSync("png");
  const file = path.join(tmp, "item.json");
  await fs.writeFile(path.join(tmp, "image.png"), png);
  await fs.writeFile(file, JSON.stringify({ gallery_image_urls: ["image.png"], detail_image_urls: ["image.png"] }));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const run = (kind = "init") => executeStudio(kind, { url, id: "fixture", token: "offline", file, json: true, version: "1" });
  return { calls, replies, run, png, pauses };
}

test("only a confirmed CPU admission rejection retries the same bytes, then writes the product once", async t => {
  const { calls, replies, run, png, pauses } = await fixture(t);
  replies.push([429, busy, { "Retry-After": "1" }], [429, busy], [200, ok], [201, product]);
  assert.equal((await run()).version, 1);
  assert.deepEqual(calls.map(c => c.route), [assetRoute, assetRoute, assetRoute, "/api/v1/studio/products"]);
  assert.equal(pauses.length, 2);
  assert.ok(pauses[0] >= 1000 && pauses[0] <= 1350);
  assert.ok(pauses[1] >= 700 && pauses[1] <= 1400);
  for (const call of calls.slice(0, 3)) {
    assert.equal(call.method, "POST");
    assert.equal(call.headers["x-image-bytes"], String(png.length));
    assert.equal(call.headers["x-image-sha256"], createHash("sha256").update(png).digest("hex"));
    assert.deepEqual(call.body, png);
  }
});

test("ambiguous responses, other rate limits, excessive delays and business writes never replay", async t => {
  const { calls, replies, run } = await fixture(t);
  for (const reply of [
    [429, { error: busy.error }], [429, { ...busy, data: ok.data }], [503, busy],
    [429, { ok: false, error: { code: "RATE_LIMIT" } }], [429, busy, { "Retry-After": "90" }],
    [429, { ...busy, error: { ...busy.error, details: { retry_after_seconds: 31 } } }], ["disconnect"]
  ]) {
    calls.length = 0;
    replies.push(reply);
    await assert.rejects(run());
    assert.deepEqual(calls.map(c => c.route), [assetRoute]);
  }
  for (const [kind, verb] of [["init", "POST"], ["product update", "PUT"], ["compose", "POST"],
    ["upload", "POST"], ["product delete", "DELETE"]]) {
    calls.length = 0;
    if (kind === "init" || kind === "product update") replies.push([200, ok]);
    replies.push([429, busy]);
    await assert.rejects(run(kind), { code: "IMAGE_CPU_BUSY" });
    assert.deepEqual(calls.filter(c => c.route !== assetRoute).map(c => c.method), [verb]);
  }
});

test("persistent image admission failure stops after six retries without creating a product", async t => {
  const { calls, replies, run, pauses } = await fixture(t);
  replies.push(...Array(7).fill([429, busy]));
  await assert.rejects(run(), { code: "IMAGE_CPU_BUSY" });
  assert.deepEqual(calls.map(c => c.route), Array(7).fill(assetRoute));
  assert.equal(pauses.length, 6);
  assert.ok(pauses.reduce((total, ms) => total + ms, 0) <= 30000);
});

test("Retry-After cannot exceed the total 30 second sleep budget", async t => {
  const { calls, replies, run, pauses } = await fixture(t);
  replies.push(...Array(2).fill([429, busy, { "Retry-After": "20" }]));
  await assert.rejects(run(), { code: "IMAGE_CPU_BUSY" });
  assert.deepEqual(calls.map(c => c.route), [assetRoute, assetRoute]);
  assert.equal(pauses.length, 1);
  assert.ok(pauses[0] >= 20000 && pauses[0] <= 20350);
});
})();
