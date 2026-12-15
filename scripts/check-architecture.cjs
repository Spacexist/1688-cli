const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const failures = [];

function filesIn(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (["node_modules", "__pycache__", ".git", ".refactor-checks", "vendor"].includes(entry.name)) return [];
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? filesIn(filename) : /\.(?:js|cjs|mjs)$/.test(entry.name) ? [filename] : [];
  });
}

const sources = ["server/src", "web", "admin-web", "shared", "scripts"].flatMap(directory => filesIn(path.join(root, directory)));
for (const filename of sources) {
  const relative = path.relative(root, filename).replaceAll("\\", "/");
  const source = fs.readFileSync(filename, "utf8");
  const syntax = spawnSync(process.execPath, ["--check", filename], { encoding: "utf8", windowsHide: true });
  if (syntax.status !== 0) failures.push(relative + ": " + syntax.stderr.trim());
  for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*(?!\()|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
    const specifier = match[1];
    if (relative.startsWith("server/src/services/") && /(?:^|\/)(controllers|routes|middleware)\//.test(specifier)) {
      failures.push(relative + ": reversed dependency on " + specifier);
    }
    if (relative.startsWith("server/src/kernel/") && /(?:^|\/)(modules|controllers|routes)\//.test(specifier)) {
      failures.push(relative + ": kernel must not depend on " + specifier);
    }
    if (!specifier.startsWith(".")) continue;
    const target = path.resolve(path.dirname(filename), specifier);
    const candidates = [target, target + ".js", target + ".cjs", target + ".mjs", path.join(target, "index.js")];
    if (!candidates.some(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())) {
      failures.push(relative + ": unresolved local module " + specifier);
    }
  }
  if (/^(?:web|admin-web)\//.test(relative) && /\b(?:window|global|globalThis)\.fetch\s*=/.test(source)) {
    failures.push(relative + ": replaces global fetch");
  }
}

if (failures.length) {
  failures.forEach(failure => console.error(failure));
  process.exitCode = 1;
} else {
  console.log("Architecture checks passed: " + sources.length + " JavaScript modules, module paths, layer direction, and kernel boundaries.");
}
