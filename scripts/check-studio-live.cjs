#!/usr/bin/env node
"use strict";

// node scripts/check-studio-live.cjs https://host [--load]
// Public GETs only. No application config, login, redirects, retries, asset downloads or response logging.
const https = require("node:https");
const { setTimeout: wait } = require("node:timers/promises");

const READY = "/api/v1/health/ready";
const MANIFEST = "/cli/manifest.json";
const PAGES = { "/studio": "/src/studio/main.js", "/overview": "/src/overview/main.js", "/spacexist": "/spacexist/admin.js", "/": "/src/download.js" };
// A manual rollback may target a release from before the extension rail existed.
const verifyPanels = !/^[a-f0-9]{40}$/.test(process.env.ROLLBACK || "");
const CLIENT_MODULES = {
  "/src/studio/shop-panels.js":"installShopPanels",
  "/src/studio/listing.js":"installListing",
  "/src/studio/operations.js":"setupOperations",
  "/src/studio/shop-matrix.js":"setupMatrix",
  "/src/ali1688/matrix.js":"renderComparison",
  "/shop-panels.css":".fc-rail-btn"
};
const LEVELS = [1, 10, 25, 50, 100];
const TIMEOUT_MS = 12000;
const PAUSE_MS = 3000;

function options(args) {
  const load = args.includes("--load");
  const [raw] = args.filter(arg => arg !== "--load");
  // Check before URL normalization so an empty userinfo, encoded path or "/.." cannot disappear.
  if (args.length !== (load ? 2 : 1) || !raw ||
      !/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\/?$/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !url.hostname || url.port === "0" || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return { origin: url.origin, load };
  } catch { return null; }
}

function valid(route, type, text) {
  if (Object.hasOwn(CLIENT_MODULES,route)) {
    const validType = route.endsWith(".css") ? type === "text/css" : /^(text|application)\/javascript$/.test(type);
    return validType && text.includes(CLIENT_MODULES[route]);
  }
  if (verifyPanels && route === "/studio" && (!text.includes('id="shopRail"') || !text.includes('/shop-panels.css'))) return false;
  if (Object.hasOwn(PAGES, route)) {
    return type === "text/html" && /<html\b/i.test(text) && text.includes(PAGES[route]);
  }
  if (type !== "application/json") return false;
  let value;
  try { value = JSON.parse(text); } catch { return false; }
  if (route === READY) return value?.ok === true && value.data?.db_ok === true
    && value.data.service === "starspace-workbench-api";
  return route === MANIFEST && value?.name === "starspace-studio-cli" && typeof value.version === "string"
    && value.version.length > 0 && value.entry === "cli/portable.cjs" && value.download === "/cli/starspace.tgz"
    && value.instructions === "/cli/agent.md" && Number.isSafeInteger(value.size) && value.size > 0
    && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/i.test(value.sha256);
}

async function probe(origin, route, agent) {
  const start = performance.now();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let status = 0;
  const result = code => ({ path: route, ok: !code, status, ms: Math.round(performance.now() - start), code });
  try {
    // A private Agent avoids inheriting proxy credentials. Nothing in a response becomes a request URL.
    const response = await new Promise((resolve, reject) => {
      https.get(new URL(route, origin), {
        agent, signal, rejectUnauthorized: true,
        headers: { Accept: Object.hasOwn(CLIENT_MODULES,route) ? "*/*" : Object.hasOwn(PAGES, route) ? "text/html" : "application/json",
          "Accept-Encoding": "identity", "Cache-Control": "no-cache" }
      }, resolve).once("error", reject);
    });
    status = response.statusCode;
    if (status !== 200) {
      response.destroy();
      return result(status >= 300 && status < 400 ? "REDIRECT" : "HTTP_" + status);
    }
    const limit = Object.hasOwn(CLIENT_MODULES,route) || Object.hasOwn(PAGES, route) ? 1024 * 1024 : 32768;
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) return result("BODY_TOO_LARGE");
      chunks.push(chunk);
    }
    const type = String(response.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    return result(valid(route, type, Buffer.concat(chunks).toString("utf8")) ? undefined : "UNEXPECTED_CONTENT");
  } catch (error) {
    if (signal.aborted || error.code === "ETIMEDOUT") return result("TIMEOUT");
    return result(/CERT|TLS|SSL|SELF_SIGNED|VERIFY|ISSUER/.test(error.code || "") ? "TLS_ERROR" : "CONNECTION_ERROR");
  }
}

function summary(batch) {
  const sorted = batch.map(row => row.ms).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(p * sorted.length) - 1];
  const counts = {};
  for (const row of batch) {
    const key = row.ok ? "200" : row.code;
    counts[key] = (counts[key] || 0) + 1;
  }
  return { concurrency: batch.length, ok: batch.every(row => row.ok), counts,
    p50Ms: percentile(0.50), p95Ms: percentile(0.95) };
}

async function main() {
  const config = options(process.argv.slice(2));
  if (!config) return { ok: false, code: "EXPECTED_HTTPS_ORIGIN_AND_OPTIONAL_LOAD" };
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return { ok: false, code: "TLS_VERIFICATION_DISABLED" };
  const agent = new https.Agent({ keepAlive: true, maxSockets: 100, maxFreeSockets: 100, rejectUnauthorized: true });
  const checks = [], load = [];
  try {
    for (const route of [READY, "/studio", "/spacexist", MANIFEST, "/", "/overview", ...(verifyPanels ? Object.keys(CLIENT_MODULES) : [])]) {
      const row = await probe(config.origin, route, agent);
      checks.push(row);
      if (row.status === 429 || row.status >= 500 || row.status === 0) break;
    }
    if (config.load) {
      // The initial readiness GET is the one-request level. Do not repeat it.
      load.push(summary([checks[0]]));
      if (checks.every(row => row.ok)) {
        for (const concurrency of LEVELS.slice(1)) {
          await wait(PAUSE_MS);
          const batch = await Promise.all(Array.from({ length: concurrency }, () => probe(config.origin, READY, agent)));
          const stats = summary(batch);
          load.push(stats);
          if (!stats.ok) break;
        }
      }
    }
    return { ok: checks.every(row => row.ok) && load.every(row => row.ok), checks, load };
  } finally {
    agent.destroy();
  }
}

main().catch(() => ({ ok: false, code: "PROBE_ERROR" })).then(report => {
  process.stdout.write(JSON.stringify(report) + "\n");
  process.exitCode = report.ok ? 0 : 1;
});
