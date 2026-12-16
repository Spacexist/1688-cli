const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { CapabilityRegistry } = require("../src/kernel/capability-registry");
const { createAuthMiddleware } = require("../src/middleware/auth.middleware");
const { handleApiError } = require("../src/middleware/error-handler");
const { requireTenantId } = require("../src/db/tenant-context");
const { createCliRouter } = require("../src/routes/cli.routes");
const { createProductsModule } = require("../src/modules/products/manifest");
const { createCanvasModule } = require("../src/modules/canvas/manifest");

const product = { platform: "1688", platform_id: "F-00221" };
const job_id = "img-60e0b44b-cf1e-477a-a274-0376a91432dc";
const candidate_id = job_id + ".1";
const target = { kind: "gallery", index: 0 };
const request = { ...product, version: 1, source: { slot: target }, target, request_key: "first" };
const generate = { ...request, count: 1, prompt: "保留商品", max_credits: 2 };
const compose = { ...request, template_id: "hengguang-copper-titanium-external-thread", shop: "恒光", material: "铜+钛外螺纹" };

// A stub at the service boundary keeps the real CLI policy and HTTP guards active.
async function serve(t) {
  const scopes = {
    full: ["*"], disabled: ["*"], read: ["cli:invoke", "products:read", "canvas:read"],
    runOnly: ["cli:invoke", "canvas:run"], productOnly: ["cli:invoke", "products:*"]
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
  app.use("/api/v1/cli",createCliRouter({ capabilityRegistry: registry, authMiddleware }));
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
  const listCommands = async key=>(await (await send("/api/v1/cli/commands",undefined,key)).json()).data.capabilities;
  const cli=async(op,args,key)=>{
    const response=await send("/api/v1/cli/commands/production_images_"+op,args,key);
    const reply=await response.json();
    return response.ok?reply.data:{...reply.error,status:response.status};
  };
  return { http, cli, listCommands, calls };
}

const selection = { asset_id: "a".repeat(64), frame: 1 };
const assembly = { ...product, version: 0, template_id: "jewelry-v1", series: "星结花语",
  title: "耳饰", cargo_number: "X-1", description: "", keywords: "", styles: [
    { sku_id: "S-1", name: "花钥", size: "5cm", price: "1.00", main: selection, sku: selection, detail: selection }
  ] };

test("HTTP and CLI run the same image operations with tenant, version and request context", async t => {
  const { http, cli } = await serve(t);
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
    assert.deepEqual(await cli(op, input), data);
  }
});

test("image discovery and both execution paths check permissions, budget fields and source selectors", async t => {
  const { http, listCommands, cli, calls } = await serve(t);
  for (const key of ["read", "disabled", "runOnly", "productOnly"]) {
    const list = await listCommands(key);
    const visible = list.map(tool => tool.command_name).filter(name => name.startsWith("production_images_")).sort();
    assert.deepEqual(visible, key === "read" ? ["production_images_get", "production_images_list"] : []);
    assert.equal((await http("/generate", generate, key)).status, 403);
    assert.equal((await http("/assemble", assembly, key)).status, 403);
    assert.equal((await cli("assemble", assembly, key)).status, 403);
    assert.equal((await cli("generate", generate, key)).status, 403);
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
    assert.equal((await cli("generate", bad)).code, "CAPABILITY_VALIDATION_ERROR");
  }
  assert.deepEqual(calls, []);
});
