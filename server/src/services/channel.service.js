const cryptoService = require("./crypto.service");
const { normalizeResultHostEntry } = require("./safe-image-download");

const VALID_PROTOCOL_MODES = new Set(["auto", "openai_sync", "tuba_async", "newapi_async"]);
const VALID_CHANNEL_KINDS = new Set(["image", "kimi"]);
const DEFAULT_TEXT_BASEURL = "https://api.deepseek.com";
const DEFAULT_TEXT_ENDPOINT = "/chat/completions";
const DEFAULT_TEXT_MODEL = "deepseek-chat";
const DEFAULT_LLM_SCORING_BASEURL = DEFAULT_TEXT_BASEURL;
const DEFAULT_LLM_SCORING_ENDPOINT = DEFAULT_TEXT_ENDPOINT;
const DEFAULT_LLM_SCORING_UPSTREAM_MODEL = DEFAULT_TEXT_MODEL;

function isReasoningModelName(model) {
  return /(?:reasoner|thinking|\br1\b|\bo1\b|\bo3\b)/i.test(String(model || ""));
}

function buildNonReasoningParams(model) {
  return isReasoningModelName(model) ? {} : { temperature: 0.2 };
}

/** Build a structured HTTP error for upstream channel management. */
function channelError(message, statusCode, code) {
  const err = new Error(String(message || "上游渠道配置失败。"));
  err.statusCode = Number(statusCode || 400);
  err.code = String(code || "CHANNEL_ERROR");
  return err;
}

/** Mask secret keys safely for admin responses. */
function maskSecretKey(raw) {
  const s = String(raw || "");
  if (!s) return "";
  return s.length <= 8 ? "••••••" : (s.slice(0, 4) + "••••••" + s.slice(-4));
}

/** Resolve full HTTP endpoint URL from baseurl and relative/absolute endpoint path. */
function resolveEndpointUrl(baseurl, endpoint) {
  const ep = String(endpoint || "").trim();
  if (/^https?:\/\//i.test(ep)) {
    return ep;
  }
  const base = String(baseurl || "").trim();
  if (!base) {
    return "";
  }
  try {
    return new URL(ep.replace(/^\/+/, ""), base.replace(/\/$/, "") + "/").toString();
  } catch (_) {
    return "";
  }
}

/** Normalize and validate HTTP(S) baseurl. */
function validateHttpUrl(raw, label) {
  const s = String(raw || "").trim();
  if (!s) {
    throw channelError(label + " 不能为空。", 400, "INVALID_CHANNEL_URL");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    throw channelError(label + " 地址格式无效，必须以 http:// 或 https:// 开头。", 400, "INVALID_CHANNEL_URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw channelError(label + " 仅支持 HTTP/HTTPS 协议。", 400, "INVALID_CHANNEL_URL");
  }
  return s.replace(/\/+$/, "");
}

/**
 * Multi-Channel Upstream Pool (Image / Tuba & Kimi / VLM):
 *  - Supports priority + weighted load balancing across multiple upstream endpoints/keys
 *  - Automatic cooldown + failover on upstream 429 / 5xx / timeout / invalid-key failures
 *  - One-click live connectivity & latency probe
 */
class ChannelService {
  /** Initialize around SQLite connection and master key. */
  constructor(options) {
    const settings = options || {};
    this.db = settings.db;
    this.encryptionMasterKey = String(settings.encryptionMasterKey || "dev-insecure-jwt-secret-change-me");
  }

  _decryptApiKey(enc) {
    if (!enc) return "";
    try {
      return cryptoService.decryptText(String(enc), this.encryptionMasterKey);
    } catch (_) {
      return "";
    }
  }

  _formatAdminRow(row) {
    const rawKey = this._decryptApiKey(row.apikey_enc);
    const nowMs = Date.now();
    const cooldownMs = row.cooldown_until ? Date.parse(row.cooldown_until) : 0;
    return {
      id: Number(row.id),
      kind: String(row.kind),
      name: String(row.name),
      baseurl: String(row.baseurl),
      endpoint: String(row.endpoint),
      protocol_mode: VALID_PROTOCOL_MODES.has(String(row.protocol_mode || "")) ? String(row.protocol_mode) : "auto",
      poll_endpoint: String(row.poll_endpoint || ""),
      model: String(row.model || ""),
      quality: String(row.quality || "high"),
      timeout_ms: Number(row.timeout_ms || 120000),
      supports_multi_image: Number(row.supports_multi_image) === 1,
      max_reference_images: Number(row.max_reference_images || 1),
      image_max_concurrency: Number(row.image_max_concurrency || 100),
      supports_vision: Number(row.supports_vision) === 1,
      result_hosts: (() => { try { return JSON.parse(row.result_hosts_json || "[]"); } catch (_) { return []; } })(),
      has_apikey: Boolean(rawKey),
      apikey_masked: maskSecretKey(rawKey),
      priority: Number(row.priority || 100),
      weight: Number(row.weight || 1),
      is_active: Number(row.is_active) === 1,
      fail_count: Number(row.fail_count || 0),
      cooldown_until: row.cooldown_until || null,
      is_cooling_down: Boolean(cooldownMs && cooldownMs > nowMs),
      last_test_at: row.last_test_at || null,
      last_test_ok: row.last_test_ok === null || row.last_test_ok === undefined ? null : Number(row.last_test_ok) === 1,
      last_latency_ms: row.last_latency_ms !== null && row.last_latency_ms !== undefined ? Number(row.last_latency_ms) : null,
      last_error: row.last_error || "",
      last_balance: (() => {
        if (!row.last_balance_json) return null;
        try { return JSON.parse(String(row.last_balance_json)); } catch (_) { return null; }
      })(),
      last_balance_at: row.last_balance_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  }

  /** Return all upstream channels for Admin UI (with secrets masked). */
  listChannels(kind) {
    if (!this.db) return [];
    const rows = kind
      ? this.db.prepare("SELECT * FROM upstream_channels WHERE kind = ? ORDER BY priority DESC, id ASC").all(String(kind))
      : this.db.prepare("SELECT * FROM upstream_channels ORDER BY kind ASC, priority DESC, id ASC").all();
    return rows.map((r) => this._formatAdminRow(r));
  }

  /** Create or update an upstream channel in SQLite. */
  saveChannel(channelId, input) {
    const data = input && typeof input === "object" ? input : {};
    const kind = String(data.kind || "").trim().toLowerCase();
    if (!VALID_CHANNEL_KINDS.has(kind)) {
      throw channelError("渠道类型必须为 image、kimi 或 scoring_llm。", 400, "INVALID_CHANNEL_KIND");
    }
    const name = String(data.name || "").trim();
    if (!name) {
      throw channelError("请输入渠道名称。", 400, "CHANNEL_NAME_REQUIRED");
    }
    const baseurl = validateHttpUrl(data.baseurl || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_BASEURL : ""), "渠道 BaseURL");
    const isScoringLlm = kind === "scoring_llm";
    const isTextKind = kind === "kimi" || isScoringLlm;
    const isDeepSeek = isTextKind && (/deepseek\.com/i.test(baseurl) || /\bdeepseek\b/i.test(name));
    const defaultEndpoint = isTextKind ? DEFAULT_LLM_SCORING_ENDPOINT : "/v1/images/edits";
    let endpoint = String(data.endpoint || defaultEndpoint).trim() || defaultEndpoint;
    if (isTextKind && ["/v1/images/edits", "/images/edits", "/v1/images/generations"].includes(endpoint.toLowerCase())) {
      endpoint = DEFAULT_LLM_SCORING_ENDPOINT;
    }
    const defaultModel = isScoringLlm
      ? DEFAULT_LLM_SCORING_UPSTREAM_MODEL
      : (kind === "kimi" ? (isDeepSeek ? "deepseek-flash" : "moonshot-v1-8k") : "gpt-image-2");
    let model = String(data.model || defaultModel).trim() || defaultModel;
    if (isScoringLlm && ["gpt-image-2", "deepseek-flash-4.1"].includes(model.toLowerCase())) {
      model = DEFAULT_LLM_SCORING_UPSTREAM_MODEL;
    }
    if (kind === "kimi" && isDeepSeek) {
      const mLow = model.toLowerCase();
      if (["gpt-image-2", "moonshot-v1-8k", "deepseek-flash-4.1", "deepseek-v4.1-flash", "deepseekv4.1flash"].includes(mLow)) {
        model = "deepseek-flash";
      }
    }
    if (isScoringLlm && isReasoningModelName(model)) {
      throw channelError("选品打分渠道禁止开启推理模式（不允许使用 deepseek-reasoner / R1 / QwQ / o1 / o3 等思考模型），请改用非推理对话模型（默认 deepseek-chat）。", 400, "REASONING_MODEL_DISALLOWED");
    }
    const quality = String(data.quality || "high").trim() || "high";
    const defaultTimeoutMs = isScoringLlm ? 45000 : 120000;
    const timeoutMs = Math.max(5000, Math.min(600000, Number(data.timeout_ms || defaultTimeoutMs)));
    const priority = Math.max(1, Math.min(10000, Math.floor(Number(data.priority !== undefined ? data.priority : 100))));
    const weight = Math.max(1, Math.min(100, Math.floor(Number(data.weight !== undefined ? data.weight : 1))));
    const isActive = data.is_active === undefined ? 1 : (data.is_active ? 1 : 0);
    const previousCapabilities = channelId
      ? this.db.prepare("SELECT supports_multi_image, max_reference_images, image_max_concurrency, supports_vision, result_hosts_json, protocol_mode, poll_endpoint FROM upstream_channels WHERE id = ?").get(Number(channelId))
      : null;
    const imageMax = kind === "image" ? Number(data.image_max_concurrency ?? previousCapabilities?.image_max_concurrency ?? 100) : 100;
    if (!Number.isInteger(imageMax) || imageMax < 1 || imageMax > 500) {
      throw channelError("生图渠道并发上限须为 1 到 500 的整数。", 400, "INVALID_IMAGE_CONCURRENCY");
    }
    const defaultKimiVision = kind === "kimi" && (/^(?:deepseek-flash|deepseek-v4-pro)$/i.test(model) || /vision|vl|4o|gemini|k2\.5/i.test(model));
    const supportsVision = isTextKind
      ? (data.supports_vision !== undefined ? Boolean(data.supports_vision) : (previousCapabilities ? Number(previousCapabilities.supports_vision) === 1 : defaultKimiVision))
      : false;
    const rawProto = data.protocol_mode !== undefined ? String(data.protocol_mode).trim().toLowerCase() : String(previousCapabilities?.protocol_mode || "auto");
    const protocolMode = kind === "image" ? (VALID_PROTOCOL_MODES.has(rawProto) ? rawProto : "auto") : "auto";
    if (kind === "image" && data.protocol_mode !== undefined && !VALID_PROTOCOL_MODES.has(rawProto)) {
      throw channelError("不支持的生图协议模式，请选 auto / openai_sync / tuba_async / newapi_async。", 400, "INVALID_CHANNEL_PROTOCOL");
    }
    const rawPollEp = data.poll_endpoint !== undefined ? String(data.poll_endpoint).trim() : String(previousCapabilities?.poll_endpoint || "");
    if (rawPollEp && (!rawPollEp.startsWith("/") || /^\/\//.test(rawPollEp) || /[\s\r\n]/.test(rawPollEp))) {
      throw channelError("异步轮询路径必须是站内相对路径（如 /v1/images/tasks/{id}）。", 400, "INVALID_POLL_ENDPOINT");
    }
    const pollEndpoint = kind === "image" ? rawPollEp : "";
    const rawKeyInput = data.apikey ? String(data.apikey).trim() : "";
    if (rawKeyInput && /^https?:\/\//i.test(rawKeyInput)) {
      throw channelError("API Key 不能填写成 HTTP(S) 网址，请填入真实的密钥（如 sk-...）。", 400, "INVALID_CHANNEL_APIKEY");
    }
    const requestedMaxRefs = data.max_reference_images !== undefined ? Math.floor(Number(data.max_reference_images)) : null;
    const defaultMulti = previousCapabilities ? Boolean(previousCapabilities.supports_multi_image) : true;
    const supportsMulti = kind === "image" && (
      data.supports_multi_image !== undefined
        ? Boolean(data.supports_multi_image)
        : (requestedMaxRefs !== null && Number.isFinite(requestedMaxRefs) ? requestedMaxRefs > 1 : defaultMulti)
    );
    const maxReferences = supportsMulti ? Math.max(2, Math.min(6, Math.floor(Number(data.max_reference_images ?? previousCapabilities?.max_reference_images) || 6))) : 1;
    let existingHosts = [];
    try { existingHosts = JSON.parse(previousCapabilities?.result_hosts_json || "[]"); } catch (_) {}
    const requestedHosts = data.result_hosts === undefined ? existingHosts : data.result_hosts;
    const rawHostList = Array.isArray(requestedHosts) ? requestedHosts.map(h => String(h || "").trim()).filter(Boolean) : [];
    if (rawHostList.length > 20) throw channelError("结果域名最多填写 20 条。", 400, "INVALID_RESULT_HOST");
    const resultHosts = [];
    for (const rawHost of rawHostList) {
      const normalizedHost = normalizeResultHostEntry(rawHost);
      if (!normalizedHost) {
        throw channelError("结果域名格式无效，请填写域名或 *.子域通配符（不含协议，且不能为 *.com 等泛顶级域）。", 400, "INVALID_RESULT_HOST");
      }
      if (!resultHosts.includes(normalizedHost)) {
        resultHosts.push(normalizedHost);
      }
    }
    const now = new Date().toISOString();

    if (channelId) {
      const existing = this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(Number(channelId));
      if (!existing) throw channelError("渠道不存在。", 404, "CHANNEL_NOT_FOUND");
      let apikeyEnc = existing.apikey_enc;
      if (data.clear_apikey) {
        apikeyEnc = null;
      } else if (data.apikey && String(data.apikey).trim()) {
        apikeyEnc = cryptoService.encryptText(String(data.apikey).trim(), this.encryptionMasterKey);
      }
      this.db.prepare(
        "UPDATE upstream_channels SET kind = ?, name = ?, baseurl = ?, endpoint = ?, model = ?, quality = ?, timeout_ms = ?, apikey_enc = ?, priority = ?, weight = ?, is_active = ?, fail_count = 0, cooldown_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?"
      ).run(kind, name, baseurl, endpoint, model, quality, timeoutMs, apikeyEnc, priority, weight, isActive, now, Number(channelId));
      this.db.prepare("UPDATE upstream_channels SET supports_multi_image = ?, max_reference_images = ?, supports_vision = ?, result_hosts_json = ?, protocol_mode = ?, poll_endpoint = ?, image_max_concurrency = ? WHERE id = ?")
        .run(supportsMulti ? 1 : 0, maxReferences, supportsVision ? 1 : 0, JSON.stringify(resultHosts), protocolMode, pollEndpoint, imageMax, Number(channelId));
      if (kind === "image") this.imageScheduler?.configure(Number(channelId), imageMax);
      return this._formatAdminRow(this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(Number(channelId)));
    }

    if (!data.apikey || !String(data.apikey).trim()) {
      throw channelError("新增渠道必须填写 API Key。", 400, "CHANNEL_APIKEY_REQUIRED");
    }
    const apikeyEnc = cryptoService.encryptText(String(data.apikey).trim(), this.encryptionMasterKey);
    const info = this.db.prepare(
      "INSERT INTO upstream_channels (kind, name, baseurl, endpoint, model, quality, timeout_ms, apikey_enc, priority, weight, is_active, fail_count, cooldown_until, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)"
    ).run(kind, name, baseurl, endpoint, model, quality, timeoutMs, apikeyEnc, priority, weight, isActive, now, now);
    this.db.prepare("UPDATE upstream_channels SET supports_multi_image = ?, max_reference_images = ?, supports_vision = ?, result_hosts_json = ?, protocol_mode = ?, poll_endpoint = ?, image_max_concurrency = ? WHERE id = ?")
      .run(supportsMulti ? 1 : 0, maxReferences, supportsVision ? 1 : 0, JSON.stringify(resultHosts), protocolMode, pollEndpoint, imageMax, Number(info.lastInsertRowid));
    return this._formatAdminRow(this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(Number(info.lastInsertRowid)));
  }

  /** Delete an upstream channel by id. */
  deleteChannel(channelId) {
    const info = this.db.prepare("DELETE FROM upstream_channels WHERE id = ?").run(Number(channelId));
    if (!info.changes) {
      throw channelError("渠道不存在。", 404, "CHANNEL_NOT_FOUND");
    }
    return { deleted: true, id: Number(channelId) };
  }

  /** Manually reset cooldown, trip circuit breaker, or toggle active status for a channel. */
  setChannelHealthState(channelId, input) {
    const data = input && typeof input === "object" ? input : {};
    const existing = this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(Number(channelId));
    if (!existing) {
      throw channelError("渠道不存在。", 404, "CHANNEL_NOT_FOUND");
    }
    const action = String(data.action || "").trim().toLowerCase();
    const now = new Date().toISOString();
    if (action === "reset") {
      this.db.prepare(
        "UPDATE upstream_channels SET is_active = 1, fail_count = 0, cooldown_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?"
      ).run(now, Number(channelId));
    } else if (action === "cooldown") {
      const cooldownSec = Math.max(10, Math.min(3600, Math.floor(Number(data.cooldown_seconds || 180))));
      const untilIso = new Date(Date.now() + cooldownSec * 1000).toISOString();
      this.db.prepare(
        "UPDATE upstream_channels SET cooldown_until = ?, last_error = COALESCE(NULLIF(?, ''), '管理员手动触发冷却熔断'), updated_at = ? WHERE id = ?"
      ).run(untilIso, String(data.reason || ""), now, Number(channelId));
    } else if (data.is_active !== undefined) {
      const nextActive = data.is_active ? 1 : 0;
      this.db.prepare(
        "UPDATE upstream_channels SET is_active = ?, cooldown_until = CASE WHEN ? = 1 THEN NULL ELSE cooldown_until END, updated_at = ? WHERE id = ?"
      ).run(nextActive, nextActive, now, Number(channelId));
    } else {
      throw channelError("无效的渠道健康操作。", 400, "INVALID_CHANNEL_HEALTH_ACTION");
    }
    return this._formatAdminRow(this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(Number(channelId)));
  }

  /** Select active healthy candidates ordered by priority DESC + weighted random, with legacy single-endpoint fallback. */
  getExecutionCandidates(kind, fallbackCfg) {
    const rows = this.db
      ? this.db.prepare("SELECT * FROM upstream_channels WHERE kind = ? AND is_active = 1 ORDER BY priority DESC, id ASC").all(String(kind))
      : [];
    const nowMs = Date.now();
    const healthy = [];
    const cooling = [];
    for (const row of rows) {
      const apikey = this._decryptApiKey(row.apikey_enc);
      const url = resolveEndpointUrl(row.baseurl, row.endpoint);
      if (!apikey || !url) continue;
      const item = {
        channel_id: Number(row.id),
        image_max_concurrency: Number(row.image_max_concurrency || 100),
        name: String(row.name),
        kind: String(row.kind),
        baseurl: String(row.baseurl),
        endpoint: String(row.endpoint),
        url: url,
        protocol_mode: VALID_PROTOCOL_MODES.has(String(row.protocol_mode || "")) ? String(row.protocol_mode) : "auto",
        poll_endpoint: String(row.poll_endpoint || ""),
        model: String(row.model || ""),
        quality: String(row.quality || "high"),
        timeout_ms: Number(row.timeout_ms || (String(kind) === "scoring_llm" ? 45000 : 120000)),
        supports_multi_image: Number(row.supports_multi_image) === 1,
        max_reference_images: Number(row.max_reference_images || 1),
        supports_vision: Number(row.supports_vision) === 1,
        result_hosts: (() => { try { return JSON.parse(row.result_hosts_json || "[]"); } catch (_) { return []; } })(),
        is_cooling_down: Boolean(row.cooldown_until && Date.parse(row.cooldown_until) > nowMs),
        apikey: apikey,
        priority: Number(row.priority || 100),
        weight: Math.max(1, Number(row.weight || 1)),
        _sortKey: Number(row.priority || 100) * 1000 + Math.pow(Math.random(), 1 / Math.max(1, Number(row.weight || 1)))
      };
      const cdMs = row.cooldown_until ? Date.parse(row.cooldown_until) : 0;
      if (cdMs && cdMs > nowMs) {
        cooling.push(item);
      } else {
        healthy.push(item);
      }
    }

    healthy.sort((a, b) => b._sortKey - a._sortKey);
    const ordered = healthy.concat(cooling);

    // Append legacy provider_endpoints / config.json fallback if valid and distinct
    const fb = fallbackCfg && typeof fallbackCfg === "object" ? fallbackCfg : {};
    const isTextFallback = kind === "kimi" || kind === "scoring_llm";
    const fbBase = String(fb.baseurl || fb.baseUrl || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_BASEURL : "")).trim();
    const fbEndpoint = resolveEndpointUrl(fbBase, fb.endpoint || (isTextFallback ? DEFAULT_LLM_SCORING_ENDPOINT : "/v1/images/edits"));
    if (fb.apikey && fbEndpoint) {
      const fbModel = String(fb.model || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_UPSTREAM_MODEL : (kind === "kimi" ? "moonshot-v1-8k" : "gpt-image-2")));
      const existsSame = ordered.some((c) => c.url === fbEndpoint && c.apikey === String(fb.apikey) && c.model === fbModel);
      if (!existsSame) {
        ordered.push({
          channel_id: null,
          name: kind === "scoring_llm" ? "默认 DeepSeek 打分节点" : "默认主节点配置",
          kind: String(kind),
          baseurl: fbBase,
          endpoint: String(fb.endpoint || (isTextFallback ? DEFAULT_LLM_SCORING_ENDPOINT : "/v1/images/edits")),
          url: fbEndpoint,
          model: fbModel,
          quality: String(fb.quality || "high"),
          timeout_ms: Number(fb.timeout_ms || (kind === "scoring_llm" ? 45000 : 120000)),
          supports_multi_image: Boolean(fb.supports_multi_image),
          max_reference_images: Number(fb.max_reference_images || 1),
          supports_vision: Boolean(fb.supports_vision),
          result_hosts: Array.isArray(fb.result_hosts) ? fb.result_hosts : [],
          apikey: String(fb.apikey),
          priority: 0,
          weight: 1
        });
      }
    }
    return ordered;
  }

  /** Record channel healthy call latency and reset cooldown/fail counters. */
  markSuccess(channelId, latencyMs) {
    if (!channelId || !this.db) return;
    const now = new Date().toISOString();
    this.db.prepare(
      "UPDATE upstream_channels SET fail_count = 0, cooldown_until = NULL, last_test_at = ?, last_test_ok = 1, last_latency_ms = ?, last_error = '', updated_at = ? WHERE id = ?"
    ).run(now, Math.max(0, Math.round(Number(latencyMs || 0))), now, Number(channelId));
  }

  /** Record channel failure and place channel into temporary 60s cooldown on consecutive errors. */
  markFailure(channelId, errorMessage) {
    if (!channelId || !this.db) return;
    const row = this.db.prepare("SELECT fail_count FROM upstream_channels WHERE id = ?").get(Number(channelId));
    if (!row) return;
    const nextFail = Number(row.fail_count || 0) + 1;
    const cooldownUntil = nextFail >= 2 ? new Date(Date.now() + 60 * 1000).toISOString() : null;
    const now = new Date().toISOString();
    this.db.prepare(
      "UPDATE upstream_channels SET fail_count = ?, cooldown_until = ?, last_test_at = ?, last_test_ok = 0, last_error = ?, updated_at = ? WHERE id = ?"
    ).run(nextFail, cooldownUntil, now, String(errorMessage || "upstream error").slice(0, 300), now, Number(channelId));
  }

  /** Live-test connectivity and RTT latency for an image, kimi or scoring target. */
  async testConnectivity(input, liveConfig) {
    const src = input && typeof input === "object" ? input : {};
    let channelId = src.channel_id ? Number(src.channel_id) : null;
    let kind = String(src.kind || "").trim().toLowerCase();
    let baseurl = "";
    let endpoint = "";
    let model = "";
    let apikey = "";
    let scoringUrl = "";
    let scoringSecret = "";

    if (channelId && this.db) {
      const row = this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(channelId);
      if (!row) throw channelError("渠道不存在。", 404, "CHANNEL_NOT_FOUND");
      kind = String(row.kind);
      baseurl = String(row.baseurl);
      endpoint = String(row.endpoint);
      model = String(row.model || "");
      apikey = this._decryptApiKey(row.apikey_enc);
    } else if (kind === "scoring") {
      const sc = (liveConfig && liveConfig.scoring) || {};
      scoringUrl = String(src.internal_url || sc.internalUrl || "").trim().replace(/\/+$/, "");
      scoringSecret = String(src.internal_secret || sc.internalSecret || "");
    } else if (kind === "kimi" || kind === "image" || kind === "scoring_llm") {
      const cfg = (liveConfig && (kind === "scoring_llm" ? liveConfig.scoringLlm : liveConfig[kind])) || {};
      baseurl = String(src.baseurl !== undefined ? src.baseurl : (cfg.baseurl || cfg.baseUrl || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_BASEURL : ""))).trim();
      endpoint = String(src.endpoint !== undefined ? src.endpoint : (cfg.endpoint || (kind === "image" ? "/v1/images/edits" : DEFAULT_LLM_SCORING_ENDPOINT))).trim();
      model = String(src.model !== undefined ? src.model : (cfg.model || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_UPSTREAM_MODEL : ""))).trim();
      apikey = String(src.apikey && String(src.apikey).trim() ? src.apikey : (cfg.apikey || "")).trim();
    } else {
      throw channelError("测试类型必须为 image、kimi、scoring_llm 或 scoring。", 400, "INVALID_TEST_KIND");
    }

    const startedAt = Date.now();
    try {
      if (kind === "scoring") {
        if (!scoringUrl) {
          return { ok: false, kind, latency_ms: 0, error: "本地 Python ai-scoring 模块已移除" };
        }
        const resp = await fetch(scoringUrl + "/internal/v1/health", {
          headers: scoringSecret ? { "X-Internal-Secret": scoringSecret } : {},
          signal: AbortSignal.timeout(5000)
        });
        const latencyMs = Date.now() - startedAt;
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data) {
          return { ok: false, kind, latency_ms: latencyMs, http_status: resp.status, error: "Scoring HTTP " + resp.status };
        }
        return {
          ok: true,
          kind,
          latency_ms: latencyMs,
          http_status: resp.status,
          model_ready: Boolean(data.model_ready),
          device: data.device || "cpu",
          cached_heads: Number(data.cached_heads || 0),
          message: "打分服务连通正常 (" + latencyMs + "ms)"
        };
      }

      if (!baseurl) throw channelError("未配置 BaseURL。", 400, "UNCONFIGURED_BASEURL");
      if (!apikey) throw channelError("未配置 API Key。", 400, "UNCONFIGURED_APIKEY");

      if (kind === "kimi" || kind === "scoring_llm") {
        const isScoringLlm = kind === "scoring_llm";
        const isDeepSeekTest = /deepseek\.com/i.test(baseurl);
        const targetEp = (!endpoint || ["/v1/images/edits", "/images/edits"].includes(endpoint.toLowerCase())) ? DEFAULT_LLM_SCORING_ENDPOINT : endpoint;
        const targetModel = model || (isScoringLlm ? DEFAULT_LLM_SCORING_UPSTREAM_MODEL : (isDeepSeekTest ? "deepseek-flash" : "moonshot-v1-8k"));
        if (isScoringLlm && isReasoningModelName(targetModel)) {
          return { ok: false, kind, channel_id: channelId, latency_ms: 0, http_status: 400, error: "选品打分渠道禁止使用推理模型：" + targetModel };
        }
        const targetUrl = resolveEndpointUrl(baseurl, targetEp);
        const testPayload = isScoringLlm
          ? Object.assign({
            model: targetModel,
            temperature: 0,
            max_tokens: 32,
            stream: false,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: "Return strictly {\"score\":80} in JSON without reasoning." },
              { role: "user", content: "ping" }
            ]
          }, buildNonReasoningParams(baseurl, targetModel))
          : { model: targetModel, max_tokens: 512, stream: false, messages: [{ role: "user", content: "Reply OK" }] };
        const resp = await fetch(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apikey },
          body: JSON.stringify(testPayload),
          signal: AbortSignal.timeout(15000)
        });
        const latencyMs = Date.now() - startedAt;
        const payload = await resp.json().catch(() => null);
        if (!resp.ok) {
          const errMsg = (payload && payload.error && payload.error.message) || ("HTTP " + resp.status);
          if (channelId) this.markFailure(channelId, errMsg);
          return { ok: false, kind, channel_id: channelId, latency_ms: latencyMs, http_status: resp.status, error: errMsg };
        }
        if (channelId) this.markSuccess(channelId, latencyMs);
        const reply = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
        return {
          ok: true,
          kind,
          channel_id: channelId,
          latency_ms: latencyMs,
          http_status: resp.status,
          model: targetModel,
          preview: String(reply || "OK").slice(0, 60),
          message: (isScoringLlm ? "LLM 打分渠道响应正常 (" : "大模型响应正常 (") + latencyMs + "ms)"
        };
      }

      // kind === 'image' (Tuba): check <baseurl>/v1/models first, fallback to endpoint HEAD/OPTIONS reachability
      const modelsUrl = resolveEndpointUrl(baseurl, "/v1/models");
      let resp = await fetch(modelsUrl, {
        method: "GET",
        headers: { "Authorization": "Bearer " + apikey },
        signal: AbortSignal.timeout(10000)
      });
      if (resp.status === 404 || resp.status === 405) {
        const epUrl = resolveEndpointUrl(baseurl, endpoint || "/v1/images/edits");
        resp = await fetch(epUrl, {
          method: "OPTIONS",
          headers: { "Authorization": "Bearer " + apikey },
          signal: AbortSignal.timeout(10000)
        });
      }
      const latencyMs = Date.now() - startedAt;
      if (resp.status === 401 || resp.status === 403 || resp.status >= 500) {
        const errMsg = "HTTP " + resp.status;
        if (channelId) this.markFailure(channelId, errMsg);
        return { ok: false, kind, channel_id: channelId, latency_ms: latencyMs, http_status: resp.status, error: "鉴权或服务端异常：" + errMsg };
      }
      if (channelId) this.markSuccess(channelId, latencyMs);
      return {
        ok: true,
        kind,
        channel_id: channelId,
        latency_ms: latencyMs,
        http_status: resp.status,
        message: "生图上游节点可达 (" + latencyMs + "ms, HTTP " + resp.status + ")"
      };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const errMsg = String(error && error.message || "连接失败");
      if (channelId) this.markFailure(channelId, errMsg);
      return { ok: false, kind, channel_id: channelId, latency_ms: latencyMs, http_status: 0, error: errMsg };
    }
  }

  /** Build scheme+origin root from a channel baseurl (stripping trailing /v1 or endpoint segments). */
  _resolveBalanceOrigin(baseurl) {
    const raw = String(baseurl || "").trim().replace(/\/+$/, "");
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      return parsed.origin;
    } catch (_) {
      return raw.replace(/\/v1(?:\/.*)?$/i, "");
    }
  }

  /** Format a numeric currency amount cleanly for Admin UI badges. */
  _formatBalanceAmount(amount, currency) {
    const num = Number(amount);
    const cur = String(currency || "CNY").trim().toUpperCase() || "CNY";
    const sym = cur === "CNY" || cur === "RMB" ? "¥" : (cur === "USD" ? "$" : (cur + " "));
    if (!Number.isFinite(num)) return sym + "—";
    const abs = Math.abs(num);
    const fixed = abs > 0 && abs < 0.01 ? num.toFixed(4) : num.toFixed(2);
    return sym + fixed;
  }

  /** Probe one upstream balance adapter and normalize into a uniform result (never throws). */
  async _probeBalanceAdapter(adapter, origin, apikey, hostLower) {
    const headers = { "Authorization": "Bearer " + apikey, "Accept": "application/json" };
    const fetchJson = async (url) => {
      const resp = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(10000) });
      const data = await resp.json().catch(() => null);
      return { status: resp.status, ok: resp.ok, data };
    };

    if (adapter === "deepseek") {
      const r = await fetchJson(origin + "/user/balance");
      if (r.status === 401 || r.status === 403) return { authFailed: true, status: r.status, error: (r.data && r.data.error && r.data.error.message) || ("鉴权失败 HTTP " + r.status) };
      if (!r.ok || !r.data || !Array.isArray(r.data.balance_infos)) return null;
      const infos = r.data.balance_infos.filter((x) => x && x.total_balance !== undefined);
      if (!infos.length) return null;
      const primary = infos.find((x) => String(x.currency || "").toUpperCase() === "CNY") || infos[0];
      const currency = String(primary.currency || "CNY").toUpperCase();
      const total = Number(primary.total_balance);
      const granted = Number(primary.granted_balance || 0);
      const toppedUp = Number(primary.topped_up_balance || 0);
      const multiTexts = infos.map((x) => this._formatBalanceAmount(x.total_balance, x.currency));
      return {
        ok: true,
        supported: true,
        provider: "deepseek",
        is_available: r.data.is_available !== false,
        currency,
        total_balance: Number.isFinite(total) ? total : null,
        granted_balance: Number.isFinite(granted) ? granted : null,
        topped_up_balance: Number.isFinite(toppedUp) ? toppedUp : null,
        display_text: multiTexts.join(" / "),
        detail_text: `充值 ${this._formatBalanceAmount(toppedUp, currency)} · 赠送 ${this._formatBalanceAmount(granted, currency)}`,
        raw_balances: infos.map((x) => ({
          currency: String(x.currency || "").toUpperCase(),
          total_balance: String(x.total_balance ?? ""),
          granted_balance: String(x.granted_balance ?? ""),
          topped_up_balance: String(x.topped_up_balance ?? "")
        }))
      };
    }

    if (adapter === "moonshot") {
      const r = await fetchJson(origin + "/v1/users/me/balance");
      if (r.status === 401 || r.status === 403) return { authFailed: true, status: r.status, error: (r.data && r.data.error && r.data.error.message) || ("鉴权失败 HTTP " + r.status) };
      const d = r.data && r.data.data && typeof r.data.data === "object" ? r.data.data : null;
      if (!r.ok || !d || d.available_balance === undefined) return null;
      const currency = hostLower.endsWith(".ai") ? "USD" : "CNY";
      const total = Number(d.available_balance);
      const cash = Number(d.cash_balance ?? 0);
      const voucher = Number(d.voucher_balance ?? 0);
      return {
        ok: true,
        supported: true,
        provider: "moonshot",
        is_available: Number.isFinite(total) ? total > 0 : true,
        currency,
        total_balance: Number.isFinite(total) ? total : null,
        granted_balance: Number.isFinite(voucher) ? voucher : null,
        topped_up_balance: Number.isFinite(cash) ? cash : null,
        display_text: this._formatBalanceAmount(total, currency),
        detail_text: `现金 ${this._formatBalanceAmount(cash, currency)} · 代金券 ${this._formatBalanceAmount(voucher, currency)}`
      };
    }

    if (adapter === "siliconflow") {
      const r = await fetchJson(origin + "/v1/user/info");
      if (r.status === 401 || r.status === 403) return { authFailed: true, status: r.status, error: "鉴权失败 HTTP " + r.status };
      const d = r.data && r.data.data && typeof r.data.data === "object" ? r.data.data : null;
      if (!r.ok || !d || (d.totalBalance === undefined && d.balance === undefined)) return null;
      const currency = "CNY";
      const total = Number(d.totalBalance ?? d.balance);
      const granted = Number(d.balance ?? 0);
      const charge = Number(d.chargeBalance ?? 0);
      return {
        ok: true,
        supported: true,
        provider: "siliconflow",
        is_available: Number.isFinite(total) ? total > 0 : true,
        currency,
        total_balance: Number.isFinite(total) ? total : null,
        granted_balance: Number.isFinite(granted) ? granted : null,
        topped_up_balance: Number.isFinite(charge) ? charge : null,
        display_text: this._formatBalanceAmount(total, currency),
        detail_text: `充值 ${this._formatBalanceAmount(charge, currency)} · 赠送 ${this._formatBalanceAmount(granted, currency)}`
      };
    }

    if (adapter === "openrouter") {
      const r = await fetchJson(origin + "/api/v1/credits");
      if (r.status === 401 || r.status === 403) return { authFailed: true, status: r.status, error: "鉴权失败 HTTP " + r.status };
      const d = r.data && r.data.data && typeof r.data.data === "object" ? r.data.data : null;
      if (!r.ok || !d || d.total_credits === undefined) return null;
      const credits = Number(d.total_credits);
      const usage = Number(d.total_usage || 0);
      const remaining = Math.max(0, credits - usage);
      return {
        ok: true,
        supported: true,
        provider: "openrouter",
        is_available: remaining > 0,
        currency: "USD",
        total_balance: remaining,
        granted_balance: null,
        topped_up_balance: credits,
        display_text: this._formatBalanceAmount(remaining, "USD"),
        detail_text: `总额 ${this._formatBalanceAmount(credits, "USD")} · 已用 ${this._formatBalanceAmount(usage, "USD")}`
      };
    }

    if (adapter === "openai_dashboard") {
      const sub = await fetchJson(origin + "/v1/dashboard/billing/subscription");
      if (sub.status === 401 || sub.status === 403) return { authFailed: true, status: sub.status, error: "鉴权失败 HTTP " + sub.status };
      const hardLimit = Number(sub.data && (sub.data.hard_limit_usd ?? sub.data.system_hard_limit_usd));
      if (!sub.ok || !Number.isFinite(hardLimit)) return null;
      const now = new Date();
      const endDate = new Date(now.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10);
      const startDate = new Date(now.getTime() - 99 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const usageResp = await fetchJson(`${origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`);
      const usedUsd = usageResp.ok && usageResp.data && Number.isFinite(Number(usageResp.data.total_usage))
        ? Number(usageResp.data.total_usage) / 100
        : null;
      const remaining = usedUsd !== null ? Math.max(0, hardLimit - usedUsd) : hardLimit;
      return {
        ok: true,
        supported: true,
        provider: "openai_compatible_relay",
        is_available: remaining > 0,
        currency: "USD",
        total_balance: remaining,
        granted_balance: null,
        topped_up_balance: hardLimit,
        display_text: this._formatBalanceAmount(remaining, "USD"),
        detail_text: usedUsd !== null
          ? `总额 ${this._formatBalanceAmount(hardLimit, "USD")} · 已用 ${this._formatBalanceAmount(usedUsd, "USD")}`
          : `总额度 ${this._formatBalanceAmount(hardLimit, "USD")}`
      };
    }

    return null;
  }

  /** Query upstream API balance for a scoring_llm or kimi (text LLM) channel or legacy fallback node. */
  async queryChannelBalance(input, liveConfig) {
    const src = input && typeof input === "object" ? input : {};
    const channelId = src.channel_id ? Number(src.channel_id) : null;
    let kind = String(src.kind || "").trim().toLowerCase();
    let baseurl = "";
    let apikey = "";
    let channelName = "";

    if (channelId && this.db) {
      const row = this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(channelId);
      if (!row) throw channelError("渠道不存在。", 404, "CHANNEL_NOT_FOUND");
      kind = String(row.kind || "").trim().toLowerCase();
      baseurl = String(row.baseurl || "").trim();
      apikey = this._decryptApiKey(row.apikey_enc);
      channelName = String(row.name || "");
    } else if (kind === "kimi" || kind === "scoring_llm") {
      const cfg = (liveConfig && (kind === "scoring_llm" ? liveConfig.scoringLlm : liveConfig.kimi)) || {};
      baseurl = String(src.baseurl !== undefined ? src.baseurl : (cfg.baseurl || cfg.baseUrl || (kind === "scoring_llm" ? DEFAULT_LLM_SCORING_BASEURL : ""))).trim();
      apikey = String(src.apikey && String(src.apikey).trim() ? src.apikey : (cfg.apikey || "")).trim();
      channelName = kind === "scoring_llm" ? "兜底 LLM 打分节点" : "兜底文本大模型节点";
    } else {
      throw channelError("仅支持对 scoring_llm（通用 LLM 打分）和 kimi（文本大模型）渠道查询余额。", 400, "BALANCE_KIND_UNSUPPORTED");
    }

    if (kind !== "kimi" && kind !== "scoring_llm") {
      throw channelError("仅支持对 scoring_llm 和 kimi（文本模型）渠道查询上游余额。", 400, "BALANCE_KIND_UNSUPPORTED");
    }
    if (!baseurl) throw channelError("未配置 BaseURL，无法查询余额。", 400, "UNCONFIGURED_BASEURL");
    if (!apikey) throw channelError("未配置 API Key，无法查询余额。", 400, "UNCONFIGURED_APIKEY");

    const origin = this._resolveBalanceOrigin(baseurl);
    let hostLower = "";
    try { hostLower = new URL(origin).hostname.toLowerCase(); } catch (_) {}

    let adapters;
    if (hostLower.includes("deepseek.com")) {
      adapters = ["deepseek"];
    } else if (hostLower.includes("moonshot.cn") || hostLower.includes("moonshot.ai")) {
      adapters = ["moonshot"];
    } else if (hostLower.includes("siliconflow.")) {
      adapters = ["siliconflow"];
    } else if (hostLower.includes("openrouter.ai")) {
      adapters = ["openrouter"];
    } else {
      // Custom proxy / OneAPI / NewAPI / compatible gateway: probe common standards cleanly.
      adapters = kind === "kimi"
        ? ["moonshot", "deepseek", "openai_dashboard", "siliconflow"]
        : ["deepseek", "moonshot", "openai_dashboard", "siliconflow"];
    }

    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    let finalResult = null;
    let authFailure = null;
    let networkErr = null;

    for (const adapter of adapters) {
      try {
        const res = await this._probeBalanceAdapter(adapter, origin, apikey, hostLower);
        if (res && res.ok) {
          finalResult = Object.assign({}, res, {
            kind,
            channel_id: channelId,
            channel_name: channelName,
            latency_ms: Math.max(0, Date.now() - startedAt),
            checked_at: checkedAt
          });
          break;
        }
        if (res && res.authFailed && !authFailure) {
          authFailure = res;
          if (adapters.length === 1) break;
        }
      } catch (err) {
        networkErr = err;
      }
    }

    if (!finalResult) {
      if (authFailure) {
        finalResult = {
          ok: false,
          supported: true,
          kind,
          channel_id: channelId,
          channel_name: channelName,
          provider: adapters[0] || "unknown",
          display_text: "鉴权失败",
          detail_text: authFailure.error || "API Key 无效或无余额读取权限",
          error: authFailure.error || ("鉴权失败 HTTP " + authFailure.status),
          latency_ms: Math.max(0, Date.now() - startedAt),
          checked_at: checkedAt
        };
      } else if (networkErr && adapters.length === 1) {
        finalResult = {
          ok: false,
          supported: true,
          kind,
          channel_id: channelId,
          channel_name: channelName,
          provider: adapters[0] || "unknown",
          display_text: "查询超时/失败",
          detail_text: String(networkErr.message || "网络不可达").slice(0, 120),
          error: String(networkErr.message || "网络不可达"),
          latency_ms: Math.max(0, Date.now() - startedAt),
          checked_at: checkedAt
        };
      } else {
        finalResult = {
          ok: false,
          supported: false,
          kind,
          channel_id: channelId,
          channel_name: channelName,
          provider: "unsupported",
          display_text: "不支持 API 查余额",
          detail_text: "该上游接口未开放 API Key 余额查询，请前往厂商控制台查看",
          error: "该上游接口不支持通过 API Key 查询余额（已自动兼容 DeepSeek / Moonshot Kimi / 硅基流动 / OpenRouter / NewAPI 等常见标准）",
          latency_ms: Math.max(0, Date.now() - startedAt),
          checked_at: checkedAt
        };
      }
    }

    let updatedChannel = null;
    if (channelId && this.db) {
      const persisted = {
        ok: Boolean(finalResult.ok),
        supported: finalResult.supported !== false,
        provider: finalResult.provider || "",
        is_available: finalResult.is_available !== false,
        currency: finalResult.currency || "",
        total_balance: finalResult.total_balance ?? null,
        granted_balance: finalResult.granted_balance ?? null,
        topped_up_balance: finalResult.topped_up_balance ?? null,
        display_text: finalResult.display_text || "",
        detail_text: finalResult.detail_text || "",
        error: finalResult.error || "",
        checked_at: checkedAt
      };
      this.db.prepare("UPDATE upstream_channels SET last_balance_json = ?, last_balance_at = ? WHERE id = ?")
        .run(JSON.stringify(persisted), checkedAt, channelId);
      const refreshedRow = this.db.prepare("SELECT * FROM upstream_channels WHERE id = ?").get(channelId);
      if (refreshedRow) updatedChannel = this._formatAdminRow(refreshedRow);
    }

    return Object.assign({}, finalResult, updatedChannel ? { channel: updatedChannel } : {});
  }

  /** Refresh upstream API balances in parallel for all configured scoring_llm and kimi channels. */
  async refreshAllLlmBalances(liveConfig) {
    if (!this.db) return { total: 0, succeeded: 0, unsupported: 0, failed: 0, results: [] };
    const rows = this.db.prepare(
      "SELECT id, kind, name FROM upstream_channels WHERE kind IN ('scoring_llm', 'kimi') AND is_active = 1 ORDER BY kind ASC, priority DESC, id ASC"
    ).all();
    const results = await Promise.all(rows.map(async (row) => {
      try {
        return await this.queryChannelBalance({ channel_id: row.id }, liveConfig);
      } catch (err) {
        return {
          ok: false,
          supported: false,
          kind: String(row.kind),
          channel_id: Number(row.id),
          channel_name: String(row.name || ""),
          error: String(err && err.message || "查询失败"),
          checked_at: new Date().toISOString()
        };
      }
    }));
    const succeeded = results.filter((r) => r && r.ok).length;
    const unsupported = results.filter((r) => r && !r.ok && r.supported === false).length;
    const failed = results.length - succeeded - unsupported;
    return { total: results.length, succeeded, unsupported, failed, results };
  }
}

module.exports = {
  ChannelService: ChannelService,
  channelError: channelError,
  resolveEndpointUrl: resolveEndpointUrl
};
