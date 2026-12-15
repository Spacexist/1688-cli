const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createPrivateImageStore } = require("../src/services/private-image-store");
const { MAX_IMAGE_BYTES } = require("../src/services/image-content");

const original = Buffer.from("private image fixture");
const sha = createHash("sha256").update(original).digest("hex");
const key = "tenants/1/sha256/" + sha;
const mismatch = { code: "IMAGE_INTEGRITY_MISMATCH", statusCode: 409 };

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-private-images-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "private");
  return { temp, root, file: path.join(root, key), store: createPrivateImageStore(root) };
}

test("server disk storage is opt-in and requires an absolute private directory", t => {
  assert.equal(createPrivateImageStore(), null);
  assert.equal(createPrivateImageStore(""), null);
  assert.equal(createPrivateImageStore("   "), null);
  const disk = path.parse(os.tmpdir()).root;
  for (const invalid of [".", "../storage", disk, disk.replaceAll("\\", "/")]) {
    assert.throws(() => createPrivateImageStore(invalid), { code: "IMAGE_STORE_CONFIG_INVALID" });
  }
  const { root } = fixture(t);
  const file = path.join(root, "ordinary-file");
  fs.writeFileSync(file, original);
  assert.throws(() => createPrivateImageStore(file), error =>
    error.code === "IMAGE_STORE_UNAVAILABLE" && !error.message.includes(root));
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
    assert.throws(() => createPrivateImageStore(root), { code: "IMAGE_STORE_CONFIG_INVALID" });
  }
});

test("concurrent uploads commit one private file and another service can read it", async t => {
  const { root, file, store } = fixture(t);
  assert.equal(await store.get(key), null);
  assert.equal(store.getSync(key), null);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  await Promise.all(Array.from({ length: 10 }, () => store.put(key, original)));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [sha]);
  const before = fs.statSync(file);
  await store.put(key, original);
  assert.equal(fs.statSync(file).ino, before.ino);
  if (process.platform !== "win32") {
    assert.equal(before.mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  const restarted = createPrivateImageStore(root);
  assert.deepEqual(await restarted.get(key), original);
  assert.deepEqual(restarted.getSync(key), original);
  assert.equal(await restarted.get(key.replace("/1/", "/2/")), null);
});

test("damaged and oversized originals fail both reads until the same original is supplied", async t => {
  const { file, store } = fixture(t);
  await store.put(key, original);
  const wrong = Buffer.alloc(original.length, 1);
  fs.writeFileSync(file, wrong);
  await assert.rejects(store.get(key), mismatch);
  assert.throws(() => store.getSync(key), mismatch);
  await assert.rejects(store.put(key, wrong), mismatch);
  assert.deepEqual(fs.readFileSync(file), wrong);
  await store.put(key, original);
  assert.deepEqual(await store.get(key), original);
  fs.truncateSync(file, MAX_IMAGE_BYTES + 1);
  await assert.rejects(store.get(key), mismatch);
  assert.throws(() => store.getSync(key), mismatch);
  await store.put(key, original);
  assert.deepEqual(store.getSync(key), original);
});

test("malformed keys and linked directories cannot redirect server image access", async t => {
  const { root, temp, store } = fixture(t);
  for (const invalid of ["../" + key, "/" + key, key + "?sig=x", key.replace("/1/", "/../"), key.replaceAll("/", "\\")]) {
    await assert.rejects(store.put(invalid, original), { code: "IMAGE_STORE_KEY_INVALID" });
    assert.throws(() => store.getSync(invalid), { code: "IMAGE_STORE_KEY_INVALID" });
  }
  const outside = path.join(temp, "other");
  fs.mkdirSync(outside);
  const link = path.join(root, "tenants");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => createPrivateImageStore(link), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.put(key, original), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.get(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("an existing file link cannot expose or overwrite other files", async t => {
  const { file, temp, store } = fixture(t);
  const outside = path.join(temp, "other");
  fs.writeFileSync(outside, original);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (process.platform === "win32") fs.linkSync(outside, file);
  else fs.symlinkSync(outside, file);
  await assert.rejects(store.get(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.throws(() => store.getSync(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.put(key, original), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.deepEqual(fs.readFileSync(outside), original);
});
