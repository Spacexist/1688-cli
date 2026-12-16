"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { ImageChannelScheduler } = require("../src/services/image-channel-scheduler");
const { ImageCpuPool } = require("../src/services/image-cpu-pool");
const { createCanvas } = require("@napi-rs/canvas");
const { setTimeout: delay } = require("node:timers/promises");
const { DiagnosticsService } = require("../src/services/diagnostics.service");
const { ChannelService } = require("../src/services/channel.service");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const candidate = (channel_id, max=40) => ({channel_id, image_max_concurrency:max,
  model:"offline", priority:100, url:"https://test.invalid", apikey:"must-never-appear"});
function setup(options={}) {
  const clock = {now:0, memory:0.5, cpu:0.1};
  const scheduler = new ImageChannelScheduler({now:()=>clock.now, resources:()=>clock,...options});
  const state = id => scheduler.snapshot().channels.find(c=>c.channel_id===id);
  return {scheduler,clock,state};
}

test("a saturated healthy channel expands up to its own ceiling, even while another channel cools",async()=>{
  const {scheduler,clock,state}=setup();
  const a=candidate(1,20), b=candidate(2,18);
  const first=await scheduler.acquire([a]);
  first.pressure("429",3000);
  first.pressure("429",1500);
  assert.equal(state(1).limit,8);
  assert.equal(state(1).cooldown_ms,3000);
  const jobs=Array.from({length:30},()=>scheduler.acquire([a,b]));
  assert.equal(state(2).active,16);
  assert.equal(scheduler.snapshot().pending,14);
  for(const job of jobs) {
    const lease=await job;
    assert.equal(lease.index,1);
    lease.release(true);
  }
  assert.equal(state(2).limit,18);
  assert.equal(state(2).reductions,0);
  assert.equal(state(1).active,1);
  first.release(true);
  first.release();
  assert.equal(state(1).active,0);
  const later=scheduler.acquire([a]);
  clock.now=3000;
  scheduler.pump();
  (await later).release(true);
  for(let i=0;i<7;i++) (await scheduler.acquire([a])).release(true);
  assert.equal(state(1).limit,10);
  assert.equal(scheduler.timer,null);
  assert.doesNotMatch(JSON.stringify(scheduler.snapshot()),/must-never|test.invalid/);
});

test("two nearby failures reduce admission once, never interrupt active work or switch tiers",async()=>{
  const {scheduler,state}=setup();
  const a=candidate(1,4);
  const slots=await Promise.all(Array.from({length:4},()=>scheduler.acquire([a])));
  slots[0].pressure("network");
  assert.equal(state(1).limit,4);
  slots[1].pressure("upstream");
  slots[2].pressure("network");
  assert.equal(state(1).limit,2);
  assert.equal(state(1).active,4);
  const waiting=scheduler.acquire([a,{...candidate(2),model:"unrelated"},{...candidate(3),priority:1}]);
  slots[0].release();slots[1].release();
  assert.equal(scheduler.snapshot().pending,1);
  slots[2].release();
  const resumed=await waiting;
  assert.equal(resumed.index,0);
  slots[3].release(true);
  resumed.release(true);
  assert.equal(state(1).active,0);
});

test("memory guard pauses new jobs, allows release and recovers without a new request",async()=>{
  let high=true;
  const {scheduler}=setup({resources:()=>({cpu:0.1,memory:high?0.92:0.5}),now:Date.now});
  const waiting=scheduler.acquire([candidate(1)]);
  assert.equal(scheduler.snapshot().pending,1);
  assert.equal(scheduler.snapshot().paused,true);
  high=false;
  (await waiting).release(true);
  assert.equal(scheduler.timer,null);
});

test("CPU and memory pressure reduce capacity without interrupting existing work",async()=>{
  const {clock,scheduler,state}=setup();
  const active=await scheduler.acquire([candidate(1)]);
  clock.cpu=0.93;
  scheduler.pump();
  assert.equal(state(1).limit,8);
  clock.now=6000;clock.cpu=0.1;clock.memory=0.86;
  scheduler.pump();
  assert.equal(state(1).limit,4);
  assert.equal(state(1).active,1);
  active.release(true);
  assert.equal(state(1).active,0);
});

test("abort and queued deadline clean up without another submit",async()=>{
  const {scheduler,clock,state}=setup({maxWaitMs:50});
  const channel=candidate(1,1);
  const first=await scheduler.acquire([channel]);
  const ctrl=new AbortController();
  const abort=scheduler.acquire([channel],ctrl.signal);
  ctrl.abort();
  await assert.rejects(abort,{code:"IMAGE_TASK_CANCELLED",submissionNotSent:true});
  const expired=scheduler.acquire([channel]);
  clock.now=51;
  scheduler.pump();
  await assert.rejects(expired,{code:"PROVIDER_SUBMISSION_NOT_SENT",submissionNotSent:true});
  first.release();
  assert.equal(scheduler.snapshot().pending,0);
  assert.equal(state(1).active,0);
  assert.equal(scheduler.timer,null);
});

test("channel ceilings persist, validate, support hot edits and preserve unfinished leases",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"channel-limit-"));
  const db=openSqliteDatabase(path.join(dir,"settings.db"));
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const {scheduler,state}=setup();
  const service=new ChannelService({db,encryptionMasterKey:randomUUID()});
  service.imageScheduler=scheduler;
  const cfg={kind:"image",model:"offline",baseurl:"https://example.invalid",name:"test",apikey:randomUUID()};
  const {id}=service.saveChannel(null,{...cfg,image_max_concurrency:3});
  assert.equal(service.saveChannel(id,cfg).image_max_concurrency,3);
  for (const n of [0,1.5,501]) assert.throws(()=>service.saveChannel(id,{...cfg,image_max_concurrency:n}),{code:"INVALID_IMAGE_CONCURRENCY"});
  const candidates=service.getExecutionCandidates("image");
  assert.equal(candidates[0].image_max_concurrency,3);
  const leases=await Promise.all([scheduler.acquire(candidates),scheduler.acquire(candidates)]);
  service.saveChannel(id,{...cfg,image_max_concurrency:1});
  assert.equal(state(id).limit,1);
  assert.equal(state(id).active,2);
  const waiting=scheduler.acquire(service.getExecutionCandidates("image"));
  assert.equal(scheduler.snapshot().pending,1);
  service.saveChannel(id,{...cfg,image_max_concurrency:3});
  (await waiting).release();
  assert.equal(state(id).peak,3);
  for(const lease of leases) lease.release();
  assert.equal(state(id).active,0);
});

test("a large queue snapshot waits for drain, coalesces to the latest and frees listeners on close",()=>{
  const d=new DiagnosticsService();
  const res=new EventEmitter(),req=new EventEmitter();
  const writes=[];
  res.writeHead=()=>{};
  res.destroy=()=>assert.fail("queue must survive transient backpressure");
  res.write=data=>{writes.push(data);return writes.length!==2;};
  d.connectQueue(req,res);
  d.broadcastQueue();
  d.broadcastQueue();
  assert.equal(writes.length,2);
  res.emit("drain");
  assert.equal(writes.length,3);
  assert.match(writes[2],/"event_id":2/);
  res.emit("close");
  assert.equal(d.queueClients.length,0);
  assert.equal(res.listenerCount("drain"),0);
});

test("image workers expand on demand, retire only when idle and grow again",async t=>{
  const pool=new ImageCpuPool({size:2,idle_ms:100});
  t.after(()=>pool.close());
  const png=createCanvas(96,96).encodeSync("png");
  for (let round=0;round<2;round++) {
    const tasks=[pool.inspect(png),pool.inspect(png)];
    await Promise.all(tasks);
    assert.equal(pool.getSnapshot().workers,2);
    for(let i=0;i<50 && pool.getSnapshot().workers===2;i++) await delay(10);
    assert.equal(pool.getSnapshot().workers,1);
    assert.equal(pool.getSnapshot().worker_restarts,0);
  }
});
