"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { TubaAsyncImageService, PROVIDER_TIMEOUT_MS } = require("../src/services/tuba-async-image.service");
const { BillableOperation, isUncertainPaidFailure } = require("../src/services/billable-operation");

const endpoint = "https://image.invalid/v1/images/edits";
const image = "https://cdn.invalid/fixture.png";
const success = () => Response.json({ data: [{ url: image }] });
const message = "Client network socket disconnected before secure TLS connection was established";
function reset(text = message, code = "ECONNRESET", extra = {}) {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(text), { code }, extra) });
}

// No global fetch patch, sockets, real timers for backoff or product storage.
function fixture(reply, overrides = {}) {
  let now = 0;
  const requests = [], delays = [], states = [], events = [];
  const service = new TubaAsyncImageService({
    now: () => now,
    wait: async ms => { delays.push(ms); now += ms; },
    fetch: async (url, init) => {
      requests.push({ url, ...init, time: now });
      return reply(requests.length, init);
    },
    ...overrides
  });
  const options = { endpoint, protocolMode: "tuba_async", apiKey: "offline-test", body: { prompt: "fixture" },
    onState: state => states.push(state), onFailure: event => events.push(event) };
  return { service, requests, delays, states, events, options, run: patch => service.generate({ ...options, ...patch }) };
}

test("only a pre-TLS fetch reset can retry multipart POST, followed by ordinary GET polling", async () => {
  const f = fixture(n => {
    if (n <= 2) throw reset();
    return n === 3 ? Response.json({ task_id: "fixture-1", status: "queued" })
      : Response.json({ task_id: "fixture-1", status: "completed", image_url: image });
  });
  const body = new FormData();
  body.append("image", new Blob(["offline"]), "fixture.png");
  assert.equal(await f.run({ body }), image);
  assert.deepEqual(f.requests.map(r => r.method), ["POST", "POST", "POST", "GET"]);
  assert.ok(f.requests.slice(0,3).every(r => r.body === body && r.url === endpoint && r.redirect === "error"));
  assert.equal(body.getAll("image").length, 1);
  assert.deepEqual(f.states.map(s => s.provider_status), ["submitting", "queued", "completed"]);
  assert.deepEqual(f.events.map(e => e.attempt), [1, 2]);
  assert.ok(f.delays[0] >= 500 && f.delays[0] < 750 && f.delays[1] >= 1500 && f.delays[1] < 2250);
  assert.equal(f.service.origins.size, 0);
});

test("three handshake resets are definitively unsent and eligible for the existing refund path", async () => {
  const f = fixture(() => { throw reset(); });
  const refunds = [];
  const billing = new BillableOperation({ refundCredits: (...args) => refunds.push(args) });
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, "PROVIDER_SUBMISSION_NOT_SENT");
    assert.equal(error.submissionNotSent, true);
    assert.equal(error.http_status, 0);
    assert.equal(isUncertainPaidFailure(error), false);
    billing.refundFailure(17, error);
    return true;
  });
  assert.deepEqual(refunds, [[17,"PROVIDER_SUBMISSION_NOT_SENT"]]);
  assert.equal(f.states.at(-1).provider_status, "failed");
  assert.deepEqual(f.events.map(e=>e.attempt), [1, 2, 3]);
  assert.equal(f.requests.length, 3);
  assert.equal(f.delays.length, 2);
  assert.equal(f.service.origins.size, 0);
});

test("ambiguous, sent, HTTP and response-body failures never replay a paid submission", async () => {
  for (const error of [
    reset("read ECONNRESET"), reset(message, "ETIMEDOUT"), reset(message + " extra"),
    reset(message, "ECONNRESET", { bytesWritten: 27 }), reset(message, "ECONNRESET", { statusCode: 503 }),
    reset(message, "ECONNRESET", { headersSent: true }), reset(message, "ECONNRESET", { provider_task_id: "abc" }),
    new DOMException(message, "TimeoutError"), new TypeError("fetch failed"), new Error(message)
  ]) {
    const f = fixture(() => { throw error; });
    await assert.rejects(f.run(), { code: "PROVIDER_SUBMISSION_UNKNOWN" });
    assert.equal(f.requests.length, 1);
    assert.equal(f.states.at(-1).provider_status, "submission_unknown");
  }
  const plain = fixture(() => { throw reset(); });
  await assert.rejects(plain.run({endpoint:endpoint.replace("https:", "http:")}), {code:"PROVIDER_SUBMISSION_UNKNOWN"});
  assert.equal(plain.requests.length, 1);
  const reading = fixture(() => ({ok: true, status: 200, headers:new Headers(), text:async()=>{ throw reset(); }}));
  await assert.rejects(reading.run(), { code:"PROVIDER_SUBMISSION_UNKNOWN", http_status: 200 });
  assert.equal(reading.requests.length, 1);
  const mixed = fixture(n => { throw n === 1 ? reset() : reset("socket hang up"); });
  await assert.rejects(mixed.run(), {code:"PROVIDER_SUBMISSION_UNKNOWN"});
  assert.equal(mixed.requests.length, 2);
  for (const status of [408,429,500,502,503]) {
    const f = fixture(() => Response.json({ error: {message} }, { status, headers: {"retry-after":"2"} }));
    await assert.rejects(f.run(), {code:"PROVIDER_HTTP_"+status});
    assert.equal(f.requests.length,1);
    if (status === 429) assert.equal(f.service.cooldowns.size,1);
  }
});

test("all attempts consume rate allowance and share the original deadline and cancellation", async () => {
  const limited = fixture(n => { if (n === 1) throw reset(); return success(); });
  assert.equal(await limited.run({submitRpm:1}),image);
  assert.ok(limited.requests[1].time >= 60000);
  let now = 0;
  const late = fixture(() => { now=PROVIDER_TIMEOUT_MS-1; throw reset(); }, {now:()=>now});
  await assert.rejects(late.run(), {code:"PROVIDER_SUBMISSION_NOT_SENT"});
  assert.equal(late.requests.length,1);
  assert.equal(late.delays.length,0);
  const controller = new AbortController();
  const cancelled = fixture(() => { throw reset(); }, {wait:async()=>controller.abort()});
  await assert.rejects(cancelled.run({signal:controller.signal}), {code:"IMAGE_TASK_CANCELLED"});
  assert.equal(cancelled.requests.length,1);
  assert.equal(cancelled.service.origins.size,0);
});

test("short requests share an origin limit, other origins progress and cancelled waiters do not submit", async () => {
  let release;
  const blocked = new Promise(resolve=>{release=resolve;});
  const f = fixture(async n => {
    if (n <= 16) await blocked;
    return success();
  });
  const inFlight=Array.from({length:17},()=>f.run());
  const controller = new AbortController();
  const cancelled=f.run({signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.requests.length,16);
  controller.abort();
  await assert.rejects(cancelled,{code:"IMAGE_TASK_CANCELLED"});
  assert.equal(await f.run({endpoint:endpoint.replace("image.invalid","other.invalid")}),image);
  release();
  assert.equal((await Promise.all(inFlight)).length,17);
  assert.equal(f.requests.length,18);
  assert.equal(f.service.origins.size,0);
});

test("auto async submissions share the origin pool with explicit modes and release all slots", async () => {
  const gate = Promise.withResolvers();
  const f = fixture(async () => { await gate.promise; return success(); });
  const modes = ["auto", undefined, " NEWAPI_ASYNC ", "tuba_async", "newapi_async"];
  const pending = Array.from({length:40}, (_,i) => f.run({protocolMode:modes[i % modes.length]}));
  const controller = new AbortController();
  const cancelled = f.run({protocolMode:"auto",signal:controller.signal});
  const all = Promise.allSettled([...pending,cancelled]);
  await new Promise(resolve => setImmediate(resolve));
  const peak = f.requests.length;
  controller.abort();
  gate.resolve();
  const results = await all;
  assert.equal(peak,16);
  assert.equal(results.pop().reason?.code,"IMAGE_TASK_CANCELLED");
  assert.ok(results.every(result => result.status === "fulfilled" && result.value === image));
  assert.equal(f.requests.length,40);
  assert.ok(f.requests.every(r => JSON.parse(r.body).async === true));
  assert.equal(f.service.origins.size,0);
  assert.equal(f.service.responseReads,0);
  assert.equal(f.service.responseWaiters.length,0);
});

test("synchronous generation stays outside the short async transport pool", async () => {
  const f = fixture(() => {
    assert.equal(f.service.origins.size,0);
    return success();
  });
  for (const options of [{protocolMode:"openai_sync"},
    {protocolMode:"auto",endpoint:"https://api.openai.com/v1/images/edits"}]) {
    assert.equal(await f.run(options),image);
    assert.equal(JSON.parse(f.requests.at(-1).body).async,undefined);
  }
});

test("a reset during GET poll uses polling backoff only and never resubmits", async () => {
  const f = fixture(n => {
    if (n === 1) return Response.json({ task_id: "job", status: "queued" });
    if (n === 2) throw reset();
    return Response.json({ task_id: "job", status: "completed", image_url: image });
  });
  assert.equal(await f.run({pollIntervalMs: 1000}),image);
  assert.deepEqual(f.requests.map(r=>r.method),["POST","GET","GET"]);
  assert.deepEqual(f.delays,[1000,2000]);
  assert.deepEqual(f.events.map(e=>e.stage),["provider_poll"]);
});

test("a stricter rate window after a pre-TLS reset cannot trigger a late POST or an uncertain debit", async () => {
  let f;
  f = fixture((n, init) => {
    const key = f.service.rateKey(endpoint, init, f.options);
    f.service.cooldowns.set(key, PROVIDER_TIMEOUT_MS + 10000);
    throw reset();
  });
  await assert.rejects(f.run(), {code:"PROVIDER_SUBMISSION_NOT_SENT", submissionNotSent:true, provider_status:"failed"});
  assert.equal(f.requests.length,1);
  assert.equal(f.service.origins.size,0);
});
