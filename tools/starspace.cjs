#!/usr/bin/env node
"use strict";
require("../scripts/image-lab/cli.cjs").main(process.argv.slice(2)).catch(e=>{
  console.error(e.code||"CLI",e.message==="fetch failed"?"本机后端未连接，请先启动 start。":e.message);
  process.exitCode=1;
});
