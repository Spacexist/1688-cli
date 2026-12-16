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
