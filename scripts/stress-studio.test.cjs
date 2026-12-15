"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const script = path.join(__dirname, "stress-studio.cjs");

// Run this separately from the normal unit suite so its timing isn't distorted by unrelated tests.
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-supervisor-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const token = "SENTINEL_DO_NOT_DISCLOSE";
  const config = path.join(dir, "existing.json");
  const original = JSON.stringify({ url: "invalid", token });
  await fs.writeFile(config, original);
  const env = { TMPDIR: dir, TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir,
    STARSPACE_URL: "invalid", STARSPACE_TOKEN: token, STARSPACE_CLI_CONFIG: config };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  async function run(entry, args = []) {
    const before = await fs.readdir(dir);
    const { code, stdout, stderr } = await new Promise(resolve => {
      execFile(process.execPath, [entry, ...args], { cwd: dir, env, windowsHide: true, timeout: 135000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    });
    assert.equal(stderr, "");
    assert.equal(stdout.trim().split(/\r?\n/).length, 1);
    assert.ok(!stdout.includes(token) && !stdout.includes(dir));
    assert.equal(await fs.readFile(config, "utf8"), original);
    assert.deepEqual((await fs.readdir(dir)).sort(), before.sort());
    const report = JSON.parse(stdout);
    assert.equal(code, report.ok ? 0 : 1);
    return report;
  }
  return { dir, run, token };
}

test("deployment stress rejects overrides and removes its private workspace even on startup failure", async t => {
  const { dir, run, token } = await fixture(t);
  assert.deepEqual(await run(script, ["--url", "invalid", "--token", token]), { ok: false, code: "NO_ARGUMENTS_ALLOWED" });
  const copy = path.join(dir, "standalone.cjs");
  await fs.copyFile(script, copy);
  const failed = await run(copy);
  assert.equal(failed.ok, false);
  assert.equal(failed.phase, "startup");
  assert.equal(failed.code, "MODULE_NOT_FOUND");
});

test("isolated Studio CLI stress validates queue capacity, identity, replay, billing, RPM and version conflicts", async t => {
  const { run } = await fixture(t);
  const report = await run(script);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.mode, "isolated-mock");
  assert.deepEqual(report.rpm, { allowed: 100, rejected: 1, otherTenantAllowed: true });
  assert.deepEqual(report.updates, { winners: 1, conflicts: 99, version: 2 });
  assert.equal(report.policy.provider_poll_ms, 1000);
  assert.equal(report.policy.testStartMs, 0);
  const queue = report.queue;
  assert.deepEqual([queue.active, queue.pending, queue.peak], [100, 1, 100]);
  assert.deepEqual([queue.submitted, queue.shaMatches, queue.ledgerEntries], [101, 101, 101]);
  assert.deepEqual([queue.pendingReplay, queue.completedReplay], [10, 101]);
  assert.ok(queue.fullMs <= queue.started101Ms && queue.started101Ms <= queue.drainMs);
});
