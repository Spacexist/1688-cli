import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  ROOT_DIR, UPLOADS_DIR, OUTPUTS_DIR, EXPORTS_DIR, DATA_DIR,
  loadConfig, saveConfig, getPublicConfig
} from './config.mjs';
import { WorkspaceStore, saveDataUrlToDir, saveBufferToDir, convertToOptimizedJpg, getDirSizeBytes, DEFAULT_SEED_DIR } from './store.mjs';
import { AsyncTaskQueue } from './queue.mjs';
import { testApiConnectivity, testDeepSeekConnectivity } from './api-client.mjs';
import { buildExportPlan, exportByProduct, buildSkuExportPlan, exportSkuByProduct, buildProductsBundle } from './exporter.mjs';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT || 3788);
const HOST = process.env.HOST || '0.0.0.0';
const STARTED_AT = Date.now();
const SAMPLE_ZIP_PATH = process.env.SAMPLE_ZIP_PATH || 'C:\\Users\\Administrator\\Desktop\\新建文件夹.zip';

function extractZipEntriesToMap(zipPath, targets) {
  if (!fs.existsSync(zipPath)) return {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-seed-'));
  try {
    const manifestPath = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(targets), 'utf8');
    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$targets = Get-Content -LiteralPath $args[1] -Raw -Encoding UTF8 | ConvertFrom-Json
$zip = [System.IO.Compression.ZipFile]::OpenRead($args[0])
try {
  foreach ($t in $targets) {
    $want = ($t.entry -replace '/', '\\')
    $ent = $zip.Entries | Where-Object { ($_.FullName -replace '/', '\\') -eq $want } | Select-Object -First 1
    if ($null -ne $ent) {
      $outPath = Join-Path $args[2] $t.outName
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($ent, $outPath, $true)
    }
  }
} finally {
  $zip.Dispose()
}
`;
    const scriptPath = path.join(tmpDir, 'extract.ps1');
    fs.writeFileSync(scriptPath, '\uFEFF' + psScript, 'utf8');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, zipPath, manifestPath, tmpDir], {
      windowsHide: true,
      timeout: 30000
    });
    const out = {};
    for (const t of targets) {
      const p = path.join(tmpDir, t.outName);
      if (fs.existsSync(p)) out[t.key] = fs.readFileSync(p);
    }
    return out;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

const store = new WorkspaceStore();
const sseClients = new Set();
const adminTokens = new Set();

function broadcast(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

const queue = new AsyncTaskQueue(store, broadcast);

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const str = Buffer.concat(chunks).toString('utf8');
        resolve(str ? JSON.parse(str) : {});
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function getMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.zip': 'application/zip'
  };
  return map[ext] || 'application/octet-stream';
}

function serveStaticFile(res, filePath, downloadName = null) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const headers = { 'Content-Type': getMime(filePath) };
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  } else if (/\.(jpg|jpeg|png|webp|gif)$/i.test(filePath)) {
    headers['Cache-Control'] = 'public, max-age=86400';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function isAdminAuthed(req) {
  const cfg = loadConfig();
  if (!cfg.adminPassword) return true;
  const headerToken = req.headers['x-admin-token'];
  if (headerToken && adminTokens.has(headerToken)) return true;
  const cookie = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)admin_token=([^;]+)/.exec(cookie);
  if (m && adminTokens.has(m[1])) return true;
  return false;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = decodeURIComponent(urlObj.pathname);
  const method = req.method;

  try {
    // Health check for Docker / Cloud deploy
    if (method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        platform: process.platform,
        stats: queue.getStats()
      });
    }

    // 1. SSE Event Stream (with X-Accel-Buffering: no for Nginx/reverse proxy)
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', stats: queue.getStats() })}\n\n`);
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
      }, 20000);
      req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
      return;
    }

    // 2. Admin Auth & Admin Control Panel APIs
    if (method === 'POST' && pathname === '/api/admin/login') {
      const body = await readJsonBody(req);
      const cfg = loadConfig();
      if (!cfg.adminPassword || String(body.password || '') === cfg.adminPassword) {
        const token = crypto.randomBytes(24).toString('hex');
        adminTokens.add(token);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `admin_token=${token}; Path=/; HttpOnly; SameSite=Lax`
        });
        return res.end(JSON.stringify({ ok: true, token }));
      }
      return sendJson(res, 401, { error: '后台密码错误' });
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!isAdminAuthed(req)) {
        return sendJson(res, 401, { error: '请先登录后台', requireLogin: true });
      }

      if (method === 'GET' && pathname === '/api/admin/overview') {
        const uploads = getDirSizeBytes(UPLOADS_DIR);
        const outputs = getDirSizeBytes(OUTPUTS_DIR);
        const exportsInfo = getDirSizeBytes(EXPORTS_DIR);
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
          platform: process.platform,
          nodeVersion: process.version,
          isLocalWin: process.platform === 'win32',
          config: getPublicConfig(),
          queue: queue.getAdminSnapshot(),
          storage: {
            uploadsMb: +(uploads.bytes / 1048576).toFixed(1),
            uploadsFiles: uploads.files,
            outputsMb: +(outputs.bytes / 1048576).toFixed(1),
            outputsFiles: outputs.files,
            exportsMb: +(exportsInfo.bytes / 1048576).toFixed(1),
            exportsFiles: exportsInfo.files
          },
          counts: {
            products: store.state.products.length,
            scenes: store.state.scenes.length,
            presets: store.state.presets.length,
            pinbanItems: (store.state.pinbanItems || []).length,
            recolorProducts: (store.state.recolorProducts || []).length,
            recolorCols: (store.state.recolorCols || []).length
          }
        });
      }

      if (method === 'POST' && pathname === '/api/admin/config') {
        const body = await readJsonBody(req);
        saveConfig(body);
        queue.pump(); // Apply new concurrency/RPM immediately!
        broadcast({ type: 'config', config: getPublicConfig(), stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, config: getPublicConfig(), stats: queue.getStats() });
      }

      if (method === 'POST' && pathname === '/api/admin/test-api') {
        const result = await testApiConnectivity();
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/admin/test-deepseek') {
        const result = await testDeepSeekConnectivity();
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/admin/queue/pause') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, stats: queue.setPaused(Boolean(body.paused)) });
      }

      if (method === 'POST' && pathname === '/api/admin/queue/stop') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, ...queue.stopAll(Boolean(body.abortInFlight)) });
      }

      if (method === 'POST' && pathname === '/api/admin/queue/cancel') {
        const body = await readJsonBody(req);
        const ok = queue.cancelOneJob(body.jobId);
        return sendJson(res, 200, { ok, stats: queue.getStats() });
      }

      if (method === 'POST' && pathname === '/api/admin/storage/clean-exports') {
        let removed = 0;
        for (const entry of fs.readdirSync(EXPORTS_DIR)) {
          fs.rmSync(path.join(EXPORTS_DIR, entry), { recursive: true, force: true });
          removed++;
        }
        return sendJson(res, 200, { ok: true, removed });
      }

      if (method === 'POST' && pathname === '/api/admin/storage/clean-unused') {
        const usedFiles = new Set();
        for (const p of store.state.products) {
          if (p.file) usedFiles.add(p.file);
          if (p.whiteBg?.file) usedFiles.add(p.whiteBg.file);
          if (p.whiteBg?.jpgFile) usedFiles.add(p.whiteBg.jpgFile);
        }
        for (const s of store.state.scenes) {
          if (s.file) usedFiles.add(s.file);
        }
        for (const c of Object.values(store.state.cells)) {
          for (const v of (c.versions || [])) {
            if (v.file) usedFiles.add(v.file);
            if (v.jpgFile) usedFiles.add(v.jpgFile);
          }
          if (c.templateRender?.file) usedFiles.add(c.templateRender.file);
          if (c.templateRender?.jpgFile) usedFiles.add(c.templateRender.jpgFile);
        }
        for (const t of (store.state.customTemplates || [])) {
          if (t.file) usedFiles.add(t.file);
        }
        for (const g of (store.state.skuGroups || [])) {
          if (g.sourceFile) usedFiles.add(g.sourceFile);
          for (const it of (g.items || [])) {
            for (const v of (it.versions || [])) {
              if (v.file) usedFiles.add(v.file);
              if (v.jpgFile) usedFiles.add(v.jpgFile);
            }
            if (it.templateRender?.file) usedFiles.add(it.templateRender.file);
            if (it.templateRender?.jpgFile) usedFiles.add(it.templateRender.jpgFile);
          }
        }
        const pbParts = store.state.pinbanParts || {};
        if (pbParts.ringFile) usedFiles.add(pbParts.ringFile);
        for (const slot of ['main', 'mid', 'bottom']) {
          for (const part of (pbParts[slot] || [])) {
            if (part.file) usedFiles.add(part.file);
          }
        }
        for (const it of (store.state.pinbanItems || [])) {
          if (it.draftFile) usedFiles.add(it.draftFile);
          for (const v of (it.versions || [])) {
            if (v.file) usedFiles.add(v.file);
            if (v.jpgFile) usedFiles.add(v.jpgFile);
          }
        }
        for (const rp of (store.state.recolorProducts || [])) {
          if (rp.file) usedFiles.add(rp.file);
        }
        for (const rcol of (store.state.recolorCols || [])) {
          if (rcol.guideFile) usedFiles.add(rcol.guideFile);
        }
        for (const rc of Object.values(store.state.recolorCells || {})) {
          for (const v of (rc.versions || [])) {
            if (v.file) usedFiles.add(v.file);
            if (v.jpgFile) usedFiles.add(v.jpgFile);
          }
        }
        let removed = 0;
        for (const dir of [UPLOADS_DIR, OUTPUTS_DIR]) {
          for (const f of fs.readdirSync(dir)) {
            if (!usedFiles.has(f)) {
              fs.rmSync(path.join(dir, f), { force: true });
              removed++;
            }
          }
        }
        return sendJson(res, 200, { ok: true, removed });
      }
    }

    // 3. Full workspace state & queue stats
    if (method === 'GET' && pathname === '/api/state') {
      store.ensureCells();
      store.ensureRecolorCells();
      return sendJson(res, 200, {
        state: store.state,
        stats: queue.getStats(),
        config: getPublicConfig(),
        isLocalWin: process.platform === 'win32'
      });
    }

    // 4. Products CRUD
    if (method === 'POST' && pathname === '/api/products') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const created = [];
      for (const item of items) {
        const saved = saveDataUrlToDir(UPLOADS_DIR, item.dataUrl, item.filename || 'prod.jpg', 'prod');
        const id = 'P' + String(store.state.nextProdSeq++).padStart(2, '0');
        const name = String(item.name || item.filename || id).replace(/\.[^.]+$/, '').trim().slice(0, 24) || id;
        const prod = {
          id, name,
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`,
          whiteBg: null, whiteBgStatus: 'idle', whiteBgError: '', whiteBgComments: []
        };
        store.state.products.push(prod);
        created.push(prod);
      }
      store.ensureCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, created });
    }

    // 4b. Unified Product Bundles (Shared Product ID -> Main + WhiteBg + SKUs, for 「星缕空间 · 商品精编」 import)
    if (method === 'GET' && pathname === '/api/products/bundle') {
      const presetId = urlObj.searchParams.get('presetId') || null;
      return sendJson(res, 200, {
        ok: true,
        schema: 'xinglv-product-bundle-v1',
        products: buildProductsBundle(store, presetId)
      });
    }
    const prodBundleMatch = /^\/api\/products\/([^/]+)\/bundle$/.exec(pathname);
    if (prodBundleMatch && method === 'GET') {
      const presetId = urlObj.searchParams.get('presetId') || null;
      const list = buildProductsBundle(store, presetId, prodBundleMatch[1]);
      if (!list.length) return sendJson(res, 404, { error: '产品不存在' });
      return sendJson(res, 200, { ok: true, schema: 'xinglv-product-bundle-v1', product: list[0] });
    }

    const prodMatch = /^\/api\/products\/([^/]+)$/.exec(pathname);
    if (prodMatch) {
      const id = prodMatch[1];
      const prod = store.state.products.find(x => x.id === id);
      if (!prod) return sendJson(res, 404, { error: '产品不存在' });

      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.name !== undefined && String(body.name).trim()) {
          prod.name = String(body.name).trim().slice(0, 28);
          // Sync shared product name to linked SKU split group
          const linkedSku = (store.state.skuGroups || []).find(g => (g.productId || g.id) === id);
          if (linkedSku) linkedSku.name = prod.name;
        }
        if (body.dataUrl) {
          const saved = saveDataUrlToDir(UPLOADS_DIR, body.dataUrl, body.filename || 'prod.jpg', 'prod');
          prod.file = saved.filename;
          prod.url = `/files/uploads/${saved.filename}`;
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, product: prod });
      }
      if (method === 'DELETE') {
        store.state.products = store.state.products.filter(x => x.id !== id);
        for (const k of Object.keys(store.state.cells)) {
          if (store.state.cells[k].productId === id) delete store.state.cells[k];
        }
        store.state.skuGroups = (store.state.skuGroups || []).filter(g => (g.productId || g.id) !== id);
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 5. White-BG standalone CRUD + async generate
    const wbMatch = /^\/api\/products\/([^/]+)\/whitebg$/.exec(pathname);
    if (wbMatch) {
      const id = wbMatch[1];
      const prod = store.state.products.find(x => x.id === id);
      if (!prod) return sendJson(res, 404, { error: '产品不存在' });

      if (method === 'POST') {
        const body = await readJsonBody(req);
        if (body.dataUrl) {
          const saved = saveDataUrlToDir(OUTPUTS_DIR, body.dataUrl, body.filename || 'whitebg.jpg', `${id}_wb`);
          const jpgName = saved.filename.replace(/\.[^.]+$/, '_1688.jpg');
          const opt = await convertToOptimizedJpg(saved.fullPath, path.join(OUTPUTS_DIR, jpgName), 1200, loadConfig().exportMaxKb || 500);
          prod.whiteBg = {
            file: saved.filename,
            url: `/files/outputs/${saved.filename}`,
            jpgFile: opt.ok ? jpgName : saved.filename,
            jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${saved.filename}`,
            jpgSizeKb: Math.round(opt.size / 1024),
            comment: '本地上传替换',
            prompt: '',
            createdAt: new Date().toISOString()
          };
          prod.whiteBgStatus = 'done';
          prod.whiteBgError = '';
          store.save();
          broadcast({ type: 'state', stats: queue.getStats() });
          return sendJson(res, 200, { ok: true, product: prod });
        }
        return sendJson(res, 200, { ok: true, ...queue.enqueueWhiteBg(id, body.comment || '') });
      }
      if (method === 'DELETE') {
        prod.whiteBg = null; prod.whiteBgStatus = 'idle'; prod.whiteBgError = ''; prod.whiteBgComments = [];
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 6. Scenes CRUD
    if (method === 'POST' && pathname === '/api/scenes') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const folderName = String(body.folderName || '').trim();
      const created = [];
      const addedIds = [];

      for (const item of items) {
        const saved = saveDataUrlToDir(UPLOADS_DIR, item.dataUrl, item.filename || 'scene.jpg', 'scene');
        const id = 'S' + String(store.state.nextSceneSeq++).padStart(2, '0');
        const name = String(item.name || item.filename || id).replace(/\.[^.]+$/, '').trim().slice(0, 20) || id;
        const scene = { id, name, file: saved.filename, url: `/files/uploads/${saved.filename}` };
        store.state.scenes.push(scene);
        created.push(scene);
        addedIds.push(id);
        const allPr = store.state.presets.find(p => p.id === 'all');
        if (allPr && !allPr.sceneIds.includes(id)) allPr.sceneIds.push(id);
      }

      if (folderName && addedIds.length) {
        const prId = 'pr_' + Date.now();
        store.state.presets.push({ id: prId, name: folderName, sceneIds: addedIds });
        store.state.activePresetId = prId;
      } else if (addedIds.length) {
        const curPr = store.state.presets.find(p => p.id === store.state.activePresetId);
        if (curPr && curPr.id !== 'all') {
          for (const sid of addedIds) if (!curPr.sceneIds.includes(sid)) curPr.sceneIds.push(sid);
        }
      }

      store.ensureCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, created, activePresetId: store.state.activePresetId });
    }

    const sceneMatch = /^\/api\/scenes\/([^/]+)$/.exec(pathname);
    if (sceneMatch) {
      const id = sceneMatch[1];
      const scene = store.state.scenes.find(x => x.id === id);
      if (!scene) return sendJson(res, 404, { error: '场景不存在' });

      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.name !== undefined && String(body.name).trim()) scene.name = String(body.name).trim().slice(0, 24);
        if (body.dataUrl) {
          const saved = saveDataUrlToDir(UPLOADS_DIR, body.dataUrl, body.filename || 'scene.jpg', 'scene');
          scene.file = saved.filename;
          scene.url = `/files/uploads/${saved.filename}`;
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, scene });
      }
      if (method === 'DELETE') {
        store.state.scenes = store.state.scenes.filter(x => x.id !== id);
        store.state.presets.forEach(pr => { pr.sceneIds = pr.sceneIds.filter(sid => sid !== id); });
        for (const k of Object.keys(store.state.cells)) {
          if (store.state.cells[k].sceneId === id) delete store.state.cells[k];
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 7. Presets CRUD
    if (method === 'POST' && pathname === '/api/presets') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const sceneIds = Array.isArray(body.sceneIds) ? body.sceneIds : [];
      if (!name) return sendJson(res, 400, { error: '名称不能为空' });
      const pr = { id: 'pr_' + Date.now(), name, sceneIds };
      store.state.presets.push(pr);
      store.state.activePresetId = pr.id;
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, preset: pr });
    }
    if (method === 'POST' && pathname === '/api/presets/select') {
      const body = await readJsonBody(req);
      if (store.state.presets.some(p => p.id === body.presetId)) {
        store.state.activePresetId = body.presetId;
        store.save();
      }
      return sendJson(res, 200, { ok: true, activePresetId: store.state.activePresetId });
    }
    const prMatch = /^\/api\/presets\/([^/]+)$/.exec(pathname);
    if (prMatch) {
      const id = prMatch[1];
      const pr = store.state.presets.find(x => x.id === id);
      if (!pr) return sendJson(res, 404, { error: '场景组不存在' });
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.name !== undefined && String(body.name).trim()) pr.name = String(body.name).trim();
        if (Array.isArray(body.sceneIds)) pr.sceneIds = body.sceneIds;
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, preset: pr });
      }
      if (method === 'DELETE') {
        if (id === 'all') return sendJson(res, 400, { error: '不能删除全部场景组' });
        store.state.presets = store.state.presets.filter(x => x.id !== id);
        if (store.state.activePresetId === id) store.state.activePresetId = 'all';
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 8b. Custom PNG Templates CRUD & Cell Non-Destructive Template Overlay
    if (method === 'POST' && pathname === '/api/templates') {
      const body = await readJsonBody(req);
      if (!body.dataUrl) return sendJson(res, 400, { error: '缺少 PNG 图片数据' });
      const saved = saveDataUrlToDir(UPLOADS_DIR, body.dataUrl, body.filename || 'template.png', 'tpl');
      const tpl = {
        id: 'custom_' + Date.now(),
        kind: body.kind === 'sku' ? 'sku' : 'main',
        shop: String(body.shop || '自定义').trim().slice(0, 16) || '自定义',
        material: '自定义透明 PNG',
        name: String(body.name || body.filename || '自定义模板').replace(/\.[^.]+$/, '').trim().slice(0, 28),
        file: saved.filename,
        blank: `/files/uploads/${saved.filename}`,
        example: `/files/uploads/${saved.filename}`,
        photoFraction: 1,
        photoLayout: { fit: 'cover', overlay: true },
        isCustom: true
      };
      store.state.customTemplates = store.state.customTemplates || [];
      store.state.customTemplates.unshift(tpl);
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, template: tpl });
    }

    const tplDelMatch = /^\/api\/templates\/([^/]+)$/.exec(pathname);
    if (tplDelMatch && method === 'DELETE') {
      const id = tplDelMatch[1];
      store.state.customTemplates = (store.state.customTemplates || []).filter(t => t.id !== id);
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    const cellTplMatch = /^\/api\/cells\/([^/]+)\/template$/.exec(pathname);
    if (cellTplMatch) {
      const key = cellTplMatch[1];
      const cell = store.state.cells[key];
      if (!cell) return sendJson(res, 404, { error: '格子不存在' });

      if (method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.dataUrl) return sendJson(res, 400, { error: '缺少套版成图数据' });
        const saved = saveDataUrlToDir(OUTPUTS_DIR, body.dataUrl, 'tpl_out.jpg', `${key}_tpl`);
        const jpgName = saved.filename.replace(/\.[^.]+$/, '_1688.jpg');
        const opt = await convertToOptimizedJpg(saved.fullPath, path.join(OUTPUTS_DIR, jpgName), 1200, loadConfig().exportMaxKb || 500);
        cell.templateRender = {
          templateId: body.templateId || '',
          templateName: body.templateName || '套图模板',
          templateShop: body.templateShop || '',
          templateKind: body.templateKind || 'main',
          skuFields: body.skuFields || null,
          transform: body.transform || { zoom: 1, offsetX: 0, offsetY: 0 },
          file: saved.filename,
          url: `/files/outputs/${saved.filename}`,
          jpgFile: opt.ok ? jpgName : saved.filename,
          jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${saved.filename}`,
          jpgSizeKb: Math.round(opt.size / 1024),
          needsReapply: false,
          updatedAt: new Date().toISOString()
        };
        store.save();
        broadcast({ type: 'cell_update', key: cell.key, stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, cell });
      }
      if (method === 'DELETE') {
        cell.templateRender = null;
        store.save();
        broadcast({ type: 'cell_update', key: cell.key, stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, cell });
      }
    }

    // 8. Cell CRUD
    const cellMatch = /^\/api\/cells\/([^/]+)$/.exec(pathname);
    if (cellMatch && method === 'PATCH') {
      const key = cellMatch[1];
      const cell = store.state.cells[key];
      if (!cell) return sendJson(res, 404, { error: '格子不存在' });
      const body = await readJsonBody(req);

      if (body.deleted !== undefined) cell.deleted = Boolean(body.deleted);
      if (body.activeVer !== undefined) {
        const idx = Number(body.activeVer);
        if (idx >= 0 && idx < cell.versions.length) cell.activeVer = idx;
      }
      if (body.removeCommentIdx !== undefined) {
        const idx = Number(body.removeCommentIdx);
        if (idx >= 0 && idx < cell.comments.length) cell.comments.splice(idx, 1);
      }
      if (body.dataUrl) {
        const saved = saveDataUrlToDir(OUTPUTS_DIR, body.dataUrl, body.filename || 'custom.jpg', `${key}_manual`);
        const jpgName = saved.filename.replace(/\.[^.]+$/, '_1688.jpg');
        const opt = await convertToOptimizedJpg(saved.fullPath, path.join(OUTPUTS_DIR, jpgName), 1200, loadConfig().exportMaxKb || 500);
        const nextVer = cell.versions.length + 1;
        cell.versions.push({
          ver: nextVer,
          file: saved.filename,
          url: `/files/outputs/${saved.filename}`,
          jpgFile: opt.ok ? jpgName : saved.filename,
          jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${saved.filename}`,
          jpgSizeKb: Math.round(opt.size / 1024),
          origSizeKb: Math.round(fs.statSync(saved.fullPath).size / 1024),
          comment: '本地上传替换',
          prompt: '',
          createdAt: new Date().toISOString()
        });
        cell.activeVer = cell.versions.length - 1;
        cell.status = 'done';
        cell.deleted = false;
        cell.errorMsg = '';
      }

      store.save();
      broadcast({ type: 'cell_update', key: cell.key, stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, cell });
    }

    const restoreRowMatch = /^\/api\/products\/([^/]+)\/restore-row$/.exec(pathname);
    if (restoreRowMatch && method === 'POST') {
      const pId = restoreRowMatch[1];
      for (const cell of Object.values(store.state.cells)) {
        if (cell.productId === pId) cell.deleted = false;
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    // 9. Async generation / stop / per-cell cancel
    if (method === 'POST' && pathname === '/api/tasks/generate') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      return sendJson(res, 200, { ok: true, ...queue.enqueueSceneCells(items) });
    }
    if (method === 'POST' && pathname === '/api/tasks/stop') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, ...queue.stopAll(Boolean(body.abortInFlight)) });
    }
    if (method === 'POST' && pathname === '/api/tasks/cancel-key') {
      const body = await readJsonBody(req);
      const ok = queue.cancelByKey(body.key);
      return sendJson(res, 200, { ok, stats: queue.getStats() });
    }

    // 10. Workspace seed / clear
    if (method === 'POST' && pathname === '/api/workspace/seed') {
      if (!fs.existsSync(DEFAULT_SEED_DIR)) return sendJson(res, 404, { error: '未找到本地样例目录' });
      store.importSeedFolder(DEFAULT_SEED_DIR);
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && pathname === '/api/workspace/clear') {
      queue.stopAll(true);
      store.state = store.emptyState();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    // 11. Unified Export by Shared Product ID (Main + WhiteBg + SKU)
    if (method === 'GET' && pathname === '/api/export/plan') {
      const presetId = urlObj.searchParams.get('presetId') || null;
      const scope = urlObj.searchParams.get('scope') || 'all';
      return sendJson(res, 200, { ok: true, plan: buildExportPlan(store, presetId, scope) });
    }
    if (method === 'POST' && pathname === '/api/export/run') {
      const body = await readJsonBody(req);
      const result = await exportByProduct(store, {
        presetId: body.presetId || null,
        scope: body.scope || 'all',
        openFolder: Boolean(body.openFolder),
        makeZip: body.makeZip !== false
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    // 11b. SKU Split Module Routes (Tab 2 — strictly shares Product ID P01/P02... with Tab 1)
    if (method === 'POST' && pathname === '/api/sku/from-cell') {
      const body = await readJsonBody(req);
      const cell = store.state.cells[body.key];
      if (!cell || !cell.versions?.length) return sendJson(res, 404, { error: '该格子尚无成图' });
      const v = cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
      const p = store.state.products.find(x => x.id === cell.productId);
      const s = store.state.scenes.find(x => x.id === cell.sceneId);
      const pid = cell.productId;
      store.state.skuGroups = store.state.skuGroups || [];

      const existing = store.state.skuGroups.find(x => (x.productId || x.id) === pid);
      if (existing) {
        // Same product & same source cell -> jump straight to existing without duplicating
        if (existing.fromCellKey === cell.key && !body.replace) {
          existing.sourceFile = v.file;
          existing.sourceUrl = v.url;
          existing.name = p?.name || existing.name;
          existing.sceneId = cell.sceneId;
          existing.sceneName = s?.name || existing.sceneName || '';
          store.save();
          if (body.autoSplit && (!existing.items?.length || existing.status === 'idle' || existing.status === 'failed')) {
            queue.startSkuGroupSplit(existing.id);
          }
          return sendJson(res, 200, { ok: true, reused: true, group: existing });
        }
        // Same product but different scene -> ask client to confirm before overwriting, unless replace=true
        if (!body.replace) {
          return sendJson(res, 200, { ok: true, exists: true, group: existing });
        }
        // Replace existing product's SKU source with the newly selected scene cell
        existing.id = pid;
        existing.productId = pid;
        existing.name = p?.name || pid;
        existing.sourceFile = v.file;
        existing.sourceUrl = v.url;
        existing.fromCellKey = cell.key;
        existing.sceneId = cell.sceneId;
        existing.sceneName = s?.name || '';
        existing.status = 'idle';
        existing.errorMsg = '';
        existing.items = [];
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        if (body.autoSplit) queue.startSkuGroupSplit(existing.id);
        return sendJson(res, 200, { ok: true, replaced: true, group: existing });
      }

      const g = {
        id: pid,
        productId: pid,
        name: p?.name || pid,
        sourceFile: v.file,
        sourceUrl: v.url,
        fromCellKey: cell.key,
        sceneId: cell.sceneId,
        sceneName: s?.name || '',
        status: 'idle',
        errorMsg: '',
        items: []
      };
      store.state.skuGroups.unshift(g);
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      if (body.autoSplit) {
        queue.startSkuGroupSplit(g.id);
      }
      return sendJson(res, 200, { ok: true, group: g });
    }

    if (method === 'GET' && pathname === '/api/sku/export/plan') {
      return sendJson(res, 200, { ok: true, plan: buildSkuExportPlan(store) });
    }
    if (method === 'POST' && pathname === '/api/sku/export/run') {
      const body = await readJsonBody(req);
      const result = await exportSkuByProduct(store, {
        openFolder: Boolean(body.openFolder),
        makeZip: body.makeZip !== false
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const skuItemTplMatch = /^\/api\/sku\/groups\/([^/]+)\/items\/([^/]+)\/template$/.exec(pathname);
    if (skuItemTplMatch) {
      const [, gid, iid] = skuItemTplMatch;
      const g = (store.state.skuGroups || []).find(x => x.id === gid);
      const it = g?.items?.find(x => x.id === iid);
      if (!it) return sendJson(res, 404, { error: 'SKU 格不存在' });
      if (method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.dataUrl) return sendJson(res, 400, { error: '缺少套版成图数据' });
        const saved = saveDataUrlToDir(OUTPUTS_DIR, body.dataUrl, 'sku_tpl.jpg', `${gid}_tpl`);
        const jpgName = saved.filename.replace(/\.[^.]+$/, '_1688.jpg');
        const opt = await convertToOptimizedJpg(saved.fullPath, path.join(OUTPUTS_DIR, jpgName), 1200, loadConfig().exportMaxKb || 500);
        it.templateRender = {
          templateId: body.templateId || '',
          templateName: body.templateName || 'SKU 模板',
          templateShop: body.templateShop || '',
          templateKind: body.templateKind || 'sku',
          skuFields: body.skuFields || null,
          transform: body.transform || { zoom: 1, offsetX: 0, offsetY: 0 },
          file: saved.filename,
          url: `/files/outputs/${saved.filename}`,
          jpgFile: opt.ok ? jpgName : saved.filename,
          jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${saved.filename}`,
          jpgSizeKb: Math.round(opt.size / 1024),
          needsReapply: false,
          updatedAt: new Date().toISOString()
        };
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, item: it });
      }
      if (method === 'DELETE') {
        it.templateRender = null;
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, item: it });
      }
    }

    const skuItemGenMatch = /^\/api\/sku\/groups\/([^/]+)\/items\/([^/]+)\/generate$/.exec(pathname);
    if (skuItemGenMatch && method === 'POST') {
      const [, gid, iid] = skuItemGenMatch;
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, ...queue.enqueueSkuItems(gid, [{ itemId: iid, comment: body.comment || '' }]) });
    }

    const skuItemMatch = /^\/api\/sku\/groups\/([^/]+)\/items\/([^/]+)$/.exec(pathname);
    if (skuItemMatch && method === 'PATCH') {
      const [, gid, iid] = skuItemMatch;
      const g = (store.state.skuGroups || []).find(x => x.id === gid);
      const it = g?.items?.find(x => x.id === iid);
      if (!it) return sendJson(res, 404, { error: 'SKU 格不存在' });
      const body = await readJsonBody(req);
      if (body.skuName !== undefined && String(body.skuName).trim()) it.skuName = String(body.skuName).trim().slice(0, 28);
      if (body.position !== undefined) it.position = String(body.position).trim().slice(0, 60);
      if (body.desc !== undefined) it.desc = String(body.desc).trim().slice(0, 140);
      if (body.deleted !== undefined) it.deleted = Boolean(body.deleted);
      if (body.activeVer !== undefined) {
        const idx = Number(body.activeVer);
        if (idx >= 0 && idx < it.versions.length) it.activeVer = idx;
      }
      if (body.removeCommentIdx !== undefined) {
        const idx = Number(body.removeCommentIdx);
        if (idx >= 0 && idx < it.comments.length) it.comments.splice(idx, 1);
      }
      if (body.dataUrl) {
        const saved = saveDataUrlToDir(OUTPUTS_DIR, body.dataUrl, body.filename || 'sku_manual.jpg', `${gid}_manual`);
        const jpgName = saved.filename.replace(/\.[^.]+$/, '_1688.jpg');
        const opt = await convertToOptimizedJpg(saved.fullPath, path.join(OUTPUTS_DIR, jpgName), 1200, loadConfig().exportMaxKb || 500);
        const nextVer = it.versions.length + 1;
        it.versions.push({
          ver: nextVer,
          file: saved.filename,
          url: `/files/outputs/${saved.filename}`,
          jpgFile: opt.ok ? jpgName : saved.filename,
          jpgUrl: opt.ok ? `/files/outputs/${jpgName}` : `/files/outputs/${saved.filename}`,
          jpgSizeKb: Math.round(opt.size / 1024),
          origSizeKb: Math.round(fs.statSync(saved.fullPath).size / 1024),
          comment: '本地上传替换',
          prompt: '',
          createdAt: new Date().toISOString()
        });
        it.activeVer = it.versions.length - 1;
        it.status = 'done';
        it.deleted = false;
        it.errorMsg = '';
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, item: it });
    }

    const skuGroupSplitMatch = /^\/api\/sku\/groups\/([^/]+)\/split$/.exec(pathname);
    if (skuGroupSplitMatch && method === 'POST') {
      return sendJson(res, 200, queue.startSkuGroupSplit(skuGroupSplitMatch[1]));
    }

    const skuGroupRetryMatch = /^\/api\/sku\/groups\/([^/]+)\/retry-failed$/.exec(pathname);
    if (skuGroupRetryMatch && method === 'POST') {
      const g = (store.state.skuGroups || []).find(x => x.id === skuGroupRetryMatch[1]);
      if (!g) return sendJson(res, 404, { error: '组不存在' });
      const failed = (g.items || []).filter(it => !it.deleted && (it.status === 'failed' || it.status === 'idle')).map(it => ({ itemId: it.id }));
      return sendJson(res, 200, { ok: true, ...queue.enqueueSkuItems(g.id, failed) });
    }

    const skuGroupRestoreMatch = /^\/api\/sku\/groups\/([^/]+)\/restore-row$/.exec(pathname);
    if (skuGroupRestoreMatch && method === 'POST') {
      const g = (store.state.skuGroups || []).find(x => x.id === skuGroupRestoreMatch[1]);
      if (!g) return sendJson(res, 404, { error: '组不存在' });
      for (const it of g.items || []) it.deleted = false;
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    const skuGroupMatch = /^\/api\/sku\/groups\/([^/]+)$/.exec(pathname);
    if (skuGroupMatch) {
      const gid = skuGroupMatch[1];
      const g = (store.state.skuGroups || []).find(x => x.id === gid);
      if (!g) return sendJson(res, 404, { error: 'SKU 合照组不存在' });
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.name !== undefined && String(body.name).trim()) {
          g.name = String(body.name).trim().slice(0, 28);
          // Reverse sync shared product name back to Tab 1 product
          const prod = store.state.products.find(p => p.id === (g.productId || g.id));
          if (prod) prod.name = g.name;
        }
        if (body.dataUrl) {
          const saved = saveDataUrlToDir(UPLOADS_DIR, body.dataUrl, body.filename || 'group.jpg', 'skusrc');
          g.sourceFile = saved.filename;
          g.sourceUrl = `/files/uploads/${saved.filename}`;
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, group: g });
      }
      if (method === 'DELETE') {
        store.state.skuGroups = (store.state.skuGroups || []).filter(x => x.id !== gid);
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 11c. Accessory Pinban (配件拼版) API Routes
    if (method === 'POST' && pathname === '/api/pinban/seed-samples') {
      if (!fs.existsSync(SAMPLE_ZIP_PATH)) {
        return sendJson(res, 404, { error: `未找到样例压缩包：${SAMPLE_ZIP_PATH}` });
      }
      const targets = [
        { key: 'ring', entry: '新建文件夹\\拼版素材\\微信图片_20261217171736_155_31.png', outName: 'ring.png' },
        { key: 'm1', slot: 'main', name: '五角星白钻', entry: '新建文件夹\\拼版素材\\主件\\主件 (1).png', outName: 'm1.png' },
        { key: 'm2', slot: 'main', name: '风筝菱形钻', entry: '新建文件夹\\拼版素材\\主件\\主件 (2).png', outName: 'm2.png' },
        { key: 'm3', slot: 'main', name: '蓝心四瓣花', entry: '新建文件夹\\拼版素材\\主件\\主件 (3).png', outName: 'm3.png' },
        { key: 'm4', slot: 'main', name: '圆形粉钻', entry: '新建文件夹\\拼版素材\\主件\\主件 (4).png', outName: 'm4.png' },
        { key: 'm5', slot: 'main', name: '公主方白钻', entry: '新建文件夹\\拼版素材\\主件\\主件 (5).png', outName: 'm5.png' },
        { key: 'b1', slot: 'mid', name: '雪花粉钻爱心', entry: '新建文件夹\\拼版素材\\B件\\b (1).png', outName: 'b1.png' },
        { key: 'b2', slot: 'mid', name: '圆钻双环', entry: '新建文件夹\\拼版素材\\B件\\b (2).png', outName: 'b2.png' },
        { key: 'c1', slot: 'bottom', name: '极简镂空条', entry: '新建文件夹\\拼版素材\\C件\\C (1).png', outName: 'c1.png' },
        { key: 'c2', slot: 'bottom', name: '切面水滴钻', entry: '新建文件夹\\拼版素材\\C件\\C (2).png', outName: 'c2.png' },
        { key: 'c3', slot: 'bottom', name: '蓝紫圆钻', entry: '新建文件夹\\拼版素材\\C件\\C (3).png', outName: 'c3.png' },
        { key: 'c4', slot: 'bottom', name: '黑心四瓣花', entry: '新建文件夹\\拼版素材\\C件\\C (4).png', outName: 'c4.png' },
        { key: 'c5', slot: 'bottom', name: '哥特剑十字', entry: '新建文件夹\\拼版素材\\C件\\C (5).png', outName: 'c5.png' }
      ];
      const files = extractZipEntriesToMap(SAMPLE_ZIP_PATH, targets);
      store.state.pinbanParts = store.state.pinbanParts || { main: [], mid: [], bottom: [], ringFile: '', ringUrl: '' };
      const pb = store.state.pinbanParts;
      let added = 0;

      if (files.ring && !pb.ringUrl) {
        const saved = saveBufferToDir(UPLOADS_DIR, files.ring, '.png', 'pb_ring');
        pb.ringFile = saved.filename;
        pb.ringUrl = `/files/uploads/${saved.filename}`;
        added++;
      }
      for (const t of targets) {
        if (!t.slot || !files[t.key]) continue;
        if ((pb[t.slot] || []).some(x => x.name === t.name)) continue;
        const saved = saveBufferToDir(UPLOADS_DIR, files[t.key], '.png', `pb_${t.slot}`);
        pb[t.slot].push({
          id: `${t.slot}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: t.name,
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`
        });
        added++;
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, added, parts: pb });
    }

    if (method === 'POST' && pathname === '/api/pinban/parts') {
      const body = await readJsonBody(req);
      const slot = ['main', 'mid', 'bottom', 'ring'].includes(body.slot) ? body.slot : 'main';
      const items = Array.isArray(body.items) ? body.items : (body.dataUrl ? [body] : []);
      store.state.pinbanParts = store.state.pinbanParts || { main: [], mid: [], bottom: [], ringFile: '', ringUrl: '' };
      const pb = store.state.pinbanParts;
      const created = [];

      for (const item of items) {
        if (!item.dataUrl) continue;
        const saved = saveDataUrlToDir(UPLOADS_DIR, item.dataUrl, item.filename || 'part.png', `pb_${slot}`);
        if (slot === 'ring') {
          pb.ringFile = saved.filename;
          pb.ringUrl = `/files/uploads/${saved.filename}`;
          created.push({ slot: 'ring', url: pb.ringUrl });
        } else {
          const name = String(item.name || item.filename || '零件').replace(/\.[^.]+$/, '').trim().slice(0, 20) || '零件';
          const part = {
            id: `${slot}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name,
            file: saved.filename,
            url: `/files/uploads/${saved.filename}`
          };
          pb[slot] = pb[slot] || [];
          pb[slot].push(part);
          created.push(part);
        }
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, created, parts: pb });
    }

    const pbPartDelMatch = /^\/api\/pinban\/parts\/(main|mid|bottom)\/([^/]+)$/.exec(pathname);
    if (pbPartDelMatch && method === 'DELETE') {
      const [, slot, id] = pbPartDelMatch;
      if (store.state.pinbanParts?.[slot]) {
        store.state.pinbanParts[slot] = store.state.pinbanParts[slot].filter(x => x.id !== id);
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
      }
      return sendJson(res, 200, { ok: true });
    }

    // Static route BEFORE regex!
    if (method === 'POST' && pathname === '/api/pinban/items/generate') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      return sendJson(res, 200, { ok: true, ...queue.enqueuePinbanItems(items) });
    }

    if (method === 'POST' && pathname === '/api/pinban/items') {
      const body = await readJsonBody(req);
      const list = Array.isArray(body.items) ? body.items : [body];
      store.state.pinbanItems = store.state.pinbanItems || [];
      const pb = store.state.pinbanParts || {};
      const created = [];

      for (const spec of list) {
        const m = (pb.main || []).find(x => x.id === spec.mId);
        const b = spec.bId && spec.bId !== 'none' ? (pb.mid || []).find(x => x.id === spec.bId) : null;
        const c = (pb.bottom || []).find(x => x.id === spec.cId);
        if (!m || !c) continue;
        const id = 'PB' + String(store.state.nextPinbanSeq++).padStart(2, '0');
        const label = [m.name, b ? b.name : null, c.name].filter(Boolean).join(' + ');
        let draftFile = '';
        let draftUrl = '';
        if (spec.draftDataUrl) {
          const savedDraft = saveDataUrlToDir(UPLOADS_DIR, spec.draftDataUrl, `${id}_draft.png`, 'pbdraft');
          draftFile = savedDraft.filename;
          draftUrl = `/files/uploads/${savedDraft.filename}`;
        }
        const item = {
          id,
          label,
          mId: m.id,
          bId: b ? b.id : 'none',
          cId: c.id,
          mName: m.name,
          bName: b ? b.name : '',
          cName: c.name,
          mUrl: m.url,
          bUrl: b ? b.url : '',
          cUrl: c.url,
          draftFile,
          draftUrl,
          joint1: ['direct', 'oval', 'vert'].includes(spec.joint1) ? spec.joint1 : 'direct',
          joint2: ['direct', 'oval', 'vert'].includes(spec.joint2) ? spec.joint2 : 'vert',
          tightness: Number.isFinite(Number(spec.tightness)) ? Number(spec.tightness) : 0,
          metal: String(spec.metal || '银色').slice(0, 16),
          scale: Math.max(70, Math.min(130, Number(spec.scale) || 100)),
          status: 'idle',
          errorMsg: '',
          deleted: false,
          versions: [],
          activeVer: 0,
          comments: []
        };
        store.state.pinbanItems.unshift(item);
        created.push(item);
      }

      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      if (body.autoRun && created.length) {
        queue.enqueuePinbanItems(created.map(it => ({ id: it.id })));
      }
      return sendJson(res, 200, { ok: true, created });
    }

    const pbToRecolorMatch = /^\/api\/pinban\/items\/([^/]+)\/to-recolor$/.exec(pathname);
    if (pbToRecolorMatch && method === 'POST') {
      const it = (store.state.pinbanItems || []).find(x => x.id === pbToRecolorMatch[1]);
      if (!it || !it.versions?.length) return sendJson(res, 404, { error: '该拼版项尚无成图' });
      const v = it.versions[it.activeVer] || it.versions[it.versions.length - 1];
      const srcPath = store.getFilePathFromUrl(v.url);
      if (!srcPath || !fs.existsSync(srcPath)) return sendJson(res, 404, { error: '源文件缺失' });
      const buf = fs.readFileSync(srcPath);
      const saved = saveBufferToDir(UPLOADS_DIR, buf, path.extname(srcPath) || '.png', 'rcprod');
      const id = 'RC' + String(store.state.nextRecolorProdSeq++).padStart(2, '0');
      const prod = {
        id,
        name: (it.label || it.id).slice(0, 24),
        file: saved.filename,
        url: `/files/uploads/${saved.filename}`,
        zones: [],
        metalZones: [],
        detectStatus: 'idle',
        detectError: ''
      };
      store.state.recolorProducts = store.state.recolorProducts || [];
      store.state.recolorProducts.unshift(prod);
      store.ensureRecolorCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, product: prod });
    }

    const pbToSceneMatch = /^\/api\/pinban\/items\/([^/]+)\/to-scene$/.exec(pathname);
    if (pbToSceneMatch && method === 'POST') {
      const it = (store.state.pinbanItems || []).find(x => x.id === pbToSceneMatch[1]);
      if (!it || !it.versions?.length) return sendJson(res, 404, { error: '该拼版项尚无成图' });
      const v = it.versions[it.activeVer] || it.versions[it.versions.length - 1];
      const srcPath = store.getFilePathFromUrl(v.url);
      if (!srcPath || !fs.existsSync(srcPath)) return sendJson(res, 404, { error: '源文件缺失' });
      const buf = fs.readFileSync(srcPath);
      const saved = saveBufferToDir(UPLOADS_DIR, buf, path.extname(srcPath) || '.png', 'prod');
      const id = 'P' + String(store.state.nextProdSeq++).padStart(2, '0');
      const prod = {
        id,
        name: (it.label || it.id).slice(0, 24),
        file: saved.filename,
        url: `/files/uploads/${saved.filename}`,
        whiteBg: null, whiteBgStatus: 'idle', whiteBgError: '', whiteBgComments: []
      };
      store.state.products.unshift(prod);
      store.ensureCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, product: prod });
    }

    const pbItemMatch = /^\/api\/pinban\/items\/([^/]+)$/.exec(pathname);
    if (pbItemMatch) {
      const id = pbItemMatch[1];
      const it = (store.state.pinbanItems || []).find(x => x.id === id);
      if (!it) return sendJson(res, 404, { error: '拼版任务不存在' });
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.deleted !== undefined) it.deleted = Boolean(body.deleted);
        if (body.activeVer !== undefined) {
          const idx = Number(body.activeVer);
          if (idx >= 0 && idx < (it.versions || []).length) it.activeVer = idx;
        }
        if (body.removeCommentIdx !== undefined) {
          const idx = Number(body.removeCommentIdx);
          if (idx >= 0 && idx < (it.comments || []).length) it.comments.splice(idx, 1);
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, item: it });
      }
      if (method === 'DELETE') {
        store.state.pinbanItems = (store.state.pinbanItems || []).filter(x => x.id !== id);
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // 11d. Batch Recolor & Electroplating (批量换色) API Routes
    if (method === 'POST' && pathname === '/api/recolor/seed-samples') {
      if (!fs.existsSync(SAMPLE_ZIP_PATH)) {
        return sendJson(res, 404, { error: `未找到样例压缩包：${SAMPLE_ZIP_PATH}` });
      }
      const targets = [
        { key: 'rc1', name: '四瓣花耳扣', entry: '新建文件夹\\换色\\例子1\\原版.png', outName: 'rc1.png' },
        { key: 'rc2', name: '蛇形方钻耳钉', entry: '新建文件夹\\换色\\例子2\\微信图片_20261217180826_182_31.png', outName: 'rc2.png' }
      ];
      const files = extractZipEntriesToMap(SAMPLE_ZIP_PATH, targets);
      store.state.recolorProducts = store.state.recolorProducts || [];
      const created = [];
      for (const t of targets) {
        if (!files[t.key]) continue;
        if (store.state.recolorProducts.some(x => x.name === t.name)) continue;
        const saved = saveBufferToDir(UPLOADS_DIR, files[t.key], '.png', 'rcprod');
        const id = 'RC' + String(store.state.nextRecolorProdSeq++).padStart(2, '0');
        const prod = {
          id,
          name: t.name,
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`,
          zones: [],
          metalZones: [],
          detectStatus: 'idle',
          detectError: ''
        };
        store.state.recolorProducts.push(prod);
        created.push(prod);
      }
      store.ensureRecolorCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, created });
    }

    if (method === 'POST' && pathname === '/api/recolor/products') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      store.state.recolorProducts = store.state.recolorProducts || [];
      const created = [];
      for (const item of items) {
        if (!item.dataUrl) continue;
        const saved = saveDataUrlToDir(UPLOADS_DIR, item.dataUrl, item.filename || 'recolor.png', 'rcprod');
        const id = 'RC' + String(store.state.nextRecolorProdSeq++).padStart(2, '0');
        const name = String(item.name || item.filename || id).replace(/\.[^.]+$/, '').trim().slice(0, 24) || id;
        const prod = {
          id,
          name,
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`,
          zones: [],
          metalZones: [],
          detectStatus: 'idle',
          detectError: ''
        };
        store.state.recolorProducts.push(prod);
        created.push(prod);
      }
      store.ensureRecolorCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, created });
    }

    const rcProdDetectMatch = /^\/api\/recolor\/products\/([^/]+)\/detect$/.exec(pathname);
    if (rcProdDetectMatch && method === 'POST') {
      return sendJson(res, 200, queue.detectRecolorProductZones(rcProdDetectMatch[1]));
    }

    const rcProdMatch = /^\/api\/recolor\/products\/([^/]+)$/.exec(pathname);
    if (rcProdMatch) {
      const id = rcProdMatch[1];
      const prod = (store.state.recolorProducts || []).find(x => x.id === id);
      if (!prod) return sendJson(res, 404, { error: '换色产品不存在' });
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.name !== undefined && String(body.name).trim()) prod.name = String(body.name).trim().slice(0, 24);
        if (Array.isArray(body.zones)) prod.zones = body.zones;
        if (Array.isArray(body.metalZones)) prod.metalZones = body.metalZones;
        if (Array.isArray(body.metalPaths)) prod.metalPaths = body.metalPaths;
        if (body.dataUrl) {
          const saved = saveDataUrlToDir(UPLOADS_DIR, body.dataUrl, body.filename || 'rcprod.png', 'rcprod');
          prod.file = saved.filename;
          prod.url = `/files/uploads/${saved.filename}`;
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true, product: prod });
      }
      if (method === 'DELETE') {
        store.state.recolorProducts = (store.state.recolorProducts || []).filter(x => x.id !== id);
        for (const k of Object.keys(store.state.recolorCells || {})) {
          if (store.state.recolorCells[k].productId === id) delete store.state.recolorCells[k];
        }
        store.save();
        broadcast({ type: 'state', stats: queue.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    if (method === 'POST' && pathname === '/api/recolor/cols') {
      const body = await readJsonBody(req);
      store.state.recolorCols = store.state.recolorCols || [];
      const id = 'RCC_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
      let guideFile = '';
      let guideUrl = '';
      if (body.guideDataUrl) {
        const saved = saveDataUrlToDir(UPLOADS_DIR, body.guideDataUrl, 'rc_guide.png', 'rcguide');
        guideFile = saved.filename;
        guideUrl = `/files/uploads/${saved.filename}`;
      }
      const col = {
        id,
        name: String(body.name || '自定义配色').trim().slice(0, 26),
        metalLabel: String(body.metalLabel || '原电镀').slice(0, 24),
        metalSw: String(body.metalSw || 'sw-silver'),
        dots: Array.isArray(body.dots) ? body.dots.slice(0, 6) : [],
        multiOnly: Boolean(body.multiOnly),
        guideFile,
        guideUrl,
        recipe: body.recipe || { metal: { isKeep: true }, gem: { isKeep: true }, rule: 'all' }
      };
      if (body.prepend) store.state.recolorCols.unshift(col);
      else store.state.recolorCols.push(col);
      store.ensureRecolorCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, col });
    }

    const rcColMatch = /^\/api\/recolor\/cols\/([^/]+)$/.exec(pathname);
    if (rcColMatch && method === 'DELETE') {
      const id = rcColMatch[1];
      store.state.recolorCols = (store.state.recolorCols || []).filter(x => x.id !== id);
      for (const k of Object.keys(store.state.recolorCells || {})) {
        if (store.state.recolorCells[k].colId === id) delete store.state.recolorCells[k];
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/recolor/templates') {
      const body = await readJsonBody(req);
      store.state.recolorTemplates = store.state.recolorTemplates || [];
      const tpl = {
        id: 'RCT_' + Date.now(),
        name: String(body.name || '我的配色模板').trim().slice(0, 24),
        metalLabel: String(body.metalLabel || '原电镀').slice(0, 24),
        metalSw: String(body.metalSw || 'sw-silver'),
        dots: Array.isArray(body.dots) ? body.dots.slice(0, 6) : [],
        multiOnly: Boolean(body.multiOnly),
        recipe: body.recipe || {}
      };
      store.state.recolorTemplates.unshift(tpl);
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, template: tpl });
    }

    const rcTplMatch = /^\/api\/recolor\/templates\/([^/]+)$/.exec(pathname);
    if (rcTplMatch && method === 'DELETE') {
      const id = rcTplMatch[1];
      store.state.recolorTemplates = (store.state.recolorTemplates || []).filter(x => x.id !== id);
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/recolor/generate') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      return sendJson(res, 200, { ok: true, ...queue.enqueueRecolorCells(items) });
    }

    const rcCellToSceneMatch = /^\/api\/recolor\/cells\/([^/]+)\/to-scene$/.exec(pathname);
    if (rcCellToSceneMatch && method === 'POST') {
      const cell = store.state.recolorCells?.[rcCellToSceneMatch[1]];
      if (!cell || !cell.versions?.length) return sendJson(res, 404, { error: '该换色格尚无成图' });
      const v = cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
      const srcPath = store.getFilePathFromUrl(v.url);
      if (!srcPath || !fs.existsSync(srcPath)) return sendJson(res, 404, { error: '源文件缺失' });
      const prod = (store.state.recolorProducts || []).find(x => x.id === cell.productId);
      const col = (store.state.recolorCols || []).find(x => x.id === cell.colId);
      const buf = fs.readFileSync(srcPath);
      const saved = saveBufferToDir(UPLOADS_DIR, buf, path.extname(srcPath) || '.png', 'prod');
      const id = 'P' + String(store.state.nextProdSeq++).padStart(2, '0');
      const newProd = {
        id,
        name: `${prod?.name || cell.productId}_${col?.name || ''}`.slice(0, 24),
        file: saved.filename,
        url: `/files/uploads/${saved.filename}`,
        whiteBg: null, whiteBgStatus: 'idle', whiteBgError: '', whiteBgComments: []
      };
      store.state.products.unshift(newProd);
      store.ensureCells();
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, product: newProd });
    }

    const rcCellMatch = /^\/api\/recolor\/cells\/([^/]+)$/.exec(pathname);
    if (rcCellMatch && method === 'PATCH') {
      const key = rcCellMatch[1];
      const cell = store.state.recolorCells?.[key];
      if (!cell) return sendJson(res, 404, { error: '换色格不存在' });
      const body = await readJsonBody(req);
      if (body.deleted !== undefined) cell.deleted = Boolean(body.deleted);
      if (body.activeVer !== undefined) {
        const idx = Number(body.activeVer);
        if (idx >= 0 && idx < (cell.versions || []).length) cell.activeVer = idx;
      }
      if (body.removeCommentIdx !== undefined) {
        const idx = Number(body.removeCommentIdx);
        if (idx >= 0 && idx < (cell.comments || []).length) cell.comments.splice(idx, 1);
      }
      store.save();
      broadcast({ type: 'state', stats: queue.getStats() });
      return sendJson(res, 200, { ok: true, cell });
    }

    const zipMatch = /^\/api\/export-zip\/([^/]+)$/.exec(pathname);
    if (zipMatch && method === 'GET') {
      const zipName = path.basename(zipMatch[1]);
      return serveStaticFile(res, path.join(EXPORTS_DIR, zipName), zipName);
    }

    // 12. Uploaded & generated files
    if (method === 'GET' && pathname.startsWith('/files/uploads/')) {
      return serveStaticFile(res, path.join(UPLOADS_DIR, path.basename(pathname)), urlObj.searchParams.get('download') || null);
    }
    if (method === 'GET' && pathname.startsWith('/files/outputs/')) {
      return serveStaticFile(res, path.join(OUTPUTS_DIR, path.basename(pathname)), urlObj.searchParams.get('download') || null);
    }

    // 13. Frontend routes (/ and /admin)
    if (method === 'GET') {
      if (pathname === '/admin' || pathname === '/admin/') {
        return serveStaticFile(res, path.join(PUBLIC_DIR, 'admin.html'));
      }
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.join(PUBLIC_DIR, rel);
      if (full.startsWith(PUBLIC_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        return serveStaticFile(res, full);
      }
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error('[http error]', method, pathname, err);
    sendJson(res, 500, { error: err?.message || '服务器错误' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n[换场景批量工作台] 已启动: http://127.0.0.1:${PORT} (监听 ${HOST}:${PORT})`);
  console.log(`[管理后台] http://127.0.0.1:${PORT}/admin`);
  console.log(`[配置] Model=${loadConfig().model}, Concurrency=${loadConfig().concurrency}, RPM=${loadConfig().rpmLimit || '不限'}`);
});
