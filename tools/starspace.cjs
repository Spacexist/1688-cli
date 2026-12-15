#!/usr/bin/env node
"use strict";
const {execute, print, isLegacy} = require("../cli/commands.cjs");
const args = process.argv.slice(2);
const json = args.includes("--json");

execute(args).then(({kind, data}) => {
  // Preserve the flat JSON consumed by existing plan/status scripts.
  if (json) console.log(JSON.stringify(isLegacy(args) && !data.help ? data : {ok:true, data}));
  else print(kind, data);
}).catch(err => {
  const message = err.issues?.map(i => i.path.join(".") + " " + i.message).join("，")
    || (err.message === "fetch failed" ? "本机后端未连接，请检查工作区。" : err.message);
  const error = {code:err.code || "CLI_ERROR", message};
  if (err.details != null) error.details = err.details;
  if (json) console.log(JSON.stringify({ok:false, error}));
  else console.error(error.code + " " + message);
  process.exitCode = 1;
});
