// node scripts/preview-image-storage.cjs <商品图片目录>
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { checkImageStorage } = require("./check-image-storage.cjs");

async function main(folder) {
  if (!folder) throw Error("请指定包含 F-00221 主图、备选图与规格图的本机目录。");
  const [template, report] = await Promise.all([
    fs.readFile(path.join(__dirname, "image-storage-report.html"), "utf8"),
    checkImageStorage(path.resolve(folder))
  ]);
  const { checkedAt, cargo, sku, version, uploadCount, fileCount, indexCount, slotCount,
    deniedStatus, restarted, cacheBytes, damage } = report;
  const files = report.files.map(({ name, bytes, mime, width, height, sha256, beforeSha256, buffer }) => {
    if (bytes !== buffer.length || !["image/png", "image/jpeg"].includes(mime) ||
        sha256 !== beforeSha256 || sha256 !== createHash("sha256").update(buffer).digest("hex")) {
      throw Error("回读图片与原图不一致，未生成报告。");
    }
    return { name, bytes, mime, width, height, sha256, beforeSha256, data: buffer.toString("base64") };
  });
  if (uploadCount !== 4 || slotCount !== 4 || files.length !== 3 || fileCount !== 3 || indexCount !== 3 ||
      !restarted || cacheBytes !== 0 || deniedStatus !== 403 ||
      damage?.code !== "IMAGE_INTEGRITY_MISMATCH" || !damage.recovered) {
    throw Error("有检查项未通过，未生成通过报告。");
  }
  const snapshot = JSON.stringify({ checkedAt, cargo, sku, version, uploadCount, fileCount, indexCount,
    slotCount, deniedStatus, restarted, cacheBytes, damage: { code: damage.code, message: damage.message,
      recovered: damage.recovered }, files }).replaceAll("<", "\\u003c");
  const directory = path.resolve(__dirname, "../local");
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, "第二步-图片存储验收.html");
  const temporary = path.join(directory, randomUUID() + ".tmp");
  try {
    await fs.writeFile(temporary, template.replace("/* REPORT_DATA */", () => snapshot), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  console.log("已生成离线验收页 " + target);
}
main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
