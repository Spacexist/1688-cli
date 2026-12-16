#!/usr/bin/env node
"use strict";

// Run "node scripts/stress-studio.cjs" from a deployment. No target, credential or file options.
// The supervisor owns cleanup even if the worker, native image codec or temporary server hangs.
const { fork } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { once, EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

const N = 100;
const TIMEOUT_MS = 120000;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const indexes = count => Array.from({ length: count }, (_, i) => i + 1);
const now = () => Math.round(performance.now());
function check(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

async function supervise() {
  if (process.argv.length !== 2) return { ok: false, code: "NO_ARGUMENTS_ALLOWED" };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-stress-"));
  let child, timer, reason, result;
  function stop(signal) {
    reason = signal === "timeout" ? "TIMEOUT" : "INTERRUPTED";
    child?.kill("SIGKILL");
  }
  try {
    // Do not inherit provider keys, CLI settings, proxies, NODE_OPTIONS or a user's home directory.
    const env = { HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
      STARSPACE_CLI_CONFIG: path.join(dir, "empty.json"), STUDIO_STRESS_CHILD: "1" };
    if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
    child = fork(__filename, [], { cwd: dir, env, execArgv: [], windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"] });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    timer = setTimeout(stop, TIMEOUT_MS, "timeout");
    child.once("message", value => { result = value; });
    const [exit] = await once(child, "exit");
    if (reason || !result || (exit !== 0 && result.ok)) return { ok: false, code: reason || "WORKER_EXIT" };
    return result;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

// Kept independent of test-only packages and configuration files excluded from deployments.
function privateConfig(dir) {
  const local = name => path.join(dir, name);
  return {
    runtimeMode: "cloud", server: { host: "127.0.0.1", port: 0, corsOrigins: [] },
    storage: {
      storageRoot: dir, dbFilePath: local("business.db"), permanentProductsDbFilePath: local("permanent.db"),
      tenantsDirectory: local("tenants"), privateImagesDirectory: local("images"), runtimeDirectory: local("runtime"),
      weightsDirectory: local("weights"), weightsDbFilePath: local("weights.db"), historyLimit: 50
    },
    security: { jwtSecret: secret(), encryptionMasterKey: secret(), imageUrlSignSecret: secret(), useXAccelRedirect: false },
    api_policy: require("../shared/api-policy").DEFAULTS
  };
}

function mockImages(providers, origin, source, png) {
  const jobs = new Map();
  const stats = { jobs, active: 0, peak: 0, submitted: 0, polls: 0, release: 0 };
  providers.asyncImages.fetch = async (url, init) => {
    const address = new URL(url);
    check(address.origin === origin, "UNEXPECTED_PROVIDER");
    if (init.method === "POST") {
      stats.submitted++;
      const n = Number(/STRESS-(\d+)/.exec(init.body.get("prompt"))?.[1]);
      const id = "mock-" + n;
      check(n > 0 && n <= N + 1 && !jobs.has(id), "DUPLICATE_SUBMIT");
      check(digest(Buffer.from(await init.body.get("image").arrayBuffer())) === digest(source), "SOURCE_BYTES");
      jobs.set(id, { n, start: now(), output: png(n) });
      stats.peak = Math.max(stats.peak, ++stats.active);
      return Response.json({ task_id: id, status: "queued" });
    }
    const id = address.pathname.split("/").at(-1);
    const job = jobs.get(id);
    check(init.method === "GET" && job, "UNKNOWN_POLL");
    stats.polls++;
    job.firstPollMs ??= now() - job.start;
    if (job.n > stats.release) return Response.json({ task_id: id, status: "running" });
    if (!job.done) { job.done = true; stats.active--; }
    return Response.json({ task_id: id, status: "completed", data: [{ b64_json: job.output.toString("base64") }] });
  };
  return stats;
}

async function waitFor(condition, code) {
  const until = now() + 40000;
  while (!condition()) {
    check(now() < until, code);
    await wait(20);
  }
}

async function exercise(app, server, allowed, report) {
  const { execute } = require("../cli/commands.cjs");
  const { createCanvas } = require("node:module").createRequire(require.resolve("../server/package.json"))("@napi-rs/canvas");
  const { authService: auth, toolbox: { providers }, channelService, db, imageTaskQueue } = app.locals;
  const address = server.address();
  check(address.address === "127.0.0.1" && address.port > 0 && address.port !== 3018, "INVALID_LISTENER");
  const origin = "http://127.0.0.1:" + address.port;
  async function account(username) {
    const { user } = await auth.createUserWithTenantAsync({ username, password: secret() + "Aa1!",
      planCode: "pro", tenantName: username, initialCredits: 100000 });
    function issue(scopes) {
      const token = auth.createApiToken(user.tenant_id, user.id, { name: "temporary", scopes }).plaintext_key;
      allowed.add("Bearer " + token);
      return token;
    }
    const read = ["products:read", "canvas:read"];
    return { id: user.id, tenant: user.tenant_id, read: issue(read), write: issue([...read, "products:write", "canvas:run"]) };
  }
  const owner = await account("stress_primary"), other = await account("stress_secondary");
  async function cli(token, ...args) {
    const result = await execute([...args, "--url", origin, "--token", token, "--json"], { studioOnly: true });
    check(result.kind === "studio", "INVALID_CLI_PATH");
    return result.data;
  }
  // Studio CLI has no command for the production candidate queue. Use its authenticated HTTP routes.
  async function api(route, body, token = owner.read, expected = 200, binary = false) {
    const url = new URL(route, origin);
    check(url.origin === origin && url.pathname.startsWith("/api/v1/"), "NONLOCAL_URL");
    const response = await fetch(url, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }
    });
    check(response.status === expected, "HTTP_" + response.status);
    if (binary) return Buffer.from(await response.arrayBuffer());
    const json = await response.json();
    check(json.ok === (expected < 400), "INVALID_RESPONSE");
    return json.ok ? json.data : json.error.code;
  }

  report.phase = "rpm";
  const policy = { provider_poll_ms: 1000, provider_submit_rpm: 350, provider_status_rpm: 900 };
  auth.updateApiPolicy({ ...policy, read_rpm: N, collection_rpm: 3000 }, owner.id, "127.0.0.1");
  await Promise.all(indexes(N).map(() => cli(other.read, "product", "list")));
  const limit = await cli(other.read, "product", "list").then(() => null, error => error);
  check(limit?.code === "RPM_LIMIT_EXCEEDED" && limit.details?.current_rpm === N && limit.details.bucket === "read", "RPM_BOUNDARY");
  await cli(owner.read, "product", "list");
  report.rpm = { allowed: N, rejected: 1, otherTenantAllowed: true };
  auth.updateApiPolicy({ read_rpm: 3000 }, owner.id, "127.0.0.1");
  const effective = providers.getConfig().api_policy;
  check(Object.entries(policy).every(([key, value]) => effective?.[key] === value), "POLICY_MISMATCH");
  const defaults = auth.getImageQueueSettings();
  check(defaults.per_account_max_concurrency === N, "ACCOUNT_LIMIT");
  auth.updateImageQueueSettings({ submit_interval_ms: 0 }, owner.id);
  report.policy = { ...policy, defaultStartMs: defaults.submit_interval_ms, testStartMs: 0 };

  report.phase = "concurrent_updates";
  const id = "CAS-100";
  const first = await cli(owner.write, "init", "--id", id, "--title", "初始样本");
  const updates = await Promise.all(indexes(N).map(async i => {
    try {
      const title = "并发编辑样本" + i;
      await cli(owner.write, "product", "update", "--id", id, "--version", String(first.version), "--title", title);
      return title;
    } catch (error) {
      if (error.code !== "PRODUCT_VERSION_CONFLICT") throw error;
      return null;
    }
  }));
  const winners = updates.filter(Boolean);
  const { product: current } = await cli(owner.read, "product", "get", "--id", id);
  report.updates = { winners: winners.length, conflicts: N - winners.length, version: current.version };
  check(winners.length === 1 && current.version === first.version + 1 && current.product_name === winners[0], "LOST_UPDATE");

  report.phase = "image_setup";
  function png(n) {
    const canvas = createCanvas(96, 96), ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgb(" + n + ",160,126)";
    ctx.fillRect(0, 0, 96, 96);
    return canvas.encodeSync("png");
  }
  const source = png(0);
  const mock = mockImages(providers, origin, source, png);
  // The channel itself also points at this private listener, even if routing regresses.
  channelService.saveChannel(null, { kind: "image", name: "temporary", baseurl: origin, apikey: secret(),
    model: "offline", protocol_mode: "tuba_async", max_reference_images: 1, is_active: true });
  const product = { platform: "1688", platform_id: "QUEUE-100" };
  const sku = indexes(N + 1).map(n => ({ sku_id: "S-" + n, SubSku1: "序号:" + n,
    sku_price: "3.25", sku_stock: n, sku_image_url: "source.png" }));
  await fs.writeFile("source.png", source);
  await fs.writeFile("item.json", JSON.stringify({ ...product, product_name: "生图压测样本", gallery_image_urls: ["source.png"], sku }));
  const created = await cli(owner.write, "init", "--file", "item.json");
  check(created.sku_count === N + 1 && created.gallery_count === 1, "INIT_SLOT_COUNT");
  const base = "/api/v1/production/images";
  const unit = (await api(base + "?" + new URLSearchParams(product))).estimate.unit_credits;
  check(Number.isSafeInteger(unit) && unit > 0, "CREDIT_ESTIMATE");
  const requests = sku.map((row, i) => ({ ...product, version: created.version, request_key: "stress-" + (i + 1),
    source: { slot: { kind: "gallery", index: 0 } }, target: { kind: "sku", sku_id: row.sku_id },
    prompt: "STRESS-" + (i + 1), ratio: "1:1", count: 1, max_credits: unit }));
  const send = body => api(base + "/generate", body, owner.write, 202);
  const queue = async token => (await api("/api/v1/canvas/queue", undefined, token)).queue_status;
  check(await api(base + "/generate", requests[0], owner.read, 403) === "SCOPE_INSUFFICIENT", "SCOPE_CHECK");

  report.phase = "queue_full";
  const start = now();
  const records = await Promise.all(requests.slice(0, N).map(send));
  await waitFor(() => mock.jobs.size === N, "QUEUE_NOT_FULL");
  const fullMs = now() - start;
  records.push(await send(requests[N]));
  await waitFor(() => imageTaskQueue.getSnapshot().pending === 1, "MISSING_WAITER");
  const blocked = await queue(owner.read), foreign = await queue(other.read);
  report.queue = { fullMs, active: blocked.active, pending: blocked.pending };
  check(blocked.active === N && blocked.pending === 1 && mock.active === N && mock.submitted === N, "QUEUE_OVERFLOW");
  check(foreign.active === 0 && foreign.pending === 0, "QUEUE_VISIBILITY");
  check(await api(base + "/" + records[0].job_id, undefined, other.read, 404) === "IMAGE_JOB_NOT_FOUND", "JOB_VISIBILITY");
  const duplicates = await Promise.all(indexes(10).map(() => send(requests[0])));
  check(duplicates.every(r => r.job_id === records[0].job_id), "PENDING_REPLAY");
  check(await api(base + "/generate", { ...requests[0], prompt: "changed" }, owner.write, 409)
    === "OPERATION_PARAMETER_CONFLICT", "REQUEST_KEY_CONFLICT");

  report.phase = "drain";
  mock.release = 1;
  await waitFor(() => mock.jobs.size === N + 1, "WAITER_TIMEOUT");
  check(mock.jobs.get("mock-1").done && mock.active === N, "WAITER_ORDER");
  report.queue.started101Ms = now() - start;
  mock.release = N + 1;
  await waitFor(() => {
    const { pending, active } = imageTaskQueue.getSnapshot();
    return !active && !pending;
  }, "DRAIN_TIMEOUT");
  report.queue.drainMs = now() - start;

  report.phase = "receipts";
  const jobs = await Promise.all(records.map(record => api(base + "/" + record.job_id)));
  const hashes = await Promise.all(jobs.map(async (job, i) => {
    const candidate = job.candidates[0], key = "mock-" + (i + 1);
    check(job.status === "succeeded" && job.job_id === records[i].job_id && job.platform_id === product.platform_id
      && job.target.sku_id === sku[i].sku_id && job.source_sha256 === digest(source), "JOB_MISMATCH");
    check(candidate.provider_task_id === key && candidate.credits_cost === unit && !candidate.billing_refunded, "BILLING_MISMATCH");
    check(candidate.image_url.startsWith("/api/v1/cache/image/" + owner.tenant + "/"), "IMAGE_OWNER");
    const bytes = await api(candidate.image_url, undefined, owner.read, 200, true);
    check(digest(bytes) === digest(mock.jobs.get(key).output), "IMAGE_SHA_MISMATCH");
    return digest(bytes);
  }));
  check(new Set(hashes).size === N + 1, "DUPLICATE_IMAGE");
  const replay = await Promise.all(requests.map(send));
  check(replay.every((r, i) => r.job_id === records[i].job_id && r.status === "succeeded"), "COMPLETED_REPLAY");
  const ids = new Set(jobs.map(j => j.candidates[0].credit_tx_id));
  const ledger = db.prepare("SELECT id,delta FROM credit_ledger WHERE tenant_id=? AND action_type='tuba_image'").all(owner.tenant);
  check(ids.size === N + 1 && ledger.length === ids.size && ledger.every(r => ids.has(r.id) && r.delta === -unit), "LEDGER_MISMATCH");
  check(mock.peak === N && mock.active === 0 && mock.submitted === N + 1, "PROVIDER_COUNT");
  const firstPoll = [...mock.jobs.values()].map(j => j.firstPollMs).sort((a, b) => a - b);
  check(firstPoll[0] >= 950 && firstPoll[0] < 3000, "POLL_INTERVAL");
  Object.assign(report.queue, { peak: mock.peak, submitted: mock.submitted, polls: mock.polls, firstPollP50Ms: firstPoll[50],
    shaMatches: hashes.length, ledgerEntries: ledger.length, pendingReplay: duplicates.length, completedReplay: replay.length });
}

async function worker(report) {
  const { createApp } = require("../server/src/app");
  const { attachGracefulShutdown } = require("../server/src/server-lifecycle");
  const dir = await fs.mkdtemp(path.join(process.cwd(), "run-"));
  process.chdir(dir);
  const app = createApp({ config: privateConfig(dir), autoBanLoopback: false, ali1688ProcessManager: null, ali1688ShopClient: {} });
  const allowed = new Set();
  const server = http.createServer((request, response) => {
    if (!allowed.has(request.headers.authorization)) return response.writeHead(403).end();
    app(request, response);
  });
  const lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 6000 });
  await once(server.listen(0, "127.0.0.1"), "listening");
  let shutdown;
  try {
    await exercise(app, server, allowed, report);
  } finally {
    shutdown = await lifecycle.shutdown();
  }
  check(shutdown.drained, "SHUTDOWN");
}

async function main() {
  if (process.send && process.env.STUDIO_STRESS_CHILD === "1") {
    const report = { ok: false, mode: "isolated-mock", phase: "startup" };
    try {
      await worker(report);
      report.ok = true;
      delete report.phase;
    } catch (error) {
      report.code = /^[A-Z0-9_]{1,60}$/.test(error.code) ? error.code : "WORKER_FAILED";
    }
    report.elapsedMs = now();
    process.send(report, () => process.exit(report.ok ? 0 : 1));
  } else {
    const result = await supervise().catch(() => ({ ok: false, code: "SUPERVISOR_FAILED" }));
    process.stdout.write(JSON.stringify(result) + "\n");
    process.exitCode = result.ok ? 0 : 1;
  }
}

if (require.main === module) main();
