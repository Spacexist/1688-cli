"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");

const ROOT = path.resolve(__dirname, "../..");
const CLI_ENTRY = path.join(ROOT, "tools/starspace.cjs");

function makePng(color, width = 128, height = 128) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(24, 24, width - 48, height - 48);
  return canvas.encodeSync("png");
}

function runCli(args, env, expectOk = true) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI_ENTRY, ...args, "--json"], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 30000
    }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      const exitCode = error?.code ?? 0;
      if ((exitCode === 0) !== expectOk) {
        return reject(new Error(`CLI ${args.join(" ")} exited ${exitCode}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
      }
      resolve(JSON.parse(stdout));
    });
  });
}

test("Pure-HTTP Studio 6-step CLI, dark /studio workbench, attributes KV conflict, 0-credit compose & Mode-A wait/rework loop", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-studio-e2e-"));
  const cfg = makeTestConfig(tmpDir);
  cfg.storage.privateImagesDirectory = path.join(tmpDir, "private-images");

  const app = createApp({
    config: cfg,
    autoBanLoopback: false,
    ali1688ProcessManager: null
  });
  const server = http.createServer(app);
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await lifecycle.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. Verify /studio static HTML & pure-ESM assets
  const htmlRes = await fetch(`${baseUrl}/studio`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /星绘空间 · 精编工作台/);
  assert.match(html, /data-theme="obsidian"/);
  for (const asset of [
    "/studio.css",
    "/src/studio/main.js",
    "/src/studio/api.js",
    "/src/studio/state.js",
    "/src/studio/view-media.js",
    "/src/studio/view-sku.js",
    "/src/studio/view-listing.js"
  ]) {
    const r = await fetch(`${baseUrl}${asset}`);
    assert.equal(r.status, 200, `${asset} should return 200`);
  }

  // 2. Create two isolated tenants
  const auth = app.locals.authService;
  const u1 = await auth.createUserWithTenantAsync({
    username: "studio_owner_1",
    password: "Password123!",
    tenantName: "StudioTenant1",
    planCode: "pro"
  });
  const u2 = await auth.createUserWithTenantAsync({
    username: "studio_owner_2",
    password: "Password123!",
    tenantName: "StudioTenant2",
    planCode: "pro"
  });

  const tok1 = auth.createApiToken(u1.user.tenant_id, u1.user.id, {
    name: "Studio CLI 1",
    scopes: ["account:read", "products:read", "products:write"]
  }).plaintext_key;
  const tok2 = auth.createApiToken(u2.user.tenant_id, u2.user.id, {
    name: "Studio CLI 2",
    scopes: ["account:read", "products:read", "products:write"]
  }).plaintext_key;

  const cliEnv = {
    STARSPACE_URL: baseUrl,
    STARSPACE_TOKEN: tok1,
    STARSPACE_CLI_CONFIG: path.join(tmpDir, "cli-config.json")
  };
  const apiHeaders = (tok) => ({ Authorization: `Bearer ${tok}`, "Content-Type": "application/json" });

  // Prepare local test assets
  const assetDir = path.join(tmpDir, "assets");
  await fsp.mkdir(assetDir, { recursive: true });
  const origFile = path.join(assetDir, "orig-gold.png");
  const sceneFile = path.join(assetDir, "scene-silk.png");
  const genV1File = path.join(assetDir, "gen-v1.png");
  const genV2File = path.join(assetDir, "gen-v2.png");
  const detailFile = path.join(assetDir, "detail-01.png");
  await Promise.all([
    fsp.writeFile(origFile, makePng("#d9a441", 160, 120)), // non-square to verify auto square crop
    fsp.writeFile(sceneFile, makePng("#2a2238", 128, 128)),
    fsp.writeFile(genV1File, makePng("#e86f4c", 128, 128)),
    fsp.writeFile(genV2File, makePng("#38d39f", 128, 128)),
    fsp.writeFile(detailFile, makePng("#4e6ef2", 128, 128))
  ]);

  // 3. Step 0: CLI init
  const initial = path.join(tmpDir, "initial.json");
  await fsp.writeFile(initial, JSON.stringify({ sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] } }));
  const initRes = await runCli([
    "init", "--id", "F-00221", "--cargo", "F-00221", "--file", initial,
    "--title", "极简钛钢耳骨钉 F136 防过敏",
    "--category", "饰品 > 耳饰 > 耳骨钉",
    "--files" // intentionally not passed; use --folder instead
  ].slice(0, -1).concat(["--folder", assetDir]), cliEnv);
  assert.equal(initRes.ok, true);
  assert.equal(initRes.data.platform_id, "F-00221");
  assert.match(initRes.data.studio_url, /\/studio\?platform=1688&id=F-00221/);

  // 4. Step 1: gen images with lineage (original + scene)
  const imgRes = await runCli([
    "gen", "images", "--id", "F-00221",
    "--files", genV1File,
    "--original", origFile,
    "--scene", sceneFile
  ], cliEnv);
  assert.equal(imgRes.ok, true);
  assert.equal(imgRes.data.step, "images");
  assert.equal(imgRes.data.gallery_count, 1);

  // 5. Step 2: gen sku from CSV (including stock=0 and blank stock)
  const skuCsv = path.join(tmpDir, "skus.csv");
  await fsp.writeFile(skuCsv, [
    "sku_id,SubSku1,SubSku2,sku_price,sku_stock,sku_length,sku_width,sku_height,sku_weight,sku_image_url",
    `F-00221-G,颜色:金色,尺寸:6mm,4.24,0,1.2,0.8,0.4,2.5,${genV1File}`,
    `F-00221-S,颜色:银色,尺寸:8mm,4.60,,1.4,0.8,0.4,2.8,${genV1File}`
  ].join("\n"), "utf8");
  const skuRes = await runCli(["gen", "sku", "--id", "F-00221", "--file", skuCsv], cliEnv);
  assert.equal(skuRes.ok, true);
  assert.equal(skuRes.data.sku_count, 2);

  // 6. Step 3: gen listing with intentional grade conflict (title F136 vs attr G23)
  const listRes = await runCli([
    "gen", "listing", "--id", "F-00221",
    "--title", "极简钛钢耳骨钉 F136 防过敏单只装",
    "--attrs", "材质:G23钛合金;工艺:镜面抛光;产地:义乌"
  ], cliEnv);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.data.attributes_count, 3);
  assert.ok(
    listRes.data.validation.issues.some(i => i.code === "MATERIAL_GRADE_CONFLICT"),
    "Should detect F136 vs G23 material grade conflict"
  );

  // 7. Step 4: gen detail
  const detRes = await runCli(["gen", "detail", "--id", "F-00221", "--files", detailFile], cliEnv);
  assert.equal(detRes.ok, true);
  assert.equal(detRes.data.detail_count, 1);

  // 8. Step 5: 0-credit Canvas compose with dimension ring
  const compRes = await runCli([
    "compose", "--id", "F-00221", "--series", "星绘耳钉", "--frame", "0.9", "--ring", "--ring-text", "17+7cm"
  ], cliEnv);
  assert.equal(compRes.ok, true);
  assert.equal(compRes.data.credits, 0);
  assert.equal(compRes.data.compose_result.sku_count, 2);

  // 9. Mode A live wait + human rework request (NO credit cap box!)
  const waitPromise = runCli(["review", "wait", "--id", "F-00221", "--step", "all", "--timeout", "15"], cliEnv);

  // Poll briefly until agent.waiting turns true on server
  let agentOnline = false;
  for (let i = 0; i < 40; i += 1) {
    const ws = await (await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok1) })).json();
    if (ws.data?.agent?.waiting) { agentOnline = true; break; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(agentOnline, true, "Studio UI should see Agent online while CLI waits");

  // Human clicks "退回给 Agent 重做" in Studio UI (flagging gallery[0] & attribute 材质)
  const wsBeforeRework = await (await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok1) })).json();
  const reworkHttp = await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221/decision`, {
    method: "POST",
    headers: apiHeaders(tok1),
    body: JSON.stringify({
      decision: "changes_requested",
      step: "all",
      version: wsBeforeRework.data.product.version,
      items: [
        { target: "gallery[0]", kind: "gallery", label: "主图 #1", tags: ["残字/水印"], note: "去掉残字，重出干净图" },
        { target: "attributes[材质]", kind: "attribute", label: "属性 · 材质", tags: ["牌号冲突"], note: "统一改为 ASTM F136 钛钢" }
      ]
    })
  });
  assert.equal(reworkHttp.status, 200);
  const reworkBody = await reworkHttp.json();
  assert.equal(reworkBody.data.woke_agents, 1);

  // CLI `review wait` wakes immediately with structured revision JSON
  const waitResult = await waitPromise;
  assert.equal(waitResult.ok, true);
  assert.equal(waitResult.data.decision, "changes_requested");
  assert.equal(waitResult.data.revision.items.length, 2);
  const revId = waitResult.data.revision.id;

  // Offline fallback `starspace feedback --rev` also returns the exact revision
  const fbRes = await runCli(["feedback", "--rev", revId], cliEnv);
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.data.revision.id, revId);

  // Tenant isolation check: Tenant 2 cannot read Tenant 1's product or revision
  const crossProd = await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok2) });
  assert.equal(crossProd.status, 404);
  const crossRev = await fetch(`${baseUrl}/api/v1/studio/revisions/${revId}`, { headers: apiHeaders(tok2) });
  assert.equal(crossRev.status, 404);

  // 10. Agent reworks gallery[0] & fixes attributes_json, resolving the revision
  const redoImg = await runCli([
    "gen", "images", "--id", "F-00221",
    "--replace", `0:${genV2File}`,
    "--original", origFile,
    "--scene", sceneFile,
    "--revision", revId
  ], cliEnv);
  assert.equal(redoImg.ok, true);
  const halfDone = await runCli(["feedback", "--rev", revId], cliEnv);
  assert.equal(halfDone.data.revision.status, "open", "The listing part of the same ticket still needs a fix");
  const tooSoon = await runCli(["upload", "--id", "F-00221", "--force"], cliEnv, false);
  assert.equal(tooSoon.error.code, "STUDIO_UPLOAD_BLOCKED");
  assert.ok(tooSoon.error.details.validation.issues.some(i => i.code === "STUDIO_REWORK_PENDING"));

  const fixListing = await runCli([
    "gen", "listing", "--id", "F-00221",
    "--title", "极简钛钢耳骨钉 F136 防过敏单只装",
    "--attrs", "材质:ASTM F136 钛钢;工艺:镜面抛光;产地:义乌"
  ], cliEnv);
  assert.equal(fixListing.ok, true);
  assert.equal(fixListing.data.validation.error_count, 0);

  // Verify v1/v2 version history preserved in lineage & revision resolved
  const wsAfterRedo = await (await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok1) })).json();
  const mainUrl = wsAfterRedo.data.product.gallery_image_urls[0].split("?")[0];
  const lineage = wsAfterRedo.data.pipeline.media_lineage[mainUrl] || wsAfterRedo.data.pipeline.media_lineage[wsAfterRedo.data.product.gallery_image_urls[0]];
  assert.ok(lineage && lineage.versions.length >= 2, "Reworked image must retain v1/v2 candidate history");
  assert.equal(wsAfterRedo.data.open_revisions.length, 0);

  // 11. Second wait: Human approves & edits price inline -> CLI wakes with approved
  const approveWaitPromise = runCli(["review", "wait", "--id", "F-00221", "--step", "all", "--timeout", "15"], cliEnv);
  for (let i = 0; i < 40; i += 1) {
    const ws = await (await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok1) })).json();
    if (ws.data?.agent?.waiting) break;
    await new Promise(r => setTimeout(r, 50));
  }
  const patchedSkus = wsAfterRedo.data.product.sku.map((s, idx) => idx === 0 ? { ...s, sku_price: "5.20" } : s);
  const approveHttp = await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221/decision`, {
    method: "POST",
    headers: apiHeaders(tok1),
    body: JSON.stringify({
      decision: "approved",
      step: "all",
      version: wsAfterRedo.data.product.version,
      product_patch: {
        sku: patchedSkus,
        unit: "只",
        min_order: 2,
        packed_weight_g: 5,
        process: "镜面抛光"
      }
    })
  });
  assert.equal(approveHttp.status, 200);
  const approveWait = await approveWaitPromise;
  assert.equal(approveWait.ok, true);
  assert.equal(approveWait.data.decision, "approved");

  // 12. Step 6: Final upload lock succeeds with zero errors & preserves human-edited price 5.20
  const uploadRes = await runCli(["upload", "--id", "F-00221"], cliEnv);
  assert.equal(uploadRes.ok, true);
  assert.equal(uploadRes.data.step, "upload");
  assert.equal(uploadRes.data.validation.ready_for_upload, true);

  const finalWs = await (await fetch(`${baseUrl}/api/v1/studio/products/1688/F-00221`, { headers: apiHeaders(tok1) })).json();
  assert.equal(finalWs.data.product.sku[0].sku_price, "5.20");
  assert.equal(finalWs.data.product.sku[0].sku_stock, 0);
  assert.equal(finalWs.data.product.sku[1].sku_stock, null);
  assert.equal(finalWs.data.pipeline.stages.upload.status, "approved");

  // The same tenant can finish the round trip without a UI or direct database access.
  const id = "F-00221";
  const before = await runCli(["task", "status", "--id", id], cliEnv);
  assert.equal(before.data.studio_status, "approved");
  const version = before.data.product.version;
  const patchFile = path.join(tmpDir, "price-and-title.json");
  const reversed = before.data.product.sku.slice().reverse();
  await fsp.writeFile(patchFile, JSON.stringify({
    version, product_name: "耳钉双规格", listing_json: {description: "新描述"},
    sku: reversed.map(({sku_id}) => ({sku_id, sku_price:"4.24"}))
  }));
  const updated = await runCli(["product", "update", "--id", id, "--file", patchFile], cliEnv);
  assert.equal(updated.data.product.version, version + 1);
  assert.equal(updated.data.product.product_name, "耳钉双规格");
  assert.equal(updated.data.product.listing_json.description, "新描述");
  assert.equal(updated.data.pipeline.stages.upload.status, "stale");
  assert.deepEqual(updated.data.product.sku.map(row => [row.sku_id, row.sku_stock, row.sku_image_url.split("?")[0]]),
    reversed.map(row => [row.sku_id, row.sku_stock, row.sku_image_url.split("?")[0]]));
  const stale = await runCli(["product", "delete", "--id", id, "--version", String(version)], cliEnv, false);
  assert.equal(stale.error.code, "PRODUCT_VERSION_CONFLICT");
  assert.equal(stale.error.details.current_version, version + 1);
  const page = await runCli(["product", "list", "--status", "pending", "--q", id], cliEnv);
  assert.deepEqual(page.data.items.map(item => item.platform_id), [id]);
  const removed = await runCli(["product", "delete", "--id", id], cliEnv);
  assert.equal(removed.data.deleted, true);
  const missing = await runCli(["product", "get", "--id", id], cliEnv, false);
  assert.equal(missing.error.code, "PRODUCT_NOT_FOUND");
  await runCli(["init", "--id", id, "--title", "新建商品"], cliEnv);
  const recreated = await runCli(["status", "--id", id], cliEnv);
  // Reusing an external ID must not make any pre-deletion write valid again.
  assert.ok(recreated.data.product.version > updated.data.product.version);
  assert.equal(recreated.data.studio_status, "pending");
  assert.deepEqual(recreated.data.revisions, []);
  assert.deepEqual(recreated.data.pipeline.media_lineage, {});
});
