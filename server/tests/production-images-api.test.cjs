const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { CapabilityRegistry } = require("../src/kernel/capability-registry");
const { createAuthMiddleware } = require("../src/middleware/auth.middleware");
const { handleApiError } = require("../src/middleware/error-handler");
const { requireTenantId } = require("../src/db/tenant-context");
const { createMcpRouter } = require("../src/mcp/mcp-server");
const { createProductsModule } = require("../src/modules/products/manifest");
const { createCanvasModule } = require("../src/modules/canvas/manifest");
const { progressive } = require("../../tools/progressive.cjs");

const product = { platform: "1688", platform_id: "F-00221" };
const job_id = "img-60e0b44b-cf1e-477a-a274-0376a91432dc";
const candidate_id = job_id + ".1";
const target = { kind: "gallery", index: 0 };
const request = { ...product, version: 1, source: { slot: target }, target, request_key: "first" };
const generate = { ...request, count: 1, prompt: "保留商品", max_credits: 2 };
const compose = { ...request, template_id: "hengguang-copper-titanium-external-thread", shop: "恒光", material: "铜+钛外螺纹" };

// A stub at the service boundary keeps the real MCP policy and HTTP guards active.
async function serve(t) {
  const scopes = {
    full: ["*"], disabled: ["*"], read: ["mcp:invoke", "products:read", "canvas:read"],
    runOnly: ["mcp:invoke", "canvas:run"], productOnly: ["mcp:invoke", "products:*"]
  };
  const authMiddleware = createAuthMiddleware({
    verifyBearerRequest(header) {
      const key = header?.slice(7);
      if (!Object.hasOwn(scopes, key)) throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
      return { tenantId: 9, userId: 12, apiTokenId: 1, scopes: scopes[key],
        subscription: { is_active: true }, features: { allow_toolbox: key !== "disabled" } };
    }
  });
  const calls = [];
  const service = {};
  for (const method of ["list", "get", "compose", "assemble", "generate", "resumeDownload", "adopt"]) {
    service[method] = (input, requestId) => {
      calls.push(method);
      return { method, input, requestId, tenant: requireTenantId() };
    };
  }
  const never = new Proxy({}, { get: () => () => { throw Error("wrong handler"); } });
  const mod = createProductsModule({
    authMiddleware, imageProduction: service, productController: never, configController: never, imageController: never
  });
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.requestId = "test"; next(); });
  const registry = new CapabilityRegistry();
  mod.registerCapabilities(registry);
  createCanvasModule({}).registerCapabilities(registry);
  mod.mountHttp(app);
  app.use(createMcpRouter({ capabilityRegistry: registry, authMiddleware }));
  app.use(handleApiError);
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  const send = (path, body, key = "full") => fetch(url + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify(body)
  });
  const http = (path, ...args) => send("/api/v1/production/images" + path, ...args);
  const rpc = async (msg, key) => (await send("/mcp", { jsonrpc: "2.0", id: 1, ...msg }, key)).json();
  const mcp = async (op, args, key) => {
    const params = { name: "production_images_" + op, arguments: args };
    return (await rpc({ method: "tools/call", params }, key)).result.structuredContent;
  };
  return { http, mcp, rpc, calls };
}

const selection = { asset_id: "a".repeat(64), frame: 1 };
const assembly = { ...product, version: 0, template_id: "jewelry-v1", series: "星结花语",
  title: "耳饰", cargo_number: "X-1", description: "", keywords: "", styles: [
    { sku_id: "S-1", name: "花钥", size: "5cm", price: "1.00", main: selection, sku: selection, detail: selection }
  ] };

test("HTTP and MCP run the same image operations with tenant, version and request context", async t => {
  const { http, mcp } = await serve(t);
  for (const [op, path, input, status = 200] of [
    ["assemble", "/assemble", assembly],
    ["list", "?" + new URLSearchParams(product), product],
    ["get", "/" + job_id, { job_id }],
    ["compose", "/compose", compose],
    ["generate", "/generate", { ...generate, source: { original_of: candidate_id }, redo_of: candidate_id }, 202],
    ["resume_download", "/resume-download", { candidate_id }, 202],
    ["adopt", "/adopt", { candidate_id, request_key: "accept", version: 1 }]
  ]) {
    const result = await http(path, ["get", "list"].includes(op) ? undefined : input);
    assert.equal(result.status, status);
    const data = (await result.json()).data;
    assert.deepEqual(data, { input, method: op === "resume_download" ? "resumeDownload" : op, requestId: "test", tenant: 9 });
    assert.deepEqual(await mcp(op, input), data);
  }
});

test("image discovery and both execution paths check permissions, budget fields and source selectors", async t => {
  const { http, rpc, mcp, calls } = await serve(t);
  for (const key of ["read", "disabled", "runOnly", "productOnly"]) {
    const list = (await rpc({ method: "tools/list" }, key)).result.tools;
    const visible = list.map(tool => tool.name).filter(name => name.startsWith("production_images_")).sort();
    assert.deepEqual(visible, key === "read" ? ["production_images_get", "production_images_list"] : []);
    assert.equal((await http("/generate", generate, key)).status, 403);
    assert.equal((await http("/assemble", assembly, key)).status, 403);
    assert.equal((await mcp("assemble", assembly, key)).status, 403);
    assert.equal((await mcp("generate", generate, key)).status, 403);
    assert.equal((await http("/adopt", { candidate_id, version: 1, request_key: "adopt" }, key)).status, 403);
  }
  assert.equal((await http("/compose", compose, "unknown")).status, 401);
  for (const patch of [
    { source: { image_url: "https://example.invalid/other.jpg" } },
    { reference: { image_url: "/api/v1/cache/image/9/../7/file.png" } },
    { source: { candidate_id, slot: target } }, { target: { kind: "sku", index: 1 } },
    { max_credits: undefined }, { max_credits: -1 }, { count: 2, redo_of: candidate_id },
    { tenant_id: 4 }, { count: 0 }, { version: 0 }, { request_key: "" }, { plan: true }
  ]) {
    const bad = { ...generate, ...patch };
    assert.equal((await http("/generate", bad)).status, 400);
    assert.equal((await mcp("generate", bad)).code, "CAPABILITY_VALIDATION_ERROR");
  }
  assert.deepEqual(calls, []);
});

test("local MCP can discover templates, read image jobs, and keeps paid calls on write", async t => {
  const { rpc, calls } = await serve(t);
  const local = progressive(msg => rpc(msg));
  async function call(name, args) {
    const reply = await local({ method: "tools/call", params: { name, arguments: args } });
    return reply.result;
  }
  for (const [query, expectedRoute] of [
    ["canvas_list_templates", "read"], ["production_images_get", "read"],
    ["production_images_list", "read"], ["production_images_generate", "write"]
  ]) {
    const lookup = JSON.parse((await call("lookup", { query })).content[0].text);
    assert.equal(lookup.tool, expectedRoute);
    assert.equal(lookup.args.additionalProperties, false);
    if (query === "production_images_generate") assert.ok(lookup.args.required.includes("max_credits"));
  }
  assert.ok((await call("read", { action: "production_images_generate", args: generate })).isError);
  assert.equal((await call("read", { action: "production_images_get", args: { job_id } })).isError, false);
  assert.deepEqual(calls, ["get"]);
});

test("local MCP keeps image receipts compact and expands with a cursor without resubmission", async () => {
  const data = { job_id, storage: { mode: "local", label: "仅本机可用" },
    estimate: { count: 1, total_credits: 10 }, candidates: [{ candidate_id, image_url: "x".repeat(1200) }] };
  const calls = [];
  const local = progressive(msg => {
    calls.push(msg.params.name);
    return { result: { structuredContent: data, content: [], isError: false } };
  });
  const call = async (name, args) => {
    const response = await local({ method: "tools/call", params: { name, arguments: args } });
    return JSON.parse(response.result.content[0].text);
  };
  const { preview, cursor } = await call("write", { action: "production_images_generate", args: generate });
  assert.equal(preview.candidates[0].candidate_id, candidate_id);
  assert.equal(preview.job_id, job_id);
  assert.deepEqual(preview.storage, data.storage);
  assert.deepEqual(preview.estimate, data.estimate);
  assert.deepEqual(await call("lookup", { cursor }), data);
  await call("write", { action: "canvas_list_templates" });
  assert.deepEqual(calls, ["production_images_generate", "canvas_list_templates"]);
});
