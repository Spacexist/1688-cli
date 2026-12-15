const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createCanvas } = require("@napi-rs/canvas");
const { inspectImage } = require("../src/services/image-content");
const { plan, finish } = require("../../cli/workflow.cjs");

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const json = async file => JSON.parse(await fs.readFile(file, "utf8"));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "starspace-offline-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const styles = ["星结铃铛", "金色花钥", "镂空四瓣花"].map((name, i) => ({
    sku_id: "S-" + (i + 1), name, price: "1.00", size: "5cm"
  }));
  const scenes = [{ name: "黑绒", kind: "main" }, { name: "指尖", kind: "detail" }, { name: "礼盒", kind: "sku" }];
  const recipe = { series: "星结花语", platform_id: "sample-one", cargo_number: "A-001",
    title: "星结花语耳饰", description: "三个款式", keywords: "花朵", styles, scenes, shots: [] };
  const manifest = { files: [], tasks: [] };
  for (const [i, style] of styles.entries()) {
    for (const [j, scene] of scenes.entries()) {
      const id = (i + 1) + "-" + (j + 1), file = id + ".png";
      const canvas = createCanvas(72, 72);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "rgb(" + (i + 1) * 50 + "," + (j + 1) * 50 + ",90)";
      ctx.fillRect(0, 0, 72, 72);
      const bytes = canvas.toBuffer("image/png");
      await fs.writeFile(path.join(root, file), bytes);
      manifest.files.push({ file, sha256: hash(bytes) });
      manifest.tasks.unshift({ id, sku: style.name, scene: scene.name, file, status: "succeeded" });
      recipe.shots.push({ sku: i + 1, scene: j + 1, frame: 1 });
    }
  }
  const options = { recipe: path.join(root, "制图方案.json"), source: root,
    out: path.join(root, "成品"), workspace: path.join(root, "isolated") };
  const save = async () => {
    await fs.writeFile(options.recipe, JSON.stringify(recipe));
    await fs.writeFile(path.join(root, "制图清单.json"), JSON.stringify(manifest));
  };
  await save();
  return { options, manifest, recipe, save };
}

test("free workflow: 9 selected scenes -> 3 main + 3 SKU + 3 details, replay after closing the backend", async t => {
  const { options, manifest, recipe, save } = await fixture(t);
  const preview = await plan(options);
  assert.equal(preview.credits, 0);
  assert.equal(preview.sources, 9);
  await assert.rejects(fs.stat(options.workspace), { code: "ENOENT" });
  const first = await finish(options);
  assert.equal(first.reused, false);
  assert.equal(first.version, 1);
  const again = await finish(options);
  assert.equal(again.version, first.version);
  assert.equal(again.reused, true);
  assert.equal(again.export_reused, true);
  assert.equal(again.credits, 0);
  const product = await json(path.join(options.out, "商品资料.json"));
  assert.deepEqual(product.attributes_json, []);
  assert.deepEqual(product.sku.map(s => [s.sku_id, s.sku_price, s.SubSku2, s.sku_stock]),
    ["S-1", "S-2", "S-3"].map(id => [id, "1.00", "尺寸:5cm", null]));
  const audit = await json(path.join(options.out, "制图清单.json"));
  assert.equal(audit.layouts.length, 9);
  for (const [i, row] of product.sku.entries()) {
    for (const [kind, url, number] of [["main", product.gallery[i], 1], ["sku", row.sku_image, 3], ["detail", product.details[i], 2]]) {
      const image = inspectImage(await fs.readFile(path.join(options.out, url)));
      const source = manifest.tasks.find(r => r.id === (i + 1) + "-" + number);
      const item = audit.layouts.find(r => r.kind === kind && r.sku_id === row.sku_id);
      assert.equal(item.source_sha256, manifest.files.find(f => f.file === source.file).sha256);
      assert.equal(image.sha256, item.sha256);
      assert.deepEqual([image.width, image.height], kind === "main" ? [1440,1440] : kind === "sku" ? [1200,1200] : [1200,1500]);
    }
  }
  recipe.styles[0].price = "9.00";
  await save();
  await assert.rejects(finish(options), { code: "PRODUCT_VERSION_CONFLICT" });
  recipe.styles[0].price = "1.00";
  await save();
  const previewFile = path.join(options.out, "商品预览.html");
  await fs.writeFile(previewFile, "手动保留的文件");
  await assert.rejects(finish(options), /已有文件/);
  assert.equal(await fs.readFile(previewFile, "utf8"), "手动保留的文件");
  const db = new DatabaseSync(path.join(options.workspace, "business.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM products").get().n, 1);
    assert.equal(db.prepare("SELECT json_extract(payload_json, '$.version') version FROM products").get().version, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM api_tokens WHERE is_active=1").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM product_image_assets").get().n, 9);
    assert.equal(db.prepare("SELECT count(*) n FROM ai_tasks").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM credit_ledger WHERE delta < 0").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM ali1688_publish_tasks").get().n, 0);
  } finally { db.close(); }
});

test("offline plan refuses missing, changed and out-of-directory images before opening the backend", async t => {
  const { options, manifest, save } = await fixture(t);
  const last = manifest.tasks.pop();
  await save();
  await assert.rejects(finish(options), /缺少|不完整/);
  manifest.tasks.push(last);
  manifest.files[0].sha256 = "0".repeat(64);
  await save();
  await assert.rejects(finish(options), /摘要/);
  last.file = "../other.png";
  await save();
  await assert.rejects(finish(options), /路径|目录/);
  await assert.rejects(fs.stat(options.workspace), { code: "ENOENT" });
});
