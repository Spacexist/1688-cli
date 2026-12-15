// Inspect declarations only. Do not start a server, log in, or invoke any tool.
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { CapabilityRegistry } = require("../server/src/kernel/capability-registry");
const { localTools } = require("../tools/starspace-mcp.cjs");
const registry = new CapabilityRegistry();
const modules = [
  require("../server/src/modules/identity/manifest").createIdentityModule,
  require("../server/src/modules/products/manifest").createProductsModule,
  require("../server/src/modules/canvas/manifest").createCanvasModule,
  require("../server/src/modules/ali1688/manifest").createAli1688Module,
  require("../server/src/modules/dev3d/manifest").createDev3dModule
];
for (const factory of modules) factory({}).registerCapabilities(registry);
const tools = registry.toManifest().capabilities;
const names = [...tools.map(t => t.mcp_name), ...localTools.map(t => t.name)];
if (new Set(names).size !== names.length) throw Error("Duplicate MCP name");
const output = [
  "# MCP 工具索引", "",
  "由 `node scripts/mcp-catalog.cjs --write` 从项目声明生成。服务端注册 " + tools.length + " 项，本机桥接另提供 " + localTools.length + " 项。实际可见工具取决于当前账号、功能开关和本机配置。", "",
  "调用时使用 `tools/list` 返回的输入结构。下列权限是入口权限，部分操作还会核验附加权限。", "",
  "| 服务端工具 | 用途 | 入口权限 | 操作类型 |", "|---|---|---|---|",
  ...tools.map(t => "| `" + t.mcp_name + "` | " + t.title.replaceAll("|", " / ") + " | `" + t.scope + "` | " + t.risk + " |"),
  "", "## 本机工具", "",
  ...localTools.map(t => "- `" + t.name + "`　" + t.annotations.title), ""
].join("\n");
const file = join(__dirname, "../docs/mcp-tools.md");
if (process.argv.includes("--write")) writeFileSync(file, output);
else if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== output) {
  throw Error("MCP 工具清单有变更，请运行 node scripts/mcp-catalog.cjs --write");
}
console.log("MCP catalog verified (" + tools.length + " server, " + localTools.length + " local).");
