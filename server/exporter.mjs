import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { EXPORTS_DIR, loadConfig } from './config.mjs';
import { convertToOptimizedJpg } from './store.mjs';
import { createZipFile } from './zip.mjs';

const IS_WIN = process.platform === 'win32';

function safeName(s) {
  return String(s || 'unnamed')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || 'unnamed';
}

function formatStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Export strictly by Product (Row Export): one folder per product row!
 * Inside each product folder: 00_白底图.jpg (if generated) + 01_场景名.jpg, 02_场景名.jpg...
 */
export function buildExportPlan(store, presetId = null) {
  const cfg = loadConfig();
  const state = store.state;
  const activePreset = state.presets.find(p => p.id === (presetId || state.activePresetId));
  const visibleScenes = activePreset
    ? state.scenes.filter(s => activePreset.sceneIds.includes(s.id))
    : state.scenes;

  const folders = [];
  let totalFiles = 0;

  for (const p of state.products) {
    const rowFiles = [];
    if (p.whiteBg) {
      const srcPath = store.getFilePathFromUrl(p.whiteBg.jpgUrl || p.whiteBg.url);
      if (srcPath && fs.existsSync(srcPath)) {
        rowFiles.push({
          filename: '00_白底图.jpg',
          srcPath,
          sizeKb: p.whiteBg.jpgSizeKb || Math.round(fs.statSync(srcPath).size / 1024)
        });
      }
    }
    let idx = 1;
    for (const s of visibleScenes) {
      const cell = state.cells[`${p.id}_${s.id}`];
      if (!cell || cell.deleted || cell.status !== 'done' || !cell.versions.length) continue;
      const verObj = cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
      const tplRender = cell.templateRender;
      const targetUrl = (tplRender && (tplRender.jpgUrl || tplRender.url)) || verObj.jpgUrl || verObj.url;
      const srcPath = store.getFilePathFromUrl(targetUrl);
      if (!srcPath || !fs.existsSync(srcPath)) continue;
      const tplTag = tplRender?.templateShop ? `_${safeName(tplRender.templateShop)}` : '';
      rowFiles.push({
        filename: `${String(idx++).padStart(2, '0')}_${safeName(s.name)}${tplTag}.jpg`,
        srcPath,
        sizeKb: (tplRender?.jpgSizeKb || verObj.jpgSizeKb || Math.round(fs.statSync(srcPath).size / 1024))
      });
    }
    if (rowFiles.length) {
      folders.push({ name: `${safeName(p.id)}_${safeName(p.name)}`, files: rowFiles });
      totalFiles += rowFiles.length;
    }
  }

  return { mode: 'product', maxKb: cfg.exportMaxKb || 500, totalFiles, folders };
}

export async function exportByProduct(store, { presetId = null, openFolder = false, makeZip = true }) {
  const plan = buildExportPlan(store, presetId);
  if (!plan.totalFiles) throw new Error('没有可导出的成图');

  const batchName = `export_按产品_${formatStamp()}`;
  const outRoot = path.join(EXPORTS_DIR, batchName);
  fs.mkdirSync(outRoot, { recursive: true });

  const zipEntries = [];

  for (const folder of plan.folders) {
    const folderPath = path.join(outRoot, folder.name);
    fs.mkdirSync(folderPath, { recursive: true });
    for (const f of folder.files) {
      const destPath = path.join(folderPath, f.filename);
      if (path.extname(f.srcPath).toLowerCase() === '.jpg' && fs.statSync(f.srcPath).size <= plan.maxKb * 1024) {
        fs.copyFileSync(f.srcPath, destPath);
      } else {
        const opt = await convertToOptimizedJpg(f.srcPath, destPath, 1200, plan.maxKb);
        if (!opt.ok) fs.copyFileSync(f.srcPath, destPath);
      }
      zipEntries.push({ name: `${folder.name}/${f.filename}`, filePath: destPath });
    }
  }

  let zipPath = null;
  if (makeZip) {
    zipPath = path.join(EXPORTS_DIR, `${batchName}.zip`);
    createZipFile(zipEntries, zipPath);
  }

  if (openFolder && IS_WIN) {
    try { execFile('explorer.exe', [outRoot], () => {}); } catch {}
  }

  return {
    batchName,
    outRoot,
    zipPath,
    zipUrl: zipPath ? `/api/export-zip/${encodeURIComponent(path.basename(zipPath))}` : null,
    totalFiles: plan.totalFiles,
    folderCount: plan.folders.length
  };
}
