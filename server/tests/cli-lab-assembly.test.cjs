const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");
const finish = require("../../scripts/image-lab/finish.cjs");

const identity = { platform: "1688", platform_id: "assembly-lab" };
const scopes = ["products:read", "products:write", "canvas:read", "canvas:run"];

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lab-assembly-"));
  const file = path.join(root, "assembled.json");
  const config = makeTestConfig(root);
  config.storage.privateImagesDirectory = path.join(root, "private");
  const app = createApp({ config, ali1688ShopClient: {}, ali1688ProcessManager: null });
  const lifecycle = attachGracefulShutdown(http.createServer(app), app, { signals: new EventEmitter() });
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { authService, products, images, imageProduction } = app.locals;
  imageProduction.generate = () => assert.fail("组装不得提交生图");
  const { user } = await authService.createUserWithTenantAsync({
    username: "assembly_lab", tenantName: "组装测试", password: "Temporary1!", planCode: "pro"
  });
  const actor = { tenantId: user.tenant_id, userId: user.id, scopes, apiTokenId: 1,
    features: { allow_toolbox: true }, subscription: { is_active: true } };
  const run = fn => runWithTenantContext(actor, fn);
  const recipe = {
    title: "测试耳饰", cargo_number: "T-001", series: "花语",
    styles: [
      { sku_id: "S1", name: "铃铛", size: "5cm", price: "4.24" },
      { sku_id: "S2", name: "花钥", size: "6cm", price: "5.24" }
    ],
    scenes: [{ kind: "detail" }, { kind: "main" }, { kind: "sku" }], shots: []
  };
  const tasks = [];
  await run(async () => {
    await products.upsertCanvasProduct({ ...identity, version: 0, product_name: recipe.title,
      cargo_number: recipe.cargo_number, attributes_json: [{ name: "备注", value: "已核实" }],
      sku: recipe.styles.map(s => ({ sku_id: s.sku_id, sku_stock: 0, sku_price: s.price,
        SubSku1: "款式:" + s.name, SubSku2: "尺寸:" + s.size })).reverse()
    }, "seed");
    for (const [sku, style] of recipe.styles.entries()) {
      for (const scene of recipe.scenes.keys()) {
        const canvas = createCanvas(64, 64);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "rgb(" + (sku * 80) + "," + (scene * 60) + ",70)";
        ctx.fillRect(0, 0, 64, 64);
        const { image_url } = await images.forTenant().put(canvas.toBuffer("image/png"), {}, true);
        recipe.shots.push({ sku: sku + 1, scene: scene + 1, frame: scene === 2 ? 0.75 : 1 });
        const id = (sku + 1) + "-" + (scene + 1);
        const target = { kind: "sku", sku_id: style.sku_id };
        const request_body = { ...identity, version: 1, target };
        const job = imageProduction.present({ ...request_body, job_id: "img-" + id, source_url: image_url, result_url: image_url });
        tasks.unshift({ sku, scene, id, request_body, job });
      }
    }
  });
  const read = () => products.getProductView(identity.platform, identity.platform_id);
  const state = () => ({ product: read(), tasks, assembled: fs.existsSync(file) });
  const build = () => run(() => finish(app.locals, state, root, { identity, recipe }));
  return { file, read: () => run(read), build, actor, recipe, tasks, images,
    edit: version => run(() => products.upsertCanvasProduct({ ...identity, version, product_name: "人工标题" }, "edit")) };
}

test("lab maps CLI assembly by SKU, preserves the UI manifest and recovers a missing export without rendering", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.build(), { version: 2, main: 2, sku: 2, detail: 2, paid: false });
  const saved = f.read();
  assert.equal(saved.attributes_json[0].value, "已核实");
  assert.deepEqual(saved.sku.map(row => [row.sku_id, row.sku_price, row.sku_stock]), [["S2", "5.24", 0], ["S1", "4.24", 0]]);
  const manifest = fs.readFileSync(f.file, "utf8");
  assert.doesNotMatch(manifest, /sig=|exp=/);
  const { layouts } = JSON.parse(manifest);
  assert.deepEqual(layouts.map(l => l.source), ["1-2", "2-2", "1-3", "2-3", "1-1", "2-1"]);
  assert.ok(layouts.every(l => l.candidate_id === "img-" + l.source + ".1" && l.url.endsWith(l.sha256)));
  for (const [i, style] of f.recipe.styles.entries()) {
    const row = saved.sku.find(r => r.sku_id === style.sku_id);
    assert.equal(layouts[2 + i].url, row.sku_image_url.split("?")[0]);
    assert.equal(layouts[2 + i].frame, 0.75);
    assert.equal(layouts[2 + i].label, style.name + " · 规格图");
  }
  // Simulate interruption after the database commit and before assembled.json was linked.
  fs.unlinkSync(f.file);
  t.mock.method(f.images, "readAssetById", () => assert.fail("重放不得重新套版"));
  assert.deepEqual(await f.build(), { version: 2, reused: true });
  assert.equal(fs.readFileSync(f.file, "utf8"), manifest);
  await f.edit(2);
  assert.deepEqual(await f.build(), { version: 3, reused: true });
  assert.equal(fs.readFileSync(f.file, "utf8"), manifest);
  fs.unlinkSync(f.file);
  await assert.rejects(f.build(), { code: "PRODUCT_VERSION_CONFLICT" });
  assert.equal(f.read().product_name, "人工标题");
  assert.equal(fs.existsSync(f.file), false);
});

test("lab rejects mismatched, unauthorized, incomplete and stale selections without mutating the product", async t => {
  const f = await fixture(t);
  f.actor.scopes = scopes.filter(scope => scope !== "canvas:run");
  await assert.rejects(f.build(), { code: "SCOPE_INSUFFICIENT" });
  f.actor.scopes = scopes;
  const job = f.tasks[0].job, candidate = job.candidates[0];
  job.platform_id = "other-product";
  await assert.rejects(f.build(), { code: "IMAGE_CANDIDATE_PENDING" });
  job.platform_id = identity.platform_id;
  candidate.status = "failed";
  await assert.rejects(f.build(), { code: "IMAGE_CANDIDATE_PENDING" });
  candidate.status = "succeeded";
  const url = candidate.image_url;
  candidate.image_url = url.replace("/image/" + f.actor.tenantId + "/", "/image/999/");
  await assert.rejects(f.build(), { code: "IMAGE_ACCESS_DENIED" });
  candidate.image_url = url;
  f.recipe.shots[0].frame = 0.15;
  await assert.rejects(f.build(), { code: "CAPABILITY_VALIDATION_ERROR" });
  f.recipe.shots[0].frame = 1;
  await f.edit(1);
  await assert.rejects(f.build(), { code: "PRODUCT_VERSION_CONFLICT" });
  assert.equal(f.read().version, 2);
  assert.equal(f.read().product_name, "人工标题");
  assert.equal(fs.existsSync(f.file), false);
  const legacy = JSON.stringify({ version: 2, layouts: [{ source: "1-1", candidate_id: "legacy" }] });
  fs.writeFileSync(f.file, legacy);
  f.tasks.length = 0;
  assert.deepEqual(await f.build(), { version: 2, reused: true });
  assert.equal(fs.readFileSync(f.file, "utf8"), legacy);
});

// ---- Consolidated from image-lab.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {parseRecipe} = require("../../scripts/image-lab/collection.cjs");
const {pendingJobs} = require("../../scripts/image-lab/cli.cjs");

test("CLI validates SKU and scene mapping, including filenames, before any charge", () => {
  const plan = {
    series:"试样",platform_id:"lab-1",cargo_number:"X01",title:"首饰",description:"",keywords:"",
    styles:[{sku_id:"01",name:"花",size:"5cm",price:"1.00"}],
    scenes:["main","detail","sku"].map(kind=>({kind,name:kind,file:kind+".jpg"})),
    shots:[1,2,3].map(scene=>({sku:1,scene,photo:"flower.jpg",prompt:"换场景"}))
  };
  assert.equal(parseRecipe(plan).shots[0].frame,1);
  assert.throws(()=>parseRecipe({...plan,scenes:plan.scenes.map(row=>({...row,name:"同名"}))}));
  assert.throws(()=>parseRecipe({...plan,styles:[{...plan.styles[0],price:"12345678901"}]}));
  assert.throws(()=>parseRecipe({...plan,shots:[plan.shots[0],...plan.shots.slice(0,2)]}));
  assert.throws(()=>parseRecipe({...plan,shots:plan.shots.slice(0,2)}));
  plan.shots[1].photo="../flower.jpg";
  assert.throws(()=>parseRecipe(plan));
});

test("CLI keeps a total budget across restarts and never resubmits a known task", () => {
  const s={channel:true,product:{version:1},units:10,debits:{spent:10},balance:20,
    tasks:[1,2,3].map(id=>({id,request_body:{request_key:String(id),count:1,max_credits:10,version:1}}))};
  s.tasks[0].job={status:"succeeded"};
  assert.deepEqual(pendingJobs(s,30).map(t=>t.id),[2,3]);
  assert.throws(()=>pendingJobs(s,29));
  assert.throws(()=>pendingJobs(s,NaN));
  s.tasks[1].job={status:"unconfirmed"};
  assert.throws(()=>pendingJobs(s,30));
  s.tasks[1].job.status="failed";
  assert.deepEqual(pendingJobs(s,30).map(t=>t.id),[3]);
  s.tasks[2].job={status:"succeeded"};
  s.balance=0;
  assert.deepEqual(pendingJobs(s,30),[]);
});
})();
