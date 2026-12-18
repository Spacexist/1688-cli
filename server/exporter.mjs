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
 * Canonical per-product bundle keyed by shared Product ID (P01, P02...).
 * Combines Main scene images + WhiteBg + Split SKU images for direct import into 「星缕空间 · 商品精编」.
 */
export function buildProductsBundle(store, presetId = null, onlyProductId = null) {
  const state = store.state;
  const activePreset = state.presets.find(p => p.id === (presetId || state.activePresetId));
  const visibleScenes = activePreset
    ? state.scenes.filter(s => activePreset.sceneIds.includes(s.id))
    : state.scenes;
  const skuByProductId = new Map((state.skuGroups || []).map(g => [g.productId || g.id, g]));

  const products = onlyProductId
    ? state.products.filter(p => p.id === onlyProductId)
    : state.products;

  return products.map(p => {
    const mainImages = [];
    for (const s of visibleScenes) {
      const cell = state.cells[`${p.id}_${s.id}`];
      if (!cell || cell.deleted || cell.status !== 'done' || !cell.versions?.length) continue;
      const verObj = cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
      const tr = cell.templateRender;
      mainImages.push({
        sceneId: s.id,
        sceneName: s.name,
        url: (tr && tr.url) || verObj.url,
        jpgUrl: (tr && (tr.jpgUrl || tr.url)) || verObj.jpgUrl || verObj.url,
        templateShop: tr?.templateShop || '',
        templateName: tr?.templateName || ''
      });
    }

    const skuGroup = skuByProductId.get(p.id);
    const skus = [];
    if (skuGroup) {
      let skuSeq = 1;
      for (const item of (skuGroup.items || [])) {
        if (item.deleted || item.status !== 'done' || !item.versions?.length) continue;
        const verObj = item.versions[item.activeVer] || item.versions[item.versions.length - 1];
        const tr = item.templateRender;
        const skuCode = `${p.id}-${String(skuSeq++).padStart(2, '0')}`;
        skus.push({
          skuCode,
          skuName: item.skuName,
          color: tr?.skuFields?.color || item.skuName,
          position: item.position || '',
          desc: item.desc || '',
          unit: item.unit || '',
          url: (tr && tr.url) || verObj.url,
          jpgUrl: (tr && (tr.jpgUrl || tr.url)) || verObj.jpgUrl || verObj.url,
          templateShop: tr?.templateShop || '',
          templateName: tr?.templateName || '',
          skuFields: tr?.skuFields || null
        });
      }
    }

    return {
      id: p.id,
      name: p.name,
      originImage: p.url,
      whiteBg: p.whiteBg ? {
        url: p.whiteBg.url,
        jpgUrl: p.whiteBg.jpgUrl || p.whiteBg.url
      } : null,
      mainImages,
      skuSourceScene: skuGroup?.sceneName || '',
      skus
    };
  });
}

/**
 * Unified by-product export plan (sharing the exact same Product ID: P01, P02...).
 * scope: 'all' (主图 + 白底图 + SKU) | 'main' (仅主图 + 白底图) | 'sku' (仅 SKU)
 */
export function buildExportPlan(store, presetId = null, scope = 'all') {
  const cfg = loadConfig();
  const state = store.state;
  const activePreset = state.presets.find(p => p.id === (presetId || state.activePresetId));
  const visibleScenes = activePreset
    ? state.scenes.filter(s => activePreset.sceneIds.includes(s.id))
    : state.scenes;
  const skuByProductId = new Map((state.skuGroups || []).map(g => [g.productId || g.id, g]));

  const includeMain = scope !== 'sku';
  const includeSku = scope !== 'main';
  const folders = [];
  let totalFiles = 0;

  for (const p of state.products) {
    const rowFiles = [];
    const mainManifest = [];
    const skuManifest = [];
    let whiteBgRel = null;

    if (includeMain && p.whiteBg) {
      const srcPath = store.getFilePathFromUrl(p.whiteBg.jpgUrl || p.whiteBg.url);
      if (srcPath && fs.existsSync(srcPath)) {
        const relPath = '00_白底图.jpg';
        rowFiles.push({
          relPath,
          filename: relPath,
          kind: 'whitebg',
          srcPath,
          sizeKb: p.whiteBg.jpgSizeKb || Math.round(fs.statSync(srcPath).size / 1024)
        });
        whiteBgRel = relPath;
      }
    }

    if (includeMain) {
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
        const fname = `${String(idx++).padStart(2, '0')}_${safeName(s.name)}${tplTag}.jpg`;
        const relPath = includeSku ? `主图/${fname}` : fname;
        rowFiles.push({
          relPath,
          filename: relPath,
          kind: 'main',
          srcPath,
          sizeKb: (tplRender?.jpgSizeKb || verObj.jpgSizeKb || Math.round(fs.statSync(srcPath).size / 1024))
        });
        mainManifest.push({
          sceneId: s.id,
          sceneName: s.name,
          templateShop: tplRender?.templateShop || '',
          file: relPath
        });
      }
    }

    if (includeSku) {
      const g = skuByProductId.get(p.id);
      if (g) {
        let sIdx = 1;
        for (const item of (g.items || [])) {
          if (item.deleted || item.status !== 'done' || !item.versions?.length) continue;
          const v = item.versions[item.activeVer] || item.versions[item.versions.length - 1];
          const tr = item.templateRender;
          const targetUrl = (tr && (tr.jpgUrl || tr.url)) || v.jpgUrl || v.url;
          const srcPath = store.getFilePathFromUrl(targetUrl);
          if (!srcPath || !fs.existsSync(srcPath)) continue;
          const skuCode = `${p.id}-${String(sIdx).padStart(2, '0')}`;
          const tplTag = tr?.templateShop ? `_${safeName(tr.templateShop)}` : '';
          const fname = `${String(sIdx++).padStart(2, '0')}_${safeName(skuCode)}_${safeName(item.skuName)}${tplTag}.jpg`;
          const relPath = includeMain ? `SKU/${fname}` : fname;
          rowFiles.push({
            relPath,
            filename: relPath,
            kind: 'sku',
            srcPath,
            sizeKb: tr?.jpgSizeKb || v.jpgSizeKb || Math.round(fs.statSync(srcPath).size / 1024)
          });
          skuManifest.push({
            skuCode,
            skuName: item.skuName,
            color: tr?.skuFields?.color || item.skuName,
            position: item.position || '',
            templateShop: tr?.templateShop || '',
            file: relPath
          });
        }
      }
    }

    if (rowFiles.length) {
      folders.push({
        productId: p.id,
        productName: p.name,
        name: `${safeName(p.id)}_${safeName(p.name)}`,
        mainCount: mainManifest.length,
        hasWhiteBg: Boolean(whiteBgRel),
        skuCount: skuManifest.length,
        manifest: {
          id: p.id,
          name: p.name,
          whiteBg: whiteBgRel,
          mainImages: mainManifest,
          skus: skuManifest
        },
        files: rowFiles
      });
      totalFiles += rowFiles.length;
    }
  }

  return { mode: scope, maxKb: cfg.exportMaxKb || 500, totalFiles, folders };
}

export async function exportByProduct(store, { presetId = null, scope = 'all', openFolder = false, makeZip = true }) {
  const plan = buildExportPlan(store, presetId, scope);
  if (!plan.totalFiles) throw new Error('没有可导出的成图');

  const tag = scope === 'sku' ? 'SKU' : (scope === 'main' ? '主图' : '主图与SKU');
  const batchName = `export_按产品_${tag}_${formatStamp()}`;
  const outRoot = path.join(EXPORTS_DIR, batchName);
  fs.mkdirSync(outRoot, { recursive: true });

  const zipEntries = [];
  const rootManifest = {
    schema: 'xinglv-product-bundle-v1',
    exportedAt: new Date().toISOString(),
    scope,
    products: []
  };

  for (const folder of plan.folders) {
    const folderPath = path.join(outRoot, folder.name);
    fs.mkdirSync(folderPath, { recursive: true });
    for (const f of folder.files) {
      const destPath = path.join(folderPath, ...f.relPath.split('/'));
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (path.extname(f.srcPath).toLowerCase() === '.jpg' && fs.statSync(f.srcPath).size <= plan.maxKb * 1024) {
        fs.copyFileSync(f.srcPath, destPath);
      } else {
        const opt = await convertToOptimizedJpg(f.srcPath, destPath, 1200, plan.maxKb);
        if (!opt.ok) fs.copyFileSync(f.srcPath, destPath);
      }
      zipEntries.push({ name: `${folder.name}/${f.relPath}`, filePath: destPath });
    }

    // Write per-product manifest JSON (shared ID: P01/P02 + mainImages + whiteBg + skus)
    const prodJsonPath = path.join(folderPath, 'product.json');
    fs.writeFileSync(prodJsonPath, JSON.stringify(folder.manifest, null, 2), 'utf8');
    zipEntries.push({ name: `${folder.name}/product.json`, filePath: prodJsonPath });

    rootManifest.products.push({
      folder: folder.name,
      ...folder.manifest
    });
  }

  const rootManifestPath = path.join(outRoot, 'products_manifest.json');
  fs.writeFileSync(rootManifestPath, JSON.stringify(rootManifest, null, 2), 'utf8');
  zipEntries.push({ name: 'products_manifest.json', filePath: rootManifestPath });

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

export function buildSkuExportPlan(store) {
  return buildExportPlan(store, null, 'sku');
}

export async function exportSkuByProduct(store, { openFolder = false, makeZip = true }) {
  return exportByProduct(store, { scope: 'sku', openFolder, makeZip });
}
