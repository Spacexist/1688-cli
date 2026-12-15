/** New persistent JSON stores image references and metadata; image bodies use transient transport. */
function assertImageMetadataOnly(value, depth = 0) {
  if (depth > 80) throw Object.assign(new Error("JSON 层级过深。"), { code: "JSON_DEPTH_LIMIT", statusCode: 400 });
  if ((typeof value === "string" && /^data:image\//i.test(value)) || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    throw Object.assign(new Error("图片内容仅保存在本机，请先通过瞬态图片上传接口取得素材引用。"), { code: "PERSISTENT_IMAGE_CONTENT_FORBIDDEN", statusCode: 400 });
  }
  if (Array.isArray(value)) for (const item of value) assertImageMetadataOnly(item, depth + 1);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
    if (/^(?:image_base64|b64_json|image_bytes|images_base64)$/i.test(key) && item) throw Object.assign(new Error("不能持久保存图片二进制内容。"), { code: "PERSISTENT_IMAGE_CONTENT_FORBIDDEN", statusCode: 400 });
    assertImageMetadataOnly(item, depth + 1);
  }
}
module.exports = { assertImageMetadataOnly };
