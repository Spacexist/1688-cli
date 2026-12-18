import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, UPLOADS_DIR, OUTPUTS_DIR } from './config.mjs';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
export const WORKSPACE_PATH = path.join(DATA_DIR, 'workspace.json');
export const DEFAULT_SEED_DIR = process.env.SEED_DIR || 'C:\\Users\\Administrator\\Desktop\\项目(3)\\项目\\03-产品换场景批量';

const SEED_PRODUCT_NAMES = {
  '60c3bd59834b2e0b8760a3c96d9e4cfa': '十字花',
  'c9f3f30a7e4caa82f94ead249cf868da': '绿石钥匙',
  'cf9995bdc6cbd95e10b29fe02336a085': '镂空四瓣花',
  'O1CN01foJbK33Y7xG3thOC_!!2217591418473-0-cib': '六款蝴蝶项链'
};

const SEED_SCENE_NAMES = {
  '4d77fa6cf6d316b6f8ea02eb4c71810f': '黑色海绵盒',
  '686bee7a8c58b62e9959d348a22210e3': '书页绒盒',
  'O1CN018sKnqT1x6xxT6kz7Z_!!4100016395-0-cib': '白色织布',
  'O1CN01DKdgaIrfVCB1chua_!!2218384862805-0-cib': '香槟缎面',
  'O1CN01w5grjL1Y80NZv28Ja_!!2212029273013-0-cib': '指尖展示'
};

function sanitizeExt(filename, mime = '') {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'].includes(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  return '.jpg';
}

export function saveBufferToDir(dir, buffer, ext = '.jpg', prefix = 'img') {
  const hash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 10);
  const name = `${prefix}_${Date.now()}_${hash}${ext}`;
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, buffer);
  return { filename: name, fullPath };
}

export function saveDataUrlToDir(dir, dataUrl, fallbackName = 'image.jpg', prefix = 'img') {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error('无效的图片 Base64 数据');
  const mime = match[1];
  const buf = Buffer.from(match[2], 'base64');
  const ext = sanitizeExt(fallbackName, mime);
  return saveBufferToDir(dir, buf, ext, prefix);
}

/**
 * Cross-platform JPG optimizer (<= maxKb, maxDim px, auto EXIF rotate):
 * - Windows: native PowerShell + System.Drawing
 * - Linux/Docker: ImageMagick (`magick` / `convert`) if installed, else safe fallback to original file
 */
export async function convertToOptimizedJpg(srcPath, destJpgPath, maxDim = 1200, maxKb = 500) {
  if (IS_WIN) {
    const psScript = `
Add-Type -AssemblyName System.Drawing
$srcPath = $env:IMG_SRC
$destPath = $env:IMG_DEST
$maxDim = [int]$env:IMG_MAXDIM
$maxBytes = [int]$env:IMG_MAXKB * 1024

$img = [System.Drawing.Image]::FromFile($srcPath)
try {
  if ($img.PropertyIdList -contains 0x0112) {
    $prop = $img.GetPropertyItem(0x0112)
    $orient = [BitConverter]::ToUInt16($prop.Value, 0)
    switch ($orient) {
      3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
      6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
      8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
    }
  }
  $w = $img.Width; $h = $img.Height
  $scale = [Math]::Min($maxDim / $w, $maxDim / $h)
  if ($scale -gt 1) { $scale = 1 }
  $nw = [int][Math]::Max(1, [Math]::Round($w * $scale))
  $nh = [int][Math]::Max(1, [Math]::Round($h * $scale))

  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.Clear([System.Drawing.Color]::White)
  $g.DrawImage($img, 0, 0, $nw, $nh)
  $g.Dispose()

  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  foreach ($q in @(90, 84, 78, 72, 65)) {
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$q)
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, $codec, $ep)
    $bytes = $ms.ToArray()
    $ms.Dispose()
    if ($bytes.Length -le $maxBytes -or $q -eq 65) {
      [System.IO.File]::WriteAllBytes($destPath, $bytes)
      break
    }
  }
  $bmp.Dispose()
} finally {
  $img.Dispose()
}
`;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        env: { ...process.env, IMG_SRC: srcPath, IMG_DEST: destJpgPath, IMG_MAXDIM: String(maxDim), IMG_MAXKB: String(maxKb) },
        timeout: 30000
      });
      if (fs.existsSync(destJpgPath)) {
        return { ok: true, path: destJpgPath, size: fs.statSync(destJpgPath).size };
      }
    } catch (err) {
      console.warn('[image] win optimize fallback:', err.message);
    }
  } else {
    // Linux / macOS / Docker: try ImageMagick (`magick` or `convert`)
    for (const bin of ['magick', 'convert']) {
      try {
        await execFileAsync(bin, [
          srcPath,
          '-auto-orient',
          '-background', 'white',
          '-alpha', 'remove',
          '-resize', `${maxDim}x${maxDim}>`,
          '-define', `jpeg:extent=${maxKb}KB`,
          '-quality', '88',
          destJpgPath
        ], { timeout: 30000 });
        if (fs.existsSync(destJpgPath)) {
          return { ok: true, path: destJpgPath, size: fs.statSync(destJpgPath).size };
        }
      } catch {}
    }
  }

  return { ok: false, path: srcPath, size: fs.existsSync(srcPath) ? fs.statSync(srcPath).size : 0 };
}

export async function fileToApiDataUrl(filePath, maxDim = 1280) {
  const ext = path.extname(filePath).toLowerCase();
  const tmpJpg = filePath + '.api.jpg';
  const stat = fs.statSync(filePath);
  let targetPath = filePath;
  let mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');

  if (stat.size > 900 * 1024 || !['.jpg', '.jpeg', '.png'].includes(ext)) {
    const res = await convertToOptimizedJpg(filePath, tmpJpg, maxDim, 700);
    if (res.ok) {
      targetPath = tmpJpg;
      mime = 'image/jpeg';
    }
  }

  const buf = fs.readFileSync(targetPath);
  if (targetPath === tmpJpg) {
    try { fs.unlinkSync(tmpJpg); } catch {}
  }
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export function getDirSizeBytes(dir) {
  let total = 0;
  let files = 0;
  if (!fs.existsSync(dir)) return { bytes: 0, files: 0 };
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        try { total += fs.statSync(p).size; files++; } catch {}
      }
    }
  };
  walk(dir);
  return { bytes: total, files };
}

export const DEFAULT_RECOLOR_COLS = [
  {
    id: 'RC_PINK', name: '全粉钻', metalLabel: '银色', metalSw: 'sw-silver', dots: ['#f9a8d4'], multiOnly: false,
    recipe: { metal: { isKeep: true }, gem: { name: '浅粉钻', hex: '#f9a8d4', mat: '锆石' }, rule: 'all' }
  },
  {
    id: 'RC_ICE', name: '全冰蓝钻', metalLabel: '银色', metalSw: 'sw-silver', dots: ['#7dd3fc'], multiOnly: false,
    recipe: { metal: { isKeep: true }, gem: { name: '冰蓝钻', hex: '#7dd3fc', mat: '锆石' }, rule: 'all' }
  },
  {
    id: 'RC_TURQ', name: '蛋面松石', metalLabel: '银色', metalSw: 'sw-silver', dots: ['#22d3ee'], multiOnly: false,
    recipe: { metal: { isKeep: true }, gem: { name: '绿松石蓝', hex: '#22d3ee', mat: '蛋面' }, rule: 'all' }
  },
  {
    id: 'RC_GOLD_W', name: '18K金+白钻', metalLabel: '18K金', metalSw: 'sw-gold', dots: ['#f4f4f5'], multiOnly: false,
    recipe: { metal: { name: '18K金', hex: '#e5b849', finish: '镜面抛光' }, gem: { isKeep: true }, rule: 'all' }
  },
  {
    id: 'RC_GOLD_P', name: '18K金+粉钻', metalLabel: '18K金', metalSw: 'sw-gold', dots: ['#f9a8d4'], multiOnly: false,
    recipe: { metal: { name: '18K金', hex: '#e5b849', finish: '镜面抛光' }, gem: { name: '浅粉钻', hex: '#f9a8d4', mat: '锆石' }, rule: 'all' }
  },
  {
    id: 'RC_BLK_R', name: '枪黑+红钻', metalLabel: '枪黑色', metalSw: 'sw-black', dots: ['#dc2626'], multiOnly: false,
    recipe: { metal: { name: '枪黑色', hex: '#27272a', finish: '镜面抛光' }, gem: { name: '红宝石', hex: '#dc2626', mat: '锆石' }, rule: 'all' }
  },
  {
    id: 'RC_PGRAD', name: '粉白玫红渐变', metalLabel: '银色', metalSw: 'sw-silver', dots: ['#f4f4f5', '#f9a8d4', '#ec4899'], multiOnly: true,
    recipe: {
      metal: { isKeep: true }, rule: 'grad', mat: '锆石',
      palette: [
        { name: '浅粉钻', hex: '#f9a8d4', mat: '锆石' },
        { name: '透明白钻', hex: '#f4f4f5', mat: '锆石' },
        { name: '玫红钻', hex: '#ec4899', mat: '锆石' },
        { name: '浅粉钻', hex: '#f9a8d4', mat: '锆石' }
      ]
    }
  },
  {
    id: 'RC_FOUR', name: '四色多巴胺', metalLabel: '银色', metalSw: 'sw-silver', dots: ['#f9a8d4', '#a3e635', '#7dd3fc', '#f4f4f5'], multiOnly: true,
    recipe: {
      metal: { isKeep: true }, rule: 'contrast', mat: '锆石',
      palette: [
        { name: '浅粉钻', hex: '#f9a8d4', mat: '锆石' },
        { name: '橄榄绿钻', hex: '#a3e635', mat: '锆石' },
        { name: '天蓝钻', hex: '#7dd3fc', mat: '锆石' },
        { name: '透明白钻', hex: '#f4f4f5', mat: '锆石' }
      ]
    }
  }
];

export class WorkspaceStore {
  constructor() {
    this.state = this.loadOrInit();
  }

  emptyState() {
    return {
      activePresetId: 'all',
      presets: [{ id: 'all', name: '全部场景', sceneIds: [] }],
      products: [],
      scenes: [],
      cells: {},
      customTemplates: [],
      skuGroups: [],
      pinbanParts: { main: [], mid: [], bottom: [], ringFile: '', ringUrl: '' },
      pinbanItems: [],
      recolorProducts: [],
      recolorCols: JSON.parse(JSON.stringify(DEFAULT_RECOLOR_COLS)),
      recolorCells: {},
      recolorTemplates: [],
      nextProdSeq: 1,
      nextSceneSeq: 1,
      nextSkuGroupSeq: 1,
      nextPinbanSeq: 1,
      nextRecolorProdSeq: 1
    };
  }

  loadOrInit() {
    try {
      if (fs.existsSync(WORKSPACE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(WORKSPACE_PATH, 'utf8'));
        // Crash/restart fallback: never leave stuck spinning cells!
        for (const cell of Object.values(parsed.cells || {})) {
          if (cell.status === 'running' || cell.status === 'queued') {
            if (cell.versions?.length) {
              cell.status = 'done';
              cell.errorMsg = '';
            } else {
              cell.status = 'failed';
              cell.errorMsg = '服务重启中断，请点重跑';
            }
          }
          delete cell.startedAt;
          delete cell.attempt;
        }
        for (const p of parsed.products || []) {
          if (p.whiteBgStatus === 'running' || p.whiteBgStatus === 'queued') {
            p.whiteBgStatus = p.whiteBg ? 'done' : 'failed';
            p.whiteBgError = p.whiteBg ? '' : '服务重启中断，请重试';
          }
          delete p.whiteBgStartedAt;
        }
        const state = { ...this.emptyState(), ...parsed };
        let migrated = false;
        const productsById = new Map((state.products || []).map(p => [p.id, p]));
        const scenesById = new Map((state.scenes || []).map(s => [s.id, s]));
        const dedupedGroups = [];
        const seenPid = new Set();

        for (const g of state.skuGroups || []) {
          if (g.status === 'analyzing') {
            g.status = g.items?.length ? 'ready' : 'failed';
            g.errorMsg = g.items?.length ? '' : '服务重启中断，请重新拆 SKU';
          }
          for (const it of g.items || []) {
            if (it.status === 'running' || it.status === 'queued') {
              it.status = it.versions?.length ? 'done' : 'failed';
              it.errorMsg = it.versions?.length ? '' : '服务重启中断，请点重跑';
            }
            delete it.startedAt;
            delete it.attempt;
          }

          // Auto-migrate legacy SKUxx groups to share parent Product ID (P01, P02...)
          let pid = g.productId || '';
          let sid = g.sceneId || '';
          if (!pid && g.fromCellKey && g.fromCellKey.includes('_')) {
            const parts = g.fromCellKey.split('_');
            pid = parts[0];
            sid = sid || parts[1] || '';
          }
          if (pid && productsById.has(pid)) {
            const prod = productsById.get(pid);
            const scene = sid ? scenesById.get(sid) : null;
            if (g.id !== pid || g.productId !== pid || g.name !== prod.name || (scene && !g.sceneName)) {
              g.id = pid;
              g.productId = pid;
              g.name = prod.name;
              g.sceneId = sid;
              g.sceneName = g.sceneName || scene?.name || '';
              migrated = true;
            }
            if (seenPid.has(pid)) {
              migrated = true;
              continue;
            }
            seenPid.add(pid);
            dedupedGroups.push(g);
          } else {
            // Preserve standalone legacy groups if any, without crashing
            if (!g.productId) g.productId = g.id;
            dedupedGroups.push(g);
          }
        }
        state.skuGroups = dedupedGroups;

        // Crash recovery for Pinban & Recolor modules
        state.pinbanParts = { main: [], mid: [], bottom: [], ringFile: '', ringUrl: '', ...(state.pinbanParts || {}) };
        for (const it of state.pinbanItems || []) {
          if (it.status === 'running' || it.status === 'queued') {
            it.status = it.versions?.length ? 'done' : 'failed';
            it.errorMsg = it.versions?.length ? '' : '服务重启中断，请点重跑';
          }
          delete it.startedAt;
          delete it.attempt;
        }
        if (!Array.isArray(state.recolorCols) || !state.recolorCols.length) {
          state.recolorCols = JSON.parse(JSON.stringify(DEFAULT_RECOLOR_COLS));
          migrated = true;
        }
        for (const rp of state.recolorProducts || []) {
          if (rp.detectStatus === 'analyzing') {
            rp.detectStatus = 'idle';
            rp.detectError = '服务重启中断，请重试 AI 识位';
          }
          if (!Array.isArray(rp.zones)) rp.zones = [];
          if (!Array.isArray(rp.metalZones)) rp.metalZones = [];
        }
        for (const rc of Object.values(state.recolorCells || {})) {
          if (rc.status === 'running' || rc.status === 'queued') {
            rc.status = rc.versions?.length ? 'done' : 'failed';
            rc.errorMsg = rc.versions?.length ? '' : '服务重启中断，请点重跑';
          }
          delete rc.startedAt;
          delete rc.attempt;
        }

        if (migrated) {
          this.state = state;
          this.save();
        }
        return state;
      }
    } catch (err) {
      console.error('[store] load failed, starting fresh:', err.message);
    }

    const initial = this.emptyState();
    this.state = initial;
    if (fs.existsSync(path.join(DEFAULT_SEED_DIR, '产品原图')) && fs.existsSync(path.join(DEFAULT_SEED_DIR, '场景图'))) {
      this.importSeedFolder(DEFAULT_SEED_DIR);
    } else {
      this.save();
    }
    return this.state;
  }

  importSeedFolder(baseDir = DEFAULT_SEED_DIR) {
    const prodDir = path.join(baseDir, '产品原图');
    const sceneDir = path.join(baseDir, '场景图');
    if (fs.existsSync(prodDir)) {
      const files = fs.readdirSync(prodDir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort();
      for (const f of files) {
        const buf = fs.readFileSync(path.join(prodDir, f));
        const saved = saveBufferToDir(UPLOADS_DIR, buf, sanitizeExt(f), 'prod');
        const stem = path.basename(f, path.extname(f));
        const id = 'P' + String(this.state.nextProdSeq++).padStart(2, '0');
        this.state.products.push({
          id,
          name: SEED_PRODUCT_NAMES[stem] || stem.slice(0, 16),
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`,
          whiteBg: null,
          whiteBgStatus: 'idle',
          whiteBgError: '',
          whiteBgComments: []
        });
      }
    }
    if (fs.existsSync(sceneDir)) {
      const files = fs.readdirSync(sceneDir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort();
      for (const f of files) {
        const buf = fs.readFileSync(path.join(sceneDir, f));
        const saved = saveBufferToDir(UPLOADS_DIR, buf, sanitizeExt(f), 'scene');
        const stem = path.basename(f, path.extname(f));
        const id = 'S' + String(this.state.nextSceneSeq++).padStart(2, '0');
        this.state.scenes.push({
          id,
          name: SEED_SCENE_NAMES[stem] || stem.slice(0, 14),
          file: saved.filename,
          url: `/files/uploads/${saved.filename}`
        });
        const allPr = this.state.presets.find(p => p.id === 'all');
        if (allPr && !allPr.sceneIds.includes(id)) allPr.sceneIds.push(id);
      }
    }
    this.ensureCells();
    this.save();
  }

  ensureCells() {
    for (const p of this.state.products) {
      for (const s of this.state.scenes) {
        const key = `${p.id}_${s.id}`;
        if (!this.state.cells[key]) {
          this.state.cells[key] = {
            key, productId: p.id, sceneId: s.id,
            status: 'idle', errorMsg: '', deleted: false,
            versions: [], activeVer: 0, comments: []
          };
        }
      }
    }
  }

  ensureRecolorCells() {
    this.state.recolorCells = this.state.recolorCells || {};
    for (const p of this.state.recolorProducts || []) {
      for (const col of this.state.recolorCols || []) {
        const key = `${p.id}_${col.id}`;
        if (!this.state.recolorCells[key]) {
          this.state.recolorCells[key] = {
            key, productId: p.id, colId: col.id,
            status: 'idle', errorMsg: '', deleted: false,
            versions: [], activeVer: 0, comments: []
          };
        }
      }
    }
  }

  save() {
    const tmp = WORKSPACE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, WORKSPACE_PATH);
  }

  getFilePathFromUrl(url) {
    if (!url) return null;
    if (url.startsWith('/files/uploads/')) return path.join(UPLOADS_DIR, path.basename(url));
    if (url.startsWith('/files/outputs/')) return path.join(OUTPUTS_DIR, path.basename(url));
    return null;
  }
}
