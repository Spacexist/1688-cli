"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const zlib = require("node:zlib");

function makeTinyPng(r, g = 120, b = 200) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const chunk = (type, data) => {
    const tBuf = Buffer.from(type, "ascii");
    const body = Buffer.concat([tBuf, data]);
    let crc = 0xffffffff;
    for (let i = 0; i < body.length; i++) crc = crcTable[(crc ^ body[i]) & 0xff] ^ (crc >>> 8);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const cBuf = Buffer.alloc(4); cBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, cBuf]);
  };
  const w = 32, h = 32;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const off = y * (1 + w * 3);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = r & 255;
      raw[off + 2 + x * 3] = g & 255;
      raw[off + 3 + x * 3] = b & 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0))
  ]);
}
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const { createApp } = require("../src/app");
const { makeTestConfig } = require("./temporary-config.cjs");
const { connectCdp, readActiveCdpUrl } = require("../src/services/ali1688-cdp");

function createTestServer(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "starspace-swap-"));
  const app = createApp({
    config: makeTestConfig(tmp.path),
    autoBanLoopback: false,
    ali1688ProcessManager: null
  });
  const server = app.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
      app.locals.ali1688?.stopCompetitorWatch?.();
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      await app.locals.imageCpuPool?.close?.();
      await app.locals.images?.close?.();
      app.locals.permanentProductsDb.close();
      app.locals.db.close();
      tmp.remove();
    });
    const mkActor = (username) => {
      const { user } = app.locals.authService.createUserWithTenant({
        username, password: "Temporary1!", role: "user", planCode: "pro"
      });
      const { access_token } = app.locals.authService.login({
        username, password: "Temporary1!", deviceFingerprint: "dev-" + username
      });
      return {
        user,
        headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json" }
      };
    };
    const uploadTinyPng = async (actor, seed = 1) => {
      const buf = makeTinyPng((seed * 37) % 255, (seed * 53) % 255, 200);
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      const r = await fetch(`${baseUrl}/api/v1/cache/assets`, {
        method: "POST",
        headers: {
          Authorization: actor.headers.Authorization,
          "Content-Type": "image/png",
          "X-Image-Bytes": String(buf.length),
          "X-Image-Sha256": sha
        },
        body: buf
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      return String(j.data.image_url).split("?")[0];
    };
    return { app, baseUrl, mkActor, uploadTinyPng };
  });
}

test("Scene-swap matrix (N×M), single-cell retry, promote to Studio with 3-image lineage, and tenant isolation", async t => {
  const { app, baseUrl, mkActor, uploadTinyPng } = await createTestServer(t);
  const a = mkActor("swap_owner_a");
  const b = mkActor("swap_owner_b");

  const p1 = await uploadTinyPng(a, 1);
  const p2 = await uploadTinyPng(a, 2);
  const s1 = await uploadTinyPng(a, 3);
  const s2 = await uploadTinyPng(a, 4);
  const outImg = await uploadTinyPng(a, 5);

  // Stub toolbox batch creation & getTask lookup so we verify reference_images=[product, scene] without external API calls
  const fakeTasks = new Map();
  const createdPayloads = [];
  app.locals.toolbox.createBatch = (payload) => {
    createdPayloads.push(payload);
    const id = payload.client_batch_id || ("tb-swap-" + createdPayloads.length);
    const pages = (payload.storyboard_pages || []).map((p, idx) => ({
      id: `p${idx + 1}`,
      status: (createdPayloads.length === 1 && idx === 1) ? "failed" : "succeeded",
      image_url: (createdPayloads.length === 1 && idx === 1) ? "" : outImg,
      error: (createdPayloads.length === 1 && idx === 1) ? "模拟单格失败" : "",
      reference_images: p.reference_images || []
    }));
    const task = { id, status: "completed", pages, prompt: payload.prompt };
    fakeTasks.set(id, task);
    return task;
  };
  app.locals.toolbox.getTask = (id) => {
    const tData = fakeTasks.get(id);
    if (!tData) throw new Error("missing task " + id);
    return tData;
  };

  // 1) Create 2×2 matrix batch (4 cells)
  const createRes = await fetch(`${baseUrl}/api/v1/scene-swap`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({
      mode: "matrix",
      products: [
        { name: "蝴蝶结耳钉", image_url: p1 },
        { name: "星星耳扣", image_url: p2 }
      ],
      scenes: [
        { name: "黑丝绒盘", image_url: s1 },
        { name: "手部实拍", image_url: s2 }
      ],
      generate: true
    })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const batch = created.data.batch;
  assert.equal(batch.cells.length, 4);

  // Verify toolbox received [productImg, sceneImg] pairs for every cell
  const firstPayload = createdPayloads[0];
  assert.equal(firstPayload.storyboard_pages.length, 4);
  assert.deepEqual(firstPayload.storyboard_pages[0].reference_images, [p1, s1]);
  assert.deepEqual(firstPayload.storyboard_pages[1].reference_images, [p1, s2]);

  // 2) Fetch batch -> syncs live cell statuses (3 succeeded, 1 failed)
  const getJson = await fetch(`${baseUrl}/api/v1/scene-swap/${batch.id}`, { headers: a.headers }).then(r => r.json());
  assert.equal(getJson.data.batch.stats.succeeded, 3);
  assert.equal(getJson.data.batch.stats.failed, 1);

  // 3) Tenant B cannot read Tenant A's batch or steal Tenant A's cache image URL
  const crossGet = await fetch(`${baseUrl}/api/v1/scene-swap/${batch.id}`, { headers: b.headers });
  assert.equal(crossGet.status, 404);
  const crossImg = await fetch(`${baseUrl}/api/v1/scene-swap`, {
    method: "POST", headers: b.headers,
    body: JSON.stringify({ products: [{ name: "x", image_url: p1 }], scenes: [{ name: "y", image_url: s1 }], generate: false })
  });
  assert.equal(crossImg.status, 403);

  // 4) Pick cell #0 and retry failed cell #1
  const cell0 = getJson.data.batch.cells[0];
  const cell1 = getJson.data.batch.cells[1];
  const pickRes = await fetch(`${baseUrl}/api/v1/scene-swap/cells/${cell0.id}/pick`, {
    method: "PATCH", headers: a.headers, body: JSON.stringify({ picked: true })
  });
  assert.equal(pickRes.status, 200);

  const retryRes = await fetch(`${baseUrl}/api/v1/scene-swap/cells/${cell1.id}/retry`, {
    method: "POST", headers: a.headers, body: JSON.stringify({})
  });
  assert.equal(retryRes.status, 202);
  // Make the retry batch succeed
  const retryPayload = createdPayloads[1];
  assert.equal(retryPayload.storyboard_pages.length, 1);
  assert.deepEqual(retryPayload.storyboard_pages[0].reference_images, [p1, s2]);

  // 5) Promote product 0 to Studio and verify 3-image lineage was saved
  const promoRes = await fetch(`${baseUrl}/api/v1/scene-swap/${batch.id}/products/0/to-studio`, {
    method: "POST", headers: a.headers, body: JSON.stringify({ category_id: "1037271" })
  });
  assert.equal(promoRes.status, 201);
  const promo = (await promoRes.json()).data;
  assert.ok(promo.platform_id);
  assert.ok(promo.studio_url.includes(encodeURIComponent(promo.platform_id)));

  const wsJson = await fetch(
    `${baseUrl}/api/v1/studio/products/1688/${encodeURIComponent(promo.platform_id)}`,
    { headers: a.headers }
  ).then(r => r.json());
  const lineageMap = wsJson.data.pipeline?.media_lineage || {};
  const entry = Object.values(lineageMap)[0];
  assert.ok(entry, "media_lineage must record trio URLs for Studio 3-image comparison");
  assert.equal(String(entry.original_url).split("?")[0], p1);
  assert.equal(String(entry.reference_url).split("?")[0], s1);

  // 6) Delete batch cleanly
  const delRes = await fetch(`${baseUrl}/api/v1/scene-swap/${batch.id}`, { method: "DELETE", headers: a.headers });
  assert.equal(delRes.status, 200);
});

test("Derivations image2.6 generation (5 variants) and AI auto-fill 1688 attributes strict option validation", async t => {
  const { app, baseUrl, mkActor, uploadTinyPng } = await createTestServer(t);
  const a = mkActor("drv_ai_owner_a");
  const b = mkActor("drv_ai_owner_b");

  const srcImg = await uploadTinyPng(a, 10);
  const outImg = await uploadTinyPng(a, 11);

  // 1) Test derivations.generate with 5 variants
  const fakeTasks = new Map();
  let seq = 1;
  app.locals.toolbox.createBatch = (payload) => {
    const id = payload.client_batch_id || ("tb-drv-" + seq++);
    const pages = (payload.storyboard_pages || []).map((p, idx) => ({
      id: `p${idx + 1}`,
      status: "succeeded",
      image_url: outImg,
      prompt: p.prompt
    }));
    const task = { id, status: "completed", pages };
    fakeTasks.set(id, task);
    return task;
  };
  app.locals.toolbox.getTask = (id) => fakeTasks.get(id);

  const rowRes = await fetch(`${baseUrl}/api/v1/derivations`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({
      source_title: "星心别针耳饰",
      source_image_url: srcImg,
      generate: true,
      count: 5
    })
  });
  assert.equal(rowRes.status, 201);
  const rowId = (await rowRes.json()).data.row.id;
  const drvGet = await fetch(`${baseUrl}/api/v1/derivations/${rowId}`, { headers: a.headers }).then(r => r.json());
  assert.equal(drvGet.data.row.items.length, 5);
  assert.equal(drvGet.data.row.stats.succeeded, 5);

  // Append 2 more variants via POST /derivations/:rowId/generate
  const genMoreRes = await fetch(`${baseUrl}/api/v1/derivations/${rowId}/generate`, {
    method: "POST", headers: a.headers, body: JSON.stringify({ count: 2 })
  });
  assert.equal(genMoreRes.status, 202);
  const drvAfter = await fetch(`${baseUrl}/api/v1/derivations/${rowId}`, { headers: a.headers }).then(r => r.json());
  assert.equal(drvAfter.data.row.items.length, 7);

  // 2) Test AI auto-fill attributes (strict legal option matching + linked 风格分类 -> 风格 + apply: true)
  const prodRes = await fetch(`${baseUrl}/api/v1/studio/products`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({
      platform: "1688",
      platform_id: "AI-ATTR-1",
      product_name: "轻奢甜酷星星爱心钛合金耳钉",
      category_id: "1037271",
      gallery_image_urls: [srcImg],
      attributes_json: []
    })
  });
  assert.equal(prodRes.status, 201);

  // Mock vision/DeepSeek response with legal values + one hallucinated value that must be stripped
  app.locals.toolbox._executeBilledWritingTask = async () => ({
    billing: { charged_cents: 0 },
    modelResult: {
      model: "deepseek-vision-mock",
      vision_images: 1,
      text: JSON.stringify({
        visual_summary: "金属银色星星与爱心别针造型耳钉，轻奢甜酷风",
        attributes: {
          "材质": "合金",
          "风格分类": "时尚通勤",
          "风格": "轻奢风",
          "造型": "心形",
          "流行元素": "不存在的瞎编选项XYZ"
        },
        reasons: { "材质": "金属质感耳饰" }
      })
    }
  });

  const aiRes = await fetch(`${baseUrl}/api/v1/1688/auto_fill_attributes`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({
      platform: "1688",
      platform_id: "AI-ATTR-1",
      cat_id: "1037271",
      apply: true
    })
  });
  assert.equal(aiRes.status, 200);
  const aiData = (await aiRes.json()).data;
  assert.equal(aiData.applied, true);
  assert.ok(aiData.filled_count >= 2);
  assert.equal(aiData.suggested["材质"], "合金");
  assert.equal(aiData.suggested["流行元素"], undefined); // illegal option must be filtered out

  // Tenant B cannot auto-fill Tenant A's product
  const crossAi = await fetch(`${baseUrl}/api/v1/1688/auto_fill_attributes`, {
    method: "POST", headers: b.headers,
    body: JSON.stringify({ platform: "1688", platform_id: "AI-ATTR-1", cat_id: "1037271" })
  });
  assert.equal(crossAi.status, 404);
});

const chrome = process.env.TEST_CHROME_BIN;
test("Overview #scene-swap and Studio AI auto-fill render cleanly in headless Chrome", {
  skip: !chrome && "set TEST_CHROME_BIN", timeout: 45000
}, async t => {
  const app = express();
  app.get("/src/auth-bootstrap.js", (_, res) => res.type("js").send(`
    const tinyImg = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const p = {
      platform: "1688", platform_id: "AI-UI-1", product_name: "星心耳饰测试", version: 1, cargo_number: "FN-1",
      category_id: "1037271", gallery_image_urls: [tinyImg], sku_count: 1, attributes_json: [],
      sku: [{ sku_id: "FN-1-G", SubSku1: "颜色:银色", sku_price: "3.90", sku_stock: 100, sku_weight: 0.02 }]
    };
    const swapBatch = {
      id: 1, batch_code: "SW-0001", title: "2款产品 × 2张场景", mode: "matrix",
      products: [{ name: "P1", image_url: tinyImg }],
      scenes: [{ name: "S1", image_url: tinyImg }],
      cells: [{
        id: 11, product_index: 0, scene_index: 0, product_name: "P1", scene_name: "S1",
        product_image_url: tinyImg, scene_image_url: tinyImg,
        output_image_url: tinyImg, status: "succeeded", picked: true
      }],
      stats: { total: 1, succeeded: 1, failed: 0, pending: 0, picked: 1 },
      created_at: "2026-12-16T12:00:00Z"
    };
    window.FashionClipAuth = {
      connectTicketSse: () => ({ close() {} }),
      tryRestoreSession: async () => ({ tenant: { id: 1 }, user: { username: "admin", id: 1, role: "admin" }, features: { allow_1688: true, allow_toolbox: true } }),
      ensureAuthenticated: async () => ({ tenant: { id: 1 }, user: { username: "admin", id: 1, role: "admin" }, features: { allow_1688: true, allow_toolbox: true } }),
      fetch: async (url) => {
        const pth = new URL(url, location.href).pathname.split("/api/v1/")[1];
        if (pth === "1688/auto_fill_attributes") {
          return Response.json({ ok: true, data: { suggested: { "耳针材质": "钛合金", "材质": "G23钛合金" }, filled_count: 2, visual_summary: "银色钛合金耳钉" } });
        }
        if (pth.startsWith("scene-swap/cells/") && pth.endsWith("/pick")) {
          swapBatch.cells[0].picked = !swapBatch.cells[0].picked;
          swapBatch.stats.picked = swapBatch.cells[0].picked ? 1 : 0;
          return Response.json({ ok: true, data: { batch: swapBatch } });
        }
        const map = {
          "scene-swap": { batches: [swapBatch], total: 1, default_prompt: "将产品自然替换入场景，背景不变" },
          "studio/products": { items: [p], total: 1, counts: { all: 1 } },
          "studio/products/1688/AI-UI-1": {
            product: p, stages: {}, review_note: { text: "", version: 1, product_id: 1 },
            attribute_catalog: { "1037271": { fields: [
              { name: "耳针材质", required: true, values: ["钛合金", "纯银"] },
              { name: "材质", required: true, custom: true, values: ["G23钛合金"] }
            ], limit: 3 } },
            attribute_options: [
              { name: "耳针材质", required: true, values: ["钛合金", "纯银"] },
              { name: "材质", required: true, custom: true, values: ["G23钛合金"] }
            ]
          },
          "1688/shops": { shops: [{ id: 1, name: "模拟饰品店", login_status: "online", publish_config: { default_cat_id: "1037271" } }] },
          "1688/delivery_center": { items: [], counts: {}, batches: [] }
        };
        return Response.json({ ok: true, data: map[pth] || {} });
      }
    };
  `));
  app.use("/shared", express.static(path.resolve(__dirname, "../../shared")));
  app.use(express.static(path.resolve(__dirname, "../../web")));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-sw-ui-"));
  const child = spawn(chrome, ["--headless=new", "--no-first-run", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--remote-debugging-port=0", "--user-data-dir=" + dir,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server", "about:blank"],
    { stdio: "ignore", windowsHide: true });
  let cdp;
  t.after(async () => {
    server.closeAllConnections(); server.close();
    if (cdp) await cdp.send("Browser.close", {}, undefined, 3000).catch(() => {});
    cdp?.close();
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit"), timer = setTimeout(() => child.kill(), 3000);
      await done; clearTimeout(timer);
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let ws;
  for (let i = 0; i < 100 && !(ws = await readActiveCdpUrl(dir)); i++) await delay(100);
  cdp = await connectCdp(ws);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (m, p) => cdp.send(m, p, sessionId);
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false });

  // 1) Check /overview.html#scene-swap
  let loaded = new Promise(resolve => { cdp.onEvent = e => { if (e.sessionId === sessionId && e.method === "Page.loadEventFired") resolve(); }; });
  await send("Page.navigate", { url: baseUrl + "/overview.html#scene-swap" });
  await loaded;
  const swEval = await send("Runtime.evaluate", {
    awaitPromise: true, returnByValue: true,
    expression: `(async () => {
      const el = s => document.querySelector(s);
      const wait = async fn => { for (let i = 0; i < 120; i++) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
      if (!await wait(() => el('[data-sw-upload="products"]') && el('.sw-matrix-table'))) return "scene-swap view did not mount";
      if (!el('#ovShopTxt')?.textContent?.includes("1/1")) return "shops not loaded on direct #scene-swap boot: " + el('#ovShopTxt')?.textContent;
      // Click tile image -> opens wide 3-image comparison modal
      el('[data-sw-trio]').click();
      if (!await wait(() => !el('#ovModalHost').hidden && el('#ovModalBox').classList.contains('is-wide') && el('.sw-trio-grid'))) return "trio modal did not open wide";
      el('[data-close-modal]').click();
      if (!await wait(() => el('#ovModalHost').hidden)) return "trio modal did not close";
      // Click top-right pick button -> toggles pick WITHOUT opening trio modal
      el('[data-sw-pick]').click();
      await new Promise(r => setTimeout(r, 120));
      if (!el('#ovModalHost').hidden) return "pick click wrongly opened trio modal";
      if (document.documentElement.scrollWidth > window.innerWidth + 2) return "overflow on scene-swap";
      return "ok";
    })()`
  });
  assert.equal(swEval.result.value, "ok", JSON.stringify(swEval.exceptionDetails || swEval.result));

  // 2) Check /studio.html AI auto-fill button
  loaded = new Promise(resolve => { cdp.onEvent = e => { if (e.sessionId === sessionId && e.method === "Page.loadEventFired") resolve(); }; });
  await send("Page.navigate", { url: baseUrl + "/studio.html" });
  await loaded;
  const stEval = await send("Runtime.evaluate", {
    awaitPromise: true, returnByValue: true,
    expression: `(async () => {
      const el = s => document.querySelector(s);
      const wait = async fn => { for (let i = 0; i < 120; i++) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
      if (!await wait(() => el('[data-act="attr-ai-fill"]'))) return "missing AI auto-fill button";
      el('[data-act="attr-ai-fill"]').click();
      if (!await wait(() => el('.attr-req-pill')?.innerText.includes("2/2"))) return "AI auto-fill did not update req pill: " + el('.attr-req-pill')?.innerText;
      return "ok";
    })()`
  });
  assert.equal(stEval.result.value, "ok");
});

test("Real toolbox pipeline (non-mocked createBatch/getTask): derivations & 2x2 scene-swap under max_reference_images=2", async t => {
  const { app, baseUrl, mkActor, uploadTinyPng } = await createTestServer(t);
  const actor = mkActor("real_tb_owner");
  app.locals.db.prepare("UPDATE tenants SET credits_balance = 500 WHERE id = ?").run(actor.user.tenant_id);

  const providers = app.locals.toolbox.providers;
  providers.channelService.saveChannel(null, {
    kind: "image",
    name: "Tuba 2.6 Test",
    baseurl: "https://offline.invalid",
    model: "gpt-image-2.6",
    protocol_mode: "tuba_async",
    quality: "high",
    supports_multi_image: true,
    max_reference_images: 2,
    apikey: crypto.randomUUID(),
    is_active: true
  });

  const p1 = await uploadTinyPng(actor, 21);
  const p2 = await uploadTinyPng(actor, 22);
  const s1 = await uploadTinyPng(actor, 23);
  const s2 = await uploadTinyPng(actor, 24);
  const outImg = await uploadTinyPng(actor, 25);

  const editCalls = [];
  providers.editImages = async (editInput) => {
    editCalls.push(editInput.image_urls.slice());
    return { image_url: outImg, model: "gpt-image-2.6", channel_name: "Tuba 2.6 Test" };
  };

  // 1) Derivation create (generate:true) + append generate via real toolbox.createBatch / runBatch / getTask
  const drvCreate = await fetch(`${baseUrl}/api/v1/derivations`, {
    method: "POST",
    headers: actor.headers,
    body: JSON.stringify({
      source_title: "实测爆款发夹",
      source_image_url: p1,
      generate: true,
      count: 2
    })
  });
  assert.equal(drvCreate.status, 201, await drvCreate.clone().text());
  const drvRow = (await drvCreate.json()).data.row;
  assert.equal(drvRow.items.length, 2);

  let drvDone = null;
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`${baseUrl}/api/v1/derivations/${drvRow.id}`, { headers: actor.headers }).then(x => x.json());
    if (r.data.row.stats.succeeded === 2) { drvDone = r.data.row; break; }
    await delay(25);
  }
  assert.ok(drvDone, "derivation items must sync from queued to succeeded via real toolbox.getTask");
  assert.equal(drvDone.status, "ready");
  assert.equal(String(drvDone.items[0].image_url).split("?")[0], outImg);

  const drvMore = await fetch(`${baseUrl}/api/v1/derivations/${drvRow.id}/generate`, {
    method: "POST",
    headers: actor.headers,
    body: JSON.stringify({ count: 1 })
  });
  assert.equal(drvMore.status, 202, await drvMore.clone().text());
  let drv3 = null;
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`${baseUrl}/api/v1/derivations/${drvRow.id}`, { headers: actor.headers }).then(x => x.json());
    if (r.data.row.stats.succeeded === 3) { drv3 = r.data.row; break; }
    await delay(25);
  }
  assert.ok(drv3, "second derivation generate call must also sync to succeeded");

  // 2) Scene-swap 2x2 matrix (4 total uploaded refs > max_reference_images=2, each page has 2 refs)
  const beforeSwapCalls = editCalls.length;
  const swCreate = await fetch(`${baseUrl}/api/v1/scene-swap`, {
    method: "POST",
    headers: actor.headers,
    body: JSON.stringify({
      mode: "matrix",
      products: [
        { name: "产品A", image_url: p1 },
        { name: "产品B", image_url: p2 }
      ],
      scenes: [
        { name: "场景1", image_url: s1 },
        { name: "场景2", image_url: s2 }
      ],
      generate: true
    })
  });
  assert.equal(swCreate.status, 201, await swCreate.clone().text());
  const swBatch = (await swCreate.json()).data.batch;
  assert.equal(swBatch.cells.length, 4);

  let swDone = null;
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`${baseUrl}/api/v1/scene-swap/${swBatch.id}`, { headers: actor.headers }).then(x => x.json());
    if (r.data.batch.stats.succeeded === 4) { swDone = r.data.batch; break; }
    await delay(25);
  }
  assert.ok(swDone, "scene-swap 2x2 matrix must complete all 4 cells through real toolbox");
  const swapImageCalls = editCalls.slice(beforeSwapCalls);
  assert.equal(swapImageCalls.length, 4);
  for (const urls of swapImageCalls) {
    assert.equal(urls.length, 2, "each scene-swap page must submit exactly [product, scene]");
  }
});

test("CollectionGuard.verified unlocks both login-pause and failure-pause while preserving rate-limit cooldown, and shop polling exposes paused_sources", async t => {
  const { app, baseUrl, mkActor } = await createTestServer(t);
  const actor = mkActor("guard_recover_owner");
  const shop = app.locals.ali1688.upsertShop({ name: "复核测试店" }, actor.user.tenant_id);
  const guard = app.locals.ali1688.operations.guard;

  // Pause seller via LOGIN_REQUIRED
  const endSeller = guard.start(actor.user.tenant_id, shop.id, "seller");
  endSeller(Object.assign(new Error("login"), { code: "LOGIN_REQUIRED", statusCode: 409 }));
  assert.throws(() => guard.start(actor.user.tenant_id, shop.id, "seller"), { code: "COLLECTION_PAUSED" });

  // Pause competitors via 3 transient failures (awaiting_login=false)
  for (let i = 0; i < 3; i++) {
    const endComp = guard.start(actor.user.tenant_id, shop.id, "competitors");
    endComp(Object.assign(new Error("boom"), { code: "COLLECTION_INCOMPLETE", statusCode: 502 }));
  }
  assert.throws(() => guard.start(actor.user.tenant_id, shop.id, "competitors"), { code: "COLLECTION_PAUSED" });

  // Rate-limit traffic with 120s cooldown
  const endTraffic = guard.start(actor.user.tenant_id, shop.id, "traffic");
  endTraffic({ statusCode: 429, retryAfter: 120 });

  // GET /api/v1/1688/shops must surface paused_sources cleanly
  const listRes = await fetch(`${baseUrl}/api/v1/1688/shops`, { headers: actor.headers }).then(r => r.json());
  const listedShop = listRes.data.shops.find(s => s.id === shop.id);
  const pausedNames = (listedShop?.polling?.paused_sources || []).map(x => x.source).sort();
  assert.deepEqual(pausedNames, ["competitors", "seller"]);

  // Verify login -> unlocks both seller and competitors, while preserving traffic rate-limit cooldown
  guard.verified(actor.user.tenant_id, shop.id);
  const okSeller = guard.start(actor.user.tenant_id, shop.id, "seller");
  okSeller(null, { rows: 1 });
  const okComp = guard.start(actor.user.tenant_id, shop.id, "competitors");
  okComp(null, { rows: 1 });
  assert.throws(() => guard.start(actor.user.tenant_id, shop.id, "traffic"), { code: "COLLECTION_PAUSED" });
});
