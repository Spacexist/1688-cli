/** One scheduled refresh for all watched task IDs, with bounded batches and cancellable generations. */
export function createTaskPoller({ request, policy = () => ({}), hidden = () => false, warn = () => {},
  schedule = setTimeout, unschedule = clearTimeout }) {
  const entries = new Map(), terminal = new Set(["succeeded", "partial", "failed", "interrupted", "cancelled"]);
  let timer = null, running = false, generation = 0, failures = 0;
  function later(ms) { if (timer !== null) unschedule(timer); if (entries.size) timer = schedule(poll, ms); }
  async function poll() {
    timer = null;
    if (running || !entries.size) return;
    running = true;
    const epoch = generation, selected = [...entries.entries()];
    let delay = hidden() ? (policy().hidden_poll_ms || 15000) : (policy().studio_poll_ms || 3000);
    try {
      for (let offset = 0; offset < selected.length; offset += 200) {
        const chunk = selected.slice(offset, offset + 200), result = await request(chunk.map(([id]) => id));
        if (epoch !== generation) return;
        const tasks = new Map((result.tasks || []).map(task => [task.id, task]));
        const missing = new Set(result.missing_ids || []);
        for (const [id, entry] of chunk) {
          if (entries.get(id) !== entry) continue;
          const task = tasks.get(id);
          if (!task) {
            if (missing.has(id)) { entries.delete(id); entry.reject(Object.assign(new Error("任务已不存在。"), { status: 404 })); }
            continue;
          }
          for (const listener of entry.listeners) { try { listener(task); } catch (error) { warn(error.message); } }
          if (terminal.has(task.status)) { entries.delete(id); entry.resolve(task); }
        }
      }
      failures = 0;
    } catch (error) {
      if (epoch !== generation) return;
      if ([401, 403, 404].includes(error.status)) {
        for (const entry of entries.values()) entry.reject(error);
        entries.clear();
      } else {
        if (!failures) warn("任务进度暂时无法读取，正在等待恢复；请勿重复提交。");
        failures++;
        delay = Math.max(Number(error.retryAfterMs) || Number(error.details?.retry_after_seconds || 0) * 1000,
          Math.min(policy().retry_max_ms || 60000, (policy().retry_base_ms || 2000) * 2 ** Math.min(failures - 1, 10)));
      }
    } finally {
      if (epoch === generation) { running = false; later(delay); }
    }
  }
  return {
    watch(id, listener) {
      let entry = entries.get(id);
      if (!entry) {
        entry = { listeners: new Set() };
        entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
        entries.set(id, entry);
      }
      if (typeof listener === "function") entry.listeners.add(listener);
      if (timer === null && !running) later(0);
      return entry.promise;
    },
    stop() {
      generation++; running = false; failures = 0;
      if (timer !== null) unschedule(timer);
      timer = null;
      for (const entry of entries.values()) entry.resolve(null);
      entries.clear();
    }
  };
}
