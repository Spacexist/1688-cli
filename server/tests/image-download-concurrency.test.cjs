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
