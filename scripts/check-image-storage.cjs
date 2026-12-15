"use strict";
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../server/src/app");
const { attachGracefulShutdown } = require("../server/src/server-lifecycle");
const { Ali1688McpClient } = require("../server/src/services/ali1688-mcp.client");
const { MAX_IMAGE_BYTES } = require("../server/src/services/image-content");
const { makeTestConfig } = require("../server/tests/temporary-config.cjs");

const cargo = "F-00221-镂空四叶草十字架";
const sku = "F0022101";
const filenames = ["F-00221-主图.jpg", "F-00221-主图备选.jpg", "F0022101-单只规格图.png"];
const digest = buffer => createHash("sha256").update(buffer).digest("hex");
const secret = () => randomBytes(32).toString("hex");

async function readOriginal(folder, name) {
  const file = path.join(folder, name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) throw Error(name + " 不是有效的本机原图。");
  const buffer = await fs.readFile(file);
  const mime = name.endsWith(".jpg") ? "image/jpeg" : "image/png";
  return { name, buffer, mime, beforeSha256: digest(buffer) };
}

async function account(auth, username, scopes) {
  const { user } = await auth.createUserWithTenantAsync({
    username, tenantName: username, password: secret() + "Aa1!", planCode: "pro"
  });
  const tenantId = user.tenant_id;
  const token = auth.createApiToken(tenantId, user.id, { name: "图片验收", scopes }).plaintext_key;
  return { tenantId, token };
}

// The listener exists for one phase only. No outside request can reach the temporary accounts.
async function withServer(config, run) {
  const client = new Ali1688McpClient({ fetchImpl: async () => { throw Error("图片验收禁止连接店铺。"); } });
  const app = createApp({ config, trafficLogs: {}, autoBanLoopback: false, ali1688McpClient: client, ali1688ProcessManager: null });
  // Keep request diagnostics out of the preview process's logs.
  app.locals.diagnostics.write = () => {};
  app.locals.events.writeLog = () => {};
  const guard = secret();
  const server = http.createServer((req, res) => {
    if (req.headers["x-storage-check"] !== guard) return res.writeHead(404).end();
    delete req.headers["x-storage-check"];
    return app(req, res);
  });
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter() });
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    function request(route, token, init = {}) {
      const headers = { ...init.headers, "X-Storage-Check": guard };
      if (token) headers.Authorization = "Bearer " + token;
      return fetch(base + route, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(30000) });
    }
    let id = 0;
    async function invoke(token, name, args) {
      const response = await request("/mcp", token, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })
      });
      const { result, error } = await response.json();
      if (!response.ok || error || result?.isError || !result?.structuredContent) throw Error(name + " 验收调用失败。");
      return result.structuredContent;
    }
    async function upload(token, original) {
      const { buffer, mime, beforeSha256 } = original;
      const response = await request("/api/v1/cache/assets", token, {
        method: "POST", body: buffer, headers: {
          "Content-Type": mime, "X-Image-Bytes": String(buffer.length), "X-Image-Sha256": beforeSha256
        }
      });
      const { data, ok } = await response.json();
      if (!response.ok || !ok) throw Error(original.name + " 上传失败。");
      assert.equal(data.asset_id, beforeSha256);
      assert.equal(data.image_storage.mode, "server");
      assert.equal(data.bytes, buffer.length);
      return data;
    }
    return await run({ ...app.locals, request, invoke, upload });
  } finally {
    assert.ok((await lifecycle.shutdown()).drained, "临时服务尚未完全关闭。");
  }
}

async function checkImageStorage(sourceFolder) {
  const folder = await fs.realpath(sourceFolder);
  const originals = await Promise.all(filenames.map(name => readOriginal(folder, name)));
  const hashes = originals.map(file => file.beforeSha256);
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "starspace-image-check-"));
  try {
    const config = makeTestConfig(root);
    config.storage.privateImagesDirectory = path.join(root, "private");
    Object.assign(config.security, { jwtSecret: secret(), imageUrlSignSecret: secret(), encryptionMasterKey: secret() });
    const { owner, other, shop, id, uploads } = await withServer(config, async ({ authService, ali1688, upload, invoke }) => {
      const owner = await account(authService, "image_owner", ["mcp:invoke", "products:read", "products:write", "ali1688:read"]);
      const other = await account(authService, "image_other", ["products:read"]);
      assert.notEqual(owner.tenantId, other.tenantId);
      const shop = ali1688.upsertShop({ name: "图片验收模拟店" }, owner.tenantId);
      const uploads = [];
      for (const file of [...originals, originals[0]]) uploads.push(await upload(owner.token, file));
      const { product } = await invoke(owner.token, "canvas_save_product_draft", {
        platform: "1688", product_name: "镂空四叶草十字架耳钉", cargo_number: cargo, unit: "只", min_order: 2,
        gallery_image_urls: [uploads[0].image_url, uploads[1].image_url], detail_image_urls: [uploads[3].image_url],
        sku: [{ sku_id: sku, SubSku1: "变色坦桑", sku_price: 4.24, sku_stock: 1, sku_image_url: uploads[2].image_url }]
      });
      assert.equal(product.version, 1);
      return { owner, other, shop, id: { platform: "1688", platform_id: product.platform_id }, uploads };
    });

    // Recreate all application state and force newly signed URLs to be issued on product read.
    config.security.imageUrlSignSecret = secret();
    return await withServer(config, async ({ db, images, invoke, request, upload }) => {
      const { product } = await invoke(owner.token, "products_get_detail", id);
      const { version } = product;
      assert.equal(version, 1);
      assert.equal(product.cargo_number, cargo);
      assert.equal(product.sku[0].sku_id, sku);
      assert.deepEqual(product.image_storage.asset_ids, [...hashes].sort());
      const cacheBytes = images.pool.bytes;
      assert.equal(cacheBytes, 0);
      const stale = await request(uploads[0].image_url);
      assert.equal(stale.status, 403);
      await stale.body.cancel();
      const dir = path.join(config.storage.privateImagesDirectory, "tenants", String(owner.tenantId), "sha256");
      const names = await fs.readdir(dir);
      assert.deepEqual(names.sort(), [...hashes].sort());
      const indexCount = db.prepare("SELECT COUNT(*) AS n FROM image_assets WHERE tenant_id=?").get(owner.tenantId).n;
      assert.equal(indexCount, 3);
      const slots = db.prepare("SELECT usage,position,sku_id,sha256 FROM product_image_assets " +
        "WHERE tenant_id=? AND platform=? AND platform_id=? AND product_version=? ORDER BY usage,position")
        .all(owner.tenantId, id.platform, id.platform_id, version);
      assert.deepEqual(slots.map(s => [s.usage, s.position, s.sku_id, s.sha256]), [
        ["detail", 1, "", hashes[0]], ["gallery", 1, "", hashes[0]], ["gallery", 2, "", hashes[1]], ["sku", 1, sku, hashes[2]]
      ]);
      const urls = [...product.gallery_image_urls, product.sku[0].sku_image_url];
      assert.equal(urls.length, 3);
      assert.equal(product.detail_image_urls[0].split("?")[0], urls[0].split("?")[0]);
      const files = await Promise.all(urls.map(async (url, i) => {
        const { name, beforeSha256, mime } = originals[i];
        const { width, height } = uploads[i];
        const response = await request(url);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), mime);
        const buffer = Buffer.from(await response.arrayBuffer());
        const sha256 = digest(buffer);
        assert.equal(sha256, beforeSha256);
        assert.equal(response.headers.get("x-image-sha256"), sha256);
        return { name, bytes: buffer.length, width, height, mime, sha256, beforeSha256, buffer };
      }));
      const denied = await request(urls[0], other.token);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.code, "IMAGE_ACCESS_DENIED");

      // Flip one byte in the disposable copy only. The recovery upload is separate from the four import uploads.
      const preflight = () => invoke(owner.token, "ali1688_prepare_publish", {
        products: [{ ...id, version }], shop_ids: [shop.id]
      });
      assert.equal((await preflight()).can_queue_draft, true);
      const damaged = Buffer.from(files[0].buffer);
      damaged[0] ^= 1;
      await fs.writeFile(path.join(dir, hashes[0]), damaged, { flag: "r+" });
      const blocked = await preflight();
      assert.equal(blocked.can_queue_draft, false);
      const { code, message } = blocked.items[0].blockers[0];
      assert.equal(code, "IMAGE_INTEGRITY_MISMATCH");
      assert.ok(message.includes(cargo) && /主图第 1 张/.test(message));
      await upload(owner.token, originals[0]);
      const ready = await preflight();
      assert.equal(ready.can_queue_draft, true);
      assert.equal(ready.can_queue_live, false);
      return {
        checkedAt: new Date().toISOString(), cargo, sku, version, uploadCount: uploads.length,
        fileCount: names.length, indexCount, slotCount: slots.length, deniedStatus: denied.status, restarted: true,
        cacheBytes, damage: { code, message, recovered: ready.can_queue_draft }, files
      };
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { checkImageStorage };
