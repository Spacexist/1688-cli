"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { once, EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");
const { TubaAsyncImageService } = require("../src/services/tuba-async-image.service");
const { DEFAULTS } = require("../../shared/api-policy");

async function imageFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "provider-policy-"));
  const config = makeTestConfig(dir);
  config.storage.privateImagesDirectory = path.join(dir, "images");
  config.api_policy = Object.freeze({ provider_poll_ms: 5000, provider_submit_rpm: 8, provider_status_rpm: 9 });
  const app = createApp({ config, autoBanLoopback: false, ali1688ProcessManager: null });
  const { authService: auth, toolbox: { providers }, channelService } = app.locals;
  const server = app.listen(0, "127.0.0.1");
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 3000 });
  t.after(async () => {
    assert.ok((await lifecycle.shutdown()).drained);
    await fs.rm(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const { user } = await auth.createUserWithTenantAsync({
    username: "policy_test", password: randomUUID() + "Aa1!", planCode: "pro", tenantName: "policy", initialCredits: 1000
  });
  const { plaintext_key: token } = auth.createApiToken(user.tenant_id, user.id, {
    name: "offline", scopes: ["products:read", "products:write", "canvas:read", "canvas:run", "mcp:invoke"]
  });
  const call = async (route, body, headers = {}) => {
    const res = await fetch("http://127.0.0.1:" + server.address().port + route, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...headers },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body), redirect: "error"
    });
    const json = await res.json();
    assert.ok(res.ok && (json.ok || json.result?.isError === false), JSON.stringify(json));
    return json.data ?? json.result.structuredContent;
  };
  return {app,auth,providers,channelService,user,config,call};
}

test("HTTP and MCP generation share live admin policy, including zero RPM and changes while polling", async t => {
  const {auth,providers,channelService,user,config,call}=await imageFixture(t);
  const save = patch => auth.updateApiPolicy(patch, user.id, "127.0.0.1");
  assert.deepEqual(auth.getApiPolicy(), { ...DEFAULTS, ...config.api_policy });
  assert.deepEqual(providers.getConfig().api_policy, auth.getApiPolicy());
  assert.equal(save({ provider_poll_ms: 1000 }).provider_submit_rpm, 8);
  assert.throws(() => save({ provider_poll_max_ms: 50 }), { code: "INVALID_API_POLICY" });
  assert.equal(providers.getConfig().api_policy.provider_poll_max_ms, DEFAULTS.provider_poll_max_ms);
  save({ provider_submit_rpm: 1, provider_status_rpm: 1 });

  // Simulated transport and elapsed time only. The queue, policy store, HTTP, MCP and billing are real and isolated.
  let now = 0, n = 0, poll = 0;
  const png = createCanvas(96, 96).encodeSync("png");
  const requests = [];
  providers.asyncImages.now = () => now;
  providers.asyncImages.wait = async ms => { now += ms; };
  providers.asyncImages.fetch = async (url, { method }) => {
    assert.equal(new URL(url).origin, "https://policy.invalid");
    requests.push([method, now]);
    if (method === "POST") return Response.json({ task_id: "job-" + ++n, status: "queued" });
    if (n === 2) {
      poll++;
      if (poll === 2) save({ provider_poll_ms: 1250, provider_poll_max_ms: 1750, provider_submit_rpm: 0, provider_status_rpm: 0 });
      if (poll <= 2) return Response.json({ status: "running" });
      if (poll === 3) return Response.json({}, { status: 429, headers: { "Retry-After": "3" } });
      if (poll === 4) return Response.json({}, { status: 503 });
    }
    return Response.json({ status: "completed", data: [{ b64_json: png.toString("base64") }] });
  };
  auth.updateImageQueueSettings({ submit_interval_ms: 0 }, user.id);
  channelService.saveChannel(null, { kind: "image", name: "fixture", baseurl: "https://policy.invalid", apikey: randomUUID(),
    model: "offline", protocol_mode: "tuba_async", quality: "medium", max_reference_images: 1, is_active: true });
  const image = await call("/api/v1/cache/assets", png, { "Content-Type": "image/png",
    "X-Image-Bytes": String(png.length), "X-Image-Sha256": createHash("sha256").update(png).digest("hex") });
  const product = { platform: "1688", platform_id: "P-001" };
  await call("/api/v1/studio/products", { ...product, product_name: "测试样本", gallery_image_urls: [image.image_url] });
  const base = "/api/v1/production/images";
  const target = { kind: "gallery", index: 0 };
  for (const request_key of ["http", "mcp", "http-zero"]) {
    const args = { ...product, version: 1, request_key, source: { slot: target }, target,
      prompt: "保留外观", ratio: "1:1", count: 1, max_credits: 100 };
    let result = request_key === "mcp"
      ? await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "production_images_generate", arguments: args } })
      : await call(base + "/generate", args);
    for (let i = 0; i < 100 && ["queued", "generating", "running"].includes(result.status); i++) {
      await delay(10);
      result = await call(base + "/" + result.job_id);
    }
    assert.equal(result.status, "succeeded", JSON.stringify(result));
  }
  const [post1, get1, post2, get2, limited, live, retryAfter, capped, post3, get3] = requests;
  assert.deepEqual(requests.map(r => r[0]), ["POST", "GET", "POST", "GET", "GET", "GET", "GET", "GET", "POST", "GET"]);
  assert.equal(get1[1] - post1[1], 1000);
  assert.ok(post2[1] - post1[1] >= 60000);
  assert.equal(get2[1] - post2[1], 1000);
  assert.ok(limited[1] - get2[1] >= 60000);
  assert.equal(live[1] - limited[1], 1250);
  assert.equal(retryAfter[1] - live[1], 3000);
  assert.equal(capped[1] - retryAfter[1], 1750);
  assert.equal(post3[1], capped[1]);
  assert.equal(get3[1] - post3[1], 1250);
  assert.equal(config.api_policy.provider_submit_rpm, 8);
  assert.equal(providers.getConfig().api_policy.provider_submit_rpm, 0);
  assert.equal(providers.getConfig().api_policy.provider_status_rpm, 0);
});

test("concurrent automatic image batches recover dropped polls without resubmitting or leaking slots", async t => {
  const {app,auth,providers,channelService,user,call}=await imageFixture(t);
  const transport=providers.asyncImages;
  const gate=Promise.withResolvers(), polls=new Map();
  const png=createCanvas(96,96).encodeSync("png");
  let active=0, peak=0, submitted=0;
  transport.wait=async()=>delay(1);
  transport.fetch=async(url,{method,body})=>{
    assert.equal(new URL(url).origin,"https://burst.invalid");
    peak=Math.max(peak,++active);
    try {
      if (method==="POST") {
        assert.equal(body.get("async"),"true");
        const id="image-"+ ++submitted;
        await gate.promise;
        return Response.json({task_id:id,status:"queued"});
      }
      const id=new URL(url).pathname.split("/").at(-1);
      polls.set(id,(polls.get(id)||0)+1);
      if (polls.get(id)===1) throw new TypeError("simulated poll disconnect");
      return Response.json({task_id:id,status:"completed",data:[{b64_json:png.toString("base64")}]});
    } finally { active--; }
  };
  auth.updateApiPolicy({provider_submit_rpm:0,provider_status_rpm:0},user.id,"127.0.0.1");
  auth.updateImageQueueSettings({submit_interval_ms:0},user.id);
  channelService.saveChannel(null,{kind:"image",name:"burst",baseurl:"https://burst.invalid",apikey:randomUUID(),
    model:"offline",protocol_mode:"auto",quality:"medium",max_reference_images:1,is_active:true});
  const image=await call("/api/v1/cache/assets",png,{"Content-Type":"image/png",
    "X-Image-Bytes":String(png.length),"X-Image-Sha256":createHash("sha256").update(png).digest("hex")});
  const product={platform:"1688",platform_id:"burst"};
  await call("/api/v1/studio/products",{...product,product_name:"模拟并发",gallery_image_urls:[image.image_url]});
  const target={kind:"gallery",index:0}, base="/api/v1/production/images";
  const inputs=Array.from({length:4},(_,i)=>({...product,version:1,request_key:"test-burst-"+i,
    source:{slot:target},target,prompt:"fixture",ratio:"1:1",count:10,max_credits:1000}));
  let jobs;
  try {
    jobs=await Promise.all(inputs.map(input=>call(base+"/generate",input)));
    assert.equal((await call(base+"/generate",inputs[0])).job_id,jobs[0].job_id);
  } finally { gate.resolve(); }
  for (let i=0;i<150 && jobs.some(j=>["queued","generating","running"].includes(j.status));i++) {
    await delay(20);
    jobs=await Promise.all(jobs.map(job=>call(base+"/"+job.job_id)));
  }
  const results=jobs.flatMap(job=>job.candidates);
  assert.equal(results.length,40);
  assert.ok(results.every(c=>c.status==="succeeded" && c.image_url),JSON.stringify(results.map(c=>c.error_code)));
  assert.equal(submitted,40);
  assert.equal(polls.size,40);
  assert.ok([...polls.values()].every(n=>n===2));
  assert.equal(peak,16);
  assert.equal(transport.origins.size,0);
  assert.equal(transport.responseReads,0);
  assert.equal(transport.responseWaiters.length,0);
  const queue=app.locals.imageTaskQueue.getSnapshot();
  assert.equal(queue.active+queue.pending,0);
});

test("a waiting submission observes unlimited RPM without waiting out the old window", async () => {
  let now = 0, rpm = 1;
  const sends = [];
  const upstream = new TubaAsyncImageService({
    now: () => now,
    wait: async ms => { now += ms; rpm = 0; },
    fetch: async () => {
      sends.push(now);
      return Response.json({ data: [{ url: "https://policy.invalid/image.png" }] });
    }
  });
  const input = { endpoint: "https://policy.invalid/v1/images/edits", protocolMode: "tuba_async",
    apiKey: "offline", body: {}, submitRpm: 1, readApiPolicy: () => ({ provider_submit_rpm: rpm }) };
  await upstream.generate(input);
  await upstream.generate(input);
  assert.deepEqual(sends, [0, 1000]);
  await assert.rejects(upstream.generate({ ...input, readApiPolicy() { throw Error("unavailable"); } }),
    { code: "PROVIDER_SUBMISSION_NOT_SENT", submissionNotSent: true });
  assert.equal(upstream.origins.size, 0);
  assert.equal(sends.length, 2);
});
