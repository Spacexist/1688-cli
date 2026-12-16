"use strict";
const { createHash } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { buffer } = require("node:stream/consumers");

const root = path.resolve(__dirname, "../../..");
// Only the HTTP client is public. Never traverse the checkout or include local profiles.
const sources = ["cli/package.json", "cli/portable.cjs", "cli/main.cjs", "cli/commands.cjs",
  "cli/local-commands.cjs", "cli/local-product.cjs", "cli/console.cjs", "cli/studio.cjs", "cli/studio-input.cjs", "shared/http-client.js", "cli/README.md", "LICENSE"];

async function buildDistribution() {
  const { TarArchive } = await import("archiver");
  const files = await Promise.all(sources.map(async file => ({
    name: file.startsWith("cli/") && !file.endsWith(".cjs") ? path.basename(file) : file,
    content: (await readFile(path.join(root, file), "utf8")).replaceAll("\r\n", "\n")
  })));
  const pkg = JSON.parse(files.find(f => f.name === "package.json").content);
  const archive = new TarArchive({ gzip: true });
  const result = buffer(archive);
  for (const {name, content} of files) {
    archive.append(Buffer.from(content), {
      name: "package/" + name, date: new Date(0), mode: name === pkg.bin.starspace ? 0o755 : 0o644
    });
  }
  const [bytes] = await Promise.all([result, archive.finalize()]);
  const manifest = {
    name: pkg.name, version: pkg.version, node: pkg.engines.node, entry: pkg.bin.starspace,
    download: "/cli/starspace.tgz", instructions: "/cli/agent.md",
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex")
  };
  return { bytes, manifest };
}

let cached;
function getDistribution() {
  cached ??= buildDistribution().catch(error => { cached = null; throw error; });
  return cached;
}

module.exports = { getDistribution };
