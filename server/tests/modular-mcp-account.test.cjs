const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../src/app");
const { readServerConfig } = require("../src/config/config-loader");
const { AdminDatabaseService } = require("../src/services/admin-database.service");

function makeTestApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-mcp-test-"));
  const baseCfg = readServerConfig();
  const config = Object.assign({}, baseCfg, {
    storage: Object.assign({}, baseCfg.storage, {
      storageRoot: dir,
      privateImagesDirectory: "",
      dbFilePath: path.join(dir, "db", "fashionclip.db"),
      permanentProductsDbFilePath: path.join(dir, "db", "permanent_products.db"),
      tenantsDirectory: path.join(dir, "tenants"),
      runtimeDirectory: path.join(dir, "runtime")
    }),
    security: Object.assign({}, baseCfg.security, {
      jwtSecret: "test-jwt-secret-starspace-mcp-0123456789abcdef",
      imageUrlSignSecret: "test-img-sign-starspace-mcp-0123456789abcdef",
      encryptionMasterKey: "test-enc-master-starspace-mcp-0123456789abcdef"
    })
  });
  const app = createApp({ config, ali1688ProcessManager: null });
  return { dir, app };
}

async function startHttp(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

async function closeTestEnv(env) {
  if (env.server) {
    await new Promise((resolve) => env.server.close(resolve));
  }
  try { await env.app.locals.imageCpuPool?.close?.(); } catch (_) {}
  try { await env.app.locals.imageTaskQueue?.history?.close?.(); } catch (_) {}
  try { env.app.locals.images?.close?.(); } catch (_) {}
  try { env.app.locals.permanentProductsDb?.close?.(); } catch (_) {}
  try { env.app.locals.db?.close?.(); } catch (_) {}
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch (_) {}
}

async function createAndLoginUser(app, baseUrl, username, planCode = "pro") {
  const authService = app.locals.authService;
  const created = await authService.createUserWithTenantAsync({
    username,
    password: "Password@123",
    role: "owner",
    planCode,
    validDays: 30,
    maxSubAccounts: 3
  });
  const loginRes = await fetch(baseUrl + "/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username,
      password: "Password@123",
      device_fingerprint: "test-fp-" + username
    })
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200, JSON.stringify(loginJson));
  return {
    created,
    token: loginJson.data.access_token,
    tenantId: loginJson.data.user.tenant_id,
    userId: loginJson.data.user.id
  };
}

test("Canvas board deletion (.remove), 1688 encryption/redaction/port allocation, sub-account username release, scoped tokens & unified MCP server", async () => {
  const { dir, app } = makeTestApp();
  const { server, baseUrl } = await startHttp(app);
  const env = { dir, app, server };

  try {
    const userA = await createAndLoginUser(app, baseUrl, "tenant_alpha", "pro");
    const userB = await createAndLoginUser(app, baseUrl, "tenant_beta", "pro");

    // 1. Canvas board create + read + delete (.remove fix) + tenant isolation
    const createBoardRes = await fetch(baseUrl + "/api/v1/canvas/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({ title: "Audit Test Board" })
    });
    const createBoardJson = await createBoardRes.json();
    assert.equal(createBoardRes.status, 201);
    const boardId = createBoardJson.data.board.id;
    assert.ok(boardId);

    // Tenant B must NOT be able to delete Tenant A's board
    const crossDelRes = await fetch(baseUrl + `/api/v1/canvas/boards/${encodeURIComponent(boardId)}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + userB.token }
    });
    assert.equal(crossDelRes.status, 404);

    // Tenant A deletes own board cleanly (previously crashed with this.boardStore.remove is not a function)
    const delBoardRes = await fetch(baseUrl + `/api/v1/canvas/boards/${encodeURIComponent(boardId)}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + userA.token }
    });
    const delBoardJson = await delBoardRes.json();
    assert.equal(delBoardRes.status, 200, JSON.stringify(delBoardJson));
    assert.equal(delBoardJson.data.deleted, true);

    const readDeletedRes = await fetch(baseUrl + `/api/v1/canvas/boards/${encodeURIComponent(boardId)}`, {
      headers: { Authorization: "Bearer " + userA.token }
    });
    assert.equal(readDeletedRes.status, 404);

    // 2. ali1688_shops encryption at rest + AdminDatabaseService redaction + cross-tenant unique port allocation
    const shopARes = await fetch(baseUrl + "/api/v1/1688/shops", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({
        name: "Alpha Shop",
        auth_token: "super-secret-shop-token-alpha",
        proxy_url: "http://proxyuser:proxypass@127.0.0.1:8888"
      })
    });
    const shopAJson = await shopARes.json();
    assert.equal(shopARes.status, 200, JSON.stringify(shopAJson));
    const portA = shopAJson.data.shop.port;

    const shopBRes = await fetch(baseUrl + "/api/v1/1688/shops", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userB.token },
      body: JSON.stringify({
        name: "Beta Shop"
      })
    });
    const shopBJson = await shopBRes.json();
    assert.equal(shopBRes.status, 200, JSON.stringify(shopBJson));
    const portB = shopBJson.data.shop.port;
    assert.notEqual(portA, portB, "Cross-tenant auto-allocated 1688 ports must not collide");

    // Verify raw SQLite row stores enc:v1: ciphertext, NOT plaintext
    const rawRowA = app.locals.db.prepare("SELECT auth_token, proxy_url FROM ali1688_shops WHERE id = ?")
      .get(shopAJson.data.shop.id);
    assert.ok(String(rawRowA.auth_token).startsWith("enc:v1:"), "auth_token must be encrypted at rest");
    assert.ok(String(rawRowA.proxy_url).startsWith("enc:v1:"), "proxy_url must be encrypted at rest");
    assert.ok(!String(rawRowA.auth_token).includes("super-secret-shop-token-alpha"));
    assert.ok(!String(rawRowA.proxy_url).includes("proxypass"));

    // Verify AdminDatabaseService redacts auth_token and proxy_url
    const adminDbBrowser = new AdminDatabaseService({ db: app.locals.db });
    const tableView = adminDbBrowser.queryTable("business", "ali1688_shops", { page: 1, limit: 10 });
    assert.ok(tableView.rows.length >= 2);
    for (const row of tableView.rows) {
      if (row.auth_token) assert.equal(row.auth_token, "[REDACTED]");
      if (row.proxy_url) assert.equal(row.proxy_url, "[REDACTED]");
    }

    // 3. Sub-account soft-delete releases username & returns deleted_tenant_id
    const subCreate1 = await fetch(baseUrl + "/api/v1/sub-accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({ username: "sub_reusable", password: "SubPassword@123" })
    });
    const sub1Json = await subCreate1.json();
    assert.equal(subCreate1.status, 201, JSON.stringify(sub1Json));
    const subUserId = sub1Json.data.user.id;

    const subDelRes = await fetch(baseUrl + `/api/v1/sub-accounts/${subUserId}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + userA.token }
    });
    const subDelJson = await subDelRes.json();
    assert.equal(subDelRes.status, 200, JSON.stringify(subDelJson));
    assert.ok(subDelJson.data.deleted_tenant_id > 0);

    // Re-create sub-account with the exact same username
    const subCreate2 = await fetch(baseUrl + "/api/v1/sub-accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({ username: "sub_reusable", password: "SubPassword@456" })
    });
    const sub2Json = await subCreate2.json();
    assert.equal(subCreate2.status, 201, JSON.stringify(sub2Json));

    // 4. Scoped API Token creation & REST scope enforcement
    const tokReadRes = await fetch(baseUrl + "/api/v1/auth/api-tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({
        name: "ReadOnly MCP Agent",
        scopes: ["mcp:invoke", "account:read", "products:read", "canvas:read", "ali1688:read"]
      })
    });
    const tokReadJson = await tokReadRes.json();
    assert.equal(tokReadRes.status, 201, JSON.stringify(tokReadJson));
    const readKey = tokReadJson.data.plaintext_key;
    assert.ok(readKey.startsWith("sk-ss-"), "New tokens should use sk-ss- prefix");
    assert.deepEqual(tokReadJson.data.token.scopes, ["mcp:invoke", "account:read", "products:read", "canvas:read", "ali1688:read"]);

    // Allowed REST read passes
    const boardsReadOk = await fetch(baseUrl + "/api/v1/canvas/boards", {
      headers: { Authorization: "Bearer " + readKey }
    });
    assert.equal(boardsReadOk.status, 200);

    // Disallowed REST write returns 403 SCOPE_INSUFFICIENT
    const boardsWriteDenied = await fetch(baseUrl + "/api/v1/canvas/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({ title: "Should Fail" })
    });
    const boardsWriteJson = await boardsWriteDenied.json();
    assert.equal(boardsWriteDenied.status, 403);
    assert.equal(boardsWriteJson.error.code, "SCOPE_INSUFFICIENT");

    // Interactive-session-only route rejects API tokens with 403 SESSION_REQUIRED
    const tokenAdminDenied = await fetch(baseUrl + "/api/v1/auth/api-tokens", {
      headers: { Authorization: "Bearer " + readKey }
    });
    assert.equal(tokenAdminDenied.status, 403);

    // 5. Unified StarSpace MCP Server (GET /api/v1/mcp/manifest & POST /mcp)
    const manifestRes = await fetch(baseUrl + "/api/v1/mcp/manifest", {
      headers: { Authorization: "Bearer " + readKey }
    });
    const manifestJson = await manifestRes.json();
    assert.equal(manifestRes.status, 200, JSON.stringify(manifestJson));
    assert.equal(manifestJson.data.server.name, "starspace-mcp");
    assert.ok(manifestJson.data.modules.some(m => m.id === "ali1688"));
    assert.ok(manifestJson.data.downstream_mcp_providers.some(p => p.id === "ali1688"));
    assert.ok(!manifestJson.data.capabilities.some(c => c.name === "canvas.create_board"), "Read-only manifest must hide write capabilities");

    // MCP initialize
    const initRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-agent", version: "1.0" } }
      })
    });
    const initJson = await initRes.json();
    assert.equal(initRes.status, 200);
    assert.equal(initJson.result.serverInfo.name, "starspace-mcp");

    // MCP tools/list reflects scoped visibility
    const listRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    const listJson = await listRes.json();
    assert.equal(listRes.status, 200);
    const toolNames = listJson.result.tools.map(t => t.name);
    assert.ok(toolNames.includes("account_get_profile"));
    assert.ok(toolNames.includes("ali1688_list_shops"));
    assert.ok(!toolNames.includes("ali1688_publish_batch"));

    // MCP tools/call read tool succeeds & preserves tenant isolation
    const callShopsRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "ali1688_list_shops", arguments: {} }
      })
    });
    const callShopsJson = await callShopsRes.json();
    assert.equal(callShopsRes.status, 200);
    assert.equal(callShopsJson.result.isError, false);
    assert.equal(callShopsJson.result.structuredContent.shops.length, 1);
    assert.equal(callShopsJson.result.structuredContent.shops[0].name, "Alpha Shop");

    // MCP tools/call out-of-scope write returns structured SCOPE_INSUFFICIENT
    const callWriteDeniedRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "canvas_create_board", arguments: { title: "Blocked" } }
      })
    });
    const callWriteDeniedJson = await callWriteDeniedRes.json();
    assert.equal(callWriteDeniedRes.status, 200);
    assert.equal(callWriteDeniedJson.result.isError, true);
    assert.equal(callWriteDeniedJson.result.structuredContent.code, "SCOPE_INSUFFICIENT");

    // MCP 4-tier external_action guardrail blocks live publish without confirm: true
    const fullTokRes = await fetch(baseUrl + "/api/v1/auth/api-tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + userA.token },
      body: JSON.stringify({ name: "Full Ops Agent", scopes: ["*"] })
    });
    const fullTokJson = await fullTokRes.json();
    const fullKey = fullTokJson.data.plaintext_key;
    const fullTokId = fullTokJson.data.token.id;

    const livePublishBlockedRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + fullKey },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "ali1688_publish_batch",
          arguments: {
            shop_ids: [shopAJson.data.shop.id],
            products: [{ platform: "1688", platform_id: "demo-1" }],
            mode: "publish"
          }
        }
      })
    });
    const livePublishBlockedJson = await livePublishBlockedRes.json();
    assert.equal(livePublishBlockedRes.status, 200);
    assert.equal(livePublishBlockedJson.result.isError, true);
    assert.equal(livePublishBlockedJson.result.structuredContent.code, "EXTERNAL_ACTION_CONFIRMATION_REQUIRED");

    // MCP resources/list & resources/read
    const resListResp = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "resources/list", params: {} })
    });
    const resListJson = await resListResp.json();
    assert.ok(resListJson.result.resources.some(r => r.uri === "starspace://account/profile"));

    const resReadResp = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + readKey },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "resources/read",
        params: { uri: "starspace://account/profile" }
      })
    });
    const resReadJson = await resReadResp.json();
    const parsedProfile = JSON.parse(resReadJson.result.contents[0].text);
    assert.equal(parsedProfile.user.username, "tenant_alpha");

    // 6. Refactored /spacexist Admin Control Plane APIs (overview, 1688 fleet, MCP governance & emergency revocation, clean DB catalog)
    await app.locals.authService.createUserWithTenantAsync({
      username: "admin_ctrl",
      password: "AdminPassword@123",
      role: "admin",
      planCode: "pro",
      validDays: 365
    });
    const adminLoginRes = await fetch(baseUrl + "/api/v1/spacexist/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "admin_ctrl",
        password: "AdminPassword@123",
        device_fingerprint: "test-fp-admin-ctrl"
      })
    });
    const adminLoginJson = await adminLoginRes.json();
    assert.equal(adminLoginRes.status, 200, JSON.stringify(adminLoginJson));
    const adminToken = adminLoginJson.data.access_token;

    const ovRes = await fetch(baseUrl + "/api/v1/spacexist/overview?days=14", {
      headers: { Authorization: "Bearer " + adminToken }
    });
    const ovJson = await ovRes.json();
    assert.equal(ovRes.status, 200, JSON.stringify(ovJson));
    assert.equal(ovJson.data.kpis.ali1688_shops_total, 2);
    assert.ok(ovJson.data.kpis.active_api_tokens >= 2);
    assert.ok(ovJson.data.kpis.mcp_calls_24h >= 3, "Should count ok + blocked MCP calls");
    assert.ok(ovJson.data.kpis.mcp_blocked_24h >= 2, "Should count scope & external_action guardrail blocks");
    assert.ok(ovJson.data.modules && typeof ovJson.data.modules.mcp_calls === "number");
    assert.equal(ovJson.data.features, undefined, "Legacy scoring features bucket must be removed");

    const aliFleetRes = await fetch(baseUrl + "/api/v1/spacexist/ali1688/overview", {
      headers: { Authorization: "Bearer " + adminToken }
    });
    const aliFleetJson = await aliFleetRes.json();
    assert.equal(aliFleetRes.status, 200, JSON.stringify(aliFleetJson));
    assert.equal(aliFleetJson.data.summary.shops_total, 2);
    for (const sh of aliFleetJson.data.shops) {
      assert.equal(sh.auth_token, undefined, "Admin 1688 overview must never return auth_token");
      assert.equal(sh.proxy_url, undefined, "Admin 1688 overview must never return proxy_url");
    }

    const mcpGovRes = await fetch(baseUrl + "/api/v1/spacexist/mcp/overview", {
      headers: { Authorization: "Bearer " + adminToken }
    });
    const mcpGovJson = await mcpGovRes.json();
    assert.equal(mcpGovRes.status, 200, JSON.stringify(mcpGovJson));
    assert.ok(mcpGovJson.data.capabilities.length >= 25);
    assert.ok(mcpGovJson.data.tokens.some(t => t.name === "Full Ops Agent" && t.is_active === true));
    assert.ok(mcpGovJson.data.recent_calls.some(c => c.outcome === "blocked" && c.error_code === "EXTERNAL_ACTION_CONFIRMATION_REQUIRED"));

    // Admin emergency revoke immediately invalidates the tenant API/MCP token
    const revokeRes = await fetch(baseUrl + `/api/v1/spacexist/mcp/tokens/${fullTokId}/revoke`, {
      method: "POST",
      headers: { Authorization: "Bearer " + adminToken }
    });
    const revokeJson = await revokeRes.json();
    assert.equal(revokeRes.status, 200, JSON.stringify(revokeJson));
    assert.equal(revokeJson.data.is_active, false);

    const revokedUseRes = await fetch(baseUrl + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + fullKey },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping", params: {} })
    });
    assert.equal(revokedUseRes.status, 401, "Revoked token must immediately fail with 401");

    // Empty retired legacy tables must be hidden from AdminDatabaseService catalog
    const dbCatalogRes = await fetch(baseUrl + "/api/v1/spacexist/databases", {
      headers: { Authorization: "Bearer " + adminToken }
    });
    const dbCatalogJson = await dbCatalogRes.json();
    assert.equal(dbCatalogRes.status, 200, JSON.stringify(dbCatalogJson));
    const mainDb = dbCatalogJson.data.databases.find(d => d.id === "business");
    assert.ok(mainDb);
    assert.ok(!mainDb.tables.some(t => t.name === "scoring_models"), "Empty retired scoring_models table should be hidden");
  } finally {
    await closeTestEnv(env);
  }
});

test("Toolbox publicTask exposes reasoning and plan_debug only to admin role", () => {
  const { ToolboxService } = require("../src/services/toolbox.service");
  const { runWithTenantContext } = require("../src/db/tenant-context");

  const fakeTask = {
    id: "batch-test-reasoning-gate",
    status: "queued",
    pages: [{ id: "p1", status: "queued" }],
    plan_summary: {
      summary: "保留图1暖棕木盒场景，将图2雪花耳钉自然摆放其中。",
      raw_reasoning: "内部思维链：要不要保留底部文字条？最好不要...",
      reasoning: "内部思维链：要不要保留底部文字条？最好不要...\n\n保留图1暖棕木盒场景，将图2雪花耳钉自然摆放其中。",
      parsed_json: { reasoning: "保留图1暖棕木盒场景，将图2雪花耳钉自然摆放其中。", shots: [] }
    }
  };

  for (const role of ["owner", "member", "user"]) {
    const out = runWithTenantContext({ tenantId: 1, userId: 2, role }, () => ToolboxService.prototype.publicTask(fakeTask));
    assert.equal(out.reply_summary, undefined, `role=${role} must not receive reply_summary`);
    assert.equal(out.plan_debug, undefined, `role=${role} must not receive plan_debug`);
    assert.equal(out.plan_summary, undefined, `role=${role} must not receive plan_summary`);
  }

  const adminOut = runWithTenantContext({ tenantId: 1, userId: 1, role: "admin" }, () => ToolboxService.prototype.publicTask(fakeTask));
  assert.equal(adminOut.reply_summary, "保留图1暖棕木盒场景，将图2雪花耳钉自然摆放其中。");
  assert.ok(!adminOut.reply_summary.includes("内部思维链"), "admin reply_summary must use clean summary instead of raw CoT");
  assert.ok(adminOut.plan_debug && adminOut.plan_debug.raw_reasoning.includes("内部思维链"));
});

test("safe-image-download keeps RFC1918/loopback blocked while optionally allowing Clash TUN Fake-IP (198.18.0.0/15)", () => {
  const { isPublicAddress, isProxyFakeIpAddress, isAllowedDownloadAddress } = require("../src/services/safe-image-download");

  assert.equal(isPublicAddress("198.18.0.62"), false);
  assert.equal(isProxyFakeIpAddress("198.18.0.62"), true);
  assert.equal(isProxyFakeIpAddress("::ffff:198.19.2.10"), true);
  assert.equal(isProxyFakeIpAddress("127.0.0.1"), false);

  assert.equal(isAllowedDownloadAddress("198.18.0.62", { allowProxyFakeIp: false }), false);
  assert.equal(isAllowedDownloadAddress("198.18.0.62", { allowProxyFakeIp: true }), true);
  assert.equal(isAllowedDownloadAddress("::ffff:198.18.0.62", { allowProxyFakeIp: true }), true);

  for (const privateAddr of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fc00::1"]) {
    assert.equal(isAllowedDownloadAddress(privateAddr, { allowProxyFakeIp: true }), false, `${privateAddr} must stay blocked`);
  }
});

test("Canvas board graph accepts copywriting -> text edge and rejects any outgoing edge from text node", async () => {
  const { dir, app } = makeTestApp();
  const { server, baseUrl } = await startHttp(app);
  const env = { dir, app, server };
  try {
    const owner = await createAndLoginUser(app, baseUrl, "canvas_text_tester", "pro");
    const createdRes = await fetch(baseUrl + "/api/v1/canvas/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + owner.token },
      body: JSON.stringify({ title: "Terminal Text Test" })
    });
    const createdJson = await createdRes.json();
    assert.equal(createdRes.status, 201);
    const boardId = createdJson.data.board.id;
    const version = createdJson.data.board.version;

    // Valid: copywriting -> text
    const validRes = await fetch(baseUrl + `/api/v1/canvas/boards/${encodeURIComponent(boardId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + owner.token },
      body: JSON.stringify({
        version,
        graph: {
          panX: 0, panY: 0, zoom: 1,
          nodes: [
            { id: "cw-1", type: "copywriting", x: 100, y: 100, copyMode: "listing", copyLanguage: "中文" },
            { id: "txt-1", type: "text", x: 560, y: 100, generated: true, copyResult: { title: "测试标题", bullet_points: ["卖点1"] } }
          ],
          edges: [{ from: "cw-1", to: "txt-1" }]
        }
      })
    });
    const validJson = await validRes.json();
    assert.equal(validRes.status, 200, JSON.stringify(validJson));

    // Invalid: text -> prompt (terminal node cannot connect downstream)
    const invalidRes = await fetch(baseUrl + `/api/v1/canvas/boards/${encodeURIComponent(boardId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + owner.token },
      body: JSON.stringify({
        version: validJson.data.version,
        graph: {
          panX: 0, panY: 0, zoom: 1,
          nodes: [
            { id: "cw-1", type: "copywriting", x: 100, y: 100, copyMode: "listing", copyLanguage: "中文" },
            { id: "txt-1", type: "text", x: 560, y: 100, generated: true, copyResult: { title: "测试标题" } },
            { id: "prm-1", type: "prompt", x: 980, y: 100, prompt: "不应允许连接" }
          ],
          edges: [
            { from: "cw-1", to: "txt-1" },
            { from: "txt-1", to: "prm-1" }
          ]
        }
      })
    });
    assert.equal(invalidRes.status, 400);
  } finally {
    await closeTestEnv(env);
  }
});
