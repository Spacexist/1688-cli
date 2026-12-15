"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");

async function fixture(t, exercise) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-guard-"));
  const app = createApp({config: makeTestConfig(dir), autoBanLoopback: false, ali1688ProcessManager: null});
  const lifecycle = attachGracefulShutdown(http.createServer(app), app, { signals: new EventEmitter() });
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  });
  const { user } = await app.locals.authService.createUserWithTenantAsync({
    username: "studio_guard", password: "Test123abc!", tenantName: "Studio QA", planCode: "pro"
  });
  return runWithTenantContext({tenantId: user.tenant_id, userId: user.id}, async () => {
    const { studio, images } = app.locals;
    const canvas = createCanvas(72,72);
    const image = images.forTenant().put(canvas.encodeSync("png")).image_url;
    const sample = {
      platform:"1688", platform_id:"A", product_name:"测试包", cargo_number:"货号甲", gallery_image_urls:[image],
      sku:[{sku_id:"green",sku_stock:0,sku_price:"4.24",sku_image_url:image}]
    };
    await studio.initProduct(sample);
    await exercise({ ...app.locals, image, sample });
  });
}

test("Studio validates the entire write before changing version, fields or approval", t =>
  fixture(t, async ({ studio, image, sample, images }) => {
    const stage = (step, data) => studio.recordStageOutput("1688", "A", step, data);
    const current = () => studio.getWorkspace("1688", "A");
    await stage("upload", { version:1 });
    const expected = {code:"PRODUCT_VERSION_CONFLICT"};
    await assert.rejects(studio.initProduct(sample), expected);
    await assert.rejects(studio.submitDecision("1688", "A", {version:3, decision:"approved"}), expected);
    await assert.rejects(studio.submitDecision("1688", "A", {version:1, decision:"approved", step:"upload",
      product_patch:{product_name:"全网最低",sku:[]}}), {code:"STUDIO_UPLOAD_BLOCKED"});
    for (const data of [
      {sku:[{sku_stock:-1}]}, {sku:[{sku_stock:1.1}]}, {sku:[{sku_stock:"NaN"}]},
      {sku:[{sku_id:"X"},{sku_id:" X "}]}, {sku:Array(201).fill({sku_price: "1"})},
      {min_order:-2}, {category_id:"ABC"}, {packed_weight_g:0}, {attributes_json:{}}
    ]) {
      await assert.rejects(studio.saveProduct("1688", "A", {version:1,...data}), {statusCode:400});
    }
    await assert.rejects(stage("images", {replace_slots:[{group:"gallery",index:3,url:image}]}),
      {code:"STUDIO_IMAGE_SLOT_INVALID"});
    const dead = image.split("?")[0].slice(0,-64) + "0".repeat(64);
    await assert.rejects(stage("images", {gallery_image_urls:[dead]}),{code:"IMAGE_SOURCE_MISSING"});
    assert.equal(current().product.version, 1);
    assert.equal(current().product.product_name, sample.product_name);
    assert.equal(current().studio_status, "approved");
    images.forTenant().remove(images.forTenant().assetId(image));
    assert.equal(current().studio_status, "pending");
    assert.equal(studio.listProducts().counts.approved, 0);
    await assert.rejects(stage("upload", {force:true}), {code:"STUDIO_UPLOAD_BLOCKED"});
  }));

test("Review requests cannot be closed by another product, a wrong stage or empty output", t =>
  fixture(t, async ({ studio, sample, image }) => {
    await studio.initProduct({...sample,platform_id:"B"});
    const decline = await studio.submitDecision("1688","B",{
      version:1, step:"detail", decision:"changes_requested", summary:"需要补一张图"
    });
    const rev = decline.revision.id;
    const commit = (id, step, input) => studio.recordStageOutput("1688",id,step,{revision_id:rev,...input});
    await assert.rejects(commit("A","detail",{detail_image_urls:[image]}),{code:"STUDIO_REVISION_NOT_FOUND"});
    await assert.rejects(commit("B","listing",{product_name:"改名"}),{code:"STUDIO_REVISION_CONFLICT"});
    await assert.rejects(commit("B","detail",{}),{code:"STUDIO_EMPTY_STAGE"});
    assert.equal(studio.getWorkspace("1688","A").product.version,1);
    assert.equal(studio.getWorkspace("1688","B").studio_status,"rework");
    assert.equal(studio.listRevisions({status:"open"}).total,1);
    const fixed = await commit("B","detail",{detail_image_urls:[image]});
    assert.equal(fixed.open_revisions.length,0);
    await assert.rejects(commit("B","detail",{detail_image_urls:[image]}),{code:"STUDIO_REVISION_CONFLICT"});
    assert.equal(studio.getWorkspace("1688","B").product.version,2);
  }));

test("Studio and MCP apply queue status and cargo filters before paging, including past 100 records", t =>
  fixture(t, async ({ studio, products, capabilityRegistry }) => {
    for (let i=0; i<104; i++) {
      const id = "P-"+String(i).padStart(3,"0");
      products.repository.products.save({platform:"1688",platform_id:id,product_name:"样品",version:1},undefined,i+1);
    }
    const page = studio.listProducts({limit:2, offset:101});
    assert.equal(page.total,105);
    assert.equal(page.items.length,2);
    assert.equal(page.next_offset,103);
    assert.equal(studio.listProducts({offset:103}).next_offset,null);
    assert.equal(studio.listProducts({q:"货号甲"}).items[0].platform_id,"A");
    await studio.submitDecision("1688","P-103",{version:1,step:"sku",decision:"changes_requested",summary:"修改价格"});
    const key = {platform:"1688",platform_id:"P-103"};
    const call = (name,args) => {
      const cap = capabilityRegistry.get(name);
      return cap.handler(cap.inputSchema.parse(args),{requestId:"studio-guard"});
    };
    assert.deepEqual(Object.keys(await call("products_get_detail",key)),["product"]);
    const ws = await call("products_get_detail",{...key,include_studio:true});
    assert.equal(ws.studio_status,"rework");
    assert.equal(ws.open_revisions.length,1);
    const q = await call("products_list_summary",{studio_status:"rework",limit:1});
    assert.equal(q.counts.all,105);
    assert.equal(q.items[0].platform_id,"P-103");
    await assert.rejects(call("products_delete_one",{...key,version:2}),{code:"PRODUCT_VERSION_CONFLICT"});
    assert.equal(studio.getWorkspace("1688","P-103").product.version,1);
  }));
