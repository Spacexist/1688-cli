const test = require("node:test");
const assert = require("node:assert/strict");
const { CapabilityRegistry } = require("../src/kernel/capability-registry");
const { createExecutionContext } = require("../src/kernel/execution-context");
const { McpToolPolicy } = require("../src/mcp/tool-policy");
const { createAli1688Module } = require("../src/modules/ali1688/manifest");
const { progressive } = require("../../tools/progressive.cjs");

const create = "ali1688_create_production_run", get = "ali1688_get_production_run";
const request = { platform: "1688", platform_id: "clover", version: 1, shop_id: 3, goal: "preflight", request_key: "clover-1" };
const run = { id: "run_" + "a".repeat(32), status: "completed", stage: "preflight", goal: "preflight",
  stock: 1, min_order: 2, unverified: ["process", "packed_weight_g"], can_queue_draft: true, can_queue_live: false,
  blockers: [], live_only_blockers: [{ code: "ALI1688_INSUFFICIENT_STOCK", message: "库存低于起订量" }] };

test("生产任务按凭证范围展示和执行，预检权限不能写入店铺", async () => {
  const registry = new CapabilityRegistry();
  const policy = new McpToolPolicy();
  const calls = [];
  const production = { create: (...args) => { calls.push(args); return { run }; }, get: () => ({ run }) };
  createAli1688Module({ ali1688Service: { production } }).registerCapabilities(registry);
  const context = (scopes, enabled = true) => createExecutionContext({ tenantId: 7, userId: 2, apiTokenId: 1,
    scopes: ["mcp:invoke", ...scopes], features: { allow_1688: enabled }, subscription: { is_active: true } });
  const call = (ctx, name, input) => policy.executeCapability(registry, registry.get(name), input, ctx);
  const read = context(["products:read", "ali1688:read"]);
  const seller = context(["ali1688:read", "ali1688:publish"]);
  const full = context(["ali1688:*", "products:*"]);
  for (const ctx of [seller, context(["*"], false), context(["products:read"])]) {
    assert.ok(!registry.toMcpTools(ctx).some(tool => [create, get].includes(tool.name)));
    assert.ok(!registry.toManifest(ctx).capabilities.some(cap => [create, get].includes(cap.mcp_name)));
  }
  const goal = ctx => registry.toMcpTools(ctx).find(tool => tool.name === create).inputSchema.properties.goal;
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

test("四个轻量入口可发现和查询生产任务，长结果摘要保留缺项，展开不重发", async () => {
  const full = { run: { ...run, details: "x".repeat(2500) } };
  const calls = [];
  const bridge = progressive(async msg => {
    if (msg.method === "tools/list") {
      return { result: { tools: [create, get].map(name => ({ name, inputSchema: {} })) } };
    }
    calls.push(msg.params);
    return { result: { structuredContent: full, content: [], isError: false } };
  });
  const invoke = async (name, args) => (await bridge({ method: "tools/call", params: { name, arguments: args } })).result;
  const data = async (...args) => JSON.parse((await invoke(...args)).content[0].text);
  assert.deepEqual((await bridge({ method: "tools/list" })).result.tools.map(t => t.name), ["overview", "lookup", "read", "write"]);
  assert.equal((await data("lookup", { query: "run" })).action, create);
  assert.equal((await data("lookup", { query: "get_run" })).tool, "read");
  assert.equal((await invoke("read", { action: "run", args: request })).isError, true);
  const created = await data("write", { action: "run", args: request });
  assert.deepEqual(created.preview.run, run);
  assert.deepEqual(await data("lookup", { cursor: created.cursor }), full);
  const query = { id: run.id, detail: true };
  assert.deepEqual(await data("read", { action: "get_run", args: query, full: true }), full);
  assert.deepEqual(calls, [{ name: create, arguments: request }, { name: get, arguments: query }]);
});

test("轻量总览保留原有发品列表，生产进度只显示近期摘要", async () => {
  const records = Array.from({ length: 8 }, (_, i) => ({ ...run, shop_id: i + 1, preflight: "x".repeat(2500) }));
  const responses = {
    ali1688_list_shops: { shops: [{ id: 1 }] },
    products_list_summary: { pagination: { total: 22 } },
    ali1688_list_publish_tasks: { tasks: [{ id: "pt-1" }] },
    ali1688_seller_overview: { production_runs: records }
  };
  const bridge = progressive(async msg => ({ result: { structuredContent: responses[msg.params.name], content: [] } }));
  const lookup = async (name, args) => {
    const { result } = await bridge({ method: "tools/call", params: { name, arguments: args } });
    return JSON.parse(result.content[0].text);
  };
  const overview = await lookup("overview");
  assert.equal(overview.products, 22);
  assert.equal(overview.tasks[0].id, "pt-1");
  assert.equal(overview.production_runs.length, 5);
  assert.equal(overview.production_runs[0].id, run.id);
  assert.equal(overview.production_runs[0].preflight, undefined);
  const sales = await lookup("read", { action: "sales" });
  assert.deepEqual(sales.preview.production_runs, overview.production_runs);
  assert.equal((await lookup("lookup", { cursor: sales.cursor })).production_runs.length, 8);
});
