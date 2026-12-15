const crypto = require("node:crypto");
const os = require("node:os");

const ACCESS_TOKEN_TTL_SECONDS = 2 * 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const IMAGE_URL_TTL_SECONDS = 6 * 60 * 60;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const MAX_ASYNC_SCRYPT = Math.max(2, Math.min(8, Number(process.env.SCRYPT_CONCURRENCY || (os.cpus() && os.cpus().length) || 4)));
let activeScryptCount = 0;
const scryptWaiters = [];

function acquireScryptSlot() {
  if (activeScryptCount < MAX_ASYNC_SCRYPT) {
    activeScryptCount += 1;
    return Promise.resolve();
  }
  return new Promise(resolve => scryptWaiters.push(resolve));
}

function releaseScryptSlot() {
  if (scryptWaiters.length > 0) {
    const next = scryptWaiters.shift();
    next();
  } else {
    activeScryptCount = Math.max(0, activeScryptCount - 1);
  }
}

async function scryptAsync(password, salt) {
  await acquireScryptSlot();
  try {
    return await new Promise((resolve, reject) => {
      crypto.scrypt(password, salt, 64, SCRYPT_PARAMS, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      });
    });
  } finally {
    releaseScryptSlot();
  }
}

/** Encode one Buffer or UTF-8 string into unpadded base64url. */
function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Decode unpadded base64url into a Buffer. */
function fromBase64Url(value) {
  const str = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  return Buffer.from(str + pad, "base64");
}

/** Compute lowercase SHA-256 hex digest of UTF-8 input or Buffer. */
function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Generate cryptographically secure random hex token. */
function generateOpaqueToken(byteLength) {
  return crypto.randomBytes(Number(byteLength || 48)).toString("hex");
}

/** Hash one user password with Node built-in scrypt and random 16-byte salt. */
function hashPassword(password) {
  const raw = String(password || "");
  if (raw.length < 6) {
    const error = new Error("密码长度不能少于 6 位。");
    error.statusCode = 400;
    error.code = "WEAK_PASSWORD";
    throw error;
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(raw, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  return "scrypt$" + salt + "$" + derived;
}

/** Verify one plaintext password against a stored scrypt hash in constant time. */
function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !expectedHex) {
    return false;
  }
  const actualBuf = crypto.scryptSync(String(password || ""), salt, 64, SCRYPT_PARAMS);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/** Hash one password asynchronously on libuv worker pool with bounded concurrency. */
async function hashPasswordAsync(password) {
  const raw = String(password || "");
  if (raw.length < 6) {
    const error = new Error("密码长度不能少于 6 位。");
    error.statusCode = 400;
    error.code = "WEAK_PASSWORD";
    throw error;
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = (await scryptAsync(raw, salt)).toString("hex");
  return "scrypt$" + salt + "$" + derived;
}

/** Verify one plaintext password asynchronously with bounded concurrency without blocking event loop. */
async function verifyPasswordAsync(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !expectedHex) {
    return false;
  }
  const actualBuf = await scryptAsync(String(password || ""), salt);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/** Sign one compact HS256 JWT access token with iat/exp claims. */
function signAccessToken(payload, secret, ttlSeconds) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = Number.isFinite(Number(ttlSeconds)) && Number(ttlSeconds) > 0
    ? Number(ttlSeconds)
    : ACCESS_TOKEN_TTL_SECONDS;
  const fullPayload = Object.assign({}, payload, {
    iat: nowSec,
    exp: nowSec + ttl
  });
  const headerPart = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadPart = toBase64Url(JSON.stringify(fullPayload));
  const signingInput = headerPart + "." + payloadPart;
  const sigPart = toBase64Url(crypto.createHmac("sha256", String(secret)).update(signingInput).digest());
  return signingInput + "." + sigPart;
}

/** Verify one compact HS256 JWT and return its decoded payload, or throw 401. */
function verifyAccessToken(token, secret) {
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 3) {
    const err = new Error("访问令牌格式无效。");
    err.statusCode = 401;
    err.code = "TOKEN_INVALID";
    throw err;
  }
  const signingInput = parts[0] + "." + parts[1];
  const expectedSig = crypto.createHmac("sha256", String(secret)).update(signingInput).digest();
  let actualSig;
  try {
    actualSig = fromBase64Url(parts[2]);
  } catch (error) {
    const err = new Error("访问令牌签名损坏。");
    err.statusCode = 401;
    err.code = "TOKEN_INVALID";
    throw err;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    const err = new Error("访问令牌签名验证失败。");
    err.statusCode = 401;
    err.code = "TOKEN_INVALID";
    throw err;
  }
  let payload;
  try {
    payload = JSON.parse(fromBase64Url(parts[1]).toString("utf8"));
  } catch (error) {
    const err = new Error("访问令牌载荷无法解析。");
    err.statusCode = 401;
    err.code = "TOKEN_INVALID";
    throw err;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload || !Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSec) {
    const err = new Error("登录状态已过期，请刷新令牌或重新登录。");
    err.statusCode = 401;
    err.code = "TOKEN_EXPIRED";
    throw err;
  }
  return payload;
}

/** Derive a 32-byte symmetric key from any master secret string. */
function deriveAesKey(masterKey) {
  return crypto.createHash("sha256").update(String(masterKey || "dev-fallback-master-key")).digest();
}

/** Encrypt sensitive tenant strings (e.g., Miaoshou Cookie) via AES-256-GCM. */
function encryptText(plaintext, masterKey) {
  const raw = String(plaintext || "");
  if (!raw) {
    return "";
  }
  const key = deriveAesKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(raw, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return "gcm1$" + toBase64Url(iv) + "$" + toBase64Url(tag) + "$" + toBase64Url(encrypted);
}

/** Decrypt AES-256-GCM ciphertext produced by encryptText. */
function decryptText(ciphertext, masterKey) {
  const raw = String(ciphertext || "").trim();
  if (!raw) {
    return "";
  }
  const parts = raw.split("$");
  if (parts.length !== 4 || parts[0] !== "gcm1") {
    throw new Error("密文格式不兼容，无法解密。");
  }
  const key = deriveAesKey(masterKey);
  const iv = fromBase64Url(parts[1]);
  const tag = fromBase64Url(parts[2]);
  const data = fromBase64Url(parts[3]);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

/** Sign one tenant-scoped local image path to allow scoped <img src> rendering without cookies. */
function signImageRelativePath(tenantId, relativePath, signSecret, ttlSeconds) {
  const cleanRel = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const exp = Math.floor(Date.now() / 1000) + Number(ttlSeconds || IMAGE_URL_TTL_SECONDS);
  const msg = String(tenantId) + ":" + cleanRel + ":" + String(exp);
  const sig = toBase64Url(crypto.createHmac("sha256", String(signSecret)).update(msg).digest());
  return { exp: exp, sig: sig };
}

/** Verify one signed image path query signature in constant time. */
function verifyImageRelativePath(tenantId, relativePath, exp, sig, signSecret) {
  const cleanRel = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  if (!sig || !cleanRel || cleanRel.indexOf("..") >= 0) {
    return false;
  }
  const msg = String(tenantId) + ":" + cleanRel + ":" + String(expNum);
  const expected = crypto.createHmac("sha256", String(signSecret)).update(msg).digest();
  let actual;
  try {
    actual = fromBase64Url(String(sig));
  } catch (error) {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

module.exports = {
  ACCESS_TOKEN_TTL_SECONDS: ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS: REFRESH_TOKEN_TTL_SECONDS,
  IMAGE_URL_TTL_SECONDS: IMAGE_URL_TTL_SECONDS,
  sha256Hex: sha256Hex,
  generateOpaqueToken: generateOpaqueToken,
  hashPassword: hashPassword,
  hashPasswordAsync: hashPasswordAsync,
  verifyPassword: verifyPassword,
  verifyPasswordAsync: verifyPasswordAsync,
  signAccessToken: signAccessToken,
  verifyAccessToken: verifyAccessToken,
  encryptText: encryptText,
  decryptText: decryptText,
  signImageRelativePath: signImageRelativePath,
  verifyImageRelativePath: verifyImageRelativePath
};
