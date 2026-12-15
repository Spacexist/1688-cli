const fs = require("node:fs");
const path = require("node:path");
const { getQuotaDateString } = require("../context/quota-calendar");
const { extractClientIp } = require("./security-guard.service");
const { TrafficRepository } = require("../repositories/traffic.repository");
const { resolveDateRange } = require("../context/date-range");
const {
  DEFAULT_SECURITY_POLICY,
  isWhitelistedPath,
  compileRegexList,
  matchesAnyRegex
} = require("../context/security-policy");

const STATIC_EXT_RE = /\.(css|js|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|map)$/i;
const DEFAULT_COMPILED_SCAN_PATTERNS = compileRegexList(DEFAULT_SECURITY_POLICY.scan_path_patterns);
const DEFAULT_COMPILED_UA_PATTERNS = compileRegexList(DEFAULT_SECURITY_POLICY.suspicious_ua_patterns);
const PATH_TRAVERSAL_RE = /\.\.(?:\/|%2f)/i;

/** Classify incoming request path into logical security/business groups. */
function classifyRouteGroup(pathname) {
  const clean = String(pathname || "/").split("?")[0];
  if (clean.indexOf("/api/v1/spacexist/auth") === 0) return "spacexist_auth";
  if (clean.indexOf("/api/v1/spacexist") === 0 || clean === "/spacexist" || clean.indexOf("/spacexist/") === 0) return "spacexist_admin";
  if (clean.indexOf("/api/v1/auth") === 0 || clean.indexOf("/api/v1/sub-accounts") === 0) return "client_auth";
  if (clean === "/mcp" || clean.indexOf("/api/v1/mcp") === 0) return "mcp";
  if (clean.indexOf("/api/v1/canvas") === 0) return "canvas";
  if (clean.indexOf("/api/v1/ali1688") === 0) return "ali1688";
  if (clean.indexOf("/api/v1/dev3d") === 0) return "dev3d";
  if (clean.indexOf("/api/v1/images") === 0) return "image_edit";
  if (clean.indexOf("/api/v1/toolbox") === 0) return "toolbox";
  if (clean.indexOf("/api/v1/products") === 0 || clean === "/api/v1/workbench" || clean.indexOf("/api/v1/exports") === 0) return "workbench";
  if (clean.indexOf("/api/v1/cache/") === 0) return "cache_asset";
  if (clean.indexOf("/api/") === 0) return "api_other";
  if (STATIC_EXT_RE.test(clean)) return "static_asset";
  return "web_or_scan";
}

/** Determine anomaly/attack heuristic flags from request/response outcome. */
function deriveSecurityFlags(entry, defenseRules) {
  const rules = defenseRules || {};
  const whitelistPaths = Array.isArray(rules.autoBanWhitelistPaths) ? rules.autoBanWhitelistPaths : DEFAULT_SECURITY_POLICY.auto_ban_whitelist_paths;
  const scanRequireErrorStatus = rules.scanRequireErrorStatus !== undefined ? Boolean(rules.scanRequireErrorStatus) : DEFAULT_SECURITY_POLICY.scan_require_error_status;
  const compiledScanPatterns = Array.isArray(rules.compiledScanPatterns) ? rules.compiledScanPatterns : DEFAULT_COMPILED_SCAN_PATTERNS;
  const compiledUaPatterns = Array.isArray(rules.compiledUaPatterns) ? rules.compiledUaPatterns : DEFAULT_COMPILED_UA_PATTERNS;

  const flags = [];
  const status = Number(entry.status || 0);
  const pathname = String(entry.path || "");
  const code = String(entry.error_code || "");
  const group = String(entry.route_group || "");
  const ua = String(entry.user_agent || "");
  const pathWhitelisted = isWhitelistedPath(pathname, whitelistPaths);

  if ((group === "spacexist_auth" || group === "spacexist_admin") && (status === 401 || status === 403 || code === "ADMIN_ONLY")) {
    flags.push("admin_probe");
  }
  if (code === "REFRESH_REUSE_DETECTED") {
    flags.push("token_reuse_alert");
  }
  if (status === 401 || code === "INVALID_CREDENTIALS" || code === "REFRESH_REUSE_DETECTED") {
    flags.push("auth_fail");
  }
  if (status === 403) {
    flags.push("forbidden_403");
  }
  if (status === 402) {
    flags.push("billing_or_sub_402");
  }
  if (status === 429 || code === "QUOTA_EXCEEDED" || code === "LOGIN_RATE_LIMITED" || code === "ACCOUNT_LOGIN_LOCKED" || code === "RPM_LIMIT_EXCEEDED") {
    flags.push("quota_or_rate_429");
  }
  if (status === 404) {
    flags.push("not_found_404");
  }
  if (!pathWhitelisted && matchesAnyRegex(compiledScanPatterns, pathname)) {
    if (!scanRequireErrorStatus || status >= 400 || PATH_TRAVERSAL_RE.test(pathname)) {
      flags.push("vuln_scan_pattern");
    }
  }
  if (status >= 500) {
    flags.push("server_error_5xx");
  }
  if (Number(entry.duration_ms || 0) >= 3000 && group !== "image_edit" && group !== "toolbox") {
    flags.push("slow_request");
  }
  if (ua && !pathWhitelisted && matchesAnyRegex(compiledUaPatterns, ua) && status >= 400 && pathname.indexOf("/api/v1/health") !== 0) {
    flags.push("suspicious_ua");
  }
  return flags;
}

/** Safely redact query parameter values keeping only parameter keys to avoid secret leaks. */
function extractQueryKeys(url) {
  const qIndex = String(url || "").indexOf("?");
  if (qIndex < 0) return [];
  const query = String(url || "").slice(qIndex + 1);
  if (!query) return [];
  return query.split("&").map((pair) => pair.split("=")[0]).filter(Boolean).slice(0, 15);
}

/** Match status filter ("2xx", "4xx", "5xx", or exact status code string). */
function matchesStatusFilter(statusNum, filterVal) {
  const f = String(filterVal || "").trim().toLowerCase();
  if (!f) return true;
  const s = Number(statusNum || 0);
  if (f === "2xx") return s >= 200 && s < 300;
  if (f === "3xx") return s >= 300 && s < 400;
  if (f === "4xx") return s >= 400 && s < 500;
  if (f === "5xx") return s >= 500;
  const exact = Number(f);
  return Number.isFinite(exact) && s === exact;
}

/** Build a concise human-readable Chinese summary for one HTTP API traffic entry. */
function summarizeTrafficRequest(entry) {
  const rec = entry && typeof entry === "object" ? entry : {};
  const method = String(rec.method || "GET").toUpperCase();
  const fullUrl = String(rec.url || rec.path || "/");
  const cleanPath = String(rec.path || fullUrl.split("?")[0] || "/");
  const queryStr = fullUrl.indexOf("?") >= 0 ? fullUrl.slice(fullUrl.indexOf("?") + 1) : "";
  const status = Number(rec.status || 200);
  const group = String(rec.route_group || classifyRouteGroup(cleanPath));

  const readParam = (name) => {
    if (!queryStr) return "";
    const m = new RegExp("(?:^|&)" + name + "=([^&]+)").exec(queryStr);
    if (!m) return "";
    try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
  };

  let label = "";
  if (cleanPath === "/api/v1/health" || cleanPath === "/api/v1/health/ready") {
    label = "服务健康与就绪探针";
  } else if (cleanPath === "/api/v1/spacexist/auth/login") {
    label = "管理员登录后台";
  } else if (cleanPath === "/api/v1/spacexist/overview") {
    const days = readParam("days");
    label = days === "1" ? "查询后台总览 (近 24 小时)" : (days ? "查询后台总览 (" + days + " 天)" : "查询后台总览统计");
  } else if (cleanPath === "/api/v1/spacexist/endpoints") {
    label = method === "GET" ? "查询上游生图接口配置" : "更新上游生图接口配置";
  } else if (cleanPath === "/api/v1/spacexist/channels") {
    label = method === "GET" ? "查询上游渠道与健康状态" : "维护上游生图渠道";
  } else if (/^\/api\/v1\/spacexist\/channels\/[^/]+\/health$/.test(cleanPath)) {
    label = "手动切换渠道熔断/恢复";
  } else if (cleanPath === "/api/v1/spacexist/scoring-health") {
    label = "检测 9999 打分引擎状态";
  } else if (cleanPath === "/api/v1/spacexist/users") {
    label = method === "POST" ? "后台开通新客户/子账号" : "查询客户账号总库";
  } else if (/^\/api\/v1\/spacexist\/users\/\d+\/devices$/.test(cleanPath)) {
    label = "查询账号在线登录设备";
  } else if (/^\/api\/v1\/spacexist\/users\/\d+$/.test(cleanPath)) {
    label = method === "DELETE" ? "后台删除账号" : "更新账号状态/密码";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/subscription$/.test(cleanPath)) {
    label = "修改租户套餐与有效期";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/platform-scoring$/.test(cleanPath)) {
    label = "更新分平台独立打分策略";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/risk-control$/.test(cleanPath)) {
    label = method === "GET" ? "查询租户风控参数" : "更新租户风控参数";
  } else if (cleanPath === "/api/v1/spacexist/sourcing-ranking") {
    label = method === "GET" ? "查询 1688 找源排序全局参数" : "更新 1688 找源排序全局参数";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/sourcing-ranking$/.test(cleanPath)) {
    label = method === "GET" ? "查询租户 1688 找源排序参数" : "更新租户 1688 找源排序参数";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/credits$/.test(cleanPath)) {
    label = "后台调整主账号积分余额";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/credit-pool$/.test(cleanPath)) {
    label = "同步主账号共享积分池";
  } else if (/^\/api\/v1\/spacexist\/tenants\/\d+\/models$/.test(cleanPath)) {
    label = "修改租户授权打分模型";
  } else if (cleanPath === "/api/v1/spacexist/image-tasks") {
    label = "查询在途与历史生图任务";
  } else if (cleanPath === "/api/v1/spacexist/image-concurrency") {
    label = method === "GET" ? "查询生图并发上限配置" : "更新生图并发上限配置";
  } else if (cleanPath === "/api/v1/spacexist/billing/ledger") {
    label = "查询全站积分流水账单";
  } else if (cleanPath === "/api/v1/spacexist/billing/customers") {
    label = "查询客户积分消耗对账";
  } else if (cleanPath === "/api/v1/spacexist/billing/export") {
    label = "导出积分账单 CSV";
  } else if (cleanPath === "/api/v1/spacexist/traffic-logs") {
    const u = readParam("username");
    label = u ? ("查询账号 " + u + " 的 API 日志") : "查询全站 API 调用日志";
  } else if (cleanPath.indexOf("/api/v1/spacexist/traffic-logs/detail/") === 0) {
    label = "查看单次请求完整报文";
  } else if (cleanPath === "/api/v1/spacexist/traffic-logs/ai-diagnose") {
    label = "触发 Kimi AI 安全态势研判";
  } else if (cleanPath === "/api/v1/spacexist/traffic-logs/ai-report") {
    label = "导出流量日志 JSONL 报告";
  } else if (cleanPath === "/api/v1/spacexist/security/blocklist" || cleanPath.indexOf("/api/v1/spacexist/security/blocklist/") === 0) {
    label = method === "GET" ? "查询 IP 黑名单列表" : (method === "DELETE" ? "解封黑名单 IP" : "手动封禁可疑 IP");
  } else if (cleanPath === "/api/v1/spacexist/security/policy") {
    label = method === "GET" ? "查询主动防线与锁策略" : "保存主动防线与锁策略";
  } else if (cleanPath === "/api/v1/spacexist/models" || cleanPath.indexOf("/api/v1/spacexist/models/") === 0) {
    label = method === "GET" ? "查询选品打分模型库" : "维护选品打分模型";
  } else if (cleanPath === "/api/v1/spacexist/weights" || cleanPath.indexOf("/api/v1/spacexist/weights/") === 0) {
    label = method === "GET" ? "查询权重文件仓库" : "维护权重文件仓库";
  } else if (cleanPath === "/api/v1/spacexist/saved-data" || cleanPath.indexOf("/api/v1/spacexist/saved-data/") === 0) {
    label = "查询租户已存商品资产";
  } else if (cleanPath === "/api/v1/spacexist/storage" || cleanPath.indexOf("/api/v1/spacexist/storage/") === 0) {
    label = method === "GET" ? "查询租户存储占用统计" : "管理租户存储配额/清理";
  } else if (cleanPath === "/api/v1/spacexist/audit-logs" || cleanPath.indexOf("/api/v1/spacexist/audit-logs/") === 0) {
    label = "查询管理合规审计日志";
  } else if (cleanPath === "/api/v1/spacexist/logs" || cleanPath.indexOf("/api/v1/spacexist/logs/") === 0) {
    label = "拉取/订阅服务端实时控制台日志";
  } else if (cleanPath === "/api/v1/spacexist/plans" || cleanPath.indexOf("/api/v1/spacexist/plans/") === 0) {
    label = method === "GET" ? "查询套餐定价配置" : "更新套餐定价配置";
  } else if (cleanPath === "/api/v1/auth/login") {
    label = "客户账号登录";
  } else if (cleanPath === "/api/v1/auth/register") {
    label = "新客户自助注册";
  } else if (cleanPath === "/api/v1/auth/refresh") {
    label = "刷新客户端访问令牌";
  } else if (cleanPath === "/api/v1/auth/logout") {
    label = "退出当前登录会话";
  } else if (cleanPath === "/api/v1/auth/me") {
    label = "获取账号资料与权限配置";
  } else if (cleanPath === "/api/v1/auth/devices" || cleanPath.indexOf("/api/v1/auth/devices/") === 0) {
    label = method === "DELETE" ? "下线指定登录设备" : "查询账号登录设备列表";
  } else if (cleanPath === "/api/v1/auth/usage") {
    label = "查询个人额度与用量趋势";
  } else if (cleanPath === "/api/v1/auth/active-model") {
    label = "切换当前生效选品模型";
  } else if (cleanPath === "/api/v1/auth/change-password") {
    label = "修改账号登录密码";
  } else if (cleanPath === "/api/v1/auth/api-tokens" || cleanPath.indexOf("/api/v1/auth/api-tokens/") === 0) {
    label = method === "POST" ? "创建 API Key" : (method === "DELETE" ? "撤销 API Key" : "查询 API Key 列表");
  } else if (cleanPath === "/api/v1/billing/summary" || cleanPath === "/api/v1/billing/ledger") {
    label = cleanPath === "/api/v1/billing/ledger" ? "查询个人积分消费账单" : "查询积分余额与流水汇总";
  } else if (cleanPath === "/api/v1/sub-accounts" || cleanPath === "/api/v1/user-groups/sub-accounts") {
    label = method === "POST" ? "创建运营子账号" : "查询团队子账号列表";
  } else if (/^\/api\/v1\/(?:user-groups\/)?sub-accounts\/\d+\/billing$/.test(cleanPath)) {
    label = "查询子账号积分消耗明细";
  } else if (/^\/api\/v1\/(?:user-groups\/)?sub-accounts\/\d+\/logout$/.test(cleanPath)) {
    label = "强制踢下线子账号设备";
  } else if (/^\/api\/v1\/(?:user-groups\/)?sub-accounts\/\d+$/.test(cleanPath)) {
    label = method === "DELETE" ? "删除运营子账号" : "更新子账号状态/配置";
  } else if (cleanPath === "/api/v1/images/search-1688") {
    label = "上传商品主图搜 1688 同款";
  } else if (cleanPath === "/api/v1/scoring/clip-similarity") {
    label = "1688 候选货源 FashionCLIP 相似度比对";
  } else if (cleanPath === "/api/v1/scoring/rescore") {
    label = "单品实时 AI 爆款潜力重测";
  } else if (cleanPath === "/api/v1/scoring/rescore-batch") {
    label = "批量商品 AI 模型打分";
  } else if (cleanPath === "/api/v1/scoring/fx") {
    label = "拉取实时汇率换算表";
  } else if (cleanPath === "/api/v1/scoring/health") {
    label = "查询客户端打分服务状态";
  } else if (cleanPath === "/api/v1/scoring/batches") {
    label = "创建自动采集打分批次";
  } else if (/^\/api\/v1\/scoring\/batches\/[^/]+\/items$/.test(cleanPath)) {
    label = "提交批量商品 AI 选品打分";
  } else if (/^\/api\/v1\/scoring\/batches\/[^/]+\/sync$/.test(cleanPath)) {
    label = "同步采集列表打分队列";
  } else if (/^\/api\/v1\/scoring\/batches\/[^/]+\/ack$/.test(cleanPath)) {
    label = "回执确认已消费打分结果";
  } else if (/^\/api\/v1\/scoring\/batches\/[^/]+\/cancel$/.test(cleanPath)) {
    label = "取消进行中的打分批次";
  } else if (/^\/api\/v1\/scoring\/batches\/[^/]+$/.test(cleanPath)) {
    label = "轮询批量 AI 打分进度与结果";
  } else if (cleanPath === "/api/v1/workbench") {
    label = "拉取工作台商品队列数据";
  } else if (cleanPath === "/api/v1/products/collect") {
    label = "采集商品入库并同步货源";
  } else if (cleanPath === "/api/v1/products/bind-1688") {
    label = "绑定或解绑 1688 货源记录";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+\/matched-1688$/.test(cleanPath)) {
    label = "保存/清空 1688 货源匹配元数据";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+\/modules\/images$/.test(cleanPath)) {
    label = "保存商品主图与详情图编辑";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+\/modules\/skus$/.test(cleanPath)) {
    label = "保存商品 SKU 规格与价格";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+\/modules\/basic$/.test(cleanPath)) {
    label = "保存商品基础标题与分类";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+\/modules\/listing$/.test(cleanPath)) {
    label = "保存商品 Listing 文案";
  } else if (/^\/api\/v1\/products\/[^/]+\/[^/]+$/.test(cleanPath) && method === "DELETE") {
    label = "删除单个工作台商品";
  } else if (cleanPath === "/api/v1/products" && method === "DELETE") {
    label = "清空当前账号全部商品";
  } else if (cleanPath === "/api/v1/toolbox/batches/status") {
    label = "批量轮询 AI 生图进度";
  } else if (cleanPath === "/api/v1/toolbox/batches") {
    label = method === "POST" ? "提交 AI 套图/单图精修生成任务" : "拉取 AI 生图任务状态列表";
  } else if (/^\/api\/v1\/toolbox\/batches\/[^/]+\/pages\/[^/]+\/retry$/.test(cleanPath)) {
    label = "单页重试失败的 AI 生图任务";
  } else if (/^\/api\/v1\/toolbox\/batches\/[^/]+$/.test(cleanPath)) {
    label = "轮询单个 AI 生图批次进度";
  } else if (cleanPath === "/api/v1/images/direct-tasks") {
    label = "提交 AI 单图精修 / 局部重绘";
  } else if (cleanPath === "/api/v1/images/edits") {
    label = "AI 单图编辑生成";
  } else if (cleanPath === "/api/v1/toolbox/brief") {
    label = "AI 智能润色商品卖点文案";
  } else if (cleanPath === "/api/v1/toolbox/listing") {
    label = "AI 生成多语种商品 Listing";
  } else if (cleanPath === "/api/v1/toolbox/compliance/check") {
    label = "执行商品违禁词/商标合规扫描";
  } else if (cleanPath === "/api/v1/toolbox/compliance/rewrite") {
    label = "AI 脱敏改写安全商品标题";
  } else if (/^\/api\/v1\/studio\/canvases\/[^/]+\/[^/]+\/runs$/.test(cleanPath)) {
    label = "发送自由画布 AI 生图/精修指令";
  } else if (/^\/api\/v1\/studio\/canvases\/[^/]+\/[^/]+\/chat$/.test(cleanPath)) {
    label = "自由画布 VLM 推理对话";
  } else if (/^\/api\/v1\/studio\/canvases\/[^/]+\/[^/]+$/.test(cleanPath)) {
    label = method === "PUT" ? "自动保存自由节点画布" : "加载商品自由节点画布";
  } else if (cleanPath === "/api/v1/operations/settings") {
    label = method === "PUT" ? "保存核价运营参数" : "读取核价运营参数";
  } else if (cleanPath === "/api/v1/operations/exports") {
    label = "导出今日运营核价 Excel/CSV";
  } else if (cleanPath === "/api/v1/config/default-prompts") {
    label = method === "GET" ? "读取个人分镜提示词模板库" : "保存个人分镜提示词模板库";
  } else if (cleanPath === "/api/v1/events/ticket") {
    label = "申请实时 SSE 推送连接票据";
  } else if (cleanPath === "/api/v1/events") {
    label = "建立工作台实时 SSE 事件流";
  } else if (cleanPath === "/api/v1/cache/images" || cleanPath === "/api/v1/cache/assets" || cleanPath.indexOf("/api/v1/cache/image/") === 0) {
    label = method === "GET" ? "读取本地图片缓存" : "上传/缓存商品参考图";
  } else if (cleanPath.indexOf("/api/v1/miaoshou/") === 0 || cleanPath === "/api/v1/zip") {
    label = "妙手授权同步 / 导出发布数据包";
  } else if (cleanPath === "/" || cleanPath === "/config.json") {
    label = "加载客户工作台页面与配置";
  } else if (cleanPath === "/spacexist" || cleanPath === "/spacexist/") {
    label = "打开管理后台总控台页面";
  } else if (cleanPath.indexOf("/spacexist/") === 0 && STATIC_EXT_RE.test(cleanPath)) {
    label = "加载管理后台前端脚本/样式";
  } else if (STATIC_EXT_RE.test(cleanPath)) {
    label = "加载前端静态资源";
  } else {
    const groupNames = {
      spacexist_auth: "管理后台认证接口",
      spacexist_admin: "管理后台控制面接口",
      client_auth: "客户端账号与会话接口",
      scoring: "AI 选品打分接口",
      image_edit: "AI 单图编辑接口",
      toolbox: "AI 套图与文案工具接口",
      workbench: "商品工作台业务接口",
      cache_asset: "本地图片缓存访问",
      api_other: "业务扩展 API 接口",
      static_asset: "静态资源请求",
      web_or_scan: "页面访问或未知路径探测"
    };
    label = groupNames[group] || "HTTP 接口请求";
  }

  if (status === 304) return label + "（命中缓存）";
  if (status >= 400 && rec.error_message) return label + " · 失败：" + String(rec.error_message).slice(0, 36);
  if (status === 404) return label + "（路径不存在）";
  if (status === 401 || status === 403) return label + "（鉴权/权限受限）";
  if (status === 429) return label + "（触发限流/配额上限）";
  if (status >= 500) return label + "（服务端异常）";
  return label;
}

/**
 * Structured Traffic & Security Telemetry Logger for AI Threat Analysis & User Request Auditing.
 * Writes daily JSONL files (data/logs/traffic-YYYY-MM-DD.jsonl) + keeps an in-memory rolling buffer.
 */
class TrafficLogService {
  /** Initialize log directory, rolling buffer, and prefill today's JSONL entries if present. */
  constructor(options) {
    const settings = options || {};
    this.logsDirectory = path.resolve(String(settings.logsDirectory || "./data/logs"));
    this.maxInMemory = Math.max(500, Number(settings.maxInMemory || 5000));
    this.maxPayloadCache = Math.max(500, Number(settings.maxPayloadCache || 2000));
    this.retentionDays = Math.max(0, Math.floor(Number(settings.retentionDays ?? 0)));
    this.securityGuard = settings.securityGuard || null;
    this.archive = settings.db ? new TrafficRepository(settings.db) : null;
    this.importing = null;
    this.lastCleanupAt = 0;
    this.records = [];
    this.payloadByRequestId = new Map();
    fs.mkdirSync(this.logsDirectory, { recursive: true });
    if (!this.archive) this.prefillTodayBuffer();
    this.cleanupOldLogs(this.retentionDays);
  }

  /** Update retention days dynamically when security policy changes. */
  setRetentionDays(days) {
    const n = Math.floor(Number(days ?? 0));
    if (Number.isFinite(n) && n >= 0) {
      this.retentionDays = n;
      this.cleanupOldLogs(n, true);
    }
  }

  /** Delete traffic-YYYY-MM-DD.jsonl files older than retentionDays (throttled to at most once every 12h). */
  cleanupOldLogs(retentionDays, force) {
    try {
      const now = Date.now();
      if (!force && now - this.lastCleanupAt < 12 * 60 * 60 * 1000) return;
      this.lastCleanupAt = now;
      const keepDays = Math.max(0, Math.floor(Number(retentionDays ?? this.retentionDays ?? 0)));
      if (keepDays === 0) return;
      const cutoffDate = getQuotaDateString(now - keepDays * 24 * 60 * 60 * 1000);
      if (this.archive) this.archive.db.prepare("DELETE FROM traffic_archive WHERE log_date < ?").run(cutoffDate);
      if (!fs.existsSync(this.logsDirectory)) return;
      for (const name of fs.readdirSync(this.logsDirectory)) {
        const m = name.match(/^traffic-(\d{4}-\d{2}-\d{2})\.jsonl$/);
        if (m && m[1] < cutoffDate) {
          try {
            fs.unlinkSync(path.join(this.logsDirectory, name));
            this.archive?.db.prepare("DELETE FROM traffic_archive_imports WHERE filename=?").run(name);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  /** Return absolute path for a UTC+8 calendar day's JSONL traffic file. */
  getDailyFilePath(dateStr) {
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? String(dateStr) : getQuotaDateString();
    return path.join(this.logsDirectory, "traffic-" + cleanDate + ".jsonl");
  }

  /** Incrementally import existing JSONL one line at a time; simultaneous queries share one import. */
  async prepareQuery(options = {}) {
    resolveDateRange(options, 60);
    if (!this.archive) return;
    if (this.importing) { await this.importing; return this.prepareQuery(options); }
    this.importing = (async () => {
      const range = resolveDateRange(options, 60);
      const from = range.start === null ? "" : getQuotaDateString(range.start);
      const to = range.end === null ? "9999-12-31" : getQuotaDateString(range.end - 1);
      for (const filename of fs.readdirSync(this.logsDirectory).sort()) {
        const match = /^traffic-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(filename);
        if (!match || match[1] < from || match[1] > to) continue;
        const file = path.join(this.logsDirectory, filename), size = fs.statSync(file).size;
        const imported = this.archive.db.prepare("SELECT byte_offset FROM traffic_archive_imports WHERE filename=?").get(filename);
        if (imported && Number(imported.byte_offset) === size) continue;
        const start = imported && Number(imported.byte_offset) < size ? Number(imported.byte_offset) : 0;
        if (size === 0) continue;
        const input = fs.createReadStream(file, { start, end:size-1 });
        let pending = Buffer.alloc(0), cursor = start, count = 0;
        for await (const chunk of input) {
          pending = Buffer.concat([pending,chunk]);
          let newline;
          while ((newline=pending.indexOf(10)) >= 0) {
            const line=pending.subarray(0,newline).toString("utf8");
            pending=pending.subarray(newline+1); cursor+=newline+1;
            try { this.archive.save(JSON.parse(line)); } catch (_) {}
            if (++count % 200 === 0) await new Promise(resolve => setImmediate(resolve));
          }
        }
        if (pending.length) { try { this.archive.save(JSON.parse(pending.toString("utf8"))); } catch (_) {} }
        this.archive.db.prepare("INSERT INTO traffic_archive_imports(filename,byte_offset) VALUES (?,?) ON CONFLICT(filename) DO UPDATE SET byte_offset=excluded.byte_offset").run(filename,cursor);
      }
    })().finally(() => { this.importing = null; });
    await this.importing;
    // Another range may have arrived during an import; ensure its files are covered as well.
  }

  /** Load tail of today's JSONL log file so server restarts preserve today's traffic history. */
  prefillTodayBuffer() {
    try {
      const todayPath = this.getDailyFilePath();
      if (!fs.existsSync(todayPath)) return;
      const raw = fs.readFileSync(todayPath, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const start = Math.max(0, lines.length - Math.min(2000, this.maxInMemory));
      for (let i = start; i < lines.length; i += 1) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && parsed.ts) this.records.push(parsed);
        } catch (_) {}
      }
    } catch (_) {
      // Never block server startup on unreadable log files.
    }
  }

  /** Record one completed HTTP request into rolling memory + daily JSONL file, caching sanitized req/resp snapshots. */
  record(request, response, durationMs, snapshots) {
    try {
      const originalUrl = String(request.originalUrl || request.url || "/");
      const pathname = originalUrl.split("?")[0] || "/";
      const status = Number(response.statusCode || 0);
      const routeGroup = classifyRouteGroup(pathname);

      // Avoid filling traffic logs with successful static icon/css/js noise unless abnormal.
      if ((routeGroup === "static_asset" || routeGroup === "cache_asset") && status < 400) {
        return null;
      }

      const auth = request.auth || null;
      const errObj = request.responsePayload && request.responsePayload.error ? request.responsePayload.error : null;
      const ip = String(request.clientIp || extractClientIp(request) || "unknown");
      const attemptedUser = !auth && request.body && typeof request.body.username === "string"
        ? request.body.username.trim().slice(0, 64)
        : null;
      const resContentLen = response.getHeader ? Number(response.getHeader("content-length") || 0) : 0;
      const resBytes = Math.max(0, Number(request._responseBytes || resContentLen || 0));
      const maskedUrl = originalUrl.replace(/([?&](?:token|access_token|refresh_token|secret|password|apikey|api_key)=)[^&]+/gi, "$1***");

      const entry = {
        ts: new Date().toISOString(),
        request_id: String(request.requestId || "-"),
        ip: ip,
        method: String(request.method || "GET").toUpperCase(),
        path: pathname,
        url: maskedUrl,
        query_keys: extractQueryKeys(originalUrl),
        route_group: routeGroup,
        status: status,
        duration_ms: Math.max(0, Math.round(Number(durationMs || 0))),
        req_bytes: Number(request.get && request.get("content-length") || 0) || 0,
        res_bytes: resBytes,
        user_id: auth && auth.userId ? Number(auth.userId) : null,
        tenant_id: auth && auth.tenantId ? Number(auth.tenantId) : null,
        username: auth && auth.username ? String(auth.username) : null,
        attempted_user: attemptedUser || null,
        role: auth && auth.role ? String(auth.role) : null,
        client_type: (request.body && request.body.client_type) || (auth && auth.clientType) || null,
        user_agent: String((request.headers && request.headers["user-agent"]) || "").slice(0, 160),
        error_code: errObj && errObj.code ? String(errObj.code) : (status >= 400 ? "HTTP_" + status : null),
        error_message: errObj && errObj.message ? String(errObj.message).slice(0, 160) : null,
        model_code: request._modelTelemetry && request._modelTelemetry.model_code ? String(request._modelTelemetry.model_code) : null,
        channel_name: request._modelTelemetry && request._modelTelemetry.channel_name ? String(request._modelTelemetry.channel_name) : null
      };
      const defenseRules = this.securityGuard && typeof this.securityGuard.getCompiledTrafficRules === "function"
        ? this.securityGuard.getCompiledTrafficRules()
        : null;
      entry.flags = deriveSecurityFlags(entry, defenseRules);
      if (this.archive) {
        try { this.archive.save(entry, snapshots); } catch (_) { /* Logging never changes business results. */ }
      }

      this.records.push(entry);
      if (this.records.length > this.maxInMemory) {
        this.records.splice(0, this.records.length - this.maxInMemory);
      }

      if (snapshots && typeof snapshots === "object" && entry.request_id && entry.request_id !== "-") {
        this.payloadByRequestId.set(entry.request_id, {
          req: snapshots.req || null,
          resp: snapshots.resp || null,
          ts: entry.ts
        });
        if (this.payloadByRequestId.size > this.maxPayloadCache) {
          const oldestKey = this.payloadByRequestId.keys().next().value;
          if (oldestKey !== undefined) this.payloadByRequestId.delete(oldestKey);
        }
      }

      this.cleanupOldLogs(this.retentionDays, false);
      const filePath = this.getDailyFilePath();
      fs.appendFile(filePath, JSON.stringify(entry) + "\n", "utf8", () => {});
      return entry;
    } catch (_) {
      return null;
    }
  }

  /** Return cached sanitized request/response payload and traffic event summary for one request_id. */
  getRequestDetail(requestId) {
    const rid = String(requestId || "").trim();
    if (!rid || rid === "-") return { event: null, req: null, resp: null };
    const archived = this.archive && this.archive.detail(rid);
    if (archived) { archived.event.summary = archived.event.summary || summarizeTrafficRequest(archived.event); return archived; }
    const cached = this.payloadByRequestId.get(rid) || null;
    let event = null;
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      if (String(this.records[i].request_id || "") === rid) {
        event = this.records[i];
        break;
      }
    }
    return {
      event: event ? Object.assign({}, event, { summary: event.summary || summarizeTrafficRequest(event) }) : null,
      req: cached ? cached.req : null,
      resp: cached ? cached.resp : null
    };
  }

  /** Query deduplicated records across single date, multi-day window, or all retained daily JSONL files + rolling memory. */
  loadRecordsForQuery(options) {
    const opts = options || {};
    if (this.archive) return Array.from(this.archive.iterate(opts));
    const todayStr = getQuotaDateString();
    const dateStr = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(String(opts.date)) ? String(opts.date) : null;
    const range = resolveDateRange(opts, 60);
    const isAll = range.start === null && range.end === null;
    const windowMinutes = isAll ? 0 : Math.max(1, Number(opts.minutes || 60));

    const readDailyFile = (dStr) => {
      const filePath = this.getDailyFilePath(dStr);
      if (!fs.existsSync(filePath)) return [];
      const rows = [];
      try {
        const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
        for (let i = 0; i < lines.length; i += 1) {
          try {
            const item = JSON.parse(lines[i]);
            if (item && item.ts) rows.push(item);
          } catch (_) {}
        }
      } catch (_) {}
      return rows;
    };

    const mergeDedup = (arrays) => {
      const out = [];
      const seen = new Set();
      for (const arr of arrays) {
        for (const item of arr) {
          if (!item || !item.ts) continue;
          const key = item.request_id && item.request_id !== "-"
            ? String(item.request_id)
            : (String(item.ts) + "|" + String(item.method || "") + "|" + String(item.path || "") + "|" + String(item.status || ""));
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(item);
        }
      }
      out.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
      return out;
    };

    if (dateStr) {
      const diskRows = readDailyFile(dateStr);
      if (dateStr === todayStr) {
        const memToday = this.records.filter((r) => r && r.ts && getQuotaDateString(r.ts) === todayStr);
        return mergeDedup([diskRows, memToday]);
      }
      return mergeDedup([diskRows]);
    }

    const availableDates = fs.existsSync(this.logsDirectory)
      ? fs.readdirSync(this.logsDirectory)
        .map((f) => {
          const m = String(f).match(/^traffic-(\d{4}-\d{2}-\d{2})\.jsonl$/);
          return m ? m[1] : null;
        })
        .filter(Boolean)
        .sort()
      : [];

    let targetDates = [];
    if (isAll) {
      targetDates = availableDates;
    } else {
      const cutoffDate = range.start === null ? "" : getQuotaDateString(range.start);
      const endDate = range.end === null ? "9999-12-31" : getQuotaDateString(range.end-1);
      targetDates = availableDates.filter((d) => d >= cutoffDate && d <= endDate);
    }

    const chunks = [];
    for (const d of targetDates) {
      chunks.push(readDailyFile(d));
    }
    chunks.push(this.records);
    return mergeDedup(chunks);
  }

  /** Compute time-window traffic analytics, per-user telemetry, suspicious IPs, minute buckets and paginated events. */
  getAnalytics(options) {
    const opts = options || {};
    const range = resolveDateRange(opts, 60);
    if (this.archive) {
      const result = this.archive.getAnalytics(opts);
      result.current_log_file = this.getDailyFilePath(opts.date);
      result.available_files = Array.from(new Set([...result.available_files,...fs.readdirSync(this.logsDirectory).filter(name=>/^traffic-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))])).sort().reverse().slice(0,60);
      result.events = result.events.map(ev => ({ ...ev, summary: ev.summary || summarizeTrafficRequest(ev) }));
      return result;
    }
    const isAll = String(opts.minutes === undefined ? "" : opts.minutes).trim().toLowerCase() === "all" || Number(opts.minutes) === 0;
    const windowMinutes = range.window_minutes;
    const selectedDate = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(String(opts.date)) ? String(opts.date) : null;
    const cutoffMs = isAll ? 0 : (Date.now() - windowMinutes * 60 * 1000);
    const sourceRows = this.loadRecordsForQuery(opts).filter((r) => {
      const ms = Date.parse(r.ts);
      return Number.isFinite(ms) && (range.start === null || ms >= range.start) && (range.end === null || ms < range.end);
    });

    const ipFilter = String(opts.ip || "").trim();
    const flagFilter = String(opts.flag || "").trim();
    const groupFilter = String(opts.routeGroup || "").trim();
    const usernameFilter = String(opts.username || "").trim().toLowerCase();
    const tenantIdFilter = opts.tenantId !== undefined && opts.tenantId !== null && String(opts.tenantId).trim() !== ""
      ? Number(opts.tenantId)
      : null;
    const statusFilter = String(opts.statusClass || "").trim();
    const searchQ = String(opts.q || "").trim().toLowerCase();
    const onlySuspicious = Boolean(opts.onlySuspicious);
    const onlyCore = Boolean(opts.onlyCore);
    const isCoreEntry = (r) => {
      if (Number(r.status || 0) >= 400 || (Array.isArray(r.flags) && r.flags.length > 0)) return true;
      const g = String(r.route_group || "");
      const p = String(r.path || "");
      const m = String(r.method || "GET").toUpperCase();
      if (["static_asset", "cache_asset", "spacexist_admin", "spacexist_auth"].includes(g)) return false;
      if (p.indexOf("/api/v1/cache/") === 0 || p.indexOf("/api/v1/spacexist") === 0 || p.indexOf("/spacexist") === 0) return false;
      if (["/api/v1/events/ticket", "/api/v1/events", "/api/v1/health", "/api/v1/health/ready", "/", "/config.json", "/favicon.ico", "/api/v1/scoring/health", "/api/v1/scoring/fx"].includes(p)) return false;
      if (m === "GET" && p === "/api/v1/auth/me") return false;
      if (m === "PUT" && p.indexOf("/api/v1/studio/canvases/") === 0) return false;
      if ((m === "GET" && p.indexOf("/api/v1/toolbox/batches") === 0) || (m === "POST" && p === "/api/v1/toolbox/batches/status")) return false;
      if (m === "GET" && p.indexOf("/api/v1/scoring/batches/") === 0) return false;
      return true;
    };

    const statusCounts = { "2xx": 0, "3xx": 0, "401": 0, "402": 0, "403": 0, "404": 0, "429": 0, "5xx": 0 };
    const ipStatsMap = new Map();
    const userStatsMap = new Map();
    const pathCountsMap = new Map();
    const groupCountsMap = new Map();
    const flagCountsMap = new Map();
    const minuteMap = new Map();
    const durations = [];
    const uniqueIps = new Set();
    const uniqueUsers = new Set();

    for (const r of sourceRows) {
      const s = Number(r.status || 0);
      if (s >= 200 && s < 300) statusCounts["2xx"] += 1;
      else if (s >= 300 && s < 400) statusCounts["3xx"] += 1;
      else if (s === 401) statusCounts["401"] += 1;
      else if (s === 402) statusCounts["402"] += 1;
      else if (s === 403) statusCounts["403"] += 1;
      else if (s === 404) statusCounts["404"] += 1;
      else if (s === 429) statusCounts["429"] += 1;
      else if (s >= 500) statusCounts["5xx"] += 1;

      const dur = Number(r.duration_ms || 0);
      durations.push(dur);
      if (r.ip) uniqueIps.add(r.ip);
      groupCountsMap.set(r.route_group, (groupCountsMap.get(r.route_group) || 0) + 1);

      const pathKey = r.method + " " + r.path;
      const pEntry = pathCountsMap.get(pathKey) || { endpoint: pathKey, route_group: r.route_group, count: 0, err_count: 0, total_ms: 0 };
      pEntry.count += 1;
      pEntry.total_ms += dur;
      if (s >= 400) pEntry.err_count += 1;
      pathCountsMap.set(pathKey, pEntry);

      for (const fl of (r.flags || [])) {
        flagCountsMap.set(fl, (flagCountsMap.get(fl) || 0) + 1);
      }

      const tsMs = Date.parse(r.ts);
      const minuteKey = Number.isFinite(tsMs)
        ? new Date(tsMs + 8 * 60 * 60 * 1000).toISOString().slice(11, 16)
        : String(r.ts || "").slice(11, 16);
      if (minuteKey) {
        const mBucket = minuteMap.get(minuteKey) || { minute: minuteKey, total: 0, abnormal: 0 };
        mBucket.total += 1;
        if ((r.flags && r.flags.length > 0) || s >= 400) mBucket.abnormal += 1;
        minuteMap.set(minuteKey, mBucket);
      }

      const ipRec = ipStatsMap.get(r.ip) || {
        ip: r.ip,
        total: 0,
        auth_fail: 0,
        forbidden_403: 0,
        not_found_404: 0,
        admin_probe: 0,
        rate_429: 0,
        err_5xx: 0,
        flags: {},
        last_seen: r.ts,
        sample_paths: [],
        usernames: []
      };
      ipRec.total += 1;
      if (r.ts > ipRec.last_seen) ipRec.last_seen = r.ts;
      if (s === 401) ipRec.auth_fail += 1;
      if (s === 403) ipRec.forbidden_403 += 1;
      if (s === 404) ipRec.not_found_404 += 1;
      if (s === 429) ipRec.rate_429 += 1;
      if (s >= 500) ipRec.err_5xx += 1;
      if ((r.flags || []).includes("admin_probe")) ipRec.admin_probe += 1;
      for (const fl of (r.flags || [])) {
        ipRec.flags[fl] = (ipRec.flags[fl] || 0) + 1;
      }
      if (ipRec.sample_paths.length < 5 && !ipRec.sample_paths.includes(pathKey)) {
        ipRec.sample_paths.push(pathKey);
      }
      const actorName = r.username || r.attempted_user;
      if (actorName && ipRec.usernames.length < 5 && !ipRec.usernames.includes(actorName)) {
        ipRec.usernames.push(actorName);
      }
      ipStatsMap.set(r.ip, ipRec);

      // Per-user / tenant request aggregation
      if (r.username || r.tenant_id) {
        const uKey = String(r.username || ("tenant#" + r.tenant_id));
        uniqueUsers.add(uKey);
        const uRec = userStatsMap.get(uKey) || {
          username: r.username || ("tenant#" + r.tenant_id),
          user_id: r.user_id || null,
          tenant_id: r.tenant_id || null,
          role: r.role || "owner",
          total: 0,
          ok_2xx: 0,
          err_4xx: 0,
          err_5xx: 0,
          rate_429: 0,
          billing_402: 0,
          total_ms: 0,
          total_req_bytes: 0,
          route_groups: {},
          ips: [],
          last_client_type: r.client_type || null,
          last_user_agent: r.user_agent || "",
          last_seen: r.ts,
          sample_paths: []
        };
        uRec.total += 1;
        if (s >= 200 && s < 300) uRec.ok_2xx += 1;
        else if (s >= 400 && s < 500) uRec.err_4xx += 1;
        else if (s >= 500) uRec.err_5xx += 1;
        if (s === 429) uRec.rate_429 += 1;
        if (s === 402) uRec.billing_402 += 1;
        uRec.total_ms += dur;
        uRec.total_req_bytes += Number(r.req_bytes || 0);
        uRec.route_groups[r.route_group] = (uRec.route_groups[r.route_group] || 0) + 1;
        if (r.ip && uRec.ips.length < 8 && !uRec.ips.includes(r.ip)) uRec.ips.push(r.ip);
        if (r.ts >= uRec.last_seen) {
          uRec.last_seen = r.ts;
          if (r.client_type) uRec.last_client_type = r.client_type;
          if (r.user_agent) uRec.last_user_agent = r.user_agent;
        }
        if (uRec.sample_paths.length < 5 && !uRec.sample_paths.includes(pathKey)) {
          uRec.sample_paths.push(pathKey);
        }
        userStatsMap.set(uKey, uRec);
      }
    }

    const suspiciousIps = Array.from(ipStatsMap.values()).map((st) => {
      const score = st.admin_probe * 25
        + (st.flags.vuln_scan_pattern || 0) * 30
        + (st.flags.token_reuse_alert || 0) * 35
        + (st.flags.suspicious_ua || 0) * 10
        + st.auth_fail * 8
        + st.forbidden_403 * 6
        + st.not_found_404 * 5
        + st.rate_429 * 4
        + (st.total > 200 ? 15 : 0);
      const riskLevel = score >= 60 ? "high" : (score >= 15 ? "medium" : "low");
      return Object.assign({}, st, { risk_score: score, risk_level: riskLevel });
    }).sort((a, b) => b.risk_score - a.risk_score || b.total - a.total);

    const topUsers = Array.from(userStatsMap.values()).map((u) => ({
      username: u.username,
      user_id: u.user_id,
      tenant_id: u.tenant_id,
      role: u.role,
      total: u.total,
      ok_2xx: u.ok_2xx,
      err_4xx: u.err_4xx,
      err_5xx: u.err_5xx,
      rate_429: u.rate_429,
      billing_402: u.billing_402,
      avg_latency_ms: u.total ? Math.round(u.total_ms / u.total) : 0,
      total_req_bytes: u.total_req_bytes,
      route_groups: u.route_groups,
      ips: u.ips,
      ip_count: u.ips.length,
      last_client_type: u.last_client_type,
      last_user_agent: u.last_user_agent,
      last_seen: u.last_seen,
      sample_paths: u.sample_paths
    })).sort((a, b) => b.total - a.total || b.err_4xx - a.err_4xx);

    const topEndpoints = Array.from(pathCountsMap.values()).map((p) => ({
      endpoint: p.endpoint,
      route_group: p.route_group,
      count: p.count,
      err_count: p.err_count,
      avg_latency_ms: p.count ? Math.round(p.total_ms / p.count) : 0
    })).sort((a, b) => b.count - a.count).slice(0, 15);

    durations.sort((a, b) => a - b);
    const p95Ms = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : 0;
    const avgMs = durations.length ? Math.round(durations.reduce((s, x) => s + x, 0) / durations.length) : 0;

    const allMatchedEvents = sourceRows.filter((r) => {
      if (ipFilter && String(r.ip).indexOf(ipFilter) < 0) return false;
      if (groupFilter && r.route_group !== groupFilter) return false;
      if (tenantIdFilter !== null && Number(r.tenant_id) !== tenantIdFilter) return false;
      if (usernameFilter) {
        const uname = String(r.username || "").toLowerCase();
        const att = String(r.attempted_user || "").toLowerCase();
        if (uname.indexOf(usernameFilter) < 0 && att.indexOf(usernameFilter) < 0) return false;
      }
      if (statusFilter && !matchesStatusFilter(r.status, statusFilter)) return false;
      if (flagFilter && (!Array.isArray(r.flags) || !r.flags.includes(flagFilter))) return false;
      if (onlySuspicious && (!Array.isArray(r.flags) || r.flags.length === 0) && Number(r.status) < 400) return false;
      if (onlyCore && !isCoreEntry(r)) return false;
      if (searchQ) {
        const hay = [
          r.url, r.path, r.request_id, r.username, r.attempted_user, r.ip, r.error_code, r.error_message, r.user_agent, r.client_type, r.summary || summarizeTrafficRequest(r)
        ].map((x) => String(x || "").toLowerCase()).join(" ");
        if (hay.indexOf(searchQ) < 0) return false;
      }
      return true;
    }).reverse();

    const pageLimit = Math.min(200, Math.max(10, Math.floor(Number(opts.limit || 50))));
    const eventsTotal = allMatchedEvents.length;
    const totalPages = Math.max(1, Math.ceil(eventsTotal / pageLimit));
    let page = 1;
    let offset = 0;
    if (opts.page !== undefined && opts.page !== null && String(opts.page).trim() !== "") {
      page = Math.max(1, Math.min(totalPages, Math.floor(Number(opts.page) || 1)));
      offset = (page - 1) * pageLimit;
    } else if (opts.offset !== undefined && opts.offset !== null && String(opts.offset).trim() !== "") {
      offset = Math.max(0, Math.min(Math.max(0, eventsTotal - 1), Math.floor(Number(opts.offset) || 0)));
      page = Math.floor(offset / pageLimit) + 1;
    }
    const filteredEvents = allMatchedEvents.slice(offset, offset + pageLimit).map((ev) => Object.assign({}, ev, {
      summary: ev.summary || summarizeTrafficRequest(ev),
      has_payload: Boolean(ev.request_id && this.payloadByRequestId.has(String(ev.request_id)))
    }));

    const availableFiles = fs.existsSync(this.logsDirectory)
      ? fs.readdirSync(this.logsDirectory).filter((f) => /^traffic-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse().slice(0, 60)
      : [];

    return {
      window_minutes: windowMinutes,
      selected_date: selectedDate,
      total_requests: sourceRows.length,
      events_total: eventsTotal,
      page: page,
      limit: pageLimit,
      offset: offset,
      total_pages: totalPages,
      has_more: offset + filteredEvents.length < eventsTotal,
      unique_ips: uniqueIps.size,
      unique_users: uniqueUsers.size,
      avg_latency_ms: avgMs,
      p95_latency_ms: p95Ms,
      status_counts: statusCounts,
      flag_counts: Object.fromEntries(flagCountsMap.entries()),
      route_groups: Object.fromEntries(groupCountsMap.entries()),
      security_highlights: {
        token_reuse_count: flagCountsMap.get("token_reuse_alert") || 0,
        suspicious_ua_count: flagCountsMap.get("suspicious_ua") || 0,
        vuln_scan_count: flagCountsMap.get("vuln_scan_pattern") || 0,
        admin_probe_count: flagCountsMap.get("admin_probe") || 0
      },
      timeline: Array.from(minuteMap.values()).sort((a, b) => a.minute.localeCompare(b.minute)).slice(-30),
      suspicious_ips: suspiciousIps.slice(0, 25),
      top_users: topUsers.slice(0, 30),
      top_endpoints: topEndpoints,
      events: filteredEvents,
      current_log_file: this.getDailyFilePath(opts.date),
      available_files: availableFiles
    };
  }

  /** Build a structured AI analysis package + ready-to-paste prompt for security & traffic diagnosis. */
  buildAiAnalysisBundle(options) {
    const analytics = this.getAnalytics(Object.assign({}, options, { onlySuspicious: false, limit: 200 }));
    const suspiciousSamples = this.archive ? this.archive.samples({ ...options, onlySuspicious:true },80) : this.loadRecordsForQuery(options)
      .filter((r) => (r.flags && r.flags.length > 0) || Number(r.status) >= 400)
      .slice(-80);

    const compactReport = {
      generated_at: new Date().toISOString(),
      log_file_path: analytics.current_log_file,
      window_minutes: analytics.window_minutes,
      summary: {
        total_requests: analytics.total_requests,
        unique_ips: analytics.unique_ips,
        unique_users: analytics.unique_users,
        avg_latency_ms: analytics.avg_latency_ms,
        p95_latency_ms: analytics.p95_latency_ms,
        status_counts: analytics.status_counts,
        flag_counts: analytics.flag_counts,
        route_groups: analytics.route_groups,
        security_highlights: analytics.security_highlights
      },
      top_ips: analytics.suspicious_ips.slice(0, 10),
      top_users: analytics.top_users.slice(0, 10),
      top_endpoints: analytics.top_endpoints.slice(0, 12),
      abnormal_samples: suspiciousSamples
    };

    const promptText = [
      "你是一位资深云服务安全工程师与 SRE。请分析以下 FashionCLIP Cloud API 网关的真实流量监控 JSON 报告，重点判断：",
      "1. 是否存在暴力破解登录（401 高频 / 撞库）、管理端越权探测（admin_probe / /spacexist 扫描）、Token 重放（token_reuse_alert）、路径漏洞扫描（vuln_scan_pattern / 404 突增）或恶意高频刷接口行为；",
      "2. 列出高风险 IP、高频或异常客户账号（top_users）、具体异常请求特征以及是否需要立即封禁 IP / 禁用账号 / 限流；",
      "3. 评估 P95 延迟与 5xx 状态，给出 Nginx/WAF 防护规则或限流阈值优化建议。",
      "",
      "服务器原始全量 JSONL 日志路径：" + analytics.current_log_file,
      "",
      "```json",
      JSON.stringify(compactReport, null, 2),
      "```"
    ].join("\n");

    return {
      report: compactReport,
      ai_prompt: promptText
    };
  }

  /** Classify one HTTP traffic event into a client-facing API usage category. */
  classifyClientCallType(entry) {
    const clean = String((entry && (entry.path || entry.url)) || "").split("?")[0];
    if (clean.indexOf("/api/v1/toolbox/brief") === 0 || clean.indexOf("/api/v1/toolbox/listing") === 0) {
      return "text";
    }
    if (clean.indexOf("/api/v1/images") === 0 || clean.indexOf("/api/v1/toolbox") === 0) {
      return "image";
    }
    if (clean.indexOf("/api/v1/scoring") === 0) {
      return "scoring";
    }
    return "other";
  }

  /** Return true when a request is passive polling/self-monitoring and should not inflate usage charts. */
  isPassiveUsagePoll(entry) {
    const clean = String((entry && entry.path) || "").split("?")[0];
    const method = String((entry && entry.method) || "GET").toUpperCase();
    const status = Number((entry && entry.status) || 0);
    if (clean === "/api/v1/auth/usage"
      || clean === "/api/v1/auth/me"
      || clean === "/api/v1/auth/billing"
      || clean === "/api/v1/billing/summary"
      || clean === "/api/v1/events/ticket") {
      return true;
    }
    if (status < 400 && method === "POST" && clean === "/api/v1/toolbox/batches/status") return true;
    if (status < 400 && method === "GET" && (
      clean === "/api/v1/toolbox/batches"
      || clean.indexOf("/api/v1/toolbox/batches/") === 0
      || clean === "/api/v1/images/direct-tasks"
      || clean.indexOf("/api/v1/images/direct-tasks/") === 0
    )) {
      return true;
    }
    return false;
  }

  /** Load deduplicated client API traffic records for one tenant across the requested UTC+8 calendar dates. */
  getTenantTrafficForDates(dates, tenantId) {
    const targetTid = Number(tenantId);
    if (this.archive) {
      const result=[];
      for (const date of new Set(dates || [])) {
        for (const event of this.archive.iterate({date,tenantId:targetTid})) {
          if (!this.isPassiveUsagePoll(event)) result.push({...event,call_type:this.classifyClientCallType(event)});
        }
      }
      return result.sort((a,b)=>a.ts.localeCompare(b.ts));
    }
    const todayStr = getQuotaDateString();
    const out = [];
    const seen = new Set();

    const pushIfMatch = (item) => {
      if (!item || !item.ts || Number(item.tenant_id) !== targetTid) return;
      if (this.isPassiveUsagePoll(item)) return;
      const dedupeKey = item.request_id && item.request_id !== "-"
        ? String(item.request_id)
        : (String(item.ts) + "|" + String(item.method || "") + "|" + String(item.path || ""));
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      out.push(Object.assign({}, item, {
        call_type: this.classifyClientCallType(item)
      }));
    };

    for (const dateStr of (Array.isArray(dates) ? dates : [])) {
      const filePath = this.getDailyFilePath(dateStr);
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, "utf8");
          const lines = raw.split(/\r?\n/).filter(Boolean);
          for (let i = 0; i < lines.length; i += 1) {
            try {
              pushIfMatch(JSON.parse(lines[i]));
            } catch (_) {}
          }
        } catch (_) {}
      }
      if (dateStr === todayStr) {
        for (let i = 0; i < this.records.length; i += 1) {
          const rec = this.records[i];
          if (rec && rec.ts && getQuotaDateString(rec.ts) === todayStr) {
            pushIfMatch(rec);
          }
        }
      }
    }
    out.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
    return out;
  }
}

module.exports = {
  TrafficLogService: TrafficLogService,
  classifyRouteGroup: classifyRouteGroup,
  deriveSecurityFlags: deriveSecurityFlags,
  summarizeTrafficRequest: summarizeTrafficRequest
};
