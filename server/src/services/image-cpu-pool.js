const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { AsyncResource } = require("node:async_hooks");
const { inspectImage, decodeDataImage, MAX_IMAGE_BYTES } = require("./image-content");

const MIB = 1024 * 1024;
const MAX_DECODED_BYTES = 160 * MIB;
function bounded(value, fallback, min, max) {
  const number = Number(value);
  return value === undefined || !Number.isFinite(number) ? fallback : Math.max(min, Math.min(max, Math.floor(number)));
}
function poolError(code, statusCode = 503) {
  return Object.assign(new Error("图片本地校验暂时无法完成，请核对原任务；不会重新提交付费生图。"), { code, statusCode });
}
function cancelled() {
  return Object.assign(new Error("图片任务已被放弃。"), { code: "IMAGE_TASK_CANCELLED", statusCode: 409 });
}
function isCancelled(options) {
  try { return Boolean(options.signal?.aborted || options.isCancelled?.()); }
  catch (_) { return true; }
}

/** Estimate worker working memory conservatively; only PNG and unknown formats may inflate full pixel arrays. */
function workingBytes(type, input) {
  let head;
  if (type === "decode") {
    const comma = input.indexOf(",");
    const sample = comma >= 0 ? input.slice(comma + 1, comma + 160).replace(/[\r\n\s]/g, "").slice(0, 64) : "";
    head = Buffer.from(sample, "base64");
  } else {
    head = input;
  }
  if (head.length >= 29 && head.toString("hex", 0, 8) === "89504e470d0a1a0a") {
    const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[head[25]];
    if (width && height && channels && head[24] <= 16) {
      return Math.min(MAX_DECODED_BYTES, Math.ceil(width * channels * head[24] / 8) * height + height * 8);
    }
    return MAX_DECODED_BYTES;
  }
  const isJpeg = head.length >= 2 && head[0] === 0xff && head[1] === 0xd8;
  const isGif = head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString());
  const isWebp = head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP";
  if (isJpeg || isGif || isWebp) {
    const approxBytes = type === "decode" ? Math.ceil(input.length * 0.75) : input.length;
    return Math.min(24 * MIB, Math.max(256 * 1024, approxBytes * 2));
  }
  return MAX_DECODED_BYTES;
}

/** One bounded, application-owned pool for image content, independent of paid task concurrency. */
class ImageCpuPool {
  constructor(options = {}) {
    this.size = bounded(options.size, 2, 0, 8);
    this.idleMs = bounded(options.idle_ms, 30000, 50, 600000);
    this.idleTimer = null;
    this.maxPending = bounded(options.max_pending, 16, 1, 256);
    this.maxPerTenant = bounded(options.max_per_tenant, 8, 1, 256);
    this.maxInputBytes = bounded(options.max_input_mb, 128, 32, 1024) * MIB;
    this.maxWorkingBytes = bounded(options.max_working_mb, 256, 160, 1024) * MIB;
    this.jobTimeoutMs = bounded(options.job_timeout_ms, 10000, 100, 60000);
    this.queueTimeoutMs = bounded(options.queue_timeout_ms, 15000, 100, 60000);
    this.workers = [];
    this.pending = [];
    this.admissions = [];
    this.byTenant = new Map();
    this.inputBytes = 0;
    this.activeWorkingBytes = 0;
    this.sequence = 0;
    this.lastTenant = "";
    this.closing = false;
    this.closed = false;
    this.completed = 0;
    this.failed = 0;
    this.workerRestarts = 0;
  }

  inspect(buffer, declared, options = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      return Promise.reject(Object.assign(new Error("图片为空或超过 12MB。"), { code: "IMAGE_SIZE_INVALID", statusCode: 413 }));
    }
    return this.run("inspect", buffer, declared || {}, options);
  }

  decode(source, options = {}) {
    const maxChars = options.normalizeBase64 ? 24 * MIB : Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024;
    if (typeof source !== "string" || source.length > maxChars) {
      return Promise.reject(Object.assign(new Error("图片 Base64 无效或过大。"), { code: "IMAGE_BASE64_INVALID", statusCode: 400 }));
    }
    return this.run("decode", source, {}, options);
  }

  /** Reserve copied inputs separately from decoded working memory; paid result ingress is also bounded. */
  reserve(bytes, key, options) {
    if (this.closing) return Promise.reject(poolError("IMAGE_CPU_CLOSED"));
    if (isCancelled(options)) return Promise.reject(cancelled());
    if (bytes > this.maxInputBytes) return Promise.reject(poolError("IMAGE_CPU_INPUT_QUOTA", 429));
    const canReserve = () => this.inputBytes + bytes <= this.maxInputBytes
      && (this.byTenant.get(key) || 0) < this.maxPerTenant
      && Array.from(this.byTenant.values()).reduce((sum, count) => sum + count, 0) < this.maxPending + this.size;
    if (canReserve()) { this.book(bytes, key); return Promise.resolve(); }
    if (!options.waitForCapacity || this.admissions.length >= this.maxPending) return Promise.reject(poolError("IMAGE_CPU_BUSY", 429));
    return new Promise((resolve, reject) => {
      const admission = { bytes, key, canReserve, resolve, reject };
      const remove = error => {
        const index = this.admissions.indexOf(admission);
        if (index < 0) return;
        this.admissions.splice(index, 1); admission.dispose(); reject(error);
      };
      const onAbort = () => remove(cancelled());
      const timer = setTimeout(() => remove(poolError("IMAGE_CPU_QUEUE_TIMEOUT", 504)), this.queueTimeoutMs);
      timer.unref();
      admission.dispose = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.admissions.push(admission);
    });
  }

  book(bytes, key) {
    this.inputBytes += bytes;
    this.byTenant.set(key, (this.byTenant.get(key) || 0) + 1);
  }

  release(bytes, key) {
    this.inputBytes -= bytes;
    const remaining = (this.byTenant.get(key) || 0) - 1;
    if (remaining > 0) this.byTenant.set(key, remaining); else this.byTenant.delete(key);
    for (const admission of this.admissions.slice()) {
      if (!admission.canReserve()) continue;
      this.admissions.splice(this.admissions.indexOf(admission), 1);
      admission.dispose(); this.book(admission.bytes, admission.key); admission.resolve();
    }
  }

  async run(type, input, declared, options) {
    if (this.closing) throw poolError("IMAGE_CPU_CLOSED");
    if (!this.size) {
      if (isCancelled(options)) throw cancelled();
      if (type === "inspect") return { buffer: input, ...inspectImage(input, declared) };
      const image = decodeDataImage(options.normalizeBase64 ? input.replace(/[\r\n\s]/g, "") : input);
      if (!image) throw Object.assign(new Error("图片 Base64 无效。"), { code: "IMAGE_BASE64_INVALID", statusCode: 400 });
      return image;
    }
    const key = String(options.tenantId || "local");
    // Strings are conservatively charged for two UTF-16 copies; binary inputs for parent and worker copies.
    const bytes = type === "decode" ? input.length * 4 : input.length * 2;
    await this.reserve(bytes, key, options);
    if (this.closing || isCancelled(options)) {
      this.release(bytes, key); throw this.closing ? poolError("IMAGE_CPU_CLOSED") : cancelled();
    }
    return new Promise((resolve, reject) => {
      const job = { id: ++this.sequence, type, input, declared, options, key, bytes,
        workingBytes: workingBytes(type, input), resource: new AsyncResource("ImageCpuJob"), resolve, reject, settled: false };
      const onAbort = () => {
        const index = this.pending.indexOf(job);
        if (index >= 0) {
          this.pending.splice(index, 1); this.release(job.bytes, job.key); this.settle(job, cancelled()); this.pump();
        } else this.settle(job, cancelled()); // The active worker keeps its reservations until it actually stops.
      };
      job.onAbort = onAbort;
      options.signal?.addEventListener("abort", onAbort, { once: true });
      job.queueTimer = setTimeout(() => {
        const index = this.pending.indexOf(job);
        if (index < 0) return;
        this.pending.splice(index, 1); this.release(job.bytes, job.key);
        this.settle(job, poolError("IMAGE_CPU_QUEUE_TIMEOUT", 504)); this.pump();
      }, this.queueTimeoutMs);
      job.queueTimer.unref();
      this.pending.push(job); this.pump();
    });
  }

  settle(job, error, result) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.queueTimer);
    job.options.signal?.removeEventListener("abort", job.onAbort);
    if (error) this.failed++; else this.completed++;
    job.resource.runInAsyncScope(error ? job.reject : job.resolve, null, error || result);
    job.resource.emitDestroy();
  }

  spawn() {
    const worker = new Worker(path.join(__dirname, "image-content.worker.js"), {
      env: { NODE_ENV: process.env.NODE_ENV || "production" },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 }
    });
    const slot = { worker, job: null, retired: false, failure: null };
    worker.on("message", message => {
      const job = slot.job;
      if (!job || slot.failure) return;
      if (message.id !== job.id) {
        slot.failure = poolError("IMAGE_CPU_PROTOCOL"); worker.terminate(); return;
      }
      let error = message.error ? Object.assign(new Error(message.error.message), message.error) : null;
      let image;
      if (!error) {
        const buffer = job.type === "inspect" ? job.input : message.bytes && Buffer.from(message.bytes.buffer, message.bytes.byteOffset, message.bytes.byteLength);
        if (!buffer || message.meta?.bytes !== buffer.length || !/^[a-f0-9]{64}$/.test(message.meta?.sha256 || "")) error = poolError("IMAGE_CPU_PROTOCOL");
        else image = { buffer, mimeType: message.meta.mime, ...message.meta };
      }
      if (job.settled || job.resource.runInAsyncScope(isCancelled, null, job.options)) error = cancelled();
      this.finish(slot, error, image);
    });
    worker.on("error", () => { slot.failure = slot.failure || poolError("IMAGE_CPU_WORKER_EXIT"); });
    worker.on("messageerror", () => { slot.failure = poolError("IMAGE_CPU_PROTOCOL"); worker.terminate(); });
    worker.on("exit", () => {
      if (slot.retired) return;
      slot.retired = true;
      this.workers.splice(this.workers.indexOf(slot), 1);
      if (slot.job) { this.workerRestarts++; this.finish(slot, slot.failure || poolError("IMAGE_CPU_WORKER_EXIT")); }
      this.pump();
    });
    worker.unref();
    this.workers.push(slot);
    return slot;
  }

  pump() {
    if (this.closed) return;
    if (this.pending.length && this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    while (this.pending.length) {
      let index = this.pending.findIndex(job => this.activeWorkingBytes + job.workingBytes <= this.maxWorkingBytes && job.key !== this.lastTenant);
      if (index < 0) index = this.pending.findIndex(job => this.activeWorkingBytes + job.workingBytes <= this.maxWorkingBytes);
      if (index < 0) return;
      let slot = this.workers.find(item => !item.job && !item.retired);
      if (!slot && this.workers.length < this.size) {
        try { slot = this.spawn(); } catch (_) {
          const job = this.pending.splice(index, 1)[0];
          this.release(job.bytes, job.key); this.settle(job, poolError("IMAGE_CPU_WORKER_EXIT")); continue;
        }
      }
      if (!slot) return;
      const job = this.pending.splice(index, 1)[0];
      if (job.settled || job.resource.runInAsyncScope(isCancelled, null, job.options)) {
        this.release(job.bytes, job.key); this.settle(job, cancelled()); continue;
      }
      clearTimeout(job.queueTimer);
      slot.job = job; this.lastTenant = job.key; this.activeWorkingBytes += job.workingBytes;
      slot.worker.ref();
      job.timer = setTimeout(() => {
        slot.failure = poolError("IMAGE_CPU_TIMEOUT", 504); slot.worker.terminate();
      }, this.jobTimeoutMs);
      try {
        slot.worker.postMessage({ id: job.id, type: job.type, declared: job.declared,
          normalizeBase64: Boolean(job.options.normalizeBase64),
          ...(job.type === "decode" ? { source: job.input } : { bytes: job.input }) });
      } catch (_) { slot.failure = poolError("IMAGE_CPU_PROTOCOL"); slot.worker.terminate(); }
    }
  }

  finish(slot, error, image) {
    const job = slot.job;
    if (!job) return;
    slot.job = null; clearTimeout(job.timer);
    this.activeWorkingBytes -= job.workingBytes;
    this.release(job.bytes, job.key);
    this.settle(job, error, image);
    if (!slot.retired) slot.worker.unref();
    this.pump();
    if (!this.closing && !this.pending.length && this.workers.length > 1 &&
        !this.workers.some(item=>item.job)) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.closing || this.pending.length || this.workers.some(item=>item.job)) return;
        // Keep one warm worker. The normal admission path scales up on demand.
        for (const spare of this.workers.splice(1)) {
          spare.retired = true;
          spare.worker.terminate().catch(()=>{});
        }
      },this.idleMs);
      this.idleTimer.unref();
    }
  }

  getSnapshot() {
    return { size: this.size, workers: this.workers.length, active: this.workers.filter(slot => slot.job).length, pending: this.pending.length,
      waiting_for_capacity: this.admissions.length, input_bytes: this.inputBytes, working_bytes: this.activeWorkingBytes,
      completed: this.completed, failed: this.failed, worker_restarts: this.workerRestarts, closed: this.closed };
  }

  async close(options = {}) {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearTimeout(this.idleTimer);
    this.closePromise = (async () => {
      const deadline = Date.now() + (options.timeoutMs || 10000);
      while ((this.pending.length || this.admissions.length || this.workers.some(slot => slot.job)) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      this.closed = true;
      for (const admission of this.admissions.splice(0)) { admission.dispose(); admission.reject(poolError("IMAGE_CPU_CLOSED")); }
      for (const job of this.pending.splice(0)) { this.release(job.bytes, job.key); this.settle(job, poolError("IMAGE_CPU_CLOSED")); }
      for (const slot of this.workers) slot.failure = poolError("IMAGE_CPU_CLOSED");
      await Promise.all(this.workers.slice().map(slot => slot.worker.terminate()));
    })();
    return this.closePromise;
  }
}

module.exports = { ImageCpuPool };
