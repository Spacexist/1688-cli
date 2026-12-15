"use strict";
// Provision one encrypted channel in this test workspace. Never read a key from argv.
const { config } = require("./runtime.cjs");
const { ChannelService } = require("../../server/src/services/channel.service");
const { openSqliteDatabase } = require("../../server/src/db/sqlite");
const c = config();
const db = openSqliteDatabase(c.storage.dbFilePath);
const channels = new ChannelService({db, encryptionMasterKey:c.security.encryptionMasterKey});
const current = channels.listChannels("image");
if (current.length > 1 || current.some(row => row.baseurl !== "https://api.tuba.ink")) throw Error("工作区渠道不匹配");
async function set(key) {
  try {
    if (!key || !/^[a-zA-Z0-9_\-.]{16,200}$/.test(key)) throw Error("格式错误");
    const item = channels.saveChannel(current[0]?.id, {
      name:"Tuba", kind:"image", apikey:key, baseurl:"https://api.tuba.ink", endpoint:"/v1/images/edits",
      protocol_mode:"tuba_async", model:"gpt-image-2", quality:"high", supports_multi_image:true,
      max_reference_images:2, is_active:true, timeout_ms:600000, result_hosts:["img.tuba.ink"]
    });
    console.log(JSON.stringify({ ready:item.has_apikey, model:item.model, double:item.supports_multi_image }));
  } finally { db.close(); }
}
if (!process.stdin.isTTY) throw Error("请通过本机交互终端输入");
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
let value="";
process.stdin.on("data", chunk=>{
  value+=chunk;
  if (/[\n\r]/.test(value)) {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    set(value.trim()).then(()=>process.exit(0), e=>{ console.error(e.code || "CONFIG_FAILED");process.exit(1); });
    value="";
  }
});
console.log("等待本机密钥输入（不回显）");
