"use strict";

const os = require("node:os");

const DEFAULT_CEILING = 100;
const INITIAL = 16;
const SAMPLE_MS = 1000;

// Cache OS measurements. Queue events can occur thousands of times per second.
function resourceReader() {
  let last, previous;
  return now => {
    if (last && now - last.at < SAMPLE_MS) return last;
    const mem = os.totalmem(), available = os.freemem();
    const constrained = process.constrainedMemory?.() || 0;
    const memory = Math.max(1 - available / mem,
      constrained > 0 && constrained < mem ? process.memoryUsage.rss() / constrained : 0);
    let total = 0, idle = 0;
    for (const {times} of os.cpus()) {
      idle += times.idle;
      total += Object.values(times).reduce((sum, n) => sum + n, 0);
    }
    const cpu = previous && total > previous.total ? 1 - (idle - previous.idle) / (total - previous.total) : 0;
    previous = {idle,total};
    last = {at:now, cpu, memory};
    return last;
  };
}

function notStarted(cancelled) {
  return Object.assign(new Error(cancelled ? "图片任务已取消。" : "等待渠道容量超时，未提交生图。"), {
    code:cancelled ? "IMAGE_TASK_CANCELLED" : "PROVIDER_SUBMISSION_NOT_SENT",
    statusCode:cancelled ? 409 : 503, submissionNotSent:true
  });
}

// One lease per generation, including its polls. No request body or key is kept
// in channel state. The HTTP origin cap and the per-key RPM budgets still apply.
class ImageChannelScheduler {
  constructor({now = Date.now, resources = resourceReader(), maxWaitMs = 600000, onChange} = {}) {
    this.now = now;
    this.resources = resources;
    this.maxWaitMs = maxWaitMs;
    this.onChange = onChange;
    this.channels = new Map();
    this.waiting = new Set();
    this.timer = null;
  }

  configure(id, ceiling = DEFAULT_CEILING) {
    const max = Math.max(1, Math.min(500, Math.floor(Number(ceiling) || DEFAULT_CEILING)));
    let state = this.channels.get(id);
    if (!state) {
      state = {id, max, limit:Math.min(INITIAL,max), active:0, peak:0, wins:0, cooldown:0,
        lastDrop:-Infinity, drops:0, increases:0, reason:"initial", failures:0, lastFailure:-Infinity};
      this.channels.set(id,state);
    } else if (state.max !== max) {
      const restore = max > state.max && state.limit === state.max && this.now() >= state.cooldown;
      state.max = max;
      state.limit = Math.min(restore ? Math.max(state.limit,INITIAL) : state.limit,max);
      state.reason = "configured";
      this.pump();
    }
    return state;
  }

  acquire(candidates, signal) {
    if (signal?.aborted) return Promise.reject(notStarted(true));
    // Preserve the channel service's weighted order. Never overflow to a
    // different model or a lower priority tier just because a slot is busy.
    const first = candidates[0];
    const options = [];
    candidates.forEach((c,index) => {
      if (index && (c.is_cooling_down || c.priority !== first.priority || c.model !== first.model)) return;
      const state = this.channels.get(c.channel_id || null) || this.configure(c.channel_id || null,c.image_max_concurrency);
      options.push({state,index});
    });
    return new Promise((resolve,reject) => {
      const entry = {options, deadline:this.now()+this.maxWaitMs, resolve, reject, signal};
      entry.abort = () => {
        if (this.waiting.delete(entry)) {
          reject(notStarted(true));
          this.pump();
        }
      };
      this.waiting.add(entry);
      signal?.addEventListener("abort",entry.abort,{once:true});
      this.pump();
    });
  }

  pump() {
    clearTimeout(this.timer);
    this.timer = null;
    const now = this.now();
    const {memory,cpu} = this.resources(now);
    const paused = memory >= 0.90;
    if (memory >= 0.8 || cpu >= 0.9) {
      for (const s of this.channels.values()) {
        if (s.active && now - s.lastDrop >= 5000) this.reduce(s,now,memory >= 0.8 ? "memory" : "cpu");
      }
    }
    let wake = Infinity;
    for (const e of this.waiting) {
      const expired = now >= e.deadline;
      const choice = !paused && e.options.find(({state:s}) => s.active < s.limit && now >= s.cooldown);
      if (!expired && !choice) {
        wake = Math.min(wake,e.deadline,now + SAMPLE_MS);
        for (const {state:s} of e.options) if (s.cooldown > now) wake = Math.min(wake,s.cooldown);
        continue;
      }
      this.waiting.delete(e);
      e.signal?.removeEventListener("abort",e.abort);
      if (expired) e.reject(notStarted(false));
      else e.resolve(this.lease(choice.state,choice.index));
    }
    if (this.waiting.size) this.timer = setTimeout(()=>this.pump(), Math.max(1,wake-now));
    try { this.onChange?.(); } catch { /* Monitoring cannot change a paid request outcome. */ }
  }

  reduce(s,now,reason) {
    s.wins = 0;
    s.reason = reason;
    // Simultaneous failures from one wave should not divide the limit repeatedly.
    if (now - s.lastDrop < SAMPLE_MS) return;
    s.lastDrop = now;
    s.limit = Math.max(1,Math.floor(s.limit / 2));
    s.drops++;
  }

  lease(s,index) {
    s.active++;
    s.peak = Math.max(s.peak,s.active);
    const epoch = s.drops;
    let released = false, degraded = false;
    return {
      index,
      pressure:(reason,retryMs=0) => {
        if (released) return;
        degraded = true;
        const now = this.now();
        s.wins = 0;
        s.failures = now - s.lastFailure <= 5000 ? s.failures+1 : 1;
        s.lastFailure = now;
        if (reason === "429" || s.failures >= 2) {
          this.reduce(s,now,reason);
          if (reason === "429") s.cooldown = Math.max(s.cooldown,now+Math.max(1000,retryMs));
          this.pump();
        }
      },
      release:(ok=false) => {
        if (released) return;
        released = true;
        const now = this.now();
        const {memory,cpu} = this.resources(now);
        const saturated = s.active >= s.limit || s.limit < Math.min(INITIAL,s.max);
        s.active--;
        if (!ok || degraded) s.wins = 0;
        else if (epoch === s.drops && now >= s.cooldown && cpu < 0.8 && memory < 0.8) {
          s.failures = 0;
          if (saturated && s.limit < s.max && ++s.wins >= Math.min(8,s.limit+1)) {
            s.limit = Math.min(s.max,s.limit + Math.max(1,Math.floor(s.limit/4)));
            s.wins = 0;
            s.increases++;
            s.reason = "healthy";
          }
        }
        this.pump();
      }
    };
  }

  snapshot() {
    const now = this.now();
    const {memory,cpu} = this.resources(now);
    return {
      pending:this.waiting.size, paused:memory>=0.90, memory_percent:Math.round(memory*100), cpu_percent:Math.round(cpu*100),
      channels:Array.from(this.channels.values(),s=>({
        channel_id:s.id, active:s.active, limit:s.limit, ceiling:s.max, peak:s.peak,
        reductions:s.drops, increases:s.increases, reason:s.reason, cooldown_ms:Math.max(0,s.cooldown-now)
      }))
    };
  }
}

module.exports = {ImageChannelScheduler, DEFAULT_CEILING};
