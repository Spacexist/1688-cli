const { parentPort } = require("node:worker_threads");
const { inspectImage, decodeDataImage } = require("./image-content");

/** Perform only pure image computation; tenant ownership and paid work stay in the parent. */
parentPort.on("message", function inspectWorkerImage(job) {
  try {
    let image;
    if (job.type === "decode") {
      const source = job.normalizeBase64 ? job.source.replace(/[\r\n\s]/g, "") : job.source;
      image = decodeDataImage(source);
      if (!image) throw Object.assign(new Error("图片 Base64 无效。"), { code: "IMAGE_BASE64_INVALID", statusCode: 400 });
      // A dedicated allocation is transferable even when the decoded Buffer used Node's pool.
      const bytes = new Uint8Array(image.buffer.length);
      bytes.set(image.buffer);
      const { buffer, mimeType, ...meta } = image;
      parentPort.postMessage({ id: job.id, meta, bytes }, [bytes.buffer]);
    } else if (job.type === "inspect") {
      const input = job.bytes;
      const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
      parentPort.postMessage({ id: job.id, meta: inspectImage(buffer, job.declared) });
    } else {
      throw Object.assign(new Error("图片校验任务类型无效。"), { code: "IMAGE_CPU_PROTOCOL", statusCode: 500 });
    }
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: {
      code: String(error.code || "IMAGE_CONTENT_INVALID"),
      message: String(error.message || "图片内容无效。").slice(0, 300),
      statusCode: Number(error.statusCode || 400)
    } });
  }
});
