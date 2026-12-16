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
const manifestPath = "/api/v1/cli/commands";
const task_id = "pt1688_" + "1".repeat(16), batch_id = "pub1688_" + "2".repeat(16);
const hash = "a".repeat(64);
const item = { product_platform: "1688", product_platform_id: "sample", version: 7, shop_ids: [3] };
const listing = { items: [{ ...item, final_digest: hash }], request_key: "single", confirm: true };
const matrix = { items: [{ ...item, shop_ids: [3, 4], config_versions: { 3: hash, 4: hash } }], request_key: "both" };
const approval = { task_id, shop_id: 3, draft_id: "673", version: 7, request_key: "approve", confirm: true };
const retry = { task_id, expectedMode: "live", version: 7, confirm: true };
const capability = (name, risk = "read") => ({ name, command_name: name.replaceAll(".", "_"), risk,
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
    res.end(JSON.stringify({ok:true,data}));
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

test("single-shop CLI accepts batch input, waits past receipt, reports progress and never repeats POST",async t=>{
  const f=await fixture(t);
  const body={mode:"draft",shop_ids:[3],products:[{platform:"1688",platform_id:"A",version:1}],request_key:"new"};
  const row={task_id,status:"draft",stage:"draft_received",draft_id:"123"};
  const end={...row,stage:"draft_mismatch",progress:{images:{total:2,cached:1,uploaded:1}}};
  f.reply=res=>{
    const data=f.calls.at(-1).method==="POST"?{batch_id,tasks:[{id:task_id}],delivery:{batch_id,items:[row]}}:
      {batch_id,items:[end]};
    res.end(JSON.stringify({ok:true,data}));
  };
  const result=await f.run("listing draft",body,"--apply","--wait","--timeout","300");
  assert.equal(result.tasks[0].stage,"draft_mismatch");
  assert.deepEqual(result.delivery.items[0].progress,end.progress);
  assert.equal(result.timed_out,false);
  assert.deepEqual(f.calls.filter(c=>c.method==="POST").map(c=>c.body),[{...body,wait_seconds:1}]);
  assert.ok(f.calls.at(-1).path.endsWith(batch_id+"/delivery"));
  await assert.rejects(f.run("listing draft",{...body,mode:"publish"},"--apply"),invalid);
  await assert.rejects(f.run("listing draft",{...body,shop_ids:[3,4]},"--apply"),invalid);
  assert.equal(f.calls.filter(c=>c.method==="POST").length,1);
  f.reply=res=>res.end(JSON.stringify({ok:true,data:{batch_id,items:[row]}}));
  const timeout=await f.run("listing delivery",{batch_id},"--timeout","1");
  assert.equal(timeout.timed_out,true);
  assert.equal(timeout.batch_id,batch_id);
});

test("single-shop publish accepts approved product targets, waits via delivery and only sends one POST",async t=>{
  const f=await fixture(t);
  const body={shop_ids:[3],products:[{platform:"1688",platform_id:"A",version:2,final_digest:hash}],
    request_key:"confirmed",confirm:true,mode:"publish"};
  const row={task_id,status:"submitted",stage:"awaiting_seller",offer_id:"111"};
  f.reply=res=>res.end(JSON.stringify({ok:true,data:f.calls.at(-1).method==="POST"?
    {batch_id,tasks:[{id:task_id}]}:{batch_id,items:[row]}}));
  await assert.rejects(f.run("listing publish",body),invalid);
  await assert.rejects(f.run("listing publish",{...body,confirm:false},"--apply"),invalid);
  await assert.rejects(f.run("listing publish",{...body,mode:"draft"},"--apply"),invalid);
  const result=await f.run("listing publish",body,"--apply","--wait");
  assert.equal(result.tasks[0].offer_id,"111");
  assert.deepEqual(f.calls.filter(c=>c.method==="POST").map(c=>c.body),[{...body,wait_seconds:1}]);
});

test("release binds a single verified draft and approval to the authorized version and digest",async t=>{
  const f=await fixture(t);
  f.caps.push(capability("ali1688.prepare_publish"),capability("ali1688.review_listing","write"),
    capability("ali1688.get_publish_delivery"));
  const product={platform:"1688",platform_id:"A",version:2,final_digest:hash};
  const input={shop_ids:[3],products:[product],approve_verified_draft:true,confirm:true,request_key:"one"};
  const item={task_id,shop_id:3,product_platform:"1688",product_platform_id:"A",product_version:2,
    mode:"draft",status:"draft",stage:"draft_verified",draft_id:"345",
    draft_check:{verified:true,reopened:true,checked_at:"now",missing:[],differences:[]}};
  const preview={...product,shop_id:3,blockers:[],live_only_blockers:[]};
  const event={task_id,batch_id,decision:"approved",final_digest:hash,version:2,draft_id:"345",event_id:5};
  const liveId="pub1688_abcdef0123456789";
  let replayed=false;
  f.reply=res=>{
    const {path,body}=f.calls.at(-1);
    const data=path.endsWith("prepare_publish")?{can_queue_draft:true,items:[preview]}:
      path.endsWith("review_listing")?{events:[event]}:
      body.mode==="draft"?{batch_id,replayed,delivery:{batch_id,items:[item]}}:
      {batch_id:liveId,delivery:{batch_id:liveId,items:[{task_id,status:"submitted",offer_id:"321"}]}};
    res.end(JSON.stringify({ok:true,data}));
  };
  for(const patch of [{approve_verified_draft:false},{confirm:false},{products:[product,product]},{shop_ids:[3,4]}])
    await assert.rejects(f.run("listing release",{...input,...patch},"--apply"),invalid);
  await assert.rejects(f.run("listing release",input),invalid);
  preview.live_only_blockers=["missing"];
  await assert.rejects(f.run("listing release",input,"--apply"),invalid);
  preview.live_only_blockers=[];
  const run=()=>f.run("listing release",input,"--apply");
  item.draft_check.differences=["price"];
  assert.equal((await run()).stopped_at,"draft");
  item.draft_check.differences=[];
  replayed=true;
  assert.equal((await run()).stopped_at,"draft");
  replayed=false;
  item.product_version=4;
  assert.equal((await run()).stopped_at,"draft");
  item.product_version=2;
  assert.equal(f.calls.filter(c=>c.path.endsWith("review_listing")).length,0);
  event.draft_id="999";
  assert.equal((await run()).stopped_at,"review");
  event.draft_id="345";
  const ok=await run();
  assert.equal(ok.draft_batch_id,batch_id);
  assert.equal(ok.batch_id,liveId);
  assert.equal(ok.approval_id,5);
  const live=f.calls.filter(c=>c.body?.mode==="publish");
  assert.equal(live.length,1);
  assert.equal(live[0].body.request_key,"one-publish");
  assert.equal(live[0].body.confirm,true);
  assert.deepEqual(live[0].body.products,[product]);
});

test("earring import reports an extra white slot before touching any images",async t=>{
  const f=await fixture(t);
  const file=path.join(f.dir,"gallery.json");
  await fs.writeFile(file,JSON.stringify({category_id:"1037271",gallery_image_urls:["a","b","c","d","e"],white_image_url:"white"}));
  await assert.rejects(execute(["init","--id","A","--file",file,"--url",f.url,"--token","mock"]),{code:"IMAGE_LIMIT"});
  assert.equal(f.calls.length,0);
});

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
  assert.deepEqual((await f.run("tool list"))[0], { name: spec.command_name, title: spec.title, risk: spec.risk, scope: spec.scope });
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
  assert.deepEqual(f.calls.at(-1).body,{shop_id:3});
  assert.equal(f.calls.at(-1).path,manifestPath+"/"+spec.command_name);
  await f.tool("production_images_generate", paid, "--apply", "--max-credits", "7");
  assert.deepEqual(f.calls.at(-1).body,paid);
});

test("tool and HTTP failures preserve details and never replay writes", async t => {
  const f = await fixture(t);
  const error = { code: "PRODUCT_VERSION_CONFLICT", message: "商品已变化", details: { current_version: 8 } };
  f.reply = res=>res.writeHead(409).end(JSON.stringify({ok:false,error}));
  await assert.rejects(f.tool("ali1688_approve_shop_draft",approval,"--apply"),{code:error.code});
  f.reply = res => res.writeHead(429).end(JSON.stringify({ ok: false, error: { code: "IMAGE_CPU_BUSY" } }));
  await assert.rejects(f.run("matrix approve", approval, "--apply"), { code: "IMAGE_CPU_BUSY" });
  f.reply = res => res.destroy();
  await assert.rejects(f.run("listing publish", listing, "--apply"));
  assert.deepEqual(f.calls.filter(c => c.method === "POST").map(c => c.path), [
    manifestPath+"/ali1688_approve_shop_draft", "/api/v1/1688/publish/approve", "/api/v1/1688/publish/batch"
  ]);
});

test("shop Cookie login and reset require explicit apply and use the selected shop",async t=>{
  const f=await fixture(t);
  const input={shop_id:3,cookies:"sid=fixture"};
  await assert.rejects(f.run("shop cookies",input),invalid);
  await assert.rejects(f.run("shop clear-cookies",{shop_id:3}),invalid);
  await f.run("shop cookies",input,"--apply");
  await f.run("shop clear-cookies",{shop_id:3},"--apply");
  assert.deepEqual(f.calls.map(c=>[c.method,c.path]),[
    ["POST","/api/v1/1688/shops/3/cookies"],["DELETE","/api/v1/1688/shops/3/cookies"]]);
});

test("copywriting refuses variable or excessive estimates before the paid call", async t => {
  const f = await fixture(t);
  f.caps.push(capability("canvas.generate_copywriting","paid"),capability("account.estimate_credits"));
  for (const [billing_mode, estimated_credits] of [["token",1],["fixed",10]]) {
    f.reply=res=>res.end(JSON.stringify({ok:true,data:{billing_mode,estimated_credits,sufficient:true}}));
    await assert.rejects(f.tool("canvas.generate_copywriting",{client_operation_id:"demo"},"--apply","--max-credits","7"),invalid);
  }
  assert.deepEqual(f.calls.filter(r=>r.method==="POST").map(r=>r.path.split('/').pop()),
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
  assert.deepEqual((await run("tool", "show", "--name", f.caps[0].command_name)).data, f.caps[0]);
});
