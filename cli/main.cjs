"use strict";
const {execute, print, isLegacy} = require("./commands.cjs");
const intro = "星绘空间 StarSpace CLI · 供 Agent 管理 1688 工作区商品、图片与 SKU。先读版本再修改，定稿不等于上架。";

function run(args, { studioOnly = false } = {}) {
  console.error(intro);
  const json = args.includes("--json");

  execute(args, {studioOnly}).then(({kind, data}) => {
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
}

module.exports = { run };
