const fs = require("node:fs");
const path = require("node:path");

const serverRoot = path.resolve(__dirname, "..", "..");
const repoRoot = path.resolve(serverRoot, "..");
const configPath = path.resolve(__dirname, "..", "config.json");
const exampleConfigPath = path.resolve(__dirname, "..", "config.example.json");
let dotEnvLoaded = false;

/** Parse .env lines once into process.env without overwriting existing OS env vars. */
function loadDotEnvOnce() {
  if (dotEnvLoaded) {
    return;
  }
  dotEnvLoaded = true;
  const candidates = process.env.FASHIONCLIP_ENV_FILE ? [path.resolve(repoRoot, process.env.FASHIONCLIP_ENV_FILE)] : [
    path.join(serverRoot, ".env"),
    path.join(repoRoot, ".env")
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const filePath = candidates[i];
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const content = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const lines = content.split(/\r?\n/);
    for (let j = 0; j < lines.length; j += 1) {
      const line = lines[j].trim();
      if (!line || line.startsWith("#")) {
        continue;
      }
      const eqIndex = line.indexOf("=");
      if (eqIndex <= 0) {
        continue;
      }
      const key = line.slice(0, eqIndex).trim();
      let val = line.slice(eqIndex + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    break;
  }
}

/** Ensure desktop-mode installations still have an optional fallback config.json. */
function ensureServerConfigFile() {
  if (process.env.APP_RUNTIME_MODE === "cloud" || process.platform !== "win32") {
    return;
  }
  if (!fs.existsSync(configPath) && fs.existsSync(exampleConfigPath)) {
    fs.copyFileSync(exampleConfigPath, configPath);
  }
}

/** Parse a comma-separated environment list into trimmed non-empty entries. */
function splitListEnv(value) {
  return String(value || "")
    .split(",")
    .map(function trimItem(item) { return item.trim(); })
    .filter(Boolean);
}

/** Normalize CORS origin list merging env overrides and safe localhost dev defaults. */
function normalizeCorsOrigins(origins, host, port) {
  const result = [];
  const envOrigins = splitListEnv(process.env.CORS_ORIGINS);
  const defaults = [
    "http://" + host + ":" + port,
    "http://127.0.0.1:" + port,
    "http://localhost:" + port,
    "chrome-extension://*"
  ];
  const configured = Array.isArray(origins) ? origins : [];
  for (const item of envOrigins.concat(configured).concat(defaults)) {
    const value = String(item || "").trim();
    if (value && result.indexOf(value) < 0) {
      result.push(value);
    }
  }
  return result;
}

/** Resolve unified cross-platform directory layout under STORAGE_ROOT. */
function normalizeStorage(storage) {
  const source = storage && typeof storage === "object" ? storage : {};
  const configuredRoot = process.env.STORAGE_ROOT
    ? path.resolve(serverRoot, process.env.STORAGE_ROOT)
    : path.join(repoRoot, "data");
  const cacheDirectory = path.join(configuredRoot, "tenants");
  const imageDirectory = path.join(configuredRoot, "tenants");
  const runtimeDirectory = path.join(configuredRoot, "runtime");
  const modelsDirectory = path.join(configuredRoot, "models");
  const weightsDirectory = path.join(configuredRoot, "weights");
  const dbFilePath = process.env.SQLITE_DB_PATH
    ? path.resolve(serverRoot, process.env.SQLITE_DB_PATH)
    : path.join(configuredRoot, "db", "fashionclip.db");
  const weightsDbFilePath = process.env.WEIGHTS_DB_PATH
    ? path.resolve(serverRoot, process.env.WEIGHTS_DB_PATH)
    : path.join(path.dirname(dbFilePath), "weights.db");
  const permanentProductsDbFilePath = process.env.PERMANENT_PRODUCTS_DB_PATH
    ? path.resolve(serverRoot, process.env.PERMANENT_PRODUCTS_DB_PATH)
    : path.join(path.dirname(dbFilePath), "permanent_products.db");

  return {
    storageRoot: configuredRoot,
    privateImagesDirectory: String(process.env.STARSPACE_IMAGE_DIR || "").trim(),
    tenantsDirectory: cacheDirectory,
    cacheDirectory: cacheDirectory,
    imageDirectory: imageDirectory,
    historyDirectory: path.join(runtimeDirectory, "history"),
    runtimeDirectory: runtimeDirectory,
    modelsDirectory: modelsDirectory,
    weightsDirectory: weightsDirectory,
    dbFilePath: dbFilePath,
    weightsDbFilePath: weightsDbFilePath,
    permanentProductsDbFilePath: permanentProductsDbFilePath,
    historyLimit: Number(process.env.HISTORY_LIMIT || source.historyLimit || 200)
  };
}

/** Return the public Kimi timeout with the safe lower bound applied. */
function normalizeKimiTimeoutMs(value) {
  const numeric = Number(value);
  return Math.max(600000, Number.isFinite(numeric) && numeric > 0 ? numeric : 600000);
}

/** Read complete server configuration combining .env, OS environment and non-secret file defaults. */
function readServerConfig() {
  loadDotEnvOnce();
  const runtimeMode = String(process.env.APP_RUNTIME_MODE || "cloud").toLowerCase() === "desktop" ? "desktop" : "cloud";
  let source = {};
  if (fs.existsSync(configPath)) {
    try {
      source = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (error) {
      source = {};
    }
  }

  const server = source.server && typeof source.server === "object" ? source.server : {};
  const host = String(process.env.HOST || server.host || (runtimeMode === "cloud" ? "0.0.0.0" : "127.0.0.1"));
  const port = Number(process.env.PORT || server.port || 3000);
  source.runtimeMode = runtimeMode;
  source.server = {
    host: host,
    port: port,
    corsOrigins: normalizeCorsOrigins(server.corsOrigins, host, port),
    publicOrigins: splitListEnv(process.env.PUBLIC_ORIGINS).concat([
      "http://127.0.0.1:" + port,
      "http://localhost:" + port
    ])
  };
  source.storage = normalizeStorage(source.storage);

  source.security = {
    jwtSecret: String(process.env.JWT_ACCESS_SECRET ?? (runtimeMode === "desktop" ? "dev-local-jwt-secret-change-in-prod" : "")),
    imageUrlSignSecret: String(process.env.IMAGE_URL_SIGN_SECRET ?? (runtimeMode === "desktop" ? process.env.JWT_ACCESS_SECRET || "dev-image-sign-secret" : "")),
    encryptionMasterKey: String(process.env.ENCRYPTION_MASTER_KEY ?? (runtimeMode === "desktop" ? process.env.JWT_ACCESS_SECRET || "dev-master-key-32-bytes" : "")),
    internalScoringSecret: String(process.env.INTERNAL_SCORING_SECRET ?? (runtimeMode === "desktop" ? "dev-internal-scoring-secret" : "")),
    useXAccelRedirect: String(process.env.USE_X_ACCEL_REDIRECT || "false").toLowerCase() === "true"
  };

  source.scoring = {
    internalUrl: String(process.env.INTERNAL_SCORING_URL || "").replace(/\/+$/, ""),
    internalSecret: source.security.internalScoringSecret
  };

  const fileCpuPool = source.image_cpu_pool || {};
  source.image_cpu_pool = Object.assign({}, fileCpuPool, {
    size: Number(process.env.IMAGE_CPU_WORKERS ?? fileCpuPool.size ?? 2),
    max_input_mb: Number(process.env.IMAGE_CPU_MAX_INPUT_MB ?? fileCpuPool.max_input_mb ?? 128),
    max_working_mb: Number(process.env.IMAGE_CPU_MAX_WORKING_MB ?? fileCpuPool.max_working_mb ?? 256)
  });

  const fileImage = source.image && typeof source.image === "object" ? source.image : {};
  source.image = Object.assign({}, fileImage, {
    baseurl: process.env.IMAGE_PROVIDER_BASEURL || fileImage.baseurl || "",
    endpoint: process.env.IMAGE_PROVIDER_ENDPOINT || fileImage.endpoint || "",
    apikey: process.env.IMAGE_PROVIDER_APIKEY || fileImage.apikey || source.apikey || "",
    model: process.env.IMAGE_PROVIDER_MODEL || fileImage.model || ""
  });

  const fileKimi = source.kimi && typeof source.kimi === "object" ? source.kimi : {};
  source.kimi = Object.assign({}, fileKimi, {
    baseurl: process.env.KIMI_BASEURL || fileKimi.baseurl || "",
    endpoint: process.env.KIMI_ENDPOINT || fileKimi.endpoint || "",
    apikey: process.env.KIMI_APIKEY || fileKimi.apikey || "",
    model: process.env.KIMI_MODEL || fileKimi.model || "",
    timeout_ms: normalizeKimiTimeoutMs(process.env.KIMI_TIMEOUT_MS || fileKimi.timeout_ms)
  });

  const fileScoringLlm = source.scoringLlm && typeof source.scoringLlm === "object" ? source.scoringLlm : {};
  const rawScoringLlmTimeout = Number(process.env.SCORING_LLM_TIMEOUT_MS || fileScoringLlm.timeout_ms || 45000);
  source.scoringLlm = Object.assign({}, fileScoringLlm, {
    baseurl: process.env.SCORING_LLM_BASEURL || fileScoringLlm.baseurl || "https://api.deepseek.com",
    endpoint: process.env.SCORING_LLM_ENDPOINT || fileScoringLlm.endpoint || "/chat/completions",
    apikey: process.env.SCORING_LLM_APIKEY || fileScoringLlm.apikey || "",
    model: process.env.SCORING_LLM_MODEL || fileScoringLlm.model || "deepseek-chat",
    supports_vision: String(process.env.SCORING_LLM_SUPPORTS_VISION ?? fileScoringLlm.supports_vision ?? "false").toLowerCase() === "true",
    timeout_ms: Number.isFinite(rawScoringLlmTimeout) && rawScoringLlmTimeout >= 5000 ? Math.min(300000, Math.floor(rawScoringLlmTimeout)) : 45000
  });

  source.cnOutboundProxyUrl = String(process.env.CN_OUTBOUND_PROXY_URL || "");
  return source;
}

/** Persist non-security runtime preferences (blocked for arbitrary secret writes in cloud mode unless admin). */
function writeServerConfig(nextConfig) {
  const mode = String(process.env.APP_RUNTIME_MODE || "cloud").toLowerCase();
  if (mode !== "desktop") {
    // Update process env overrides in-memory for current process only; never persist secrets to shared web files.
    const cfg = nextConfig && typeof nextConfig === "object" ? nextConfig : {};
    if (cfg.image && cfg.image.apikey) {
      process.env.IMAGE_PROVIDER_APIKEY = String(cfg.image.apikey);
    }
    if (cfg.kimi && cfg.kimi.apikey) {
      process.env.KIMI_APIKEY = String(cfg.kimi.apikey);
    }
    return readServerConfig();
  }
  fs.writeFileSync(configPath, JSON.stringify(nextConfig, null, 2), "utf8");
  return readServerConfig();
}

/** Return browser-safe configuration with every credential masked. */
function createPublicServerConfig(config) {
  const source = config || readServerConfig();
  const image = source.image && typeof source.image === "object" ? source.image : source;
  const kimi = source.kimi && typeof source.kimi === "object" ? source.kimi : {};
  return {
    runtimeMode: source.runtimeMode,
    api_policy: source.api_policy || require("../../../shared/api-policy").DEFAULTS,
    server: {
      port: source.server.port,
      corsOrigins: source.server.corsOrigins
    },
    image: {
      baseurl: image.baseurl || "",
      endpoint: image.endpoint || "",
      generation_endpoint: image.generation_endpoint || "",
      generation_size: image.generation_size || "1024x1024",
      image_timeout_ms: 600000,
      quality: ["low", "medium", "high", "auto"].includes(String(image.quality || "high").toLowerCase())
        ? String(image.quality || "high").toLowerCase()
        : "high",
      model: image.model || "",
      price: image.price || {},
      edit_prompt: image.edit_prompt || "",
      mask_prompt: image.mask_prompt || "",
      mask_cutout_prompt: image.mask_cutout_prompt || "",
      apikey_masked: maskSecret(image.apikey)
    },
    kimi: {
      baseurl: kimi.baseurl || "",
      endpoint: kimi.endpoint || "",
      model: kimi.model || "",
      timeout_ms: normalizeKimiTimeoutMs(kimi.timeout_ms),
      apikey_masked: maskSecret(kimi.apikey)
    },
    scoring_llm: {
      baseurl: (source.scoringLlm && source.scoringLlm.baseurl) || "https://api.deepseek.com",
      endpoint: (source.scoringLlm && source.scoringLlm.endpoint) || "/chat/completions",
      model: (source.scoringLlm && source.scoringLlm.model) || "deepseek-chat",
      supports_vision: Boolean(source.scoringLlm && source.scoringLlm.supports_vision),
      timeout_ms: Number((source.scoringLlm && source.scoringLlm.timeout_ms) || 45000),
      apikey_masked: maskSecret(source.scoringLlm && source.scoringLlm.apikey)
    }
  };
}

/** Return whether one configuration key must never expose its raw value. */
function isSensitiveConfigKey(key) {
  return /(?:api[_-]?key|app[_-]?id|private[_-]?key|secret|password|passwd|token|cookie|authorization|credential|encryption|jwt|access[_-]?(?:code|hash))/i.test(String(key || ""));
}

/** Fully hide one present diagnostic credential regardless of its original length. */
function maskConfigSecret(value) {
  return value === undefined || value === null || String(value) === "" ? "" : "••••••";
}

/** Recursively clone server configuration while masking every credential-shaped field. */
function redactServerConfigValue(value, key) {
  if (isSensitiveConfigKey(key)) {
    return maskConfigSecret(value);
  }
  if (Array.isArray(value)) {
    return value.map(function redactArrayItem(item) {
      return redactServerConfigValue(item, "");
    });
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const childKey of Object.keys(value)) {
      result[childKey] = redactServerConfigValue(value[childKey], childKey);
    }
    return result;
  }
  return value;
}

/** Return the complete server configuration with secrets masked for admin diagnostics. */
function createRedactedServerConfig(config) {
  return redactServerConfigValue(config || readServerConfig(), "");
}

/** Mask a secret without revealing enough characters to reconstruct it. */
function maskSecret(value) {
  const text = String(value || "");
  if (!text) {
    return "";
  }
  return text.slice(0, 3) + "••••••" + text.slice(-4);
}

module.exports = {
  ensureServerConfigFile: ensureServerConfigFile,
  normalizeCorsOrigins: normalizeCorsOrigins,
  readServerConfig: readServerConfig,
  writeServerConfig: writeServerConfig,
  createPublicServerConfig: createPublicServerConfig,
  createRedactedServerConfig: createRedactedServerConfig
};
