import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, OUTPUTS_DIR } from './config.mjs';
import { fileToApiDataUrl, saveBufferToDir, convertToOptimizedJpg } from './store.mjs';

function extractImageFromChoice(data) {
  const choice = data?.choices?.[0];
  const msg = choice?.message || {};
  const content = msg.content;

  if (Array.isArray(msg.images) && msg.images.length) {
    const first = msg.images[0];
    const u = typeof first === 'string' ? first : (first?.image_url?.url || first?.url || first?.b64_json);
    if (u) return u;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'image_url' && part?.image_url?.url) return part.image_url.url;
      if (part?.type === 'image' && part?.url) return part.url;
      if (part?.b64_json) return `data:image/png;base64,${part.b64_json}`;
    }
  }
  if (typeof content === 'string') {
    const mdData = /!\[[^\]]*\]\((data:image\/[a-zA-Z0-9+.-]+;base64,[^)\s]+)\)/.exec(content);
    if (mdData) return mdData[1];
    const mdHttp = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/.exec(content);
    if (mdHttp) return mdHttp[1];
    const rawData = /(data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+)/.exec(content);
    if (rawData) return rawData[1];
    const rawHttp = /(https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp)(?:\?[^\s"'<>)]*)?)/i.exec(content);
    if (rawHttp) return rawHttp[1];
  }
  if (Array.isArray(data?.data) && data.data.length) {
    const d0 = data.data[0];
    if (d0?.url) return d0.url;
    if (d0?.b64_json) return `data:image/png;base64,${d0.b64_json}`;
  }

  const preview = typeof content === 'string' ? content.slice(0, 180) : JSON.stringify(data).slice(0, 180);
  throw new Error(`接口返回未包含图片：${preview}`);
}

async function downloadOrDecodeImage(imageRef, signal) {
  if (imageRef.startsWith('data:image/')) {
    const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/s.exec(imageRef);
    if (!m) throw new Error('Base64 图片格式异常');
    const ext = m[1].includes('png') ? '.png' : (m[1].includes('webp') ? '.webp' : '.jpg');
    return { buffer: Buffer.from(m[2], 'base64'), ext };
  }

  const res = await fetch(imageRef, { signal });
  if (!res.ok) throw new Error(`下载成图失败 HTTP ${res.status}`);
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  let ext = '.png';
  if (ct.includes('jpeg') || ct.includes('jpg') || /\.jpe?g(\?|$)/i.test(imageRef)) ext = '.jpg';
  else if (ct.includes('webp') || /\.webp(\?|$)/i.test(imageRef)) ext = '.webp';
  const arr = await res.arrayBuffer();
  return { buffer: Buffer.from(arr), ext };
}

function isRetryableError(err) {
  const msg = String(err?.message || '');
  if (/AbortError|aborted|手动取消/i.test(msg)) return false;
  if (/HTTP (400|401|402|403)\b/i.test(msg)) return false;
  if (/余额不足|invalid_api_key|content_policy|safety/i.test(msg)) return false;
  return true;
}

export async function callImageModel({ imagePaths, prompt, prefix = 'out', signal, onAttempt }) {
  const cfg = loadConfig();
  if (!cfg.apiKey) {
    throw new Error('尚未配置 API Key，请先在后台填写');
  }

  const imageParts = [];
  for (const p of imagePaths) {
    if (!fs.existsSync(p)) throw new Error(`输入图片不存在：${path.basename(p)}`);
    const dataUrl = await fileToApiDataUrl(p, 1280);
    imageParts.push({ type: 'image_url', image_url: { url: dataUrl } });
  }

  const payload = {
    model: cfg.model || 'gpt-image-2',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...imageParts
        ]
      }
    ]
  };

  let lastErr = null;
  const maxAttempts = Math.max(1, (cfg.maxRetries ?? 2) + 1);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new Error('任务已手动取消');
    if (onAttempt) onAttempt(attempt, maxAttempts);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('单张请求超时，请点重跑')), cfg.timeoutMs || 180000);
    const onParentAbort = () => controller.abort(new Error('任务已手动取消'));
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const resp = await fetch(cfg.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const rawText = await resp.text();
      if (!resp.ok) {
        let detail = rawText.slice(0, 200);
        try {
          const j = JSON.parse(rawText);
          detail = j?.error?.message || j?.message || detail;
        } catch {}
        throw new Error(`HTTP ${resp.status}: ${detail}`);
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error(`返回非 JSON：${rawText.slice(0, 160)}`);
      }

      const imageRef = extractImageFromChoice(data);
      const { buffer, ext } = await downloadOrDecodeImage(imageRef, controller.signal);

      const savedOrig = saveBufferToDir(OUTPUTS_DIR, buffer, ext, prefix);
      const jpgName = savedOrig.filename.replace(/\.[^.]+$/, '_1688.jpg');
      const jpgFullPath = path.join(OUTPUTS_DIR, jpgName);
      const opt = await convertToOptimizedJpg(savedOrig.fullPath, jpgFullPath, 1200, cfg.exportMaxKb || 500);

      return {
        file: savedOrig.filename,
        url: `/files/outputs/${savedOrig.filename}`,
        jpgFile: opt.ok ? jpgName : savedOrig.filename,
        jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${savedOrig.filename}`,
        jpgSizeKb: Math.round(opt.size / 1024),
        origSizeKb: Math.round(buffer.length / 1024),
        remoteUrl: imageRef.startsWith('http') ? imageRef : ''
      };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw new Error('任务已手动取消');
      if (attempt < maxAttempts && isRetryableError(err)) {
        await new Promise(r => setTimeout(r, attempt * 2000));
        continue;
      }
      break;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  throw lastErr || new Error('生成失败');
}

export async function testApiConnectivity() {
  const cfg = loadConfig();
  if (!cfg.apiKey) throw new Error('未填写生图 API Key');
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('连接超时')), 25000);
  try {
    const modelsUrl = cfg.apiUrl.replace(/\/chat\/completions\/?$/, '/models');
    if (modelsUrl !== cfg.apiUrl) {
      const r = await fetch(modelsUrl, {
        headers: { 'Authorization': `Bearer ${cfg.apiKey}` },
        signal: controller.signal
      });
      if (r.ok) {
        return { ok: true, latencyMs: Date.now() - startedAt, detail: `连接正常 (HTTP ${r.status})` };
      }
    }
    const resp = await fetch(cfg.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 }),
      signal: controller.signal
    });
    const txt = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 140)}`);
    return { ok: true, latencyMs: Date.now() - startedAt, detail: `接口可用 (HTTP ${resp.status})` };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonObjectLoose(rawContent) {
  const txt = String(rawContent || '').trim();
  // Strip ```json ... ``` fences if present
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(txt);
  const candidate = fenced ? fenced[1].trim() : txt;
  try {
    return JSON.parse(candidate);
  } catch {}
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  }
  throw new Error(`DeepSeek 返回非合法 JSON：${txt.slice(0, 180)}`);
}

/**
 * Call DeepSeek-V4.1-Flash (deepseek-flash) vision multimodal API to inspect a group jewelry photo
 * and return structured JSON schema listing each distinct SKU to split concurrently!
 */
export async function analyzeSkuWithDeepSeek({ imagePath, prompt, signal }) {
  const cfg = loadConfig();
  if (!cfg.deepseekApiKey) {
    throw new Error('尚未配置 DeepSeek API Key，请先到「后台」填写');
  }
  if (!fs.existsSync(imagePath)) {
    throw new Error(`合照源图不存在：${path.basename(imagePath)}`);
  }

  const dataUrl = await fileToApiDataUrl(imagePath, 1024);
  const basePayload = {
    model: cfg.deepseekModel || 'deepseek-flash',
    temperature: 0.1,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }
    ]
  };

  async function doCall(useJsonMode) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('DeepSeek 识图超时')), 90000);
    const onAbort = () => controller.abort(new Error('任务已手动取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const payload = useJsonMode ? { ...basePayload, response_format: { type: 'json_object' } } : basePayload;
      const resp = await fetch(cfg.deepseekUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.deepseekApiKey}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        let detail = rawText.slice(0, 220);
        try {
          const j = JSON.parse(rawText);
          detail = j?.error?.message || j?.message || detail;
        } catch {}
        const err = new Error(`DeepSeek HTTP ${resp.status}: ${detail}`);
        err.status = resp.status;
        throw err;
      }
      const data = JSON.parse(rawText);
      const content = data?.choices?.[0]?.message?.content;
      const textContent = Array.isArray(content)
        ? content.map(p => p?.text || '').join('\n')
        : String(content || '');
      return parseJsonObjectLoose(textContent);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let parsed;
  try {
    parsed = await doCall(true);
  } catch (err) {
    // Fallback if a proxy doesn't support response_format
    if (err.status === 400 && !signal?.aborted) {
      parsed = await doCall(false);
    } else {
      throw err;
    }
  }

  const rawItems = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.skus) ? parsed.skus : []);
  if (!rawItems.length) {
    throw new Error('DeepSeek 未识别出可拆分的 SKU 列表');
  }

  const items = rawItems.slice(0, 24).map((it, idx) => ({
    skuName: String(it.sku_name || it.name || `SKU${idx + 1}`).trim().slice(0, 24) || `SKU${idx + 1}`,
    position: String(it.position || `第${idx + 1}个位置`).trim().slice(0, 60),
    desc: String(it.desc || it.description || it.sku_name || `第${idx + 1}件饰品`).trim().slice(0, 140),
    unit: String(it.unit || '单件').trim().slice(0, 16) || '单件'
  }));

  return { total: items.length, items };
}

/**
 * Call DeepSeek-V4.1-Flash (`deepseek-flash`) vision multimodal API to locate every
 * independent gemstone & metal plating zone on a white-bg jewelry photo -> strict JSON Schema.
 */
export async function detectRecolorZonesWithDeepSeek({ imagePath, prompt, signal }) {
  const cfg = loadConfig();
  if (!cfg.deepseekApiKey) {
    throw new Error('尚未配置 DeepSeek API Key，请先到「后台」填写');
  }
  if (!fs.existsSync(imagePath)) {
    throw new Error(`产品白底图不存在：${path.basename(imagePath)}`);
  }

  const dataUrl = await fileToApiDataUrl(imagePath, 1024);
  const basePayload = {
    model: cfg.deepseekModel || 'deepseek-flash',
    temperature: 0.1,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }
    ]
  };

  async function doCall(useJsonMode) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('DeepSeek 识位超时')), 90000);
    const onAbort = () => controller.abort(new Error('任务已手动取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const payload = useJsonMode ? { ...basePayload, response_format: { type: 'json_object' } } : basePayload;
      const resp = await fetch(cfg.deepseekUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.deepseekApiKey}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        let detail = rawText.slice(0, 220);
        try { const j = JSON.parse(rawText); detail = j?.error?.message || j?.message || detail; } catch {}
        const err = new Error(`DeepSeek HTTP ${resp.status}: ${detail}`);
        err.status = resp.status;
        throw err;
      }
      const data = JSON.parse(rawText);
      const content = data?.choices?.[0]?.message?.content;
      const textContent = Array.isArray(content) ? content.map(p => p?.text || '').join('\n') : String(content || '');
      return parseJsonObjectLoose(textContent);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let parsed;
  try {
    parsed = await doCall(true);
  } catch (err) {
    if (err.status === 400 && !signal?.aborted) parsed = await doCall(false);
    else throw err;
  }

  const clampPct = (v, fb = 50) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.max(5, Math.min(95, Math.round(n)));
  };

  const rawGems = Array.isArray(parsed?.gemZones) ? parsed.gemZones : (Array.isArray(parsed?.gems) ? parsed.gems : []);
  const rawMetals = Array.isArray(parsed?.metalZones) ? parsed.metalZones : (Array.isArray(parsed?.metals) ? parsed.metals : []);

  const zones = rawGems.slice(0, 16).map((z, idx) => ({
    id: `G${idx + 1}`,
    label: String(z.label || `#${idx + 1}`).trim().slice(0, 12),
    position: String(z.position || z.label || `宝石#${idx + 1}`).trim().slice(0, 48),
    shape: String(z.shape || '').trim().slice(0, 24),
    current: String(z.current || '原色').trim().slice(0, 20),
    x: clampPct(z.x, 50),
    y: clampPct(z.y, 50)
  }));

  const metalZones = rawMetals.slice(0, 6).map((m, idx) => ({
    id: `M${idx + 1}`,
    label: String(m.label || `金属${idx + 1}`).trim().slice(0, 12),
    position: String(m.position || m.label || `金属区#${idx + 1}`).trim().slice(0, 48),
    current: String(m.current || '原电镀').trim().slice(0, 20),
    x: clampPct(m.x, 38),
    y: clampPct(m.y, 24)
  }));

  return { zones, metalZones };
}

export async function testDeepSeekConnectivity() {
  const cfg = loadConfig();
  if (!cfg.deepseekApiKey) throw new Error('未填写 DeepSeek API Key');
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('连接超时')), 25000);
  try {
    const modelsUrl = cfg.deepseekUrl.replace(/\/chat\/completions\/?$/, '/models');
    if (modelsUrl !== cfg.deepseekUrl) {
      const r = await fetch(modelsUrl, {
        headers: { 'Authorization': `Bearer ${cfg.deepseekApiKey}` },
        signal: controller.signal
      });
      if (r.ok) {
        return { ok: true, latencyMs: Date.now() - startedAt, detail: `DeepSeek 连接正常 (HTTP ${r.status})` };
      }
    }
    const resp = await fetch(cfg.deepseekUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.deepseekApiKey}` },
      body: JSON.stringify({ model: cfg.deepseekModel || 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 }),
      signal: controller.signal
    });
    const txt = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 140)}`);
    return { ok: true, latencyMs: Date.now() - startedAt, detail: `DeepSeek 接口可用 (HTTP ${resp.status})` };
  } finally {
    clearTimeout(timer);
  }
}
