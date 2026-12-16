"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createApp } = require("../src/app");
const { makeTestConfig } = require("./temporary-config.cjs");

test("standalone derivations module supports CLI/HTTP workflows, >5 slot expansion, picking, and strict tenant isolation", async t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "starspace-deriv-"));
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

  const actorA = mkActor("deriv_alpha");
  const actorB = mkActor("deriv_beta");

  // 1) Create row with 5 derivative items via CLI command endpoint + verify request_key idempotency
  const createPayload = {
    source_title: "绿玛瑙叠戴细手链",
    source_image_url: "https://cbu01.alicdn.com/img/ibank/source-a.jpg",
    source_offer_id: "1052316181279",
    prompt: "保持手链主体不变，衍生 5 组冷淡风场景款",
    request_key: "drv-req-001",
    items: [1, 2, 3, 4, 5].map(i => ({ image_url: `https://cbu01.alicdn.com/img/ibank/out-${i}.jpg` }))
  };
  const r1 = await fetch(`${baseUrl}/api/v1/cli/commands/derivations.create`, {
    method: "POST", headers: actorA.headers, body: JSON.stringify(createPayload)
  }).then(r => r.json());
  assert.equal(r1.ok, true);
  assert.equal(r1.data.row.row_code, "0001");
  assert.equal(r1.data.row.items.length, 5);
  assert.equal(r1.data.deduplicated, false);

  const dup = await fetch(`${baseUrl}/api/v1/cli/commands/derivations.create`, {
    method: "POST", headers: actorA.headers, body: JSON.stringify(createPayload)
  }).then(r => r.json());
  assert.equal(dup.ok, true);
  assert.equal(dup.data.deduplicated, true);
  assert.equal(dup.data.row.id, r1.data.row.id);

  // 2) Append 2 more items (>5 slots auto-expand)
  const rowId = r1.data.row.id;
  const appended = await fetch(`${baseUrl}/api/v1/derivations/${rowId}/items`, {
    method: "POST", headers: actorA.headers,
    body: JSON.stringify({
      items: [
        { image_url: "https://cbu01.alicdn.com/img/ibank/out-6.jpg" },
        { image_url: "https://cbu01.alicdn.com/img/ibank/out-7.jpg" }
      ]
    })
  }).then(r => r.json());
  assert.equal(appended.ok, true);
  assert.equal(appended.data.row.items.length, 7);
  assert.equal(appended.data.row.items[6].slot_index, 7);

  // 3) Human picks slots #2 and #6 on web HTTP; Agent reads picked via CLI
  const pick2 = await fetch(`${baseUrl}/api/v1/derivations/items/${appended.data.row.items[1].id}/pick`, {
    method: "PATCH", headers: actorA.headers, body: JSON.stringify({ picked: true })
  }).then(r => r.json());
  assert.equal(pick2.ok, true);
  assert.equal(pick2.data.item.picked, true);

  await fetch(`${baseUrl}/api/v1/derivations/items/${appended.data.row.items[5].id}/pick`, {
    method: "PATCH", headers: actorA.headers, body: JSON.stringify({ picked: true })
  });

  const pickedCli = await fetch(`${baseUrl}/api/v1/cli/commands/derivations.list_picked`, {
    method: "POST", headers: actorA.headers, body: JSON.stringify({})
  }).then(r => r.json());
  assert.equal(pickedCli.ok, true);
  assert.equal(pickedCli.data.total, 2);
  assert.deepEqual(pickedCli.data.items.map(x => x.slot_index).sort(), [2, 6]);

  // 4) Strict tenant isolation: tenantB sees 0 rows, cannot pick or delete tenantA's row
  const listB = await fetch(`${baseUrl}/api/v1/derivations`, { headers: actorB.headers }).then(r => r.json());
  assert.equal(listB.ok, true);
  assert.equal(listB.data.rows.length, 0);

  const pickB = await fetch(`${baseUrl}/api/v1/derivations/items/${appended.data.row.items[1].id}/pick`, {
    method: "PATCH", headers: actorB.headers, body: JSON.stringify({ picked: false })
  });
  assert.equal(pickB.status, 404);

  const delB = await fetch(`${baseUrl}/api/v1/derivations/${rowId}`, { method: "DELETE", headers: actorB.headers });
  assert.equal(delB.status, 404);

  // 5) Cross-tenant cache image URL rejection
  const badAsset = await fetch(`${baseUrl}/api/v1/derivations`, {
    method: "POST", headers: actorB.headers,
    body: JSON.stringify({ source_image_url: `/api/v1/cache/image/${actorA.user.tenant_id}/ephemeral/input-${"a".repeat(64)}` })
  });
  assert.equal(badAsset.status, 403);

  // 6) Delete row by owner succeeds
  const delA = await fetch(`${baseUrl}/api/v1/derivations/${rowId}`, { method: "DELETE", headers: actorA.headers }).then(r => r.json());
  assert.equal(delA.ok, true);
  assert.equal(delA.data.deleted, true);
});

test("converged GET /api/v1/1688/overview and public arrivals date_from/date_to filter work end-to-end", async t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "starspace-ops-ov-"));
  const app = createApp({
    config: makeTestConfig(tmp.path),
    autoBanLoopback: false,
    ali1688ProcessManager: null
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { authService: auth, ali1688: ali, db, permanentProductsDb } = app.locals;
  t.after(async () => {
    ali.stopCompetitorWatch();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await app.locals.imageCpuPool?.close?.();
    await app.locals.images?.close?.();
    permanentProductsDb.close();
    db.close();
    tmp.remove();
  });

  const { user } = auth.createUserWithTenant({ username: "ops_owner", password: "Temporary1!", role: "admin", planCode: "pro" });
  const { access_token } = auth.login({ username: "ops_owner", password: "Temporary1!", deviceFingerprint: "dev-ops" });
  const headers = { Authorization: "Bearer " + access_token, "Content-Type": "application/json" };

  // Seed 2 shops + seller summary + traffic snapshot
  const s1 = await fetch(`${baseUrl}/api/v1/1688/shops`, {
    method: "POST", headers, body: JSON.stringify({ name: "测试A店" })
  }).then(r => r.json());
  const shopId = s1.data.shop.id;

  const nowIso = new Date().toISOString();
  db.prepare(`INSERT INTO ali1688_seller_summary(tenant_id,shop_id,synced_at,source,groups_json) VALUES (?,?,?,?,?)`)
    .run(user.tenant_id, shopId, nowIso, "live", JSON.stringify({
      shipping: { value: 14, at: nowIso },
      urgent: { value: 2, at: nowIso },
      urged: { value: 1, at: nowIso },
      unpaid: { value: 5, at: nowIso },
      refunds: { value: 1, at: nowIso }
    }));

  const ovAll = await fetch(`${baseUrl}/api/v1/1688/overview?days=7`, { headers }).then(r => r.json());
  assert.equal(ovAll.ok, true);
  assert.equal(ovAll.data.mode, "all");
  assert.equal(ovAll.data.summary.todo.shipping, 14);
  assert.equal(ovAll.data.summary.todo.urgent, 2);
  assert.equal(ovAll.data.cockpit.todo.shipping, 14);

  const ovShop = await fetch(`${baseUrl}/api/v1/cli/commands/ali1688.operations_overview`, {
    method: "POST", headers, body: JSON.stringify({ days: 7, shop_id: shopId })
  }).then(r => r.json());
  assert.equal(ovShop.ok, true);
  assert.equal(ovShop.data.mode, "shop");
  assert.equal(ovShop.data.cockpit.shop.shop_id, shopId);
  assert.equal(ovShop.data.cockpit.todo.refunds, 1);

  // Seed 3 historical dates into shared_1688_listings and verify date_from/date_to filter
  const ins = permanentProductsDb.prepare(
    `INSERT INTO shared_1688_listings(offer_id,source,shop,published,listing,price,image,cover,updated) VALUES (?,?,?,?,?,?,?,?,?)`
  );
  ins.run("9001", "shop-a.1688.com", "A厂", "2026-12-01 10:00", "十二月初老款", "2.10", "", "", nowIso);
  ins.run("9002", "shop-a.1688.com", "A厂", "2026-12-10 10:00", "十二月中旬款", "3.20", "", "", nowIso);
  ins.run("9003", "shop-a.1688.com", "A厂", "2026-12-16 10:00", "今天新款", "4.30", "", "", nowIso);

  const ranged = await fetch(`${baseUrl}/api/v1/1688/new-arrivals?date_from=2026-12-05&date_to=2026-12-12`, { headers }).then(r => r.json());
  assert.equal(ranged.ok, true);
  assert.equal(ranged.data.total, 1);
  assert.equal(ranged.data.items[0].offer_id, "9002");
  assert.equal(ranged.data.date_from, "2026-12-05");
  assert.equal(ranged.data.date_to, "2026-12-12");
});
