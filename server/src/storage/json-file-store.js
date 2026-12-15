const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

/** Replace a target file from a same-directory temporary file with Windows overwrite fallback. */
function replaceFileAtomic(temporaryPath, filePath) {
  try {
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EEXIST") throw error;
    fs.copyFileSync(temporaryPath, filePath);
  }
}

/** Replace a JSON document using a unique temporary file in the same directory. */
function writeJsonAtomic(filePath, value, options) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const spaces = options && options.spaces ? Number(options.spaces) : 0;
  const suffix = options && options.trailingNewline ? "\n" : "";
  const content = (spaces ? JSON.stringify(value, null, spaces) : JSON.stringify(value)) + suffix;
  const temporary = filePath + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, content, "utf8");
    replaceFileAtomic(temporary, filePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return value;
}

module.exports = { replaceFileAtomic, writeJsonAtomic };
