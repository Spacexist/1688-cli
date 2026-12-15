const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const express = require("express");

const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { Dev3dRepository } = require("../src/repositories/dev3d.repository");
const { Dev3dService, loadBuiltinCatalog, calculateBomCost } = require("../src/services/dev3d.service");
const { Dev3dController } = require("../src/controllers/dev3d.controller");
const { createDev3dRouter } = require("../src/routes/dev3d.routes");

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-dev3d-test-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = openSqliteDatabase(dbPath);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(1, "Tenant One", now, now);
  db.prepare("INSERT INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(2, "Tenant Two", now, now);
  return {
    db,
    cleanup() {
      try { db.close(); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function buildTestHttpServer(service) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use((req, _res, next) => {
    req.requestId = "test-req";
    next();
  });

  const authMiddleware = {
    requireAuth(req, _res, next) {
      const header = String(req.headers.authorization || "");
      const m = /^Bearer\s+tenant-(\d+)$/i.exec(header);
      if (!m) {
        const err = new Error("未登录");
        err.statusCode = 401;
        err.code = "AUTH_REQUIRED";
        return next(err);
      }
      const tenantId = Number(m[1]);
      return runWithTenantContext({ tenantId, userId: tenantId * 10 }, next);
    },
    requireActiveSubscription(_req, _res, next) {
      next();
    }
  };

  const controller = new Dev3dController(service);
  app.use("/api/v1", createDev3dRouter({ controller, authMiddleware }));
  app.use((err, req, res, _next) => {
    const status = err.statusCode || 500;
    res.status(status).json({
      ok: false,
      data: null,
      error: { code: err.code || "INTERNAL_ERROR", message: err.message, details: err.details || null },
      meta: { request_id: req.requestId }
    });
  });

  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

test("BOM calculation matches identically between server Dev3dService and client web/src/dev3d/pricing.js", async () => {
  const clientMod = await import(pathToFileURL(path.resolve(__dirname, "../../web/src/dev3d/pricing.js")).href);
  const catalog = loadBuiltinCatalog();

  const cases = [
    {
      label: "with pendant",
      selection: { masterId: "master-hoop", connectorId: "conn-single-ring", pendantId: "pendant-drop", platingId: "14k", stoneId: "white-zircon" },
      overrides: { assembly_cost: 0.45, packing_cost: 0.35, loss_rate: 0.05, wholesale_multiplier: 1.6, retail_multiplier: 2.8 }
    },
    {
      label: "master only (pendant-none)",
      selection: { masterId: "master-star-pave", connectorId: "conn-chain-3", pendantId: "pendant-none", platingId: "18k", stoneId: "ruby-corundum" },
      overrides: { assembly_cost: 0.5, packing_cost: 0.4, loss_rate: 0.08, wholesale_multiplier: 1.8, retail_multiplier: 3.2 }
    },
    {
      label: "custom zero-cost .glb pendant",
      selection: { masterId: "master-hook", connectorId: "conn-single-ring", pendantId: "pendant-glb-free", platingId: "silver", stoneId: "champagne-pearl" },
      overrides: {},
      extraParts: [{
        id: "pendant-glb-free",
        slot: "pendant",
        name: "Free GLB Sample",
        base_cost: 0,
        weight_g: 1.1,
        dimensions_mm: { width: 10, height: 14, depth: 3 },
        renderer: { kind: "gltf", gltfUrl: "/assets/sample.glb" }
      }]
    }
  ];

  for (const c of cases) {
    const testCatalog = c.extraParts ? { ...catalog, parts: [...catalog.parts, ...c.extraParts] } : catalog;
    const srv = calculateBomCost(testCatalog, c.selection, c.overrides);
    const cli = clientMod.calculateBom(testCatalog, c.selection, c.overrides);

    assert.equal(cli.base_cost, srv.base_cost, `${c.label}: base_cost`);
    assert.equal(cli.plating_cost, srv.plating_cost, `${c.label}: plating_cost`);
    assert.equal(cli.recolor_cost, srv.recolor_cost, `${c.label}: recolor_cost`);
    assert.equal(cli.assembly_cost, srv.assembly_cost, `${c.label}: assembly_cost`);
    assert.equal(cli.packing_cost, srv.packing_cost, `${c.label}: packing_cost`);
    assert.equal(cli.process_cost, srv.process_cost, `${c.label}: process_cost`);
    assert.equal(cli.total_cost, srv.total_cost, `${c.label}: total_cost`);
    assert.equal(cli.wholesale_price, srv.wholesale_price, `${c.label}: wholesale_price`);
    assert.equal(cli.retail_price, srv.retail_price, `${c.label}: retail_price`);
    assert.deepEqual(cli.dimensions_summary_mm, srv.dimensions_summary_mm, `${c.label}: dimensions`);
    assert.equal(cli.total_weight_g, srv.total_weight_g, `${c.label}: weight`);
  }

  // Multi-pendant series/parallel tree draft parity check (zip parts-pricing model)
  const treeDraft = {
    master: { uid: "a", partId: "master-hoop", quote_price: 3.0, colors: { platingId: "14k", stoneId: "white-zircon", accentId: "pink-zircon" } },
    pendants: [
      { uid: "p1", partId: "pendant-pearl", parentUid: "a", connectorId: "conn-single-ring", quote_price: 5.0, colors: { platingId: "silver", stoneId: "white-pearl", accentId: "white-zircon" } },
      { uid: "p2", partId: "pendant-drop", parentUid: "p1", connectorId: "conn-chain-3", quote_price: 2.5, colors: { platingId: "18k", stoneId: "aqua-zircon", accentId: "white-zircon" } }
    ]
  };
  const treeOverrides = { plating: 0.35, recolor: 0.15, assembly: 0.45, serial: 0.30, packing: 0.35, loss: 5, wholesale: 1.6, retail: 2.8 };
  const srvTree = calculateBomCost(catalog, {}, treeOverrides, treeDraft);
  const cliTree = clientMod.calculateBom(catalog, {}, treeOverrides, treeDraft);
  assert.equal(srvTree.extra_layers, 1);
  assert.equal(cliTree.extra_layers, 1);
  assert.equal(srvTree.recolored_count, 3);
  assert.equal(cliTree.total_cost, srvTree.total_cost);
  assert.equal(cliTree.wholesale_price, srvTree.wholesale_price);
  assert.equal(cliTree.retail_price, srvTree.retail_price);
});

test("Dev3dRepository enforces tenant isolation and rejects inline data:image URLs", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Dev3dRepository({ db });
    const service = new Dev3dService({ repository: repo });

    const createdPart = runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.createCustomPart({
        slot: "pendant",
        code: "B-999",
        name: "定制镂空心形挂件",
        base_cost: 2.35,
        dimensions_mm: { width: 12, height: 14, depth: 3.5 },
        weight_g: 1.7,
        renderer: { kind: "gltf", gltfUrl: "https://cdn.example.com/models/heart.glb" }
      })
    );
    assert.ok(createdPart.id.startsWith("d3p-"));
    assert.equal(createdPart.renderer.kind, "gltf");

    const scheme = runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.createScheme({
        title: "耳圈配水滴·14K",
        selection: { masterId: "master-hoop", connectorId: "conn-single-ring", pendantId: createdPart.id, platingId: "14k", stoneId: "white-zircon" },
        snapshot_refs: ["/api/v1/cache/image/u10/ephemeral/input-12345.png"]
      })
    );
    assert.ok(scheme.id.startsWith("d3s-"));
    assert.ok(scheme.bom.total_cost > 0);

    // Tenant 2 cannot see or touch Tenant 1's part or scheme
    const tenant2Catalog = runWithTenantContext({ tenantId: 2, userId: 20 }, () => service.listCatalog());
    assert.equal(tenant2Catalog.parts.length, 12);
    assert.throws(
      () => runWithTenantContext({ tenantId: 2, userId: 20 }, () => service.updateCustomPart(createdPart.id, { name: "Hijacked" })),
      (err) => err.code === "DEV3D_PART_NOT_FOUND"
    );
    assert.throws(
      () => runWithTenantContext({ tenantId: 2, userId: 20 }, () => service.deleteScheme(scheme.id)),
      (err) => err.code === "DEV3D_SCHEME_NOT_FOUND"
    );

    // Inline base64 data URI must be rejected by assertImageMetadataOnly
    assert.throws(
      () => runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
        service.createScheme({
          title: "非法内联图",
          selection: { masterId: "master-hoop", connectorId: "conn-single-ring", pendantId: "pendant-drop", platingId: "14k", stoneId: "white-zircon" },
          snapshot_refs: ["data:image/png;base64,iVBORw0KGgo="]
        })
      ),
      (err) => /瞬态图片上传接口|data|image|base64/i.test(err.message)
    );
  } finally {
    cleanup();
  }
});

test("Dev3dService supports pluggable Image-to-3D providers and returns 503 when unconfigured", async () => {
  const { db, cleanup } = makeTempDb();
  try {
    const repo = new Dev3dRepository({ db });
    const service = new Dev3dService({ repository: repo, readEnv: () => ({}) });

    const initialCatalog = runWithTenantContext({ tenantId: 1, userId: 10 }, () => service.listCatalog());
    assert.equal(initialCatalog.image3d_providers[0].id, "trellis2-http");
    assert.equal(initialCatalog.image3d_providers[0].configured, false);

    await assert.rejects(
      () => runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
        service.submitImageTo3d({ image_url: "https://img.alicdn.com/ref.jpg", slot: "master", name: "蝴蝶结主件" })
      ),
      (err) => err.statusCode === 503 && err.code === "IMAGE3D_PROVIDER_UNCONFIGURED"
    );

    service.registerImage3dProvider("custom-triposr", {
      label: "Custom TripoSR Worker",
      isConfigured: () => true,
      submit: async (payload) => ({
        status: "succeeded",
        job_id: "ext-9001",
        gltf_url: `/assets/generated/${encodeURIComponent(payload.slot)}.glb`
      })
    });

    const job = await runWithTenantContext({ tenantId: 1, userId: 10 }, () =>
      service.submitImageTo3d({
        provider: "custom-triposr",
        image_url: "https://img.alicdn.com/ref.jpg",
        slot: "pendant",
        name: "四叶草"
      })
    );
    assert.ok(job.id.startsWith("d3j-"));
    assert.equal(job.status, "succeeded");
    assert.equal(job.gltf_url, "/assets/generated/pendant.glb");

    const loaded = runWithTenantContext({ tenantId: 1, userId: 10 }, () => service.getImageTo3dJob(job.id));
    assert.equal(loaded.external_job_id, "ext-9001");
  } finally {
    cleanup();
  }
});

test("HTTP /api/v1/dev3d routes validate inputs, enforce auth, and execute full CRUD flow", async () => {
  const { db, cleanup } = makeTempDb();
  const repo = new Dev3dRepository({ db });
  const service = new Dev3dService({ repository: repo, readEnv: () => ({}) });
  const srv = await buildTestHttpServer(service);

  try {
    // 1. Unauthenticated access rejected with 401
    const unauth = await fetch(`${srv.baseUrl}/api/v1/dev3d/catalog`);
    assert.equal(unauth.status, 401);

    const headers = {
      Authorization: "Bearer tenant-1",
      "Content-Type": "application/json"
    };

    // 2. Catalog endpoint returns built-in modules
    const catRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/catalog`, { headers });
    assert.equal(catRes.status, 200);
    const catJson = await catRes.json();
    assert.equal(catJson.data.platings.length, 6);
    assert.equal(catJson.data.stones.length, 16);
    assert.equal(catJson.data.parts.length, 12);

    // 3. Reject unsafe javascript: gltfUrl via Zod schema
    const badPartRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/parts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        slot: "master",
        name: "Bad Part",
        renderer: { kind: "gltf", gltfUrl: "javascript:alert(1)" }
      })
    });
    assert.equal(badPartRes.status, 400);

    // 4. Create, update, delete custom part
    const createPartRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/parts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        slot: "pendant",
        code: "B-520",
        name: "法式贝壳吊坠",
        base_cost: 2.8,
        renderer: { kind: "procedural", primitive: "four_star" }
      })
    });
    assert.equal(createPartRes.status, 201);
    const partId = (await createPartRes.json()).data.part.id;

    const patchPartRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/parts/${partId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "法式贝壳吊坠 V2", base_cost: 3.1 })
    });
    assert.equal(patchPartRes.status, 200);
    assert.equal((await patchPartRes.json()).data.part.base_cost, 3.1);

    // 5. Create & update scheme (persists server-recalculated BOM)
    const createSchemeRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/schemes`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "耳圈 + 贝壳方案",
        selection: { masterId: "master-hoop", connectorId: "conn-single-ring", pendantId: partId, platingId: "14k", stoneId: "white-zircon" }
      })
    });
    assert.equal(createSchemeRes.status, 201);
    const schemeJson = await createSchemeRes.json();
    const schemeId = schemeJson.data.scheme.id;
    assert.equal(schemeJson.data.scheme.bom.base_cost, 5.3);

    const patchSchemeRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/schemes/${schemeId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ decision: "go" })
    });
    assert.equal(patchSchemeRes.status, 200);
    assert.equal((await patchSchemeRes.json()).data.scheme.decision, "go");

    // Preserve independent stone and connector choices through a server round trip.
    const colors = {
      platingId: "14k", connectorPlatingId: "silver", stoneId: "white-zircon",
      stones: ["pink-zircon", "white-zircon", "white-zircon", "white-zircon"]
    };
    const draft = {
      master: { uid: "a", partId: "master-hoop" },
      pendants: [{ uid: "b", partId: "pendant-clover", parentUid: "a", connectorId: "conn-single-ring", colors }]
    };
    const recolor = await fetch(`${srv.baseUrl}/api/v1/dev3d/schemes/${schemeId}`, {
      method: "PATCH", headers, body: JSON.stringify({ draft })
    });
    assert.equal(recolor.status, 200);
    const saved = (await recolor.json()).data.scheme;
    assert.deepEqual(saved.draft.pendants[0].colors, colors);
    assert.equal(saved.bom.recolored_count, 1);
    const list = await fetch(`${srv.baseUrl}/api/v1/dev3d/schemes`, { headers });
    const loaded = (await list.json()).data.schemes.find(s => s.id === schemeId);
    assert.deepEqual(loaded.draft.pendants[0].colors, colors);

    // 6. Delete part & scheme cleanly
    const delPartRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/parts/${partId}`, { method: "DELETE", headers });
    assert.equal(delPartRes.status, 200);
    const delSchemeRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/schemes/${schemeId}`, { method: "DELETE", headers });
    assert.equal(delSchemeRes.status, 200);

    // 7. Image-to-3D unconfigured returns 503
    const img3dRes = await fetch(`${srv.baseUrl}/api/v1/dev3d/image-to-3d`, {
      method: "POST",
      headers,
      body: JSON.stringify({ image_url: "https://img.alicdn.com/a.jpg", slot: "master", name: "Test" })
    });
    assert.equal(img3dRes.status, 503);
  } finally {
    await srv.close();
    cleanup();
  }
});
