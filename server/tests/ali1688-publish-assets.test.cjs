const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { Ali1688Repository } = require("../src/repositories/ali1688.repository");
const { Ali1688Service } = require("../src/services/ali1688.service");
const { publishAssets } = require("../src/services/ali1688-publish-assets");

const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
const sha256 = createHash("sha256").update(buffer).digest("hex");
const image = { buffer, sha256, mimeType: "image/png" };
const base = "/api/v1/cache/image/1/ephemeral/";
const original = base + "input-" + sha256;
const generated = base + "result-" + sha256 + "?exp=1&sig=expired";
const cargo = "F-00221-镂空四叶草十字架";
const workspace = fn => runWithTenantContext({ tenantId: 1, userId: 1 }, fn);

function fixture(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "publish-assets-"));
  const db = openSqliteDatabase(path.join(tmp.path, "test.db"));
  t.after(() => { db.close(); tmp.remove(); });
  db.exec("INSERT INTO tenants(id,name,created_at,updated_at) VALUES(1,'test',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)");
  const repository = new Ali1688Repository({ db });
  const shop = repository.upsertShop({ shop_key: "mock", name: "mock", port: 18071 });
  const product = { version: 1, sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, product_name: "耳钉", cargo_number: cargo, gallery_image_urls: [generated],
    sku: [{ sku_id: "F0022101", sku_price: 4.24, sku_stock: 1, sku_image_url: original }] };
  const input = { items: [{ product_platform: "1688", product_platform_id: "prod", version: 1, shop_ids: [shop.id] }] };
  const sent = [];
  const images = { async readAssetById() { return image; }, retainAssets() {}, releaseAssets() {} };
  const service = new Ali1688Service({ repository, images, products: { getProduct: () => product },
    shopClient: { ...require("./mock-draft-shop.cjs").mockDraftShop(), async publishOffer(_, payload, parts) {
      sent.push({ payload, parts });
      return { task_id: payload.task_id, draft_id: "123" };
    } } });
  repository.updateShopStatus(shop.id, { login_username: "fixture" }, 1);
  const wait = () => Promise.all(service.shopPublishQueues.values());
  return { service, repository, product, input, images, sent, wait };
}

test("publish resolves expired asset links by digest, validates every workspace and rehashes legacy bytes", () => workspace(async () => {
  const product = { cargo_number: cargo, gallery_image_urls: [generated], detail_image_urls: [original] };
  const reads = [];
  const images = { async readAssetById(id) { reads.push(id); return image; } };
  assert.deepEqual((await publishAssets(product, images)).get(sha256).buffer, buffer);
  assert.deepEqual(reads, [sha256]);
  await assert.rejects(publishAssets(product, { readLocalImage(url) {
    assert.equal(url, original);
    return { ...image, buffer: Buffer.from("wrong file") };
  } }), { code: "IMAGE_INTEGRITY_MISMATCH", message: /F-00221-镂空四叶草十字架.*主图第 1 张/ });
  product.detail_image_urls.push(original.replace("/image/1/", "/image/2/"));
  await assert.rejects(publishAssets(product, images), { code: "ALI1688_IMAGE_INVALID" });
  assert.deepEqual(reads, [sha256]);
}));

test("preflight names the missing position and SKU, and reports storage without submitting", t => workspace(async () => {
  const { service, input, product, images, sent } = fixture(t);
  const missing = base + "input-" + "a".repeat(64);
  images.readAssetById = async sha => sha === sha256 ? image : null;
  product.detail_image_urls = [generated, missing];
  const first = await service.preparePublish(input);
  assert.equal(first.image_storage.label, "仅本机可用");
  assert.equal(first.can_queue_draft, false);
  assert.equal(first.items[0].blockers[0].code, "ALI1688_IMAGE_MISSING");
  assert.match(first.items[0].blockers[0].message, /F-00221-镂空四叶草十字架.*详情图第 2 张/);
  images.storageStatus = () => ({ mode: "server", label: "服务器磁盘" });
  product.detail_image_urls = [];
  product.sku[0].sku_image_urls = [original, missing];
  const second = await service.preparePublish(input);
  assert.equal(second.image_storage.label, "服务器磁盘");
  assert.match(second.items[0].blockers[0].message, /F-00221-镂空四叶草十字架.*F0022101.*规格图第 2 张/);
  await assert.rejects(service.startMultiShopPublish(input), { code: "ALI1688_IMAGE_MISSING" });
  assert.equal(service.listPublishTasks().length, 0);
  assert.equal(sent.length, 0);
}));

test("a slow disk read preserves the publish slot and replays only identical request keys", t => workspace(async () => {
  const { service, input, images, sent, wait } = fixture(t);
  const gate = Promise.withResolvers();
  images.readAssetById = () => gate.promise;
  const request = { ...input, request_key: "one" };
  const first = service.startMultiShopPublish(request);
  const again = service.startMultiShopPublish(request);
  const conflict = assert.rejects(service.startMultiShopPublish({ ...request, verify_after_submit: true }),
    { code: "ALI1688_REQUEST_CONFLICT" });
  await assert.rejects(service.startMultiShopPublish(input), { code: "ALI1688_PUBLISH_ACTIVE" });
  gate.resolve(image);
  const [result, replay] = await Promise.all([first, again, conflict]);
  assert.equal(replay.replayed, true);
  assert.equal(replay.batch_id, result.batch_id);
  await wait();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].parts.size, 1);
  assert.deepEqual(sent[0].parts.get(sha256).buffer, buffer);
  assert.doesNotMatch(JSON.stringify(service.listPublishTasks()), /sig=expired/);
}));

test("editing the product during a read invalidates preflight and enqueue before any task is created", t => workspace(async () => {
  const { service, product, input, images, sent } = fixture(t);
  images.readAssetById = async () => { product.version++; return image; };
  await assert.rejects(service.preparePublish(input), { code: "PRODUCT_VERSION_CONFLICT" });
  input.items[0].version = product.version;
  await assert.rejects(service.startMultiShopPublish(input), { code: "PRODUCT_VERSION_CONFLICT" });
  assert.equal(service.listPublishTasks().length, 0);
  assert.equal(service.hasActiveWork(), false);
  assert.equal(sent.length, 0);
}));

test("execution rechecks bytes, and a retry waits for a repaired original before contacting the shop", t => workspace(async () => {
  const { service, input, images, repository, sent, wait } = fixture(t);
  let count = 0;
  images.readAssetById = async () => {
    if (++count === 1) return image;
    throw Object.assign(new Error("damaged file"), { code: "IMAGE_INTEGRITY_MISMATCH" });
  };
  const { tasks: [task] } = await service.startMultiShopPublish(input);
  await wait();
  const failed = repository.findPublishTask(task.id);
  assert.equal(failed.error_code, "IMAGE_INTEGRITY_MISMATCH");
  assert.match(failed.error_message, /F-00221-镂空四叶草十字架.*主图第 1 张/);
  images.readAssetById = async () => null;
  await assert.rejects(service.retryPublishTask(task.id), { code: "ALI1688_IMAGE_MISSING" });
  assert.equal(sent.length, 0);
  images.readAssetById = async () => image;
  await service.retryPublishTask(task.id);
  await wait();
  assert.equal(sent.length, 1);
  assert.equal(repository.findPublishTask(task.id).status, "draft");
}));
