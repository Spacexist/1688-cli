"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { assemblySchema } = require("../server/src/services/scene-assembly");
const { inspectImage } = require("../server/src/services/image-content");
const { parameterDigest } = require("../server/src/services/billable-operation");

async function readJson(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) throw Error("无效的方案或清单文件。");
  return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

function unique(rows, field) {
  if (!Array.isArray(rows) || !rows.length) throw Error("方案或清单不完整，缺少 " + field);
  const map = new Map();
  for (const row of rows) {
    const key = row[field];
    if (!key || map.has(key)) throw Error(field + " 为空或重复，请检查选图。");
    map.set(key, row);
  }
  return map;
}

// Never scan the directory for replacements. A selected input must be a
// regular file inside the source directory and still match its original receipt.
async function readSource(root, file, sha256) {
  if (typeof file !== "string" || /[:\\\x00-\x1f]/.test(file) ||
      file.split("/").some(p => !p || p === "." || p === "..")) throw Error("场景图路径无效");
  const name = path.join(root, file);
  const rel = path.relative(root, await fs.realpath(name));
  if (rel !== path.normalize(file) || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw Error("图片超出授权目录");
  const info = await fs.lstat(name);
  if (!info.isFile() || info.size > 12 * 1024 * 1024) throw Error("场景图无效或超过 12 MB");
  const bytes = await fs.readFile(name);
  const inspected = inspectImage(bytes);
  if (inspected.sha256 !== sha256) throw Error("图片摘要与清单不符，已停止处理 " + file);
  if (inspected.width !== inspected.height) throw Error("当前模板需要方形场景图 " + file);
  return { buffer: bytes, ...inspected };
}

async function prepare({ recipe, source, version = 0, preset = "jewelry-v1" }) {
  const root = await fs.realpath(source);
  const [input, manifest] = await Promise.all([readJson(recipe), readJson(path.join(root, "制图清单.json"))]);
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(input.platform_id || "")) throw Error("请使用英文、数字、下划线或短横线作为商品 ID。");
  const styles = unique(input.styles, "sku_id");
  const scenes = unique(input.scenes, "name");
  const files = unique(manifest.files, "file");
  const tasks = unique(manifest.tasks, "id");
  if (styles.size > 40 || tasks.size > 120) throw Error("超过单款组装容量");
  const byName = new Map();
  for (const s of styles.values()) byName.set(s.name, byName.has(s.name) ? null : s.sku_id);
  const frames = new Map();
  for (const shot of input.shots || []) {
    // Legacy recipes use one-based positions. Resolve them before touching any SKU.
    const sku = shot.sku_id ?? input.styles[shot.sku - 1]?.sku_id;
    const scene = shot.scene_name ?? input.scenes[shot.scene - 1]?.name;
    const key = JSON.stringify([sku, scene]);
    if (!styles.has(sku) || !scenes.has(scene) || frames.has(key)) throw Error("方案里的 SKU 或场景无效或重复");
    frames.set(key, shot.frame ?? 1);
  }
  const selected = new Map([...styles.keys()].map(id => [id, {}]));
  const sources = new Map();
  const sourceTasks = [];
  for (const task of tasks.values()) {
    const id = task.sku_id ?? byName.get(task.sku);
    const kind = scenes.get(task.scene)?.kind;
    const slots = selected.get(id);
    if (!slots || !["main","sku","detail"].includes(kind) || slots[kind]) throw Error("SKU 和场景对应关系不唯一，请核对 " + task.id);
    if (task.status !== "succeeded") throw Error("场景图尚未完成 " + task.id);
    if (typeof task.file !== "string" || task.file.split(/[\\/]/).includes("..")) throw Error("场景图路径无效");
    const sha = files.get(task.file)?.sha256;
    if (!/^[a-f0-9]{64}$/.test(sha)) throw Error("缺少场景图摘要 " + task.id);
    const frame = frames.get(JSON.stringify([id, task.scene]));
    if (frames.size && frame === undefined) throw Error("缺少场景取景设置 " + task.id);
    await readSource(root, task.file, sha);
    sources.set(sha, task.file);
    sourceTasks.push({ id: task.id, sku_id: id, sku: styles.get(id).name, scene: task.scene, sha256: sha });
    slots[kind] = { asset_id: sha, frame: frame ?? 1 };
  }
  const prepared = [...styles.values()].map(({sku_id, name, size, price}) => {
    const slots = selected.get(sku_id);
    if (!slots.main || !slots.sku || !slots.detail) throw Error("缺少主图、SKU 图或详情图 " + sku_id);
    return { sku_id, name, size, price, ...slots };
  });
  const body = assemblySchema.parse({
    platform:"1688", platform_id:input.platform_id, version, template_id:preset,
    series:input.series, cargo_number:input.cargo_number, title:input.title,
    description:input.description, keywords:input.keywords, styles:prepared
  });
  return { root, body, sources, sourceTasks, summary: {
    digest: parameterDigest(body), platform_id: body.platform_id, template_id: preset, sources: sources.size,
    sku_ids: prepared.map(s => s.sku_id), outputs: prepared.length * 3, credits: 0
  }};
}
module.exports = { prepare, readSource };
