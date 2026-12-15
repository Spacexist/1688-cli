const bus = new EventTarget();

/** Built-in default jewelry catalog ensures instant 0ms UI & 3D rendering even before backend sync. */
export const BUILTIN_CATALOG = {
  version: 2,
  slots: [
    { id: "master", label: "主件", required: true, order: 1 },
    { id: "connector", label: "连接环", required: false, order: 2 },
    { id: "pendant", label: "挂件", required: false, order: 3 }
  ],
  platings: [
    { id: "14k", name: "14K金", rgb: [0.96, 0.84, 0.50], swatch: "#e8c872", swatch2: "#c69943", extra_cost: 0.35, metallic: 0.96, roughness: 0.14 },
    { id: "18k", name: "18K金", rgb: [0.94, 0.72, 0.34], swatch: "#dfa842", swatch2: "#a97b25", extra_cost: 0.45, metallic: 0.96, roughness: 0.14 },
    { id: "coffee", name: "咖啡金", rgb: [0.74, 0.60, 0.41], swatch: "#b89668", swatch2: "#7d6440", extra_cost: 0.35, metallic: 0.93, roughness: 0.19 },
    { id: "white-k", name: "代白", rgb: [0.87, 0.89, 0.93], swatch: "#d8dde6", swatch2: "#9aa3b2", extra_cost: 0.20, metallic: 0.95, roughness: 0.13 },
    { id: "silver", name: "厚银", rgb: [0.95, 0.96, 0.97], swatch: "#eef1f4", swatch2: "#b7bec6", extra_cost: 0.50, metallic: 0.97, roughness: 0.11 },
    { id: "gunmetal", name: "枪黑", rgb: [0.22, 0.24, 0.28], swatch: "#434852", swatch2: "#181a20", extra_cost: 0.40, metallic: 0.92, roughness: 0.20 }
  ],
  stones: [
    { id: "white-zircon", code: "21", name: "21 白锆", group: "锆石", kind: "gem", rgb: [0.95, 0.97, 1.00], swatch: "#f0f4fa", extra_cost: 0.00, ior: 2.15 },
    { id: "pink-zircon", code: "01", name: "01 粉红", group: "锆石", kind: "gem", rgb: [0.95, 0.68, 0.77], swatch: "#f0a9c0", extra_cost: 0.15, ior: 2.15 },
    { id: "lavender-zircon", code: "06", name: "06 变蓝", group: "锆石", kind: "gem", rgb: [0.58, 0.56, 0.68], swatch: "#8d88a2", extra_cost: 0.15, ior: 2.15 },
    { id: "violet-zircon", code: "09", name: "09 中紫红", group: "锆石", kind: "gem", rgb: [0.54, 0.42, 0.59], swatch: "#866a94", extra_cost: 0.15, ior: 2.15 },
    { id: "tangerine-zircon", code: "11", name: "11 桔红", group: "锆石", kind: "gem", rgb: [0.92, 0.34, 0.12], swatch: "#eb571f", extra_cost: 0.20, ior: 2.15 },
    { id: "garnet-zircon", code: "13", name: "13 石榴红", group: "锆石", kind: "gem", rgb: [0.56, 0.25, 0.20], swatch: "#8c3f34", extra_cost: 0.20, ior: 2.15 },
    { id: "black-zircon", code: "22", name: "22 黑锆", group: "锆石", kind: "gem", rgb: [0.11, 0.12, 0.16], swatch: "#1f222a", extra_cost: 0.15, ior: 2.15 },
    { id: "tanzanite-zircon", code: "31", name: "31 浅坦桑", group: "锆石", kind: "gem", rgb: [0.60, 0.63, 0.80], swatch: "#9197c9", extra_cost: 0.15, ior: 2.15 },
    { id: "aqua-zircon", code: "37", name: "37 浅海蓝", group: "锆石", kind: "gem", rgb: [0.54, 0.84, 0.92], swatch: "#88d5e8", extra_cost: 0.15, ior: 2.15 },
    { id: "sapphire-zircon", code: "39", name: "39 深海蓝", group: "锆石", kind: "gem", rgb: [0.10, 0.32, 0.62], swatch: "#19529e", extra_cost: 0.25, ior: 2.15 },
    { id: "rose-corundum", code: "3#", name: "3# 玫红刚", group: "刚玉", kind: "gem", rgb: [0.64, 0.20, 0.56], swatch: "#a2338e", extra_cost: 0.30, ior: 1.77 },
    { id: "ruby-corundum", code: "5#", name: "5# 红刚", group: "刚玉", kind: "gem", rgb: [0.62, 0.08, 0.32], swatch: "#9c1452", extra_cost: 0.30, ior: 1.77 },
    { id: "white-pearl", code: "P0", name: "亮白珠", group: "珍珠", kind: "pearl", rgb: [0.97, 0.96, 0.93], swatch: "#f7f3eb", extra_cost: 0.10, ior: 1.53 },
    { id: "champagne-pearl", code: "P1", name: "香槟珠", group: "珍珠", kind: "pearl", rgb: [0.95, 0.86, 0.70], swatch: "#f2daac", extra_cost: 0.25, ior: 1.53 },
    { id: "pink-pearl", code: "P2", name: "粉彩珠", group: "珍珠", kind: "pearl", rgb: [0.94, 0.72, 0.78], swatch: "#f0aebe", extra_cost: 0.25, ior: 1.53 },
    { id: "blue-pearl", code: "P3", name: "海蓝珠", group: "珍珠", kind: "pearl", rgb: [0.68, 0.84, 0.95], swatch: "#a8d5f1", extra_cost: 0.25, ior: 1.53 }
  ],
  parts: [
    { id: "master-hoop", code: "A-103", slot: "master", name: "扭纹耳圈", desc: "Φ14mm 经典圆圈", layers: ["metal", "accent"], dimensions_mm: { width: 14, height: 14, depth: 3.2 }, weight_g: 1.9, base_cost: 2.20, sockets: [{ id: "bottom", role: "child_attach", offset: [0, -0.45, 0], normal: [0, -1, 0] }], renderer: { kind: "procedural", primitive: "twisted_hoop" } },
    { id: "master-stud-halo", code: "A-116", slot: "master", name: "圆钻耳钉", desc: "0.8×6mm 围钻耳钉", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 9, height: 9, depth: 10.5 }, weight_g: 1.2, base_cost: 1.85, sockets: [{ id: "bottom", role: "child_attach", offset: [0, -0.32, 0], normal: [0, -1, 0] }], renderer: { kind: "procedural", primitive: "stud_halo" } },
    { id: "master-hook", code: "A-122", slot: "master", name: "弧形耳钩", desc: "18mm 经典流线耳钩", layers: ["metal", "accent"], dimensions_mm: { width: 10, height: 18, depth: 2.4 }, weight_g: 1.1, base_cost: 1.55, sockets: [{ id: "bottom", role: "child_attach", offset: [0, -0.42, 0], normal: [0, -1, 0] }], renderer: { kind: "procedural", primitive: "arch_hook" } },
    { id: "master-star-pave", code: "S-108", slot: "master", name: "镶钻星芒主件", desc: "8角星芒 + 密镶副钻", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 16, height: 16, depth: 4.0 }, weight_g: 2.4, base_cost: 3.40, sockets: [{ id: "bottom", role: "child_attach", offset: [0, -0.44, 0], normal: [0, -1, 0] }], renderer: { kind: "procedural", primitive: "star_pave" } },
    { id: "conn-single-ring", code: "C-001", slot: "connector", name: "单开口圈", desc: "4mm 标准连接环", dimensions_mm: { width: 4, height: 2, depth: 1.2 }, weight_g: 0.2, base_cost: 0.00, height_offset: 0.03, renderer: { kind: "procedural", primitive: "single_ring" } },
    { id: "conn-chain-3", code: "C-003", slot: "connector", name: "三环串联链", desc: "6.5mm 垂坠延长链", dimensions_mm: { width: 4, height: 6.5, depth: 2.0 }, weight_g: 0.5, base_cost: 0.55, height_offset: 0.28, renderer: { kind: "procedural", primitive: "chain_links" } },
    { id: "pendant-pearl", code: "B-201", slot: "pendant", name: "淡水珍珠吊坠", desc: "10mm 亮泽圆珠", layers: ["metal", "stone"], dimensions_mm: { width: 10, height: 10, depth: 10 }, weight_g: 1.6, base_cost: 1.40, bottom_y: -0.74, renderer: { kind: "procedural", primitive: "pearl_drop" } },
    { id: "pendant-drop", code: "B-246", slot: "pendant", name: "水滴锆石吊件", desc: "11×15mm 包边切面", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 11, height: 15, depth: 4.8 }, weight_g: 2.1, base_cost: 1.95, bottom_y: -0.84, renderer: { kind: "procedural", primitive: "pear_gem" } },
    { id: "pendant-clover", code: "B-279", slot: "pendant", name: "四叶草吊件", desc: "12×12mm 滚珠包镶", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 12, height: 12, depth: 4.2 }, weight_g: 1.8, base_cost: 2.10, bottom_y: -0.78, renderer: { kind: "procedural", primitive: "clover_gem" } },
    { id: "pendant-round", code: "B-315", slot: "pendant", name: "小圆钻吊坠", desc: "10×10mm 亮面主石+副钻", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 10, height: 10, depth: 4.2 }, weight_g: 1.4, base_cost: 1.75, bottom_y: -0.70, renderer: { kind: "procedural", primitive: "round_gem" } },
    { id: "pendant-chain", code: "B-310", slot: "pendant", name: "细链流苏吊件", desc: "三股金属流苏", layers: ["metal"], dimensions_mm: { width: 8, height: 16, depth: 2.0 }, weight_g: 1.3, base_cost: 1.50, bottom_y: -0.86, renderer: { kind: "procedural", primitive: "tassel_chain" } },
    { id: "pendant-fourstar", code: "B-320", slot: "pendant", name: "四角星挂件", desc: "13×13mm 立体星芒", layers: ["metal", "stone", "accent"], dimensions_mm: { width: 13, height: 13, depth: 3.6 }, weight_g: 1.5, base_cost: 1.65, bottom_y: -0.78, renderer: { kind: "procedural", primitive: "four_star" } }
  ],
  pricing_defaults: {
    plating: 0.35, recolor: 0.15, assembly: 0.45, serial: 0.30, packing: 0.35, loss: 5, wholesale: 1.6, retail: 2.8,
    assembly_cost: 0.45, packing_cost: 0.35, loss_rate: 0.05, wholesale_multiplier: 1.6, retail_multiplier: 2.8
  },
  image3d_providers: [{ id: "trellis2-http", label: "外部图生 3D 接口", configured: false }]
};

export function createDefaultDraft() {
  return {
    name: "扭纹耳圈配水滴·14K",
    productKey: "",
    master: {
      uid: "a",
      partId: "master-hoop",
      colors: { platingId: "14k", stoneId: "white-zircon", accentId: "white-zircon" },
      locks: { metal: false, stone: false, accent: false },
      quote_price: 2.20
    },
    pendants: [
      {
        uid: "p-1",
        partId: "pendant-drop",
        parentUid: "a",
        connectorId: "conn-single-ring",
        colors: { platingId: "14k", stoneId: "white-zircon", accentId: "white-zircon" },
        locks: { metal: false, stone: false, accent: false },
        quote_price: 1.95
      }
    ]
  };
}

export const dev3dStore = {
  workspaceMode: "canvas", // "canvas" | "dev3d"
  leftTab: "assembly", // "assembly" | "schemes"
  catalog: structuredClone(BUILTIN_CATALOG),
  catalogLoaded: false,
  schemes: [],
  schemeFilter: "all", // "all" | "pending" | "go" | "stop"
  draft: createDefaultDraft(),
  selectedUid: "a",
  pricingOverrides: {
    plating: 0.35,
    recolor: 0.15,
    assembly: 0.45,
    serial: 0.30,
    packing: 0.35,
    loss: 5,
    wholesale: 1.6,
    retail: 2.8
  },
  view: { env: "theme" },
  newPartModalOpen: false,
  recentSnapshots: []
};

export function emitDev3d(name, detail = null) {
  bus.dispatchEvent(new CustomEvent(name, { detail }));
}

export function onDev3d(name, fn) {
  bus.addEventListener(name, fn);
  return () => bus.removeEventListener(name, fn);
}
