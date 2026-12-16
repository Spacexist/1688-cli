// Inspect declarations only. Do not start a server, log in, or invoke any tool.
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { CapabilityRegistry } = require("../server/src/kernel/capability-registry");
const { localTools } = require("../cli/local-commands.cjs");
const registry = new CapabilityRegistry();
const modules = [
  require("../server/src/modules/identity/manifest").createIdentityModule,
  require("../server/src/modules/products/manifest").createProductsModule,
  require("../server/src/modules/canvas/manifest").createCanvasModule,
  require("../server/src/modules/ali1688/manifest").createAli1688Module,
  require("../server/src/modules/derivations/manifest").createDerivationsModule,
  require("../server/src/modules/scene-swap/manifest").createSceneSwapModule,
];
for (const factory of modules) factory({}).registerCapabilities(registry);
const tools = registry.toManifest().capabilities;
const names = [...tools.map(t => t.command_name), ...localTools.map(t => t.name)];
if (new Set(names).size !== names.length) throw Error("Duplicate CLI name");
const output = [
  "# CLI 工具索引", "",
  "由 `node scripts/cli-catalog.cjs --write` 从项目声明生成。服务端注册 " + tools.length + " 项，本机 CLI 另提供 " + localTools.length + " 项。实际可见工具取决于当前账号、功能开关和本机配置。", "",
  "使用 `tool show --name <命令>` 查看输入结构。下列权限是入口权限，部分操作还会核验附加权限。", "",
  "| 服务端工具 | 用途 | 入口权限 | 操作类型 |", "|---|---|---|---|",
  ...tools.map(t => "| `" + t.command_name + "` | " + t.title.replaceAll("|", " / ") + " | `" + t.scope + "` | " + t.risk + " |"),
  "", "## 本机工具", "",
  ...localTools.map(t => "- `" + t.name + "`　" + t.annotations.title), ""
].join("\n");
const file = join(__dirname, "../docs/cli-commands.md");
if (process.argv.includes("--write")) writeFileSync(file, output);
else if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== output) {
  throw Error("CLI 工具清单有变更，请运行 node scripts/cli-catalog.cjs --write");
}
console.log("CLI catalog verified (" + tools.length + " server, " + localTools.length + " local).");
