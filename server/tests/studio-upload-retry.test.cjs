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
