/** Public request timings and independent tenant rate budgets; never contains automation rules. */
(function install(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FashionClipApiPolicy = api;
})(globalThis, function () {
  const FIELDS = {
    extension_poll_ms: [200, 100, 60000, "扩展查进度间隔（毫秒）"],
    studio_poll_ms: [3000, 500, 60000, "工作台统一查进度间隔（毫秒）"],
    hidden_poll_ms: [15000, 1000, 300000, "后台页面查进度间隔（毫秒）"],
    retry_base_ms: [2000, 500, 60000, "查询失败首次等待（毫秒）"],
    retry_max_ms: [60000, 1000, 600000, "查询失败最长退避（毫秒）"],
    canvas_save_ms: [1200, 250, 30000, "画布修改后保存等待（毫秒）"],
    realtime_debounce_ms: [500, 100, 10000, "商品通知合并等待（毫秒）"],
    provider_poll_ms: [6000, 1000, 60000, "生图上游查询间隔（毫秒）"],
    provider_poll_max_ms: [30000, 1000, 300000, "生图上游查询最长退避（毫秒）"],
    provider_submit_rpm: [0, 0, 100000, "同一上游 Key 的提交额度（0 不另设上限）"],
    provider_status_rpm: [0, 0, 100000, "同一上游 Key 的查询额度（0 不另设上限）"],
    status_rpm: [600, 0, 100000, "任务进度额度（次每分钟，0 继承套餐）"],
    read_rpm: [0, 0, 100000, "普通读取额度（次每分钟，0 继承套餐）"],
    collection_rpm: [0, 0, 100000, "采集和保存额度（次每分钟，0 继承套餐）"],
    model_rpm: [0, 0, 100000, "模型提交额度（次每分钟，0 继承套餐）"],
    automation_rpm: [120, 0, 100000, "点击规划额度（次每分钟，0 继承套餐）"],
    automation_plan_ttl_ms: [4000, 500, 15000, "点击计划有效时间（毫秒）"],
    automation_max_nodes: [1200, 50, 5000, "一次点击规划最多采样节点"],
    policy_refresh_ms: [60000, 5000, 300000, "客户端配置刷新间隔（毫秒）"]
  };
  const DEFAULTS = Object.freeze(Object.fromEntries(Object.entries(FIELDS).map(([key, value]) => [key, value[0]])));
  function normalize(input, current = DEFAULTS, strict = false) {
    const next = {};
    for (const [key, [fallback, min, max, label]] of Object.entries(FIELDS)) {
      const raw = input?.[key] ?? current?.[key] ?? fallback;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < min || value > max) {
        if (strict) throw Object.assign(new Error(label + "超出范围：" + min + " 至 " + max), { statusCode: 400, code: "INVALID_API_POLICY" });
        next[key] = fallback;
      } else next[key] = value;
    }
    if (next.retry_max_ms < next.retry_base_ms || next.provider_poll_max_ms < next.provider_poll_ms) {
      if (strict) throw Object.assign(new Error("最长等待时间不能小于基础间隔。"), { statusCode: 400, code: "INVALID_API_POLICY" });
      next.retry_max_ms = Math.max(next.retry_max_ms, next.retry_base_ms);
      next.provider_poll_max_ms = Math.max(next.provider_poll_max_ms, next.provider_poll_ms);
    }
    return next;
  }
  function category(method, pathname) {
    const path = String(pathname || "").split("?")[0].replace(/^\/api\/v1/, "");
    const verb = String(method || "GET").toUpperCase();
    if (path.startsWith("/automation/target-plans")) return "automation";
    if (path === "/toolbox/batches/status" || (verb === "GET" && /^\/(?:toolbox\/batches|images\/direct-tasks|scoring\/batches)(?:\/|$)/.test(path))
      || /^\/scoring\/batches\/[^/]+\/(?:sync|ack|cancel)$/.test(path)) return "status";
    if (verb === "GET" || path === "/toolbox/compliance/check") return "read";
    if (/^\/(?:scoring|images\/(?:edits|direct-tasks)|toolbox\/(?:brief|listing|batches|compliance\/rewrite))/.test(path)
      || /\/studio\/canvases\/.+\/runs$/.test(path)) return "model";
    return "collection";
  }
  return Object.freeze({ FIELDS, DEFAULTS, normalize, category });
});
