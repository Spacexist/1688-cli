"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { createHash, createHmac, randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
const entry = path.join(root, "tools/starspace.cjs");

test("downloaded Studio CLI runs independently, keeps its introduction off stdout and excludes offline commands", async t => {
  const { getDistribution } = require("../src/services/cli-distribution");
  const { promisify } = require("node:util");
  const run = promisify(execFile);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "starspace 精编-"));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const { bytes, manifest } = await getDistribution();
  await fs.writeFile(path.join(dir, "cli.tgz"), bytes);
  const opts = { cwd: dir, windowsHide: true, timeout: 15000 };
  await run("tar", ["-xzf", "cli.tgz"], opts);
  const installed = path.join(dir, "package", manifest.entry);
  const { stdout, stderr } = await run(process.execPath, [installed, "--help", "--json"], opts);
  assert.match(stderr, /StarSpace CLI.*Agent/);
  const { data } = JSON.parse(stdout);
  assert.match(data.help, /product list/);
  assert.doesNotMatch(data.help, /workflow run/);
  await assert.rejects(run(process.execPath, [installed, "workflow", "start", "--json"], opts), err => {
    assert.match(err.stderr, /StarSpace CLI/);
    assert.equal(JSON.parse(err.stdout).error.code, "CLI_ARGUMENTS");
    return err.code === 1;
  });
  const mock = http.createServer((req, res) => {
    assert.equal(req.url, "/api/v1/studio/products?limit=1");
    assert.equal(req.method, "GET");
    res.end(JSON.stringify({ok:true, data:{items:[], total:0}}));
  });
  t.after(() => mock[Symbol.asyncDispose]());
  await once(mock.listen(0, "127.0.0.1"), "listening");
  const result = await run(process.execPath, [installed, "product", "list", "--limit", "1", "--json"], {
    ...opts, env: { ...process.env, STARSPACE_CLI_CONFIG: path.join(dir, "none.json"),
      STARSPACE_URL: "http://127.0.0.1:" + mock.address().port, STARSPACE_TOKEN: "mock" }
  });
  assert.deepEqual(JSON.parse(result.stdout), {ok:true, data:{items:[], total:0}});
  assert.match(result.stderr, /StarSpace CLI/);
});

// A random, empty profile and a loopback listener catch unexpected CLI backend access.
// The loopback stub has no image provider or shop access.
async function fixture(t, state, onPost) {
  const local = path.join(root, "local");
  const created = await fs.mkdir(local, { recursive: true });
  const profile = await fs.mkdtemp(path.join(local, "cli-entry-"));
  const token = randomBytes(32).toString("hex");
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    res.setHeader("Content-Type", "application/json");
    if (onPost && req.method === "POST" && req.headers.authorization === "Bearer " + token) {
      const chunks = [];
      req.on("data", part => chunks.push(part));
      req.on("end", () => {
        const data = onPost(req.url, JSON.parse(Buffer.concat(chunks)));
        res.end(JSON.stringify({ ok:true, data }));
      });
      return;
    }
    if (state && req.method === "GET") {
      if (req.url === "/lab/ready") {
        const proof = createHmac("sha256", token).update("starspace-lab/" + req.headers["x-lab-challenge"]).digest("hex");
        return res.end(JSON.stringify({ proof }));
      }
      if (req.url === "/lab/state" && req.headers.authorization === "Bearer " + token) {
        return res.end(JSON.stringify({ ok: true, data: state }));
      }
    }
    res.writeHead(403).end();
  });
  t.after(async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
    await fs.rm(profile, { recursive: true, force: true });
    if (created) await fs.rmdir(local).catch(e => { if (e.code !== "ENOTEMPTY") throw e; });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  if (state) await fs.writeFile(path.join(profile, "client.key"), JSON.stringify(token), { mode: 0o600 });
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
    TEMP: os.tmpdir(), TMP: os.tmpdir(), TMPDIR: os.tmpdir(),
    STARSPACE_LAB_PROFILE: path.basename(profile), STARSPACE_LAB_PORT: String(server.address().port)
  };
  async function cli(args, success = true) {
    const { exitCode, stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(process.execPath, [entry, ...args, "--json"], { cwd: root, env, windowsHide: true, timeout: 15000 },
        (error, stdout, stderr) => {
          if (error && !Number.isInteger(error.code)) return reject(error);
          resolve({ exitCode: error?.code ?? 0, stdout, stderr });
        });
    });
    assert.equal(exitCode === 0, success, args.join(" ") + "\n" + stdout + stderr);
    const result = JSON.parse(stdout);
    if (!success) {
      assert.equal(result.ok, false);
      assert.ok(result.error?.code && result.error?.message);
    }
    return result;
  }
  return { cli, requests, profile, server };
}

test("offline plan and finish --dry-run validate a receipt without contacting the lab or writing output", async t => {
  const { cli, requests, profile } = await fixture(t);
  const source = await fs.mkdtemp(path.join(os.tmpdir(), "cli 选图-"));
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  const file = "一张.png";
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
  const sha256 = createHash("sha256").update(image).digest("hex");
  const scenes = ["main", "sku", "detail"].map(kind => ({ name: kind, kind }));
  const recipe = { series: "试样", cargo_number: "X01", platform_id: "sample", title: "试样耳饰", scenes,
    styles: [{ sku_id: "S01", name: "花", size: "5cm", price: "1.00" }] };
  const manifest = { files: [{ file, sha256 }], tasks: scenes.map(({ name }) => ({
    id: name, scene: name, sku_id: "S01", status: "succeeded", file
  })) };
  const recipeFile = path.join(source, "制图方案.json");
  await Promise.all([
    fs.writeFile(path.join(source, file), image), fs.writeFile(recipeFile, JSON.stringify(recipe)),
    fs.writeFile(path.join(source, "制图清单.json"), JSON.stringify(manifest))
  ]);
  const args = ["--recipe", recipeFile, "--source", source];
  const [plan, dryRun] = await Promise.all([
    cli(["workflow", "plan", ...args]), cli(["workflow", "finish", ...args, "--dry-run"])
  ]);
  for (const result of [plan, dryRun]) {
    assert.equal(result.ok, true);
    assert.equal(result.data.credits, 0);
    assert.equal(result.data.sources, 1);
    assert.equal(result.data.outputs, 3);
    assert.deepEqual(result.data.sku_ids, ["S01"]);
    assert.match(result.data.digest, /^[a-f0-9]{64}$/);
  }
  assert.equal(plan.data.digest, dryRun.data.digest);
  assert.deepEqual(requests, []);
  assert.deepEqual(await fs.readdir(profile), []);
  assert.deepEqual((await fs.readdir(source)).sort(), [file, "制图方案.json", "制图清单.json"].sort());
});

test("CLI help and invalid paid workflow arguments never probe the backend", async t => {
  const { cli, requests, profile } = await fixture(t);
  for (const args of [["--help"], ["workflow", "run", "--help"]]) {
    const result = await cli(args);
    assert.equal(result.ok, true);
    assert.match(result.data.help, /workflow/);
  }
  const missing = await cli(["workflow", "run"], false);
  assert.equal(missing.error.code, "CLI_ARGUMENTS");
  assert.match(missing.error.message, /max-credits/);
  const extra = await cli(["workflow", "run", "--max-credits", "0", "--dry-run"], false);
  assert.equal(extra.error.code, "CLI_ARGUMENTS");
  assert.match(extra.error.message, /dry-run/);
  for (const args of [
    ["workflow", "finish", "--current", "--recipe", "unused.json"],
    ["workflow", "plan", "--max-credits", "10"],
    ["workflow", "run", "--max-credits", "0", "--max-credits", "90"],
    ["generate", "--max-credits", "90", "--dry-run"]
  ]) {
    assert.equal((await cli(args, false)).error.code, "CLI_ARGUMENTS");
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await fs.readdir(profile), []);
});

test("task status reports a structured failure when the isolated lab is stopped", async t => {
  const { cli, server, profile } = await fixture(t);
  await server[Symbol.asyncDispose]();
  const result = await cli(["task", "status"], false);
  assert.equal(result.error.code, "LAB_NOT_RUNNING");
  assert.match(result.error.message, /启动|后端|连接/);
  assert.deepEqual(await fs.readdir(profile), []);
});

test("legacy status and plan keep their flat JSON contracts", async t => {
  const body = { version: 3, request_key: "test-1", count: 1, max_credits: 10 };
  const state = { series: "试样", product: { version: 3 }, channel: false, units: 10, balance: 0,
    debits: { spent: 0 }, assembled: false,
    tasks: [{ id: "1-1", name: "花", sceneName: "正面", request_body: body, job: null }] };
  const { cli, requests } = await fixture(t, state);
  const [status, plan] = await Promise.all([cli(["status"]), cli(["plan"])]);
  for (const result of [status, plan]) {
    assert.equal(Object.hasOwn(result, "ok"), false);
    assert.equal(Object.hasOwn(result, "data"), false);
  }
  assert.equal(status.version, 3);
  assert.equal(status.tasks[0].status, "pending");
  assert.equal(status.debited, 0);
  assert.equal(plan.total_credits, 10);
  assert.equal(plan.series, "试样");
  assert.deepEqual(plan.bodies, [body]);
  assert.equal(plan.endpoint, "/api/v1/production/images/generate");
  assert.deepEqual(requests.sort(), ["GET /lab/ready", "GET /lab/ready", "GET /lab/state", "GET /lab/state"]);
  const [current, grouped] = await Promise.all([
    cli(["workflow", "plan", "--current"]), cli(["task", "status"])
  ]);
  assert.deepEqual(current.data, plan);
  assert.deepEqual(grouped.data, status);
  assert.ok(requests.every(r => r.startsWith("GET ")));
});

test("workflow run uses the reviewed budget and stable keys, resume and finish never submit generation", async t => {
  const body = { version: 1, request_key: "known-shot", count: 1, max_credits: 10 };
  const task = { id: "1-1", name: "花", sceneName: "正面", request_body: body, job: null };
  const state = { series: "测试", product: { version: 1 }, units: 10, balance: 10, channel: true,
    debits: { spent: 0 }, tasks: [task], assembled: false };
  const posts = [];
  const { cli } = await fixture(t, state, (url, input) => {
    posts.push([url, input]);
    if (url.endsWith("/generate")) {
      state.balance = 0;
      state.debits.spent = 10;
      task.job = { job_id:"img-1", status:"queued" };
      return task.job;
    }
    return { version:2 };
  });
  await cli(["workflow", "run", "--max-credits", "9"], false);
  assert.equal(posts.length, 0);
  const response = await cli(["workflow", "run", "--max-credits", "10"]);
  assert.equal(response.data.submitted[0].job_id, "img-1");
  const replay = await cli(["workflow", "run", "--max-credits", "10"]);
  assert.equal(replay.data.submitted.length, 0);
  task.job = { status:"failed", candidates:[{candidate_id:"img-1.1", can_resume_download:true}] };
  await cli(["image", "resume"]);
  task.job = { status:"succeeded" };
  await cli(["workflow", "finish", "--current"]);
  assert.deepEqual(posts, [
    ["/api/v1/production/images/generate", body],
    ["/api/v1/production/images/resume-download", {candidate_id:"img-1.1"}],
    ["/lab/assemble", {}]
  ]);
});
