"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const [major,minor,patch] = process.versions.node.split(".").map(Number);
if (major !== 24 || minor < 22 || (minor === 22 && patch < 3)) throw Error("Requires Node 24.22.3 or later in the 24.x series.");
const root = path.join(process.env.LOCALAPPDATA,"StarSpaceCLI");
const app = path.join(root,"app");
const entry = path.join(app,"tools","local-workspace.cjs");
const run = (exe,args) => execFileSync(exe,args,{encoding:"utf8",windowsHide:true});
if (!fs.existsSync(entry)) {
  if (fs.existsSync(app)) throw Error("Unexpected app directory. Refusing to overwrite.");
  fs.mkdirSync(root,{recursive:true});
  if (fs.lstatSync(root).isSymbolicLink()) throw Error("Unexpected junction.");
  const sid = run("whoami.exe",["/user","/fo","csv","/nh"]).match(/S-1-[0-9-]+/)[0];
  run("icacls.exe",[root,"/inheritance:r","/grant:r","*"+sid+":(OI)(CI)F","*S-1-5-18:(OI)(CI)F"]);
  fs.cpSync(path.join(__dirname,"app"),app,{recursive:true,errorOnExist:true,force:false});
}
execFileSync(process.execPath,[entry,"setup"],{stdio:"inherit",windowsHide:true});
fs.writeFileSync(path.join(root,"starspace.cmd"),'@echo off\r\n"'+process.execPath+'" "%~dp0app\\tools\\local-workspace.cjs" %*\r\n');
console.log("Products: "+path.join(root,"products"));
console.log("Local overview credentials: "+path.join(root,"workspace","login.json"));
console.log("Ready. Run starspace.cmd in the installation directory.");
