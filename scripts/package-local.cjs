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
  "server/package.json","server/package-lock.json","scripts/image-lab",
  "tools/local-workspace.cjs"],{encoding:"utf8"}).split("\0").filter(Boolean);
for (const name of files) {
  if (/^web\/(canvas\.html|console\.html|src\/console\/|assets\/console-demo\/)/.test(name)) continue;
  if (name !== "web/config.json" && /(^|\/)(\.env.*|config\.json|cookies.*|.*\.(db|sqlite|pem|key|har))$/i.test(name)) throw Error("Unexpected local file: "+name);
  copy(name);
}
for (const file of ["tools/local-workspace.cjs","scripts/image-lab/cli.cjs","scripts/image-lab/service.cjs",
    "server/src/services/review.service.js","server/src/repositories/review.repository.js"]) {
  if (!files.includes(file)) throw Error("Stage source first: "+file);
}
copy("server/node_modules");
// Load from the staged package, so a missing CLI dependency fails the build.
for (const file of ["cli/main.cjs","cli/workflow.cjs","scripts/image-lab/cli.cjs",
    "scripts/image-lab/finish.cjs","scripts/image-lab/export.cjs"]) {
  require(path.join(app,file));
}
fs.copyFileSync("scripts/install-local.cjs",path.join(stage,"install.cjs"));
fs.writeFileSync(path.join(stage,"Install.cmd"),[
  "@echo off",'set "NODE=%USERPROFILE%\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\bin\\node.exe"',
  'if not exist "%NODE%" set "NODE=node.exe"', '"%NODE%" "%~dp0install.cjs"', "if errorlevel 1 (pause & exit /b 1)", "pause",""
].join("\r\n"));
fs.copyFileSync("docs/local-cli.md",path.join(stage,"README.md"));
const out = path.resolve("runtime","StarSpace-CLI-win-x64.zip");
execFileSync("tar.exe",["-a","-cf",out,"-C",stage,"Install.cmd","install.cjs","README.md","app"]);
console.log(out);
