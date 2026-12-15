import { store } from "../canvas/store.js";
import { GLTFLoader } from "../../vendor/three/GLTFLoader.js";

export function modelScope() {
  const tenant = store.profile?.user?.tenant_id || store.profile?.tenant_id;
  return tenant ? `${window.APP_CONFIG?.apiBaseUrl || "/api/v1"}:${tenant}` : "";
}

async function models(mode, operation) {
  const scope = modelScope();
  if (!scope) throw new Error("请登录后导入本机配件");
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("starspace-dev3d:" + scope, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("parts", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("parts", mode);
      const req = operation(tx.objectStore("parts"));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function importModel(file, payload) {
  const bytes = await file.arrayBuffer();
  const view = new DataView(bytes);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 ||
      view.getUint32(8, true) !== bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) {
    throw new Error("请选择有效的 GLB 2.0 文件");
  }
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, view.getUint32(12, true))));
  if ([...(json.buffers || []), ...(json.images || [])].some(item => item.uri && !item.uri.startsWith("data:"))) {
    throw new Error("请将外部贴图和缓冲区嵌入 GLB 文件");
  }
  const parsed = await new GLTFLoader().parseAsync(bytes, "");
  let hasMesh = false;
  parsed.scene.traverse(n => {
    if (!n.isMesh) return;
    hasMesh = true;
    n.geometry.dispose();
    for (const mat of [n.material].flat()) {
      for (const value of Object.values(mat)) if (value?.isTexture) value.dispose();
      mat.dispose();
    }
  });
  if (!hasMesh) throw new Error("模型中没有可显示的网格");
  const id = "glb-" + crypto.randomUUID();
  const part = { ...payload, id, custom: true, layers: ["metal"], renderer: { kind: "gltf", localId: id } };
  await models("readwrite", st => st.put({ id, part, file }));
  return part;
}

export async function listModels() {
  if (!modelScope()) return [];
  return (await models("readonly", st => st.getAll())).map(row => row.part);
}

export async function readModel(id) {
  const row = await models("readonly", st => st.get(id));
  if (!row) throw new Error("当前账号在本机找不到此模型");
  return row.file.arrayBuffer();
}
