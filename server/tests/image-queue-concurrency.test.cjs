"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { DatabaseSync } = require("node:sqlite");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { SettingsController } = require("../src/controllers/admin/settings.controller");
const { makeTestConfig } = require("./temporary-config.cjs");

async function fixture(t, priorPolicy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-queue-"));
  const config = makeTestConfig(dir);
  let lifecycle;
  t.after(async () => {
    await lifecycle?.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  if (priorPolicy) {
    // Simulate a pre-upgrade database before the current schema or seeds have run.
    const db = new DatabaseSync(config.storage.dbFilePath);
    try {
      db.exec("CREATE TABLE system_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)");
      db.prepare("INSERT INTO system_settings VALUES ('image_queue_policy', ?, '2026-01-01')").run(JSON.stringify(priorPolicy));
    } finally { db.close(); }
  }

  async function start() {
    await lifecycle?.shutdown();
    const app = createApp({ config, autoBanLoopback: false, ali1688ProcessManager: null });
    lifecycle = attachGracefulShutdown(http.createServer(app), app, { signals: new EventEmitter(), timeoutMs: 2000 });
    const { authService, imageTaskQueue, toolbox, canvasBoard } = app.locals;
    const controller = new SettingsController({ auth: authService, imageTaskQueue });
    function settings(body) {
      const method = body ? "updateImageConcurrency" : "getImageConcurrency";
      let result;
      controller[method]({ body, auth: { userId: 1 } }, { json: reply => { result = reply.data; } }, err => { throw err; });
      return result;
    }
    return { settings, controller, queue: imageTaskQueue, providers: toolbox.providers, canvasBoard, restart: start };
  }
  return start();
}

test("admin draft concurrency is bounded, persists across restarts and leaves image generation unchanged",async t=>{
  let ctx=await fixture(t);
  const invoke=(method,per_shop)=>{
    let result;
    ctx.controller.draftConcurrency({method,body:{per_shop},auth:{userId:1}},
      {json:reply=>{result=reply.data.per_shop;}},e=>{throw e;});
    return result;
  };
  const image=ctx.settings().policy;
  assert.equal(invoke("GET"),5);
  assert.equal(invoke("PUT",3),3);
  for(const value of [0,6,2.5,"2",null,undefined])
    assert.throws(()=>invoke("PUT",value),{code:"DRAFT_CONCURRENCY_INVALID"});
  ctx=await ctx.restart();
  assert.equal(invoke("GET"),3);
  assert.deepEqual(ctx.settings().policy,image);
  assert.equal(invoke("PUT",5),5);
});

// Use the production admission path but never call a model, send an image or touch billing.
function gatedTasks(providers) {
  const gate = Promise.withResolvers();
  const started = [];
  const jobs = [];
  function submit(tenantId, count) {
    runWithTenantContext({ tenantId, userId: tenantId }, () => {
      for (let i = 0; i < count; i++) {
        jobs.push(providers.enqueueQueuedImageWork({}, "edit", "test-" + jobs.length, source => {
          started.push(source._actor_tenant_id);
          return gate.promise;
        }));
      }
    });
  }
  async function drain() {
    gate.resolve();
    await Promise.all(jobs);
  }
  return { submit, started, drain };
}

test("image queue starts 100 tasks for a tenant and lets another tenant pass its waiting 101st task", async t => {
  const { queue, settings, providers, canvasBoard } = await fixture(t);
  const { policy, defaults } = settings();
  assert.equal(defaults.per_account_max_concurrency, 100);
  assert.equal(policy.per_account_max_concurrency, 100);
  assert.equal(policy.server_max_concurrency, 1000);
  assert.equal(policy.submit_interval_ms, 640);
  settings({ submit_interval_ms: 0 }); // Isolate slot capacity from start pacing.

  const tasks = gatedTasks(providers);
  try {
    tasks.submit(1, 101);
    await Promise.resolve();
    const first = queue.getSnapshot();
    assert.equal(first.active, 100);
    assert.equal(first.pending, 1);
    assert.equal(tasks.started.length, 100);
    tasks.submit(2, 1);
    await Promise.resolve();
    const both = queue.getSnapshot();
    assert.deepEqual(both.active_by_account, { 1: 100, 2: 1 });
    assert.equal(both.pending, 1);
    assert.equal(both.pending_tasks[0].tenant_id, 1);
    assert.equal(tasks.started[100], 2);
    const status = runWithTenantContext({ tenantId: 1 }, () => canvasBoard.getQueueStatus());
    assert.equal(status.per_account_limit, 100);
    assert.equal(status.active, 100);
    assert.equal(status.pending, 1);
  } finally { await tasks.drain(); }
  assert.equal(tasks.started.length, 102);
  assert.equal(queue.getSnapshot().active, 0);
  assert.equal(queue.getSnapshot().pending, 0);
});

test("admin queue changes wake pending work immediately and keep the global ceiling", async t => {
  const { settings, queue, providers, restart } = await fixture(t);
  settings({ per_account_max_concurrency: 2, server_max_concurrency: 4, submit_interval_ms: 0 });
  const tasks = gatedTasks(providers);
  try {
    tasks.submit(1, 4);
    tasks.submit(2, 1);
    assert.equal(queue.getSnapshot().pending, 2);
    const accountRaised = settings({ per_account_max_concurrency: 4 });
    assert.equal(accountRaised.live.active, 4);
    assert.equal(accountRaised.live.pending, 1);
    const serverRaised = settings({ server_max_concurrency: 6 });
    assert.equal(serverRaised.live.active, 5);
    assert.equal(serverRaised.live.pending, 0);
    await Promise.resolve();
    assert.equal(tasks.started.length, 5);
    const reduced = settings({ per_account_max_concurrency: 1 });
    assert.equal(reduced.live.active, 5);
    tasks.submit(1, 1);
    assert.equal(queue.getSnapshot().pending, 1);
  } finally { await tasks.drain(); }
  const { policy } = (await restart()).settings();
  assert.equal(policy.server_max_concurrency, 6);
  assert.equal(policy.per_account_max_concurrency, 1);
});

const legacySeed = { server_max_concurrency: 1000, per_account_max_concurrency: 10, submit_interval_ms: 0 };

test("startup upgrades the old automatic seed but preserves an admin's explicit choice of 10", async t => {
  const { settings, restart } = await fixture(t, legacySeed);
  assert.equal(settings().live.per_account_concurrency, 100);
  assert.equal(settings().live.submit_interval_ms, 640);
  settings({ per_account_max_concurrency: 10 });
  const { policy, live } = (await restart()).settings();
  assert.equal(policy.per_account_max_concurrency, 10);
  assert.equal(live.per_account_concurrency, 10);
});

test("startup leaves custom legacy limits and submit intervals unchanged", async t => {
  const { settings } = await fixture(t, { ...legacySeed, server_max_concurrency: 80, submit_interval_ms: 25 });
  const { live } = settings();
  assert.equal(live.server_max_concurrency, 80);
  assert.equal(live.per_account_concurrency, 10);
  assert.equal(live.submit_interval_ms, 25);
});

test("the 100-slot default is migrated once and an explicit zero survives restart", async t => {
  const { settings, restart } = await fixture(t, { ...legacySeed, per_account_max_concurrency: 100 });
  assert.equal(settings().live.submit_interval_ms, 640);
  settings({ submit_interval_ms: 0 });
  assert.equal((await restart()).settings().live.submit_interval_ms, 0);
});

test("starts are paced without serializing completion and a live change replaces the pending timer", async t => {
  const { ConcurrencyController } = require("../src/services/concurrency-controller");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  let gap = 640;
  const controller = new ConcurrencyController({
    getConcurrency: () => 100, getPerAccountConcurrency: () => 100, getStartIntervalMs: () => gap
  });
  const hold = Promise.withResolvers();
  const jobs = Array.from({ length: 5 }, () => controller.run(() => hold.promise, { tenant_id: 1 }));
  try {
    assert.equal(controller.getSnapshot().active, 1);
    t.mock.timers.tick(639);
    assert.equal(controller.getSnapshot().active, 1);
    t.mock.timers.tick(1);
    assert.equal(controller.getSnapshot().active, 2);
    gap = 1000;
    controller.triggerPump();
    t.mock.timers.tick(999);
    assert.equal(controller.getSnapshot().active, 2);
    t.mock.timers.tick(1);
    assert.equal(controller.getSnapshot().active, 3);
    gap = 0;
    controller.triggerPump();
    assert.equal(controller.getSnapshot().active, 5);
    assert.equal(controller.getSnapshot().pending, 0);
  } finally {
    gap = 0;
    controller.triggerPump();
    hold.resolve();
    await Promise.all(jobs);
  }
});

// ---- Consolidated from image-download-concurrency.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getEventListeners } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { runWithTenantContext, requireTenantId } = require("../src/db/tenant-context");
const { TenantImageCacheProxy } = require("../src/services/tenant-image-cache.proxy");

function downloads(t) {
  const tenantsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "download-slots-"));
  const images = new TenantImageCacheProxy({ tenantsDirectory });
  const jobs = [];
  const started = [];
  for (const tenantId of [1, 2, 3]) {
    // Exercise the real queue and tenant context, without a CDN, file download or image decoder.
    t.mock.method(images.forTenant(tenantId), "cacheGeneratedImage", async (source, { signal, gate }) => {
      assert.equal(requireTenantId(), tenantId);
      if (source.startsWith("data:image/")) return "inline";
      started.push(source);
      const abort = () => gate.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await gate.promise;
        return source;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    });
  }
  const submit = (tenantId, source) => runWithTenantContext({ tenantId }, () => {
    const gate = Promise.withResolvers();
    const controller = new AbortController();
    const done = images.cacheGeneratedImage(source, { signal: controller.signal, gate });
    const job = { source, controller, done, release: gate.resolve };
    jobs.push(job);
    return job;
  });
  function batch(tenantId, count) {
    return Array.from({ length: count }, (_, i) => submit(tenantId, tenantId + "/" + i));
  }
  t.after(async () => {
    images.close();
    jobs.forEach(job => job.release());
    await Promise.allSettled(jobs.map(job => job.done));
    fs.rmdirSync(tenantsDirectory);
  });
  return { images, batch, started, snapshot: () => images.resultDownloads.getSnapshot() };
}

test("generated result downloads share 20 slots with at most 10 per tenant", async t => {
  const { images, batch, started, snapshot } = downloads(t);
  const a = batch(1, 11);
  await nextTurn();
  assert.deepEqual(started, a.slice(0, 10).map(job => job.source));
  assert.equal(snapshot().pending, 1);

  const b = batch(2, 10);
  const [c] = batch(3, 1);
  await nextTurn();
  assert.equal(started.length, 20);
  assert.deepEqual(snapshot().active_by_account, { 1: 10, 2: 10 });
  assert.deepEqual(snapshot().pending_tasks.map(task => task.tenant_id), [1, 3]);
  const inline = await runWithTenantContext({ tenantId: 1 }, () => images.cacheGeneratedImage("data:image/mock,inline"));
  assert.equal(inline, "inline");
  assert.equal(snapshot().pending, 2);

  b[0].release();
  await b[0].done;
  assert.equal(started.at(-1), c.source);
  assert.equal(snapshot().active, 20);
  assert.equal(snapshot().pending, 1);
  a[0].release();
  await a[0].done;
  assert.equal(started.at(-1), a[10].source);
  assert.deepEqual(snapshot().active_by_account, { 1: 10, 2: 9, 3: 1 });
  const all = [...a, ...b, c];
  all.forEach(job => job.release());
  assert.deepEqual(await Promise.all(all.map(job => job.done)), all.map(job => job.source));
  assert.equal(snapshot().active, 0);
  assert.equal(snapshot().pending, 0);
});

test("abort and shutdown release download slots, waiters and abort listeners", async t => {
  const { images, batch, started, snapshot } = downloads(t);
  const jobs = batch(1, 13);
  await nextTurn();
  jobs[10].controller.abort();
  await assert.rejects(jobs[10].done, { code: "QUEUE_TASK_CANCELLED" });
  assert.equal(snapshot().pending, 2);
  assert.equal(started.length, 10);
  jobs[0].controller.abort();
  await assert.rejects(jobs[0].done, { name: "AbortError" });
  assert.equal(started.at(-1), jobs[11].source);
  assert.equal(snapshot().active, 10);
  assert.equal(snapshot().pending, 1);

  images.close();
  await assert.rejects(jobs[12].done, { code: "QUEUE_TASK_CANCELLED" });
  await assert.rejects(images.cacheGeneratedImage("closed"), { code: "IMAGE_CPU_CLOSED" });
  jobs.forEach(job => job.release());
  await Promise.allSettled(jobs.map(job => job.done));
  assert.equal(started.length, 11);
  assert.equal(snapshot().active, 0);
  assert.equal(snapshot().pending, 0);
  assert.deepEqual(snapshot().active_by_account, {});
  for (const job of jobs) assert.equal(getEventListeners(job.controller.signal, "abort").length, 0);
});
})();
