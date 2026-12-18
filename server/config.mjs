import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const LOCAL_DIR = path.join(ROOT_DIR, 'local');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
export const EXPORTS_DIR = path.join(ROOT_DIR, 'exports');
export const CONFIG_PATH = path.join(LOCAL_DIR, 'config.json');

for (const dir of [LOCAL_DIR, DATA_DIR, UPLOADS_DIR, OUTPUTS_DIR, EXPORTS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const DEFAULT_CONFIG = {
  apiUrl: process.env.IMAGE_API_URL || 'https://api.tuba.ink/v1/chat/completions',
  apiKey: process.env.IMAGE_API_KEY || '',
  model: process.env.IMAGE_MODEL || 'gpt-image-2.6',
  concurrency: Number(process.env.IMAGE_CONCURRENCY || 3),
  rpmLimit: Number(process.env.IMAGE_RPM_LIMIT || 0), // 0 = unlimited, >0 = max requests started per minute
  timeoutMs: Number(process.env.IMAGE_TIMEOUT_MS || 180000),
  maxRetries: Number(process.env.IMAGE_MAX_RETRIES || 2),
  exportMaxKb: Number(process.env.EXPORT_MAX_KB || 500),
  adminPassword: process.env.ADMIN_PASSWORD || '' // empty = no login required (local dev); set for public deploy
};

export function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const merged = { ...DEFAULT_CONFIG, ...raw };
      // Allow environment variables to override when deployed in Docker/PaaS
      if (process.env.IMAGE_API_URL) merged.apiUrl = process.env.IMAGE_API_URL;
      if (process.env.IMAGE_API_KEY) merged.apiKey = process.env.IMAGE_API_KEY;
      if (process.env.IMAGE_MODEL) merged.model = process.env.IMAGE_MODEL;
      if (process.env.ADMIN_PASSWORD) merged.adminPassword = process.env.ADMIN_PASSWORD;
      return merged;
    }
  } catch (err) {
    console.error('[config] read failed:', err.message);
  }
  return { ...DEFAULT_CONFIG };
}

export function saveConfig(patch) {
  const cur = loadConfig();
  const next = {
    ...cur,
    ...(patch.apiUrl !== undefined ? { apiUrl: String(patch.apiUrl).trim() } : {}),
    ...(patch.apiKey !== undefined && String(patch.apiKey).trim() !== '' ? { apiKey: String(patch.apiKey).trim() } : {}),
    ...(patch.model !== undefined ? { model: String(patch.model).trim() } : {}),
    ...(patch.concurrency !== undefined ? { concurrency: Math.max(1, Math.min(30, Number(patch.concurrency) || 3)) } : {}),
    ...(patch.rpmLimit !== undefined ? { rpmLimit: Math.max(0, Math.min(600, Number(patch.rpmLimit) || 0)) } : {}),
    ...(patch.timeoutMs !== undefined ? { timeoutMs: Math.max(30000, Math.min(600000, Number(patch.timeoutMs) || 180000)) } : {}),
    ...(patch.maxRetries !== undefined ? { maxRetries: Math.max(0, Math.min(5, Number(patch.maxRetries) ?? 2)) } : {}),
    ...(patch.exportMaxKb !== undefined ? { exportMaxKb: Math.max(100, Math.min(2800, Number(patch.exportMaxKb) || 500)) } : {}),
    ...(patch.adminPassword !== undefined ? { adminPassword: String(patch.adminPassword).trim() } : {})
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function getPublicConfig() {
  const c = loadConfig();
  const masked = c.apiKey
    ? (c.apiKey.length > 12 ? `${c.apiKey.slice(0, 7)}...${c.apiKey.slice(-4)}` : '******')
    : '';
  return {
    apiUrl: c.apiUrl,
    apiKeyMasked: masked,
    hasApiKey: Boolean(c.apiKey),
    model: c.model,
    concurrency: c.concurrency,
    rpmLimit: c.rpmLimit || 0,
    timeoutMs: c.timeoutMs,
    maxRetries: c.maxRetries,
    exportMaxKb: c.exportMaxKb,
    hasAdminPassword: Boolean(c.adminPassword)
  };
}
