"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const repo = path.resolve(__dirname,"..");
process.chdir(repo);
fs.mkdirSync("runtime",{recursive:true});
const stage = fs.mkdtempSync(path.resolve("runtime","win-"));
const app = path.join(stage,"app");
const copy = name => {
  const dest = path.join(app,name);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.cpSync(name,dest,{recursive:true});
};
const files = execFileSync("git",["ls-files","-z","--","server/src","shared","web","admin-web","docs","LICENSE","cli",
  "server/package.json","server/package-lock.json","tools/starspace-mcp.cjs","tools/starspace-product.cjs",
  "tools/local-workspace.cjs","tools/progressive.cjs"],{encoding:"utf8"}).split("\0").filter(Boolean);
for (const name of files) {
  if (/^web\/(canvas\.html|console\.html|src\/console\/|assets\/console-demo\/)/.test(name)) continue;
  if (name !== "web/config.json" && /(^|\/)(\.env.*|config\.json|cookies.*|.*\.(db|sqlite|pem|key|har))$/i.test(name)) throw Error("Unexpected local file: "+name);
  copy(name);
}
for (const file of ["tools/local-workspace.cjs","server/src/services/review.service.js","server/src/repositories/review.repository.js"]) {
  if (!files.includes(file)) throw Error("Stage source first: "+file);
}
copy("server/node_modules");
// Use the same page scripts as the compatibility adapter, without requiring Go.
for (const name of ["draft_list","draft_read","offer_fields","offer_form","offer_receipt"]) {
  copy("tools/1688-mcp/ali1688/" + name + ".js");
}
if (fs.existsSync("tools/1688-mcp/bin/1688-mcp.exe")) copy("tools/1688-mcp/bin/1688-mcp.exe");
fs.copyFileSync("scripts/install-local.cjs",path.join(stage,"install.cjs"));
fs.writeFileSync(path.join(stage,"Install.cmd"),[
  "@echo off",'set "NODE=%USERPROFILE%\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\bin\\node.exe"',
  'if not exist "%NODE%" set "NODE=node.exe"', '"%NODE%" "%~dp0install.cjs"', "if errorlevel 1 (pause & exit /b 1)", "pause",""
].join("\r\n"));
fs.copyFileSync("docs/local-mcp.md",path.join(stage,"README.md"));
const out = path.resolve("runtime","StarSpace-MCP-win-x64.zip");
execFileSync("tar.exe",["-a","-cf",out,"-C",stage,"Install.cmd","install.cjs","README.md","app"]);
console.log(out);
