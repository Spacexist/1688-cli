const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { openSqliteDatabase, runInTransaction } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { BillingService } = require("../src/services/auth/billing.service");
const { ChannelService } = require("../src/services/channel.service");
const { ImageTaskQueue } = require("../src/services/image-task-queue");
const { ProviderService } = require("../src/services/provider.service");
const { TenantImageCacheProxy } = require("../src/services/tenant-image-cache.proxy");
const { TubaAsyncImageService } = require("../src/services/tuba-async-image.service");
const { ToolboxService } = require("../src/services/toolbox.service");
const { ProductionGeneration } = require("../src/services/production-generation");

const owner = callback => runWithTenantContext({ tenantId: 1, userId: 1 }, callback);
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const local = (id, kind = "input") => "/api/v1/cache/image/1/ephemeral/" + kind + "-" + id.repeat(64);
const input = {
  batchId: "batch-production-one", platform: "1688", platform_id: "F00221",
  source: local("a"), prompt: "使用米白色摄影背景", count: 1, max_credits: 7, requestId: "req-1"
};

function setup(t, createProvider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "production-generation-"));
  const db = openSqliteDatabase(path.join(dir, "db.sqlite"));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tenants (id, name, credits_balance, created_at, updated_at) VALUES (1, 'test', 50, ?, ?)").run(now, now);
  db.prepare("INSERT INTO users (id, tenant_id, username, password_hash, created_at) VALUES (1, 1, 'test', 'unused', ?)").run(now);
  db.prepare("UPDATE system_settings SET value_json = ? WHERE key = 'billing_rates'").run(JSON.stringify({ tuba_image_cost: 7 }));
  const billing = new BillingService({ db });
  const edits = [], downloads = [];
  const providers = createProvider ? createProvider({ db, dir }) : {
    assertImageCapabilities(count) { assert.ok(count === 1 || count === 2); },
    assertImageInputs(urls) { assert.ok(urls.every(url => url.startsWith("/api/v1/cache/image/1/"))); },
    async editImages(request) {
      edits.push(request);
      return { image_url: local("e", "result"), provider_task_id: "up-" + edits.length };
    },
    async downloadCompletedImage(request) {
      downloads.push(request.provider_task_id);
      return { image_url: local("f", "result") };
    }
  };
  const products = { repository: { findProduct: ({ platform, platformId }) => ({
    platform, platform_id: platformId, main_id: "p-1", product_name: "测试商品", listing_json: { title: "不要下发" }
  }) } };
  function start() {
    const toolbox = new ToolboxService({ db, billing, products, providers, readDefaultPromptConfig: () => ({ system_prompt: "不要下发" }) });
    const generation = new ProductionGeneration({ toolbox, billing });
    return { toolbox, generation };
  }
  const balance = () => db.prepare("SELECT credits_balance FROM tenants WHERE id = 1").get().credits_balance;
  const ledger = () => db.prepare("SELECT id, delta, action_type FROM credit_ledger ORDER BY id").all();
  return { ...start(), start, db, balance, ledger, providers, edits, downloads };
}

test("production uses image-only pages, tenant isolation and one charge per candidate", t => owner(async () => {
  const { generation, toolbox, balance, ledger, edits, start } = setup(t);
  const batch = { ...input, reference: local("b"), ratio: "3:4", count: 2, max_credits: 14 };
  assert.deepEqual(generation.quote(2), { count: 2, unit_credits: 7, total_credits: 14 });
  const queued = generation.submit(batch);
  assert.equal(queued.status, "queued");
  assert.deepEqual(generation.submit({ ...batch, requestId: "req-2", source: input.source + "?exp=2&sig=new" }), queued);
  for (const change of [{ prompt: "另一个要求" }, { count: 1 }, { max_credits: 21 }, { source: local("c") }]) {
    assert.throws(() => generation.submit({ ...batch, ...change }), { code: "OPERATION_PARAMETER_CONFLICT" });
  }
  assert.equal(runWithTenantContext({ tenantId: 2, userId: 2 }, () => generation.read(batch.batchId)), null);
  await nextTurn();
  for (const request of edits) {
    assert.deepEqual(request.image_urls, [input.source, batch.reference]);
    assert.equal(request.size, "3:4");
    assert.match(request.prompt, /使用米白色摄影背景/);
    assert.match(request.prompt, /无字/);
    assert.doesNotMatch(request.prompt, /不要下发/);
  }
  const result = start().generation.submit(batch);
  assert.equal(result.status, "succeeded");
  assert.equal(edits.length, 2);
  assert.equal(balance(), 36);
  assert.deepEqual(ledger().map(row => row.action_type), ["tuba_image", "tuba_image"]);
  assert.deepEqual(result.pages.map(page => page.credit_tx_id), ledger().map(row => row.id));
  assert.deepEqual(result.pages.map(page => page.provider_task_id), ["up-1", "up-2"]);
  assert.deepEqual(toolbox.listTasks(), []);
  assert.throws(() => toolbox.publicTask(toolbox.readTask(batch.batchId)), { code: "TOOLBOX_BATCH_NOT_FOUND" });
  assert.throws(() => toolbox.replacePageImage(batch.batchId, "storyboard-1", "fake"), { code: "PRODUCTION_TASK_PROTECTED" });
  assert.throws(() => generation.resumeDownload(batch.batchId, "storyboard-1", "req-3"), { statusCode: 409 });
  assert.deepEqual(generation.read(batch.batchId), result);
}));

test("production refuses invalid input, channel, count and budget before spending, and rolls back a partial reservation", t => owner(async () => {
  const { generation, balance, ledger, edits, providers, db } = setup(t);
  for (const change of [{ count: 0 }, { count: 11 }, { count: 1.5 }, { prompt: " " }, { source: "" },
    { max_credits: undefined }, { max_credits: -1 }, { max_credits: 6 }, { count: 2, max_credits: 7 }]) {
    assert.throws(() => generation.submit({ ...input, ...change }));
  }
  assert.throws(() => generation.submit({ ...input, count: 8, max_credits: 56 }), { code: "INSUFFICIENT_CREDITS" });
  assert.throws(() => runInTransaction(db, () => {
    generation.submit(input);
    throw new Error("rollback");
  }), /rollback/);
  providers.assertImageInputs = () => { throw new Error("expired"); };
  assert.throws(() => generation.submit(input), /expired/);
  providers.assertImageCapabilities = () => { throw new Error("channel"); };
  assert.throws(() => generation.submit(input), /channel/);
  await nextTurn();
  assert.equal(balance(), 50);
  assert.deepEqual(ledger(), []);
  assert.equal(edits.length, 0);
  assert.equal(generation.read(input.batchId), null);
}));

test("production separates definitive failures from uncertain submissions and never pays to resume them", t => owner(async () => {
  const { generation, toolbox, providers, ledger, balance } = setup(t);
  let submits = 0;
  providers.editImages = async request => {
    const uncertain = ++submits === 1;
    request.on_provider_state({ provider_status: uncertain ? "submission_unknown" : "failed" });
    throw Object.assign(new Error("failed"), { code: uncertain ? "PROVIDER_SUBMISSION_UNKNOWN" : "PROVIDER_FAILED" });
  };
  const batch = { ...input, count: 2, max_credits: 14 };
  generation.submit(batch);
  await nextTurn();
  const result = generation.submit(batch);
  assert.equal(result.status, "unconfirmed");
  assert.deepEqual(result.pages.map(page => page.status), ["unconfirmed", "failed"]);
  assert.deepEqual(result.pages.map(page => page.billing_refunded), [false, true]);
  for (const page of result.pages) {
    assert.equal(page.can_resume_download, false);
    assert.throws(() => toolbox.retryPage(batch.batchId, page.id, "request"), { code: "PRODUCTION_TASK_PROTECTED" });
    assert.throws(() => generation.resumeDownload(batch.batchId, page.id, "request"), { statusCode: 409 });
  }
  await nextTurn();
  assert.equal(submits, 2);
  assert.equal(balance(), 43);
  assert.deepEqual(ledger().map(row => row.delta), [-7, -7, 7]);
}));

for (const code of ["IMAGE_DOWNLOAD_INTERRUPTED", "IMAGE_STORAGE_QUOTA", "IMAGE_STORE_UNAVAILABLE"])
test("production resumes a completed result without a second provider submit or debit: " + code, t => owner(async () => {
  const { generation, providers, toolbox, ledger, downloads } = setup(t);
  let submits = 0;
  providers.editImages = async request => {
    submits++;
    request.on_provider_state({ provider_status: "completed", provider_task_id: "up-1", provider_image_url: "https://example.invalid/result" });
    throw Object.assign(new Error("download failed"), { code });
  };
  generation.submit(input);
  await nextTurn();
  const page = generation.read(input.batchId).pages[0];
  assert.equal(page.status, "failed");
  assert.equal(page.can_resume_download, true);
  assert.equal(page.provider_image_url, undefined);
  assert.throws(() => toolbox.retryPage(input.batchId, page.id, "other"), { code: "PRODUCTION_TASK_PROTECTED" });
  const download = providers.downloadCompletedImage;
  delete providers.downloadCompletedImage;
  assert.throws(() => generation.resumeDownload(input.batchId, page.id, "req-2"), { statusCode: 409 });
  providers.downloadCompletedImage = download;
  generation.resumeDownload(input.batchId, page.id, "req-3");
  await nextTurn();
  const resumed = generation.read(input.batchId);
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.pages[0].credit_tx_id, page.credit_tx_id);
  assert.equal(resumed.pages[0].image_url, local("f", "result"));
  assert.equal(submits, 1);
  assert.deepEqual(downloads, ["up-1"]);
  assert.deepEqual(ledger().map(row => row.delta), [-7]);
}));

test("restart refunds unsent pages, flags unknown submissions and only recovers a completed download", t => owner(async () => {
  const { generation, toolbox, start, downloads, edits, ledger } = setup(t);
  const batch = { ...input, count: 3, max_credits: 21 };
  generation.submit(batch);
  const task = toolbox.readTask(batch.batchId);
  task.pages[1].provider_status = "submitting";
  Object.assign(task.pages[2], {
    provider_status: "completed", provider_image_url: "https://example.invalid/done", provider_task_id: "done"
  });
  toolbox.writeTask(task);
  const recovered = start().generation;
  await nextTurn();
  const result = recovered.submit(batch);
  assert.equal(result.status, "unconfirmed");
  assert.deepEqual(result.pages.map(page => page.billing_refunded), [true, false, false]);
  assert.deepEqual(result.pages.map(page => page.can_resume_download), [false, false, true]);
  recovered.resumeDownload(batch.batchId, result.pages[2].id, "request");
  await nextTurn();
  assert.deepEqual(recovered.read(batch.batchId).pages.map(page => page.status), ["failed", "unconfirmed", "succeeded"]);
  assert.deepEqual(ledger().map(row => row.delta), [-7, -7, -7, 7]);
  assert.deepEqual(downloads, ["done"]);
  assert.deepEqual(edits, []);
}));

test("existing toolbox batches retain their public editing path and cannot be claimed as production", t => owner(async () => {
  const { toolbox, generation, providers, balance } = setup(t);
  const released = [];
  providers.releaseImageInputs = (_urls, _key, preserve) => released.push(preserve);
  const legacy = {
    client_batch_id: input.batchId, platform: input.platform, platform_id: input.platform_id,
    reference_images: [input.source], settings: { ratio: "1:1" }, modules: ["clean"]
  };
  toolbox.createBatch(legacy, "legacy");
  await nextTurn();
  const [task] = toolbox.listTasks();
  assert.equal(toolbox.publicTask(task).status, "succeeded");
  assert.equal(toolbox.replacePageImage(input.batchId, "clean", local("d")).pages[0].image_url, local("d"));
  assert.equal(generation.read(input.batchId), null);
  assert.throws(() => generation.submit(input), { code: "OPERATION_PARAMETER_CONFLICT" });
  assert.throws(() => generation.resumeDownload(input.batchId, "clean", "req"), { code: "PRODUCTION_TASK_PROTECTED" });
  generation.submit({ ...input, batchId: "batch-production-two" });
  await nextTurn();
  assert.deepEqual(released, [undefined, true]);
  assert.equal(balance(), 36);
}));

test("real image channel validates references and submits multipart edits over an offline transport", t => owner(async () => {
  const asset = name => fs.readFileSync(path.join(__dirname, "../../web/assets/cover-templates", name));
  const original = asset("yelan-copper-titanium-standard-thread-sku-product.jpg");
  const reference = asset("hengguang-curved-hoop-no-charm-sku-blank.png");
  const output = asset("funina1-copper-titanium-extended-thread-mark.png");
  const requests = [];
  const { providers, generation, ledger, db } = setup(t, ({ db, dir }) => {
    const images = new TenantImageCacheProxy({ tenantsDirectory: path.join(dir, "images"), imageUrlSignSecret: randomUUID() });
    t.after(() => images.close());
    // Only the transport is synthetic. No global fetch override, external URL reads or runtime config.
    const asyncImages = new TubaAsyncImageService({
      wait: async () => {},
      async fetch(url, { method, body }) {
        requests.push({ method, url, body });
        if (requests.length === 1) return Response.json({ task_id: "offline-1", status: "queued" });
        if (requests.length === 2) return Response.json({
          task_id: "offline-1", status: "completed", data: [{ b64_json: output.toString("base64") }]
        });
        throw new Error("simulated lost submission response");
      }
    });
    return new ProviderService({
      images, asyncImages, imageTaskQueue: new ImageTaskQueue(), readConfig: () => ({}),
      channelService: new ChannelService({ db, encryptionMasterKey: randomUUID() })
    });
  });
  const source = providers.images.putImage(original).image_url;
  const batch = { ...input, source, ratio: "3:4", reference: providers.images.putImage(reference).image_url };
  assert.deepEqual(generation.channelStatus(), { configured: false, supports_reference: false });
  assert.throws(() => generation.submit({ ...input, source }), { code: "IMAGE_CHANNEL_UNCONFIGURED" });
  const channel = {
    kind: "image", name: "offline", baseurl: "https://offline.invalid", model: "fixture-image",
    protocol_mode: "tuba_async", quality: "medium", max_reference_images: 1
  };
  const { id } = providers.channelService.saveChannel(null, { ...channel, apikey: randomUUID() });
  assert.deepEqual(generation.channelStatus(), { configured: true, supports_reference: false });
  assert.throws(() => generation.submit(batch), { code: "CHANNEL_MULTI_IMAGE_UNSUPPORTED" });
  providers.channelService.saveChannel(id, { ...channel, max_reference_images: 2 });
  assert.deepEqual(generation.channelStatus(), { configured: true, supports_reference: true });
  assert.throws(() => generation.submit(input), { code: "CLIENT_IMAGE_UPLOAD_REQUIRED" });
  assert.deepEqual(ledger(), []);
  assert.deepEqual(requests, []);

  async function run(args) {
    let result = generation.submit(args);
    for (let i = 0; i < 50 && ["generating", "queued"].includes(result.status); i++) {
      await nextTurn();
      result = generation.read(args.batchId);
    }
    return result;
  }
  const result = await run(batch);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.pages[0].provider_task_id, "offline-1");
  assert.deepEqual(requests.map(req => [req.method, req.url]), [
    ["POST", "https://offline.invalid/v1/images/edits"], ["GET", "https://offline.invalid/v1/images/offline-1"]
  ]);
  const form = requests[0].body;
  assert.ok(form instanceof FormData);
  assert.deepEqual(["n", "async", "size", "model", "quality"].map(key => form.get(key)),
    ["1", "true", "1024x1536", "fixture-image", "medium"]);
  assert.match(form.get("prompt"), /使用米白色摄影背景/);
  assert.match(form.get("prompt"), /无字/);
  assert.doesNotMatch(form.get("prompt"), /不要下发/);
  const files = await Promise.all(form.getAll("image").map(async file => Buffer.from(await file.arrayBuffer())));
  assert.deepEqual(files, [original, reference]);
  assert.deepEqual(providers.images.readLocalImage(result.pages[0].image_url).buffer, output);
  assert.deepEqual(providers.images.readLocalImage(source).buffer, original);
  const stored = db.prepare("SELECT payload_json FROM ai_tasks WHERE id = ?").get(input.batchId);
  assert.doesNotMatch(stored.payload_json, /data:image|b64_json|Bearer/);
  assert.deepEqual(ledger().map(row => row.delta), [-7]);

  // A second healthy channel must not cause failover after an ambiguous paid POST.
  providers.channelService.saveChannel(null, { ...channel, name: "backup", baseurl: "https://backup.invalid", apikey: randomUUID() });
  const lost = { ...input, source, batchId: "batch-production-disconnect" };
  assert.equal((await run(lost)).status, "unconfirmed");
  assert.equal((await run(lost)).status, "unconfirmed");
  assert.equal(requests.length, 3);
  assert.equal(requests[2].method, "POST");
  assert.deepEqual(ledger().map(row => row.delta), [-7, -7]);
}));
