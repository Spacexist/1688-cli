"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const { createApp } = require("../src/app");
const { makeTestConfig } = require("./temporary-config.cjs");
const { connectCdp, readActiveCdpUrl } = require("../src/services/ali1688-cdp");

test("3-tier polling supports 1h shop data, 3h competitor watch default, 24h template sync, and tenant isolation", async t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "starspace-poll-"));
  const app = createApp({
    config: makeTestConfig(tmp.path),
    autoBanLoopback: false,
    ali1688ProcessManager: null
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { authService: auth, ali1688: ali, db } = app.locals;
  t.after(async () => {
    ali.stopCompetitorWatch();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await app.locals.imageCpuPool?.close?.();
    await app.locals.images?.close?.();
    app.locals.permanentProductsDb.close();
    db.close();
    tmp.remove();
  });

  function mkActor(username) {
    const { user } = auth.createUserWithTenant({ username, password: "Temporary1!", role: "user", planCode: "pro" });
    const { access_token } = auth.login({ username, password: "Temporary1!", deviceFingerprint: "dev-" + username });
    return {
      user,
      headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json" }
    };
  }

  const a = mkActor("poll_owner_a");
  const b = mkActor("poll_owner_b");

  // Create shop for tenant A (unbound initially -> enabling polling must fail with 409)
  const shopA = ali.upsertShop({ name: "轮询测试店A" }, a.user.tenant_id);
  const unboundRes = await fetch(`${baseUrl}/api/v1/1688/shops/${shopA.id}/polling`, {
    method: "POST", headers: a.headers, body: JSON.stringify({ data_hours: 1, template_hours: 24 })
  });
  assert.equal(unboundRes.status, 409);

  // Bind online login username on shop A
  ali.repository.updateShopStatus(shopA.id, {
    login_status: "online",
    login_username: "seller_poll_a",
    verified_at: new Date().toISOString()
  }, a.user.tenant_id);

  // 1) Competitor share_new template defaults to 3h interval and max_pages=1
  const tplRes = await fetch(`${baseUrl}/api/v1/1688/scrape-templates`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({
      name: "三小时竞品",
      company_url: "https://rival-3h.1688.com/",
      shop_id: shopA.id,
      share_new: true
    })
  });
  assert.equal(tplRes.status, 201);
  const tplJson = await tplRes.json();
  assert.equal(tplJson.data.template.interval_hours, 3);
  assert.equal(tplJson.data.template.max_pages, 1);

  // 2) Enable 1h shop data + 24h template polling via HTTP API
  const pollRes = await fetch(`${baseUrl}/api/v1/1688/shops/${shopA.id}/polling`, {
    method: "POST", headers: a.headers,
    body: JSON.stringify({ data_hours: 1, template_hours: 24 })
  });
  assert.equal(pollRes.status, 200);
  const pollJson = await pollRes.json();
  assert.equal(pollJson.data.polling.data.enabled, true);
  assert.equal(pollJson.data.polling.data.hours, 1);
  assert.equal(pollJson.data.polling.template.enabled, true);
  assert.equal(pollJson.data.polling.template.hours, 24);
  assert.equal(pollJson.data.polling.competitors_count, 1);

  // Tenant B cannot touch tenant A's shop polling
  const crossRes = await fetch(`${baseUrl}/api/v1/1688/shops/${shopA.id}/polling`, {
    method: "POST", headers: b.headers,
    body: JSON.stringify({ data_hours: 0 })
  });
  assert.equal(crossRes.status, 404);

  // GET /1688/shops exposes polling state
  const listJson = await fetch(`${baseUrl}/api/v1/1688/shops`, { headers: a.headers }).then(r => r.json());
  assert.equal(listJson.data.shops[0].polling.data.enabled, true);
  assert.equal(listJson.data.shops[0].polling.template.hours, 24);
  assert.equal(listJson.data.shops[0].polling.competitors_count, 1);

  // 3) Simulate due schedules and verify ShopOperations.tick() runs both "data" and "template"
  const calls = [];
  ali.syncSeller = async (shopId) => { calls.push(["seller", shopId]); return { updated: 2 }; };
  ali.syncShopTraffic = async (shopId, days) => { calls.push(["traffic", shopId, days]); return { count: 7 }; };
  ali.listing.modules.afterLogin = async (shop) => { calls.push(["template", shop.id]); return "ready"; };

  const past = Date.now() - 1000;
  db.prepare(`UPDATE shop_operations SET data = json_set(data, '$.next', ?) WHERE kind = 'schedule'`).run(past);
  await ali.operations.tick(Date.now());
  await ali.operations.tick(Date.now());
  assert.ok(calls.some(c => c[0] === "seller" && c[1] === shopA.id));
  assert.ok(calls.some(c => c[0] === "traffic" && c[1] === shopA.id));
  assert.ok(calls.some(c => c[0] === "template" && c[1] === shopA.id));

  const afterTick = await fetch(`${baseUrl}/api/v1/1688/shops`, { headers: a.headers }).then(r => r.json());
  assert.ok(afterTick.data.shops[0].polling.data.last_at);
  assert.ok(afterTick.data.shops[0].polling.template.last_at);
  assert.equal(afterTick.data.shops[0].polling.data.last_error, "");
});

const chrome = process.env.TEST_CHROME_BIN;
test("Studio renders attribute template apply, private album selector, and bottom quick-publish drawer cleanly", {
  skip: !chrome && "set TEST_CHROME_BIN", timeout: 45000
}, async t => {
  const app = express();
  app.get("/src/auth-bootstrap.js", (_, res) => res.type("js").send(`
    const p = {
      platform: "1688", platform_id: "QP-1", product_name: "钛合金四叶草耳钉", version: 2, cargo_number: "FN-QP-1",
      category_id: "1037271", gallery_image_urls: ["/a.png"], sku_count: 1, attributes_json: [],
      sku: [{ sku_id: "FN-QP-1-G", SubSku1: "颜色:金色", sku_price: "4.50", sku_stock: 50, sku_weight: 0.02 }]
    };
    const shop = {
      id: 1, name: "测试饰品店", login_status: "online", login_username: "tester",
      publish_config: { album_name: "默认相册", default_cat_id: "1037271" },
      polling: { data: { enabled: true, hours: 1 }, template: { enabled: true, hours: 24 }, competitors_count: 2, albums: [] }
    };
    const modules = {
      shop_id: 1, cat_id: "1037271", content_id: "default", content_ids: [],
      category: { version: 1, content_id: "default", attributes: { "耳针材质": "钛合金", "材质": "G23钛合金" }, required: [] },
      logistics: {
        address: "907932049", addresses: ["907932049"], region: "浙江省 金华市 义乌市", version: 1,
        checked_at: "2026-12-16T10:00:00Z", stale: false, modes: ["T", "F"],
        freight: [{ id: "542618072", name: "中通", weight: true, mode: "T", enabled: true, removed: false, rates: [] }],
        albums: [
          { id: "101", name: "私密耳钉库", full: false, used: 12, capacity: 500 },
          { id: "102", name: "旧满相册", full: true, used: 500, capacity: 500 }
        ]
      },
      product_shipping: {}, product_freight: {}
    };
    window.savedPatches = [];
    window.FashionClipAuth = {
      connectTicketSse: () => ({ close() {} }),
      ensureAuthenticated: async () => ({ tenant: { id: 1 }, user: { username: "admin", id: 1, role: "admin" }, features: { allow_1688: true } }),
      fetch: async (url, opts) => {
        const pth = new URL(url, location.href).pathname.split("/api/v1/")[1];
        if (pth === "1688/shops/1/config" && opts?.method === "PATCH") {
          const patch = JSON.parse(opts.body);
          Object.assign(shop.publish_config, patch);
          window.savedPatches.push(patch);
          return Response.json({ ok: true, data: { shop } });
        }
        if (pth === "studio/products/1688/QP-1" && opts?.method === "PUT") {
          p.version += 1;
          return Response.json({ ok: true, data: { product: p, stages: {}, review_note: { text: "", version: 1, product_id: 1 }, attribute_options: [
            { name: "耳针材质", required: true, values: ["钛合金", "纯银"] },
            { name: "材质", required: true, custom: true, values: ["G23钛合金"] }
          ] } });
        }
        const map = {
          "studio/products": { items: [p], total: 1, counts: { all: 1 } },
          "studio/products/1688/QP-1": {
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
          "1688/shops": { shops: [shop] },
          "1688/listing_modules": modules,
          "1688/delivery_center": { items: [], counts: { total: 0, approval: 0, check: 0, attention: 0, verified: 0 }, batches: [] },
          "1688/listing_preview": { items: [{ ...p, fields: [], blockers: [], final_digest: "a".repeat(64) }] }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-qp-ui-"));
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
  const loaded = new Promise(resolve => { cdp.onEvent = e => { if (e.sessionId === sessionId && e.method === "Page.loadEventFired") resolve(); }; });
  await send("Page.navigate", { url: baseUrl + "/studio.html" });
  await loaded;

  const evalRes = await send("Runtime.evaluate", {
    awaitPromise: true, returnByValue: true,
    expression: `(async () => {
      const el = s => document.querySelector(s);
      const wait = async fn => { for (let i = 0; i < 100; i++) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
      if (!await wait(() => el('[data-act="attr-apply-tpl"]') && el('[data-shipping="album"]') && el('[data-qpub="draft"]'))) return "missing controls";
      if (!el(".attr-req-pill")?.innerText.includes("0/2")) return "bad initial req pill: " + el(".attr-req-pill")?.innerText;
      // 1) Click apply category default template
      el('[data-act="attr-apply-tpl"]').click();
      if (!await wait(() => el(".attr-req-pill")?.innerText.includes("2/2"))) return "attr template did not apply";
      // 2) Verify private album dropdown lists available and disables full album
      const albumSel = el('[data-shipping="album"]');
      const fullOpt = [...albumSel.options].find(o => o.value === "旧满相册");
      const okOpt = [...albumSel.options].find(o => o.value === "私密耳钉库");
      if (!okOpt || okOpt.disabled || !fullOpt || !fullOpt.disabled) return "album options invalid";
      // Select private album
      albumSel.value = "私密耳钉库";
      albumSel.dispatchEvent(new Event("change", { bubbles: true }));
      if (!await wait(() => window.savedPatches.some(x => x.album_name === "私密耳钉库"))) return "album save failed";
      // 3) Click bottom "存 1688 草稿" -> auto-saves dirty edits -> opens #quickPublishDialog with preflight ready
      el('[data-qpub="draft"]').click();
      if (!await wait(() => el('#quickPublishDialog[open]:not([aria-busy]) [data-qp="submit-draft"]'))) return "quick publish drawer did not open";
      const dlg = el("#quickPublishDialog");
      if (!dlg.innerText.includes("本地预检全部通过") || !dlg.innerText.includes("私密耳钉库")) return "drawer content mismatch: " + dlg.innerText.slice(0, 140);
      if (dlg.scrollWidth > dlg.clientWidth + 2) return "drawer horizontal overflow";
      if (el('[data-qp="submit-draft"]').disabled) return "submit draft should be enabled when album & preflight ready";
      el('[data-qp="close"]').click();
      if (!await wait(() => !dlg.open)) return "drawer did not close";
      return "";
    })()`
  });
  assert.ok(!evalRes.exceptionDetails, evalRes.exceptionDetails?.exception?.description);
  assert.equal(evalRes.result.value, "");
});
