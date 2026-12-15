const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { MAX_IMAGE_BYTES } = require("./image-content");

class StorageError extends Error {
  constructor(code = "IMAGE_STORE_UNAVAILABLE", message = "无法访问服务器私有图片目录，请检查存储空间与权限。", statusCode = 503) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function safeError(error) {
  return error instanceof StorageError ? error : new StorageError();
}

function checkBytes(bytes, sha) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_IMAGE_BYTES
      || createHash("sha256").update(bytes).digest("hex") !== sha) {
    throw new StorageError("IMAGE_INTEGRITY_MISMATCH", "原图大小或 SHA-256 校验失败，请重新上传相同原图。", 409);
  }
  return bytes;
}

// Check each component before descending. In particular, never follow an existing tenant symlink.
function ensureDirectory(directory, create) {
  const root = path.parse(directory).root;
  let current = root;
  for (const part of directory.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return false;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new StorageError();
  }
  return true;
}

function imagePath(directory, key) {
  if (typeof key !== "string" || !/^tenants\/[1-9]\d*\/sha256\/[a-f0-9]{64}$/.test(key)) {
    throw new StorageError("IMAGE_STORE_KEY_INVALID", "图片路径无效。", 400);
  }
  return path.join(directory, key);
}

function existingFile(directory, key) {
  const file = imagePath(directory, key);
  if (!ensureDirectory(path.dirname(file), false)) return null;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new StorageError();
  if (stat.size > MAX_IMAGE_BYTES) throw new StorageError("IMAGE_INTEGRITY_MISMATCH", "原图超过 12 MB。", 409);
  return file;
}

/** A dedicated private directory on the backend server, independent of the transient cache. */
function createPrivateImageStore(directory) {
  if (directory == null || (typeof directory === "string" && !directory.trim())) return null;
  const base = typeof directory === "string" && path.isAbsolute(directory) ? path.resolve(directory) : "";
  if (!base || base === path.parse(base).root
      || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(directory))) {
    throw new StorageError("IMAGE_STORE_CONFIG_INVALID", "服务器图片目录须为独立的本地绝对路径。", 500);
  }
  try {
    ensureDirectory(base, true);
    fs.accessSync(base, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    if (process.platform !== "win32" && (fs.statSync(base).mode & 0o077)) {
      throw new StorageError("IMAGE_STORE_CONFIG_INVALID", "服务器图片目录须由服务账号独占，请将权限设为 0700。", 500);
    }
  } catch (error) { throw safeError(error); }

  const readOptions = { flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) };
  async function get(key) {
    try {
      const file = existingFile(base, key);
      return file ? checkBytes(await fs.promises.readFile(file, readOptions), key.slice(-64)) : null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw safeError(error);
    }
  }
  function getSync(key) {
    try {
      const file = existingFile(base, key);
      return file ? checkBytes(fs.readFileSync(file, readOptions), key.slice(-64)) : null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw safeError(error);
    }
  }

  async function write(key, file, bytes) {
    try {
      if (await get(key)) return;
    } catch (error) {
      // Only a verified upload matching this exact digest can repair a corrupt copy.
      if (error.code !== "IMAGE_INTEGRITY_MISMATCH") throw error;
    }
    ensureDirectory(path.dirname(file), true);
    const temporary = file + "." + randomUUID() + ".tmp";
    const handle = await fs.promises.open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
      await fs.promises.rename(temporary, file);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  const pending = new Map();
  async function put(key, buffer) {
    const file = imagePath(base, key);
    checkBytes(buffer, key.slice(-64));
    if (!pending.has(key)) {
      pending.set(key, write(key, file, Buffer.from(buffer))
        .catch(error => { throw safeError(error); })
        .finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }

  return { put, get, getSync };
}

module.exports = { createPrivateImageStore };
