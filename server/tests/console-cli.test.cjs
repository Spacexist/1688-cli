"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const runFile = require("node:util").promisify(execFile);
const { execute } = require("../../cli/commands.cjs");
const { getDistribution } = require("../src/services/cli-distribution");

const invalid = { code: "CLI_ARGUMENTS" };
const manifestPath = "/api/v1/mcp/manifest";
const task_id = "pt1688_" + "1".repeat(16), batch_id = "pub1688_" + "2".repeat(16);
const hash = "a".repeat(64);
const item = { product_platform: "1688", product_platform_id: "sample", version: 7, shop_ids: [3] };
const listing = { items: [{ ...item, final_digest: hash }], request_key: "single", confirm: true };
const matrix = { items: [{ ...item, shop_ids: [3, 4], config_versions: { 3: hash, 4: hash } }], request_key: "both" };
const approval = { task_id, shop_id: 3, draft_id: "673", version: 7, request_key: "approve", confirm: true };
const retry = { task_id, expectedMode: "live", version: 7, confirm: true };
const capability = (name, risk = "read") => ({ name, mcp_name: name.replaceAll(".", "_"), risk,
  scope: "ali1688:read", title: "测试", input_schema: { type: "object", properties: {} } });

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "console-cli-"));
  const prior = process.env.STARSPACE_CLI_CONFIG;
  process.env.STARSPACE_CLI_CONFIG = path.join(dir, "empty.json");
  const f = { dir, calls: [], caps: [capability("ali1688.listing_preview"), capability("ali1688.approve_shop_draft", "external_action"),
    capability("ali1688.publish_batch", "external_action"), capability("ali1688.retry_publish_task", "external_action"),
    capability("production.images.generate", "paid")] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    f.calls.push({ method: req.method, path: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer mock") return res.writeHead(401).end();
    if (req.url === manifestPath) return res.end(JSON.stringify({ ok: true, data: { capabilities: f.caps } }));
    if (f.reply) return f.reply(res);
    const data = { received: true };
    res.end(JSON.stringify(req.url === "/mcp" ? { jsonrpc: "2.0", id: body.id,
      result: { isError: false, structuredContent: data } } : { ok: true, data }));
  });
  t.after(async () => {
    if (prior === undefined) delete process.env.STARSPACE_CLI_CONFIG;
    else process.env.STARSPACE_CLI_CONFIG = prior;
    await server[Symbol.asyncDispose]();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  f.url = "http://127.0.0.1:" + server.address().port;
  f.run = async (command, input, ...flags) => {
    const [group, action] = command.split(" ");
    const args = group === "tool" ? [group, action] : [group, "--action", action];
    if (input !== undefined) {
      const file = path.join(dir, "请求.json");
      await fs.writeFile(file, JSON.stringify(input));
      args.push("--file", file);
    }
    return (await execute([...args, ...flags, "--url", f.url, "--token", "mock", "--json"], { studioOnly: true })).data;
  };
  f.tool = (name, body, ...flags) => f.run("tool call", body, "--name", name, ...flags);
  return f;
}

test("all four console groups preserve HTTP method, route, target, version and approved payload", async t => {
  const f = await fixture(t);
  for (const [command, input, method, route, expected = input, apply = false] of [
    ["shop list", undefined, "GET", "shops"],
    ["shop tasks", { shop_id: 3, limit: 5 }, "GET", "publish-tasks?shop_id=3&limit=5", null],
    ["shop config", { shop_id: 3, freight_template: "A" }, "PATCH", "shops/3/config", { freight_template: "A" }, true],
    ["shop login", { shop_id: 3 }, "POST", "cdp/cdp-3/login", {}, true],
    ["shop remove", { shop_id: 3 }, "DELETE", "shops/3", null, true],
    ["ops shops", undefined, "POST", "operations/shops", {}],
    ["ops board", { shop_id: 3 }, "POST", "operations/board"],
    ["ops submit", { shop_id: 3, request_key: "price", confirm: true, version: 2 }, "POST", "operations/submit"],
    ["listing review", { shop_id: 3, request_key: "review", rows: [{ task_id, final_digest: hash, decision: "approved" }] },
      "POST", "review_listing", undefined, true],
    ["listing center", { shop_id: 3, csv: true }, "POST", "delivery_center"],
    ["listing publish", listing, "POST", "publish/batch", { ...listing, mode: "live" }, true],
    ["listing retry", retry, "POST", "publish-tasks/" + task_id + "/retry", { version: 7, expectedMode: "live", confirm: true }, true],
    ["matrix preview", { items: [item] }, "POST", "publish/preview", { items: [item], multi_shop: true }],
    ["matrix draft", matrix, "POST", "publish/batch", { ...matrix, mode: "draft", multi_shop: true }, true],
    ["matrix approve", approval, "POST", "publish/approve", approval, true],
    ["matrix delivery", { batch_id, shop_id: 3 }, "GET", "publish-batches/" + batch_id + "/delivery?shop_id=3", null]
  ]) {
    await f.run(command, input, ...(apply ? ["--apply"] : []));
    assert.deepEqual(f.calls.at(-1), { method, path: "/api/v1/1688/" + route, body: expected ?? undefined }, command);
  }
});

test("invalid targets, missing approvals and ambiguous writes fail before transport", async t => {
  const f = await fixture(t);
  for (const args of [
    ["shop remove", { shop_id: 3 }], ["shop config", { shop_id: "./bad" }, "--apply"],
    ["ops account", { shop_id: 3 }], ["ops import", { shop_id: 3 }], ["ops board", []],
    ["ops submit", { shop_id: 3, request_key: "price" }, "--apply"], ["ops update", { shop_id: 3, confirm: true }],
    ["listing review", { request_key: "review" }], ["listing review", {}, "--apply"],
    ["listing publish", listing], ["listing publish", { ...listing, confirm: false }, "--apply"],
    ["listing publish", { ...listing, items: [item] }, "--apply"],
    ["listing retry", { ...retry, confirm: false }, "--apply"],
    ["matrix approve", approval], ["matrix approve", { ...approval, confirm: "true" }, "--apply"],
    ["matrix draft", { ...matrix, items: [item] }, "--apply"], ["matrix draft", { ...matrix, mode: "live" }, "--apply"],
    ["matrix delivery", { batch_id: "../other" }], ["matrix preview", { confirm: true }]
  ]) await assert.rejects(f.run(...args), invalid, args[0]);
  assert.deepEqual(f.calls, []);
});

test("older services cannot receive a batch, retry or approved listing through either entry point", async t => {
  const f = await fixture(t);
  f.caps = f.caps.filter(c => ["ali1688.publish_batch", "ali1688.retry_publish_task"].includes(c.name));
  for (const [command, input] of [["listing publish", listing], ["matrix draft", matrix], ["listing retry", retry]]) {
    await assert.rejects(f.run(command, input, "--apply"), invalid);
  }
  await assert.rejects(f.tool("ali1688_publish_batch", { mode: "publish", request_key: "legacy", confirm: true,
    shop_ids: [3], products: [{ platform: "1688", platform_id: "sample", version: 7, final_digest: hash }] }, "--apply"), invalid);
  await assert.rejects(f.tool("ali1688_retry_publish_task", { task_id, version: 7, mode: "publish", confirm: true }, "--apply"), invalid);
  assert.ok(f.calls.every(c => c.method === "GET" && c.path === manifestPath));
});

test("tool discovery uses authorized names and paid calls require matching explicit limits", async t => {
  const f = await fixture(t);
  const spec = f.caps[0];
  assert.deepEqual((await f.run("tool list"))[0], { name: spec.mcp_name, title: spec.title, risk: spec.risk, scope: spec.scope });
  assert.deepEqual(await f.run("tool show", undefined, "--name", spec.name), spec);
  await assert.rejects(f.tool("unknown", {}), invalid);
  await assert.rejects(f.tool("ali1688_approve_shop_draft", approval), invalid);
  await assert.rejects(f.tool("ali1688_approve_shop_draft", { ...approval, confirm: false }, "--apply"), invalid);
  await assert.rejects(f.tool("ali1688_retry_publish_task", { task_id, version: 7, mode: "publish" }, "--apply"), invalid);
  const paid = { request_key: "example", max_credits: 7 };
  for (const args of [[], ["--apply"], ["--apply", "--max-credits", "6"]]) {
    await assert.rejects(f.tool("production_images_generate", paid, ...args), invalid);
  }
  assert.equal(f.calls.filter(c => c.method === "POST").length, 0);
  assert.deepEqual(await f.tool(spec.name, { shop_id: 3 }), { received: true });
  assert.deepEqual(f.calls.at(-1).body, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: spec.mcp_name, arguments: { shop_id: 3 } } });
  await f.tool("production_images_generate", paid, "--apply", "--max-credits", "7");
  assert.deepEqual(f.calls.at(-1).body.params, { name: "production_images_generate", arguments: paid });
});

test("tool and HTTP failures preserve details and never replay writes", async t => {
  const f = await fixture(t);
  const error = { code: "PRODUCT_VERSION_CONFLICT", message: "商品已变化", details: { current_version: 8 } };
  for (const [reply, match] of [
    [{ result: { isError: true, structuredContent: error } }, error],
    [{ error: { code: -32602, message: "invalid", data: error.details } }, { code: -32602, details: error.details }],
    [{ id: 2, result: { isError: false, structuredContent: {} } }, invalid]
  ]) {
    f.reply = res => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply }));
    await assert.rejects(f.tool("ali1688_approve_shop_draft", approval, "--apply"), match);
  }
  f.reply = res => res.writeHead(429).end(JSON.stringify({ ok: false, error: { code: "IMAGE_CPU_BUSY" } }));
  await assert.rejects(f.run("matrix approve", approval, "--apply"), { code: "IMAGE_CPU_BUSY" });
  f.reply = res => res.destroy();
  await assert.rejects(f.run("listing publish", listing, "--apply"));
  assert.deepEqual(f.calls.filter(c => c.method === "POST").map(c => c.path), [
    "/mcp", "/mcp", "/mcp", "/api/v1/1688/publish/approve", "/api/v1/1688/publish/batch"
  ]);
});

test("interactive QR stays out of JSON, cannot clobber files and requires explicit private output", async t => {
  const f = await fixture(t);
  const name = "ali1688.get_login_qr";
  f.caps.push(capability(name,"write"));
  const output = path.join(f.dir,"temp.png");
  const image = "iVBORw0KGgo=";
  f.reply = res => res.end(JSON.stringify({jsonrpc:"2.0",id:1,result:{
    isError:false,structuredContent:{is_logged_in:false},content:[{type:"image",mimeType:"image/png",data:image}]
  }}));
  await assert.rejects(f.tool(name,{shop_id:1},"--apply"),invalid);
  const run = () => f.tool(name,{shop_id:1},"--apply","--out",output);
  assert.deepEqual(await run(), {is_logged_in:false,qr_file:output});
  assert.deepEqual(await fs.readFile(output),Buffer.from(image,"base64"));
  await assert.rejects(run(),invalid);
  assert.equal(f.calls.filter(r=>r.method==="POST").length,1);
});

test("copywriting refuses variable or excessive estimates before the paid call", async t => {
  const f = await fixture(t);
  f.caps.push(capability("canvas.generate_copywriting","paid"),capability("account.estimate_credits"));
  for (const [billing_mode, estimated_credits] of [["token",1],["fixed",10]]) {
    f.reply = res => res.end(JSON.stringify({jsonrpc:"2.0",id:1,result:{
      isError:false,structuredContent:{billing_mode,estimated_credits,sufficient:true}
    }}));
    await assert.rejects(f.tool("canvas.generate_copywriting",{client_operation_id:"demo"},"--apply","--max-credits","7"),invalid);
  }
  assert.deepEqual(f.calls.filter(r=>r.method==="POST").map(r=>r.body.params.name),
    ["account_estimate_credits","account_estimate_credits"]);
});

test("the standalone archive runs console and tool commands outside the checkout", async t => {
  const f = await fixture(t);
  const { bytes, manifest } = await getDistribution();
  const options = { cwd: f.dir, windowsHide: true, timeout: 15000 };
  await fs.writeFile(path.join(f.dir, "cli.tgz"), bytes);
  await runFile("tar", ["-xzf", "cli.tgz"], options);
  const entry = path.join(f.dir, "package", manifest.entry);
  async function run(...args) {
    const { stdout } = await runFile(process.execPath, [entry, ...args, "--json"], {
      ...options, env: { ...process.env, STARSPACE_URL: f.url, STARSPACE_TOKEN: "mock" }
    });
    return JSON.parse(stdout);
  }
  assert.deepEqual(await run("shop", "--action", "list"), { ok: true, data: { received: true } });
  assert.deepEqual((await run("tool", "show", "--name", f.caps[0].mcp_name)).data, f.caps[0]);
});
