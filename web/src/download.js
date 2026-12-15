import { drawOrbit } from "./orbit.js";

const $ = id => document.getElementById(id);
const url = location.origin;
const prompt = `请按 ${url}/cli/agent.md 在本机安装星绘空间 CLI 精编版。先检查 Node.js 和 npm，再根据 ${url}/cli/manifest.json 下载并校验 SHA-256。用 --help --json 验证，告诉我安装位置和用法。无需登录。`;
let mode = "agent";
let manifest;
let failed = false;
let timer;

function manual(isWindows) {
  const source = url + "/cli/starspace.tgz";
  const hash = manifest.sha256;
  const flags = "install --prefix . --ignore-scripts --offline --no-audit --no-fund ./starspace.tgz";
  const verify = "node node_modules/starspace-studio-cli/cli/portable.cjs --help --json";
  if (isWindows) return `& {
  $ErrorActionPreference = 'Stop'
  Invoke-WebRequest -UseBasicParsing -Uri '${source}' -OutFile starspace.tgz
  if ((Get-FileHash starspace.tgz -Algorithm SHA256).Hash -ne '${hash}') { throw 'SHA-256 mismatch' }
  npm.cmd ${flags}
  if ($LASTEXITCODE -eq 0) { ${verify} }
}`;
  return `(
  set -e
  curl -fsS '${source}' -o starspace.tgz
  node -e "if (require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('starspace.tgz')).digest('hex') !== '${hash}') throw Error('SHA-256 mismatch')"
  npm ${flags}
  ${verify}
)`;
}

function render() {
  const ai = mode === "agent";
  const windows = mode === "windows";
  for (const btn of document.querySelectorAll("[data-mode]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
  }
  $("instructions").classList.toggle("code", !ai);
  $("hint").textContent = ai ? "将这段话发给能在电脑上执行命令的 AI 助手。"
    : `先准备 Node.js 20+ 和 npm。在一个新建的空文件夹中打开${windows ? " PowerShell" : "终端"}，粘贴以下命令完成下载、校验和安装。`;
  $("instructions").textContent = ai ? prompt : manifest ? manual(windows)
    : failed ? "暂时无法读取校验值，请刷新重试。" : "正在读取校验值…";
  $("copyText").disabled = !ai && !manifest;
}

async function copy() {
  try {
    await navigator.clipboard.writeText($("instructions").textContent);
    $("notice").textContent = mode === "agent" ? "已复制，粘贴给 AI 助手即可" : "已复制安装命令";
  } catch {
    $("instructions").focus();
    const selection = window.getSelection();
    selection.selectAllChildren($("instructions"));
    $("notice").textContent = "请手动复制选中的内容";
  }
  clearTimeout(timer);
  timer = setTimeout(() => { $("notice").textContent = ""; }, 3200);
}
$("handoff").onclick = () => { mode = "agent"; render(); copy(); };
$("copyText").onclick = copy;
for (const btn of document.querySelectorAll("[data-mode]")) {
  btn.onclick = () => { mode = btn.dataset.mode; render(); };
}
render();
fetch("/cli/manifest.json", { cache: "no-cache" }).then(res => res.json()).then(data => {
  if (!/^[a-f0-9]{64}$/.test(data.sha256)) throw Error();
  manifest = data;
  $("release").textContent = "v" + manifest.version;
}).catch(() => { failed = true; }).finally(render);

drawOrbit(document.querySelector("canvas"));
