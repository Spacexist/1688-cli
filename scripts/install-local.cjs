"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const [major,minor,patch] = process.versions.node.split(".").map(Number);
if (major !== 24 || minor < 22 || (minor === 22 && patch < 3)) throw Error("Requires Node 24.22.3 or later in the 24.x series.");
const root = path.join(process.env.LOCALAPPDATA,"StarSpaceMCP");
const app = path.join(root,"app");
const entry = path.join(app,"tools","local-workspace.cjs");
const run = (exe,args) => execFileSync(exe,args,{encoding:"utf8",windowsHide:true});
let cli = "codex.exe";
try { run("where.exe",["codex.exe"]); } catch {
  const base = path.join(process.env.LOCALAPPDATA,"OpenAI","Codex","bin");
  cli = fs.readdirSync(base).map(x=>path.join(base,x,"codex.exe")).filter(p=>fs.existsSync(p))
    .sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
}
if (!cli) throw Error("Install Codex first.");
const existing = JSON.parse(run(cli,["mcp","list","--json"])).find(s=>s.name==="starspace");
if (existing && !existing.transport.args?.includes(entry)) throw Error("A different starspace MCP is already registered.");
if (!fs.existsSync(entry)) {
  if (fs.existsSync(app)) throw Error("Unexpected app directory. Refusing to overwrite.");
  fs.mkdirSync(root,{recursive:true});
  if (fs.lstatSync(root).isSymbolicLink()) throw Error("Unexpected junction.");
  const sid = run("whoami.exe",["/user","/fo","csv","/nh"]).match(/S-1-[0-9-]+/)[0];
  run("icacls.exe",[root,"/inheritance:r","/grant:r","*"+sid+":(OI)(CI)F","*S-1-5-18:(OI)(CI)F"]);
  fs.cpSync(path.join(__dirname,"app"),app,{recursive:true,errorOnExist:true,force:false});
}
execFileSync(process.execPath,[entry,"setup"],{stdio:"inherit",windowsHide:true});
if (!existing) process.stdout.write(run(cli,["mcp","add","starspace","--",process.execPath,entry]));
console.log("Products: "+path.join(root,"products"));
console.log("Local overview credentials: "+path.join(root,"workspace","login.json"));
console.log("Ready. Open a new Codex conversation and use starspace.");
