import { readModel } from "./local-models.js";
import * as THREE from "../../vendor/three/three.module.js";
import { OrbitControls } from "../../vendor/three/OrbitControls.js";
import { GLTFLoader } from "../../vendor/three/GLTFLoader.js";

/**
 * Precision Jewelry Three.js Renderer (On-Demand, Zero Idle Loop)
 * - Register custom THREE.Object3D builders via `registerPartPrimitive(name, ctx => THREE.Object3D)`
 * - Register alternative renderer backends via `registerRendererBackend(name, factory)`
 */

const primitiveRegistry = new Map();
const backendRegistry = new Map();

export function registerPartPrimitive(name, builder) {
  if (!name || typeof builder !== "function") throw new Error("Invalid part primitive builder.");
  primitiveRegistry.set(String(name), builder);
}

export function registerRendererBackend(name, factory) {
  if (!name || typeof factory !== "function") throw new Error("Invalid 3D renderer backend factory.");
  backendRegistry.set(String(name), factory);
}

export function createRendererInstance(backendName = "threejs") {
  const factory = backendRegistry.get(backendName) || backendRegistry.get("threejs");
  return factory();
}

// ==================== HIGH-CONTRAST JEWELRY SOFTBOX ENVIRONMENT ====================
function createJewelryEnvTexture(pmrem) {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x56545a);

  const panels = [
    { pos: [0, 0, 7], rot: [0, 0, 0], size: [9, 3], color: 0xfff6ee, intensity: 1.45 },
    { pos: [0, -4, 6], rot: [-0.45, 0, 0], size: [12, 2], color: 0xfff4de, intensity: 1.85 },
    { pos: [0, 7, 2], rot: [Math.PI / 2, 0, 0], size: [12, 5], color: 0xffffff, intensity: 4.2 },
    { pos: [-7, 2.5, 4], rot: [0, Math.PI / 2.4, 0], size: [3.2, 10], color: 0xfff3de, intensity: 3.4 },
    { pos: [7, 2.2, 3.5], rot: [0, -Math.PI / 2.4, 0], size: [2.6, 9], color: 0xe6f0ff, intensity: 3.2 },
    { pos: [0, 1.5, -7], rot: [0, 0, 0], size: [14, 3.5], color: 0xffeed6, intensity: 2.2 },
    { pos: [0, -6.5, 1], rot: [-Math.PI / 2, 0, 0], size: [10, 10], color: 0x3b3530, intensity: 0.7 },
    // Dark contrast blockers produce crisp metallic mirror edge gradients
    { pos: [-3.5, 4.2, 6], rot: [0.4, 0.3, 0], size: [1.4, 6], color: 0x050608, intensity: 0.05 },
    { pos: [3.4, 4.0, 6], rot: [0.4, -0.3, 0], size: [1.4, 6], color: 0x050608, intensity: 0.05 }
  ];

  const disposables = [];
  for (const p of panels) {
    const geo = new THREE.PlaneGeometry(p.size[0], p.size[1]);
    const mat = new THREE.ShaderMaterial({
      uniforms: { radiance: { value: new THREE.Color(p.color).multiplyScalar(p.intensity) } },
      vertexShader: `varying vec2 vUv;
        void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
      fragmentShader: `varying vec2 vUv;
        uniform vec3 radiance;
        void main() {
          vec2 edge = abs(2. * vUv - 1.);
          float mask = 1. - smoothstep(.62, 1., max(edge.x, edge.y));
          gl_FragColor = vec4(radiance * mask * (.52 + .48 * vUv.y), 1.);
        }`,
      side: THREE.DoubleSide
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.set(...p.pos);
    m.rotation.set(...p.rot);
    envScene.add(m);
    disposables.push(geo, mat);
  }

  const target = pmrem.fromScene(envScene, 0.028);
  disposables.forEach((d) => d.dispose());
  return target;
}

// ==================== SHARED PRECISION JEWELRY GEOMETRY HELPERS ====================
function applyMetalParams(mat, plating = {}) {
  const pl = plating.rgb || [0.96, 0.84, 0.5];
  mat.color.setRGB(pl[0], pl[1], pl[2]);
  mat.metalness = typeof plating.metallic === "number" ? plating.metallic : 0.96;
  mat.roughness = typeof plating.roughness === "number" ? Math.max(0.08, plating.roughness * 0.72) : 0.12;
  mat.clearcoat = 0.35;
  mat.clearcoatRoughness = 0.08;
  mat.envMapIntensity = 1.65;
  mat.needsUpdate = true;
}

function applyStoneParams(mat, stone = {}) {
  const st = stone.rgb || [0.95, 0.97, 1.0];
  const isPearl = stone.kind === "pearl";
  mat.color.setRGB(st[0], st[1], st[2]);
  mat.flatShading = !isPearl;
  mat.transmission = isPearl ? 0 : 0.72;
  mat.thickness = isPearl ? 0 : 0.19;
  mat.dispersion = isPearl ? 0 : 0.38;
  mat.attenuationColor.copy(mat.color);
  mat.attenuationDistance = 0.48;
  if (isPearl) {
    mat.metalness = 0.04;
    mat.roughness = 0.16;
    mat.clearcoat = 1.0;
    mat.clearcoatRoughness = 0.06;
    mat.iridescence = 0.32;
    mat.iridescenceIOR = 1.38;
    mat.reflectivity = 0.9;
    mat.envMapIntensity = 1.45;
  } else {
    mat.metalness = 0;
    mat.roughness = 0.025;
    mat.clearcoat = 1.0;
    mat.clearcoatRoughness = 0.015;
    mat.ior = typeof stone.ior === "number" ? stone.ior : 2.15;
    mat.specularIntensity = 1.0;
    mat.iridescence = 0;
    mat.envMapIntensity = 1.5;
  }
  mat.needsUpdate = true;
}

function createMaterials(plating, stone) {
  const metalMat = new THREE.MeshPhysicalMaterial();
  const stoneMat = new THREE.MeshPhysicalMaterial();
  applyMetalParams(metalMat, plating);
  applyStoneParams(stoneMat, stone);
  return { metalMat, stoneMat };
}

function addMesh(group, geo, mat, pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1]) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(pos[0], pos[1], pos[2]);
  m.rotation.set(rot[0], rot[1], rot[2]);
  m.scale.set(scale[0], scale[1], scale[2]);
  group.add(m);
  return m;
}

/** Build a true faceted brilliant-cut gem (round or tapered pear) with Table -> Crown -> Girdle -> Pavilion. */
function createBrilliantCutGeometry({
  radius = 0.12,
  crownH = 0.045,
  pavilionH = 0.095,
  girdleH = 0.012,
  facets = 16,
  pear = false
} = {}) {
  const positions = [];
  const pushTri = (a, b, c) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };

  const warpPoint = (r, angle, z) => {
    if (!pear) return [r * Math.cos(angle), r * Math.sin(angle), z];
    return pearPoint(r, angle, z);
  };

  const tableR = radius * 0.58;
  const zTable = girdleH * 0.5 + crownH;
  const zGirdleTop = girdleH * 0.5;
  const zGirdleBot = -girdleH * 0.5;
  const zCulet = -girdleH * 0.5 - pavilionH;
  const tableCenter = warpPoint(0, 0, zTable);
  const culetCenter = [0, pear ? -0.18 * radius : 0, zCulet];

  for (let i = 0; i < facets; i++) {
    const a0 = (i / facets) * Math.PI * 2;
    const a1 = ((i + 1) / facets) * Math.PI * 2;
    const aMid = (a0 + a1) * 0.5;

    const t0 = warpPoint(tableR, a0, zTable);
    const t1 = warpPoint(tableR, a1, zTable);
    const kMid = warpPoint(radius * 0.82, aMid, zGirdleTop + crownH * 0.52);
    const g0t = warpPoint(radius, a0, zGirdleTop);
    const g1t = warpPoint(radius, a1, zGirdleTop);
    const g0b = warpPoint(radius, a0, zGirdleBot);
    const g1b = warpPoint(radius, a1, zGirdleBot);

    // Table octagons
    pushTri(tableCenter, t0, t1);
    // Star + kite crown facets
    pushTri(t0, kMid, t1);
    pushTri(t0, g0t, kMid);
    pushTri(kMid, g1t, t1);
    pushTri(g0t, g1t, kMid);
    // Girdle band
    pushTri(g0t, g0b, g1b);
    pushTri(g0t, g1b, g1t);
    // Pavilion facets down to culet
    pushTri(g1b, g0b, culetCenter);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

/** Add a brilliant stone with precision rounded claw prongs gripping its girdle. */
function addProngGem(group, metalMat, stoneMat, pos, {
  radius = 0.1,
  prongCount = 4,
  prongRadius = 0.014,
  angleOffset = Math.PI / 4,
  collet = true
} = {}) {
  const wrap = new THREE.Group();
  wrap.position.set(pos[0], pos[1], pos[2]);

  const gemGeo = createBrilliantCutGeometry({
    radius,
    crownH: radius * 0.36,
    pavilionH: radius * 0.68,
    girdleH: radius * 0.12,
    facets: 24
  });
  addMesh(wrap, gemGeo, stoneMat);

  if (collet) {
    addMesh(wrap, new THREE.TorusGeometry(radius * 0.9, prongRadius * 0.9, 10, 24), metalMat, [0, 0, -radius * 0.22]);
  }

  const prongH = radius * 0.72;
  const clawGeo = new THREE.CylinderGeometry(prongRadius * 0.85, prongRadius, prongH, 10);
  const tipGeo = new THREE.SphereGeometry(prongRadius * 0.98, 10, 8);
  for (let i = 0; i < prongCount; i++) {
    const a = angleOffset + (i / prongCount) * Math.PI * 2;
    const px = Math.cos(a) * (radius + prongRadius * 0.35);
    const py = Math.sin(a) * (radius + prongRadius * 0.35);
    addMesh(wrap, clawGeo, metalMat, [px, py, -radius * 0.08], [Math.PI / 2, 0, 0]);
    addMesh(wrap, tipGeo, metalMat, [px * 0.96, py * 0.96, prongH * 0.42]);
  }

  group.add(wrap);
  return wrap;
}

function addJumpEyelet(group, mat, [x = 0, y = 0, z = 0], rot = [0, 0, 0], radius = 0.048, tube = 0.015) {
  return addMesh(group, new THREE.TorusGeometry(radius, tube, 14, 28), mat, [x, y, z], rot);
}

function createStarShape(outerR, innerR, points = 4, curveDepth = 0.16) {
  const s = new THREE.Shape();
  const total = points * 2;
  for (let i = 0; i < total; i++) {
    const isOuter = i % 2 === 0;
    const r = isOuter ? outerR : innerR;
    const a = (i / total) * Math.PI * 2 + Math.PI / 2;
    const px = Math.cos(a) * r;
    const py = Math.sin(a) * r;
    if (i === 0) {
      s.moveTo(px, py);
    } else if (curveDepth > 0) {
      const prevA = ((i - 1) / total) * Math.PI * 2 + Math.PI / 2;
      const midA = (prevA + a) * 0.5;
      const ctrlR = innerR * (1 - curveDepth);
      s.quadraticCurveTo(Math.cos(midA) * ctrlR, Math.sin(midA) * ctrlR, px, py);
    } else {
      s.lineTo(px, py);
    }
  }
  s.closePath();
  return s;
}

function pearPoint(r, angle, z) {
  const y = Math.sin(angle);
  return [r * Math.cos(angle) * (1 - 0.4 * y), r * y * 1.32, z];
}

function createCloverShape(R = 0.25) {
  const s = new THREE.Shape();
  const lobes = 4;
  const steps = 96;
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const pet = Math.pow(Math.abs(Math.sin(t * (lobes / 2))), 0.62);
    const r = R * (0.48 + 0.56 * pet);
    const x = Math.cos(t + Math.PI / 4) * r;
    const y = Math.sin(t + Math.PI / 4) * r;
    if (i === 0) s.moveTo(x, y);
    else s.lineTo(x, y);
  }
  s.closePath();
  return s;
}

function addEarPinAndButterfly(group, metalMat, [x = 0, y = 0, z = -0.08]) {
  // Tapered ear pin with retention notch
  addMesh(group, new THREE.CylinderGeometry(0.015, 0.017, 0.36, 14), metalMat, [x, y, z - 0.18], [Math.PI / 2, 0, 0]);
  addMesh(group, new THREE.ConeGeometry(0.015, 0.045, 14), metalMat, [x, y, z - 0.38], [-Math.PI / 2, 0, 0]);
  // Double-scroll butterfly clutch
  const clutchZ = z - 0.24;
  addMesh(group, new THREE.BoxGeometry(0.095, 0.055, 0.016), metalMat, [x, y, clutchZ]);
  addMesh(group, new THREE.TorusGeometry(0.032, 0.011, 10, 18, Math.PI * 1.65), metalMat, [x - 0.046, y, clutchZ + 0.025], [Math.PI / 2, 0, 0.4]);
  addMesh(group, new THREE.TorusGeometry(0.032, 0.011, 10, 18, Math.PI * 1.65), metalMat, [x + 0.046, y, clutchZ + 0.025], [Math.PI / 2, 0, Math.PI - 0.4]);
}

// ==================== 11 HIGH-CRAFT JEWELRY PRIMITIVES ====================
registerPartPrimitive("twisted_hoop", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  // Dual-strand braided rope cable hoop
  for (let strand = 0; strand < 2; strand++) {
    const pts = [];
    const steps = 256;
    const phase = strand * Math.PI;
    for (let i = 0; i <= steps; i++) {
      const th = Math.PI / 2 + 0.36 + (i / steps) * (Math.PI * 2 - 0.72);
      const majorR = 0.39;
      const twistR = 0.026;
      const w = th * 14 + phase;
      const rLocal = majorR + twistR * Math.cos(w);
      const zLocal = twistR * Math.sin(w);
      pts.push(new THREE.Vector3(rLocal * Math.cos(th), rLocal * Math.sin(th), zLocal));
    }
    const curve = new THREE.CatmullRomCurve3(pts);
    addMesh(g, new THREE.TubeGeometry(curve, 320, 0.032, 18, false), metalMat);
  }
  const arc = Math.PI * 2 - 0.72;
  addMesh(g, new THREE.TorusGeometry(0.39, 0.032, 20, 128, arc), metalMat, [0, 0, 0], [0, 0, Math.PI / 2 + 0.36]);
  for (const side of [-1, 1]) {
    addMesh(g, new THREE.SphereGeometry(0.061, 32, 20), metalMat, [0.14 * side, 0.364, 0]);
  }
  addMesh(g, new THREE.CylinderGeometry(0.027, 0.027, 0.13, 24), metalMat, [-0.14, 0.364, 0], [Math.PI / 2, 0, 0]);
  const pin = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.14, 0.37, 0), new THREE.Vector3(0, 0.396, 0), new THREE.Vector3(0.14, 0.37, 0)
  ]);
  addMesh(g, new THREE.TubeGeometry(pin, 36, 0.014, 16, false), metalMat);
  addMesh(g, new THREE.TorusGeometry(0.043, 0.009, 12, 28), metalMat, [0.128, 0.374, 0], [0, Math.PI / 2, 0]);
  // Front 3-stone accent pave bezel near lower hoop curve
  addProngGem(g, metalMat, accentMat, [0, -0.355, 0.058], { radius: 0.044, prongCount: 4, prongRadius: 0.008, collet: true });
  addProngGem(g, metalMat, accentMat, [-0.11, -0.335, 0.055], { radius: 0.032, prongCount: 4, prongRadius: 0.007, collet: false });
  addProngGem(g, metalMat, accentMat, [0.11, -0.335, 0.055], { radius: 0.032, prongCount: 4, prongRadius: 0.007, collet: false });
  // Bottom attachment eyelet aligned with socket y = -0.45
  addJumpEyelet(g, metalMat, [0, -0.45, 0], [0, Math.PI / 2, 0], 0.046, 0.014);
  return g;
});

registerPartPrimitive("star_pave", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  // Beveled 8-point sculpted compass star backplate
  const starShape = createStarShape(0.41, 0.165, 8, 0.12);
  const starGeo = new THREE.ExtrudeGeometry(starShape, {
    depth: 0.032,
    bevelEnabled: true,
    bevelThickness: 0.022,
    bevelSize: 0.014,
    bevelSegments: 4,
    curveSegments: 8
  });
  starGeo.center();
  addMesh(g, starGeo, metalMat);

  // Center raised 4-prong solitaire brilliant diamond
  addProngGem(g, metalMat, stoneMat, [0, 0, 0.052], { radius: 0.108, prongCount: 4, prongRadius: 0.015, collet: true });
  // 8 micro-pave side stones seated down each cardinal & diagonal ray
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 2;
    const isMajor = i % 2 === 0;
    const dist = isMajor ? 0.225 : 0.185;
    const r = isMajor ? 0.034 : 0.026;
    addProngGem(g, metalMat, accentMat, [Math.cos(a) * dist, Math.sin(a) * dist, 0.038], {
      radius: r,
      prongCount: 4,
      prongRadius: 0.006,
      collet: false
    });
  }
  addEarPinAndButterfly(g, metalMat, [0, 0.04, -0.02]);
  addJumpEyelet(g, metalMat, [0, -0.44, 0], [0, Math.PI / 2, 0], 0.046, 0.014);
  return g;
});

registerPartPrimitive("stud_halo", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  // Open cathedral gallery basket (stepped bezel + lower under-ring + 6 gallery struts)
  addMesh(g, new THREE.TorusGeometry(0.285, 0.026, 16, 48), metalMat, [0, 0, 0]);
  addMesh(g, new THREE.TorusGeometry(0.185, 0.016, 12, 36), metalMat, [0, 0, -0.065]);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    addMesh(g, new THREE.CylinderGeometry(0.01, 0.013, 0.095, 8), metalMat, [Math.cos(a) * 0.225, Math.sin(a) * 0.225, -0.032], [Math.PI / 2 - Math.sin(a) * 0.45, Math.cos(a) * 0.45, 0]);
  }
  // Center larger round-brilliant stone with 4 split claw prongs
  addProngGem(g, metalMat, stoneMat, [0, 0, 0.055], { radius: 0.145, prongCount: 4, prongRadius: 0.016, collet: true });
  // 14 micro-pave halo stones encircling the outer rim
  const haloCount = 14;
  for (let i = 0; i < haloCount; i++) {
    const a = (i / haloCount) * Math.PI * 2;
    addProngGem(g, metalMat, accentMat, [Math.cos(a) * 0.245, Math.sin(a) * 0.245, 0.034], {
      radius: 0.034,
      prongCount: 2,
      prongRadius: 0.006,
      angleOffset: a,
      collet: false
    });
  }
  addEarPinAndButterfly(g, metalMat, [0, 0, -0.06]);
  addJumpEyelet(g, metalMat, [0, -0.32, 0], [0, Math.PI / 2, 0], 0.044, 0.013);
  return g;
});

registerPartPrimitive("arch_hook", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  // Graceful curved ear hook spine + forged thickened lower shoulder
  const hookPts = [
    new THREE.Vector3(0, -0.37, 0.02),
    new THREE.Vector3(0, -0.14, 0.14),
    new THREE.Vector3(0, 0.18, 0.15),
    new THREE.Vector3(0, 0.42, 0.02),
    new THREE.Vector3(0, 0.36, -0.18),
    new THREE.Vector3(0, 0.06, -0.25),
    new THREE.Vector3(0, -0.12, -0.21)
  ];
  addMesh(g, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(hookPts), 64, 0.024, 14, false), metalMat);
  // Forged chamfered front bar overlay
  const barPts = [
    new THREE.Vector3(0, -0.28, 0.07),
    new THREE.Vector3(0, -0.05, 0.165),
    new THREE.Vector3(0, 0.16, 0.165)
  ];
  addMesh(g, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(barPts), 28, 0.034, 12, false), metalMat);
  // Decorative gold bead & 3 channel-set brilliant stones down the front curve
  addMesh(g, new THREE.SphereGeometry(0.038, 16, 14), metalMat, [0, -0.33, 0.05]);
  for (let i = 0; i < 3; i++) {
    const sy = -0.14 + i * 0.12;
    const sz = 0.175 + (i === 1 ? 0.012 : 0);
    addProngGem(g, metalMat, accentMat, [0, sy, sz], { radius: 0.036, prongCount: 4, prongRadius: 0.007, collet: false });
  }
  addJumpEyelet(g, metalMat, [0, -0.42, 0], [0, Math.PI / 2, 0], 0.046, 0.014);
  return g;
});

registerPartPrimitive("single_ring", ({ metalMat }) => {
  const g = new THREE.Group();
  // Diagonal ring links the perpendicular parent and pendant eyelets.
  addMesh(g, new THREE.TorusGeometry(0.052, 0.015, 14, 30), metalMat, [0, -0.07, 0], [0, Math.PI / 4, 0]);
  return g;
});

registerPartPrimitive("chain_links", ({ metalMat }) => {
  const g = new THREE.Group();
  // Three interlocked links between eyelets 0.36 units apart.
  for (let i = 0; i < 3; i++) {
    addMesh(
      g,
      new THREE.TorusGeometry(0.058, 0.014, 12, 28),
      metalMat,
      [0, -0.085 - i * 0.095, 0],
      [0, i % 2 ? Math.PI / 2 : i === 0 ? 0 : Math.PI / 4, 0],
      [0.72, 1.24, 1]
    );
  }
  return g;
});

registerPartPrimitive("none", () => new THREE.Group());

registerPartPrimitive("pearl_drop", ({ metalMat, stoneMat, stoneKind }) => {
  const g = new THREE.Group();
  const pearlMat = stoneKind === "pearl" ? stoneMat : createMaterials({}, { rgb: [0.97, 0.92, 0.82], kind: "pearl" }).stoneMat;
  // Top bail eyelet + fluted bail collar
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  addMesh(g, new THREE.CylinderGeometry(0.035, 0.068, 0.055, 24), metalMat, [0, -0.105, 0]);
  // 6 scalloped tulip petals cradling top of pearl
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    addMesh(
      g,
      new THREE.SphereGeometry(0.075, 14, 12),
      metalMat,
      [Math.cos(a) * 0.13, -0.22, Math.sin(a) * 0.13],
      [Math.sin(a) * 0.65, 0, -Math.cos(a) * 0.65],
      [0.52, 1.15, 0.25]
    );
  }
  // Luminous 10mm drop pearl + delicate base gold pin dot
  addMesh(g, new THREE.SphereGeometry(0.285, 48, 36), pearlMat, [0, -0.43, 0], [0, 0, 0], [0.96, 1.08, 0.96]);
  addMesh(g, new THREE.SphereGeometry(0.025, 12, 10), metalMat, [0, -0.735, 0]);
  return g;
});

registerPartPrimitive("pear_gem", ({ metalMat, stoneMat }) => {
  const g = new THREE.Group();
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  // Follow the same girdle contour for both rails and the crown.
  const centerY = -0.46;
  for (const [r, z, tube] of [[0.286, 0, 0.018], [0.264, -0.062, 0.012]]) {
    const points = Array.from({ length: 96 }, (_, i) =>
      new THREE.Vector3(...pearPoint(r, i * Math.PI / 48, z)));
    const rail = new THREE.CatmullRomCurve3(points, true);
    addMesh(g, new THREE.TubeGeometry(rail, 192, tube, 12, true), metalMat, [0, centerY, 0]);
  }
  for (let i = 0; i < 6; i++) {
    const [x, y] = pearPoint(0.273, Math.PI / 2 + i * Math.PI / 3, 0);
    addMesh(g, new THREE.SphereGeometry(0.02, 20, 14), metalMat, [x, centerY + y, -0.008], [0, 0, 0], [1, 1, 3.5]);
  }
  const gem = createBrilliantCutGeometry({
    radius: 0.275, crownH: 0.09, pavilionH: 0.16, girdleH: 0.022, facets: 32, pear: true
  });
  addMesh(g, gem, stoneMat, [0, centerY, 0.012]);
  // The transmission pass samples opaque surfaces. Add inward-facing
  // pavilion facets to reflect the studio through the otherwise clear table.
  const pavilion = [];
  const tip = [0, -0.046, -0.145];
  for (let i = 0; i < 16; i++) {
    const a = i * Math.PI / 8;
    const b = (i + 1) * Math.PI / 8;
    const p = pearPoint(0.264, a, 0);
    const q = pearPoint(0.264, b, 0);
    const m = pearPoint(0.154, (a + b) / 2, -0.066);
    const next = pearPoint(0.154, b + Math.PI / 16, -0.066);
    pavilion.push(...p, ...q, ...m, ...m, ...q, ...next, ...m, ...next, ...tip);
  }
  const inner = new THREE.BufferGeometry();
  inner.setAttribute("position", new THREE.Float32BufferAttribute(pavilion, 3));
  inner.computeVertexNormals();
  const mirror = new THREE.MeshStandardMaterial({ color: 0xdde6fa, metalness: 0.95, roughness: 0.07 });
  mirror.userData.disposeWithPart = true;
  addMesh(g, inner, mirror, [0, centerY, 0]);
  return g;
});

registerPartPrimitive("clover_gem", ({ metalMat, stoneMat }) => {
  const g = new THREE.Group();
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  // 4-leaf Alhambra bezel frame
  const outerClover = createCloverShape(0.36);
  const innerClover = createCloverShape(0.305);
  outerClover.holes.push(innerClover);
  const rimGeo = new THREE.ExtrudeGeometry(outerClover, {
    depth: 0.068,
    bevelEnabled: true,
    bevelThickness: 0.015,
    bevelSize: 0.012,
    bevelSegments: 4,
    curveSegments: 24
  });
  rimGeo.center();
  addMesh(g, rimGeo, metalMat, [0, -0.43, 0]);

  // Micro milgrain gold spheres tracing the clover perimeter
  const beadGeo = new THREE.SphereGeometry(0.018, 10, 8);
  const beadSteps = 44;
  for (let i = 0; i < beadSteps; i++) {
    const t = (i / beadSteps) * Math.PI * 2;
    const pet = Math.pow(Math.abs(Math.sin(t * 2)), 0.62);
    const r = 0.358 * (0.48 + 0.56 * pet);
    addMesh(g, beadGeo, metalMat, [Math.cos(t + Math.PI / 4) * r, -0.43 + Math.sin(t + Math.PI / 4) * r, 0.044]);
  }
  // 4 brilliant-cut stones nested in the 4 clover petals + central gold stamen bead
  const leafPos = [[0, -0.27], [0, -0.59], [-0.16, -0.43], [0.16, -0.43]];
  for (const [lx, ly] of leafPos) {
    addProngGem(g, metalMat, stoneMat, [lx, ly, 0.025], { radius: 0.125, prongCount: 4, prongRadius: 0.013, collet: true });
  }
  addMesh(g, new THREE.SphereGeometry(0.046, 18, 14), metalMat, [0, -0.43, 0.056]);
  return g;
});

registerPartPrimitive("four_star", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  // Razor-crisp beveled 4-point compass star
  const star4 = createStarShape(0.39, 0.125, 4, 0.14);
  const starGeo = new THREE.ExtrudeGeometry(star4, {
    depth: 0.028,
    bevelEnabled: true,
    bevelThickness: 0.032,
    bevelSize: 0.022,
    bevelSegments: 2,
    curveSegments: 10
  });
  starGeo.center();
  addMesh(g, starGeo, metalMat, [0, -0.43, 0]);
  // Central 4-prong brilliant stone + 4 micro-gems along the 4 cardinal spikes
  addProngGem(g, metalMat, stoneMat, [0, -0.43, 0.058], { radius: 0.092, prongCount: 4, prongRadius: 0.013, angleOffset: 0, collet: true });
  const cardinals = [[0, 0.21], [0, -0.21], [-0.21, 0], [0.21, 0]];
  for (const [cx, cy] of cardinals) {
    addProngGem(g, metalMat, accentMat, [cx, -0.43 + cy, 0.042], { radius: 0.032, prongCount: 4, prongRadius: 0.006, collet: false });
  }
  return g;
});

registerPartPrimitive("round_gem", ({ metalMat, stoneMat, accentMat = stoneMat }) => {
  const g = new THREE.Group();
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  // Beveled outer gallery ring + inner center stone + halo pave ring
  addMesh(g, new THREE.TorusGeometry(0.28, 0.026, 16, 44), metalMat, [0, -0.40, 0]);
  addMesh(g, new THREE.TorusGeometry(0.18, 0.015, 12, 32), metalMat, [0, -0.40, -0.055]);
  addProngGem(g, metalMat, stoneMat, [0, -0.40, 0.048], { radius: 0.15, prongCount: 4, prongRadius: 0.015, collet: true });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    addProngGem(g, metalMat, accentMat, [Math.cos(a) * 0.24, -0.40 + Math.sin(a) * 0.24, 0.032], {
      radius: 0.032,
      prongCount: 2,
      prongRadius: 0.006,
      angleOffset: a,
      collet: false
    });
  }
  return g;
});

registerPartPrimitive("tassel_chain", ({ metalMat }) => {
  const g = new THREE.Group();
  addJumpEyelet(g, metalMat, [0, -0.045, 0], [0, 0, 0], 0.046, 0.014);
  addMesh(g, new THREE.CylinderGeometry(0.085, 0.06, 0.045, 18), metalMat, [0, -0.105, 0]);
  const strands = [[-0.085, 0.56], [0, 0.72], [0.085, 0.56]];
  for (const [sx, len] of strands) {
    const links = Math.round(len / 0.07);
    for (let i = 0; i < links; i++) {
      addMesh(g, new THREE.TorusGeometry(0.026, 0.009, 8, 16), metalMat, [sx, -0.15 - i * 0.065, 0], [0, i % 2 ? 0 : Math.PI / 2, 0], [0.75, 1.25, 1]);
    }
    addMesh(g, new THREE.SphereGeometry(0.036, 14, 12), metalMat, [sx, -0.16 - links * 0.065, 0]);
  }
  return g;
});

// ==================== ON-DEMAND THREE.JS BACKEND ====================
function disposeObject3D(root) {
  root?.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material?.userData.disposeWithPart) obj.material.dispose();
  });
}

function normalizeLoadedModel(obj) {
  const clone = obj.clone();
  const box = new THREE.Box3().setFromObject(clone);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const scale = 0.78 / maxDim;
  clone.scale.setScalar(scale);
  clone.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
  const wrap = new THREE.Group();
  wrap.add(clone);
  return wrap;
}

registerRendererBackend("threejs", () => {
  let canvas = null;
  let webglRenderer = null;
  let scene = null;
  let camera = null;
  let controls = null;
  let pmrem = null;
  let envTex = null;
  let backdrop = null;
  let shadow = null;
  let assemblyGroup = null;
  let resizeObserver = null;
  let rafPending = 0;
  let disposed = false;
  let lastPartsKey = "";
  let nodeMaterials = new Map();
  const gltfLoader = new GLTFLoader();
  const gltfCache = new Map();
  let sceneEpoch = 0;
  let frame = null;

  function frameAssembly(capture = false) {
    if (!frame) return;
    const { size, ctr } = frame;
    const margin = capture ? 0 : Math.max(...Array.from(
      canvas.parentElement.querySelectorAll(".fc-d3-panel"), panel => panel.offsetWidth + 24), 0);
    const usable = capture ? 1 : Math.max(0.24, camera.aspect - 2 * margin / Math.max(1, canvas.clientHeight));
    const height = capture ? 1 : Math.max(0.55, 1 - 145 / Math.max(1, canvas.clientHeight));
    const scale = 1.43 / Math.max((size.y + 0.12) / height, size.x / usable, size.x * 0.75, 1.32);
    assemblyGroup.scale.setScalar(scale);
    assemblyGroup.position.copy(ctr).multiplyScalar(-scale);
    shadow.position.set(0, -(size.y / 2 + 0.045) * scale, 0);
    shadow.scale.set(Math.max(0.78, size.x) * scale, 0.085 * scale, 1);
  }

  function resize() {
    if (!webglRenderer || !camera || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 640));
    const h = Math.max(260, Math.round(rect.height || 480));
    webglRenderer.setPixelRatio(Math.min(Math.max(window.devicePixelRatio || 1, 1.25), 2));
    webglRenderer.setSize(w, h, false);
    camera.aspect = w / h;
    frameAssembly();
    camera.updateProjectionMatrix();
  }

  function renderFrame() {
    if (!webglRenderer || !scene || !camera || disposed) return;
    webglRenderer.render(scene, camera);
  }

  function requestRender() {
    if (rafPending || disposed || !webglRenderer) return;
    rafPending = requestAnimationFrame(() => {
      rafPending = 0;
      if (disposed || !webglRenderer) return;
      const moved = controls ? controls.update() : false;
      renderFrame();
      if (moved) requestRender();
    });
  }

  function getOrCreateNodeMats({ uid, plating, stone, accent, connectorPlating, stones, accents }) {
    let mats = nodeMaterials.get(uid);
    if (!mats) {
      mats = {
        metalMat: new THREE.MeshPhysicalMaterial(),
        connectorMat: new THREE.MeshPhysicalMaterial(),
        stone: [], accent: [],
        stoneMat: new THREE.MeshPhysicalMaterial(),
        accentMat: new THREE.MeshPhysicalMaterial()
      };
      nodeMaterials.set(uid, mats);
    }
    applyMetalParams(mats.metalMat, plating);
    applyMetalParams(mats.connectorMat, connectorPlating || plating);
    mats.stone.forEach((mat, i) => applyStoneParams(mat, stones?.[i] || stone));
    mats.accent.forEach((mat, i) => applyStoneParams(mat, accents?.[i] || accent || stone));
    applyStoneParams(mats.stoneMat, stone);
    applyStoneParams(mats.accentMat, accent || stone);
    return mats;
  }

  async function buildPartObject(part, mats, stoneKind) {
    if (!part) return new THREE.Group();
    if (part.renderer?.kind === "gltf" && (part.renderer.gltfUrl || part.renderer.localId)) {
      const url = part.renderer.localId || part.renderer.gltfUrl;
      let cached = gltfCache.get(url);
      if (!cached) {
        const gltf = part.renderer.localId
          ? await gltfLoader.parseAsync(await readModel(url), "")
          : await gltfLoader.loadAsync(url);
        cached = normalizeLoadedModel(gltf.scene);
        gltfCache.set(url, cached);
      }
      const instance = cached.clone();
      if (part.slot !== "master") {
        const size = new THREE.Box3().setFromObject(instance).getSize(new THREE.Vector3());
        if (part.slot === "connector") instance.scale.setScalar((part.height_offset || 0.12) / (size.y || 1));
        instance.children[0].position.y -= size.y / 2;
      }
      instance.traverse((n) => {
        if (n.isMesh && !n.userData?.keepMaterial) n.material = mats.metalMat;
      });
      return instance;
    }
    const key = String(part.renderer?.primitive || part.id || "twisted_hoop");
    const builder = primitiveRegistry.get(key) || primitiveRegistry.get("twisted_hoop");
    return builder({
      metalMat: mats.metalMat,
      stoneMat: mats.stoneMat,
      accentMat: mats.accentMat,
      stoneKind,
      part
    });
  }

  return {
    mount(el) {
      if (canvas === el && webglRenderer) {
        resize();
        requestRender();
        return true;
      }
      canvas = el;
      disposed = false;
      webglRenderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
      webglRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      webglRenderer.toneMappingExposure = 1.18;

      scene = new THREE.Scene();
      const studio = document.createElement("canvas");
      studio.width = studio.height = 1024;
      const ctx = studio.getContext("2d");
      const light = ctx.createRadialGradient(500, 420, 0, 512, 480, 700);
      light.addColorStop(0, "#53535e");
      light.addColorStop(0.6, "#282831");
      light.addColorStop(1, "#13131b");
      ctx.fillStyle = light;
      ctx.fillRect(0, 0, 1024, 1024);
      backdrop = new THREE.CanvasTexture(studio);
      backdrop.colorSpace = THREE.SRGBColorSpace;
      scene.background = backdrop;
      const shade = document.createElement("canvas");
      shade.width = shade.height = 128;
      const brush = shade.getContext("2d");
      const gradient = brush.createRadialGradient(64, 64, 0, 64, 64, 64);
      gradient.addColorStop(0, "rgba(0,0,0,.42)");
      gradient.addColorStop(1, "rgba(0,0,0,0)");
      brush.fillStyle = gradient;
      brush.fillRect(0, 0, 128, 128);
      shadow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: new THREE.CanvasTexture(shade), transparent: true, depthWrite: false
      }));
      shadow.scale.set(0.82, 0.085, 1);
      scene.add(shadow);

      pmrem = new THREE.PMREMGenerator(webglRenderer);
      envTex = createJewelryEnvTexture(pmrem);
      scene.environment = envTex.texture;

      // Balanced studio key, rim, and warm fill lights
      const key = new THREE.DirectionalLight(0xfff6ea, 1.55);
      key.position.set(2.2, 3.8, 3.4);
      const rim = new THREE.DirectionalLight(0xdcebff, 1.15);
      rim.position.set(-2.8, 1.4, -2.5);
      const fill = new THREE.DirectionalLight(0xffeed8, 0.65);
      fill.position.set(1.6, -2.2, 2.0);
      scene.add(new THREE.AmbientLight(0xffffff, 0.25), key, rim, fill);

      assemblyGroup = new THREE.Group();
      scene.add(assemblyGroup);

      camera = new THREE.PerspectiveCamera(34, 1.33, 0.1, 30);
      camera.position.set(1.15, 0.35, 2.35);

      controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.minDistance = 0.95;
      controls.maxDistance = 4.8;
      controls.target.set(0, 0, 0);
      controls.addEventListener("change", requestRender);

      resizeObserver = new ResizeObserver(() => {
        resize();
        renderFrame();
      });
      if (canvas.parentElement) resizeObserver.observe(canvas.parentElement);

      resize();
      requestRender();
      return true;
    },

    setCamera({ yaw = 0.48, pitch = 0.18, zoom = 2.55 } = {}) {
      if (!camera || !controls) return;
      camera.position.set(
        Math.sin(yaw) * Math.cos(pitch) * zoom,
        Math.sin(pitch) * zoom,
        Math.cos(yaw) * Math.cos(pitch) * zoom
      );
      controls.target.set(0, 0, 0);
      const prevDamping = controls.enableDamping;
      controls.enableDamping = false;
      controls.update();
      controls.enableDamping = prevDamping;
      renderFrame();
    },

    getCamera() {
      if (!camera) return { yaw: 0.48, pitch: 0.18, zoom: 2.55 };
      const p = camera.position;
      const zoom = p.length() || 2.55;
      return {
        zoom,
        pitch: Math.asin(Math.max(-0.98, Math.min(0.98, p.y / zoom))),
        yaw: Math.atan2(p.x, p.z)
      };
    },

    pick(clientX, clientY) {
      if (!camera || !assemblyGroup || disposed) return null;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(
        2 * (clientX - rect.left) / rect.width - 1,
        1 - 2 * (clientY - rect.top) / rect.height
      ), camera);
      const hit = ray.intersectObject(assemblyGroup, true)[0];
      if (!hit) return null;
      for (let obj = hit.object; obj; obj = obj.parent) {
        if (obj.userData.pick) return obj.userData.pick;
      }
      // The parallel support and its sockets belong to their parent.
      for (const [uid, mats] of nodeMaterials) {
        if (hit.object.material === mats.metalMat) return { uid, layer: "metal" };
      }
      return null;
    },

    async setScene(desc) {
      if (!scene || !assemblyGroup) return;
      const bg = Array.isArray(desc.clearRgb) ? desc.clearRgb : [0.055, 0.058, 0.082];
      scene.background = bg[0] < 0.1 ? backdrop : new THREE.Color(...bg);

      // Normalize both tree mode (`desc.nodes`) and legacy flat mode into a unified tree list
      const nodes = Array.isArray(desc.nodes) && desc.nodes.length
        ? desc.nodes
        : [
            {
              uid: "a",
              parentUid: null,
              part: desc.master,
              connector: null,
              plating: desc.plating,
              stone: desc.stone,
              accent: desc.stone
            },
            ...(desc.pendant && desc.pendant.renderer?.primitive !== "none" && desc.pendant.id !== "pendant-none"
              ? [{
                  uid: "b",
                  parentUid: "a",
                  part: desc.pendant,
                  connector: desc.connector,
                  plating: desc.plating,
                  stone: desc.stone,
                  accent: desc.stone
                }]
              : [])
          ];

      const epoch = ++sceneEpoch;
      const partsKey = nodes.map((n) => `${n.uid}:${n.parentUid || ""}:${n.part?.id || ""}:${n.connector?.id || ""}:${n.part?.id === "pendant-pearl" && n.stone?.kind === "pearl" ? "p" : "g"}`).join("|");

      // Fast material-only live update when topology & part shapes haven't changed
      if (partsKey === lastPartsKey && nodeMaterials.size && assemblyGroup.children.length) {
        for (const n of nodes) {
          getOrCreateNodeMats(n);
        }
        renderFrame();
        return;
      }

      const childrenByParent = new Map();
      for (const n of nodes) {
        if (!n.parentUid) continue;
        if (!childrenByParent.has(n.parentUid)) childrenByParent.set(n.parentUid, []);
        childrenByParent.get(n.parentUid).push(n);
      }

      const builtObjects = [];
      for (const n of nodes) {
        const mats = getOrCreateNodeMats(n);
        const stoneKind = n.stone?.kind === "pearl" ? "pearl" : "gem";
        const partObj = await buildPartObject(n.part, mats, stoneKind);
        const connObj = n.parentUid && n.connector
          ? await buildPartObject(n.connector, { ...mats, metalMat: mats.connectorMat }, stoneKind) : null;
        // Mesh order follows the primitive builder, independent of camera and tree position.
        for (const layer of ["stone", "accent"]) {
          const gems = [];
          partObj.traverse(mesh => {
            if (mesh.isMesh && mesh.material === mats[layer + "Mat"]) gems.push(mesh);
          });
          gems.forEach((mesh, index) => {
            mesh.userData.pick = { uid: n.uid, layer, index, count: gems.length };
            if (gems.length > 1) {
              const mat = mats[layer][index] ||= new THREE.MeshPhysicalMaterial();
              applyStoneParams(mat, n[layer + "s"]?.[index] || n[layer]);
              mesh.material = mat;
            }
          });
        }
        if (connObj) connObj.userData.pick = { uid: n.uid, layer: "connector" };
        partObj.userData.pick = { uid: n.uid, layer: "metal" };
        const imported = n.part?.renderer?.kind === "gltf";
        const bounds = new THREE.Box3().setFromObject(partObj);
        let socketY = Number(n.part?.sockets?.[0]?.offset?.[1] ?? -0.45);
        if (imported && n.parentUid) {
          partObj.children[0].position.y -= 0.082;
          addJumpEyelet(partObj, mats.metalMat, [0, -0.045, 0]);
          bounds.setFromObject(partObj);
        }
        if ((n.parentUid || imported) && childrenByParent.has(n.uid)) {
          socketY = bounds.min.y - 0.031;
          addJumpEyelet(partObj, mats.metalMat, [0, socketY, 0], [0, Math.PI / 2, 0], 0.044, 0.013);
        }
        builtObjects.push({ node: n, partObj, connObj, socketY });
      }
      if (epoch !== sceneEpoch || disposed) return;

      while (assemblyGroup.children.length) {
        const old = assemblyGroup.children[0];
        assemblyGroup.remove(old);
        disposeObject3D(old);
      }

      const byUid = new Map(builtObjects.map((b) => [b.node.uid, b]));
      const rootEntry = builtObjects.find((b) => !b.node.parentUid) || builtObjects[0];
      if (!rootEntry) return;

      // Reserve the full subtree width before placing siblings. Connector
      // endpoints and their corresponding eyelets share one coordinate system.
      function measure(entry) {
        const box = new THREE.Box3().setFromObject(entry.partObj);
        entry.children = (childrenByParent.get(entry.node.uid) || []).map(n => byUid.get(n.uid));
        entry.span = entry.children.reduce((sum, child) => sum + measure(child), 0)
          + Math.max(0, entry.children.length - 1) * 0.095;
        entry.width = Math.max(entry.span, 2 * Math.max(Math.abs(box.min.x), Math.abs(box.max.x)), 0.18);
        return entry.width;
      }

      function placeBranch(entry, x, y) {
        entry.partObj.position.set(x, y, 0);
        assemblyGroup.add(entry.partObj);
        const { children, node } = entry;
        if (!children.length) return;
        const mat = nodeMaterials.get(node.uid).metalMat;
        const attachY = y + entry.socketY;
        const spread = children.length > 1;
        let cursor = x - entry.span / 2;
        const anchors = children.map(child => {
          const center = cursor + child.width / 2;
          cursor += child.width + 0.095;
          return center;
        });
        const left = anchors[0], right = anchors.at(-1);
        const reach = Math.max(x - left, right - x, 0.01);
        const railY = cx => attachY - 0.12 - 0.12 * ((cx - x) / reach) ** 2;
        if (spread) {
          // A continuous bowed hanger with a central bail, not floating rings.
          const points = Array.from({ length: 17 }, (_, i) => left + (right - left) * i / 16);
          const path = new THREE.CatmullRomCurve3(points.map(cx => new THREE.Vector3(cx, railY(cx), 0)));
          addMesh(assemblyGroup, new THREE.TubeGeometry(path, points.length * 24, 0.018, 14), mat);
          addJumpEyelet(assemblyGroup, mat, [x, attachY - 0.071, 0], [0, 0, 0], 0.052, 0.014);
          for (const cx of anchors) {
            addMesh(assemblyGroup, new THREE.SphereGeometry(0.029, 20, 14), mat, [cx, railY(cx), 0]);
            addJumpEyelet(assemblyGroup, mat, [cx, railY(cx) - 0.042, 0], [0, Math.PI / 2, 0], 0.044, 0.013);
          }
        }
        children.forEach((child, i) => {
          const cx = anchors[i];
          const socketY = spread ? railY(cx) - 0.042 : attachY;
          const connector = child.node.connector;
          const type = connector?.renderer?.primitive;
          let drop = 0.075;
          if (child.connObj) {
            child.connObj.position.set(cx, socketY, 0);
            assemblyGroup.add(child.connObj);
            if (type === "chain_links") drop = 0.36;
            else if (type === "single_ring") drop = 0.14;
            else if (connector?.renderer?.kind === "gltf") drop = (connector.height_offset || 0.12) + 0.068;
            else drop = Number(connector?.height_offset ?? 0.03) + 0.045;
          }
          placeBranch(child, cx, socketY - drop + 0.045);
        });
      }

      assemblyGroup.position.set(0, 0, 0);
      assemblyGroup.scale.setScalar(1);
      measure(rootEntry);
      placeBranch(rootEntry, 0, 0);

      // Center entire assembled jewelry vertically around origin for balanced framing
      const box = new THREE.Box3().setFromObject(assemblyGroup);
      if (!box.isEmpty()) {
        const ctr = new THREE.Vector3();
        box.getCenter(ctr);
        frame = { ctr, size: box.getSize(new THREE.Vector3()) };
        frameAssembly();
      }

      lastPartsKey = partsKey;
      renderFrame();
    },

    render() {
      requestRender();
    },

    async captureBlob(size = 1024, overrideClearRgb = null) {
      if (!webglRenderer || !scene || !camera) throw new Error("3D 渲染器尚未初始化。");
      const prevBg = scene.background;
      const prevSize = webglRenderer.getSize(new THREE.Vector2());
      const prevRatio = webglRenderer.getPixelRatio();
      const prevAspect = camera.aspect;

      try {
        if (Array.isArray(overrideClearRgb)) {
          scene.background = overrideClearRgb[0] < 0.1 ? backdrop : new THREE.Color(...overrideClearRgb);
        }
        webglRenderer.setPixelRatio(1);
        webglRenderer.setSize(size, size, false);
        camera.aspect = 1;
        frameAssembly(true);
        camera.updateProjectionMatrix();
        webglRenderer.render(scene, camera);

        return await new Promise((resolve, reject) => {
          canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("生成 3D 快照失败"))), "image/png");
        });
      } finally {
        scene.background = prevBg;
        webglRenderer.setPixelRatio(prevRatio);
        webglRenderer.setSize(prevSize.x, prevSize.y, false);
        camera.aspect = prevAspect;
        frameAssembly();
        camera.updateProjectionMatrix();
        renderFrame();
      }
    },

    dispose() {
      disposed = true;
      if (rafPending) cancelAnimationFrame(rafPending);
      rafPending = 0;
      resizeObserver?.disconnect();
      resizeObserver = null;
      controls?.dispose();
      controls = null;
      if (assemblyGroup) disposeObject3D(assemblyGroup);
      for (const mats of nodeMaterials.values()) {
        mats.connectorMat.dispose();
        for (const mat of [...mats.stone, ...mats.accent]) mat.dispose();
        mats.metalMat?.dispose();
        mats.stoneMat?.dispose();
        mats.accentMat?.dispose();
      }
      nodeMaterials.clear();
      lastPartsKey = "";
      backdrop?.dispose();
      shadow?.material.map.dispose();
      shadow?.material.dispose();
      envTex?.dispose();
      pmrem?.dispose();
      webglRenderer?.dispose();
      gltfCache.clear();
      webglRenderer = null;
      scene = null;
      camera = null;
      canvas = null;
    }
  };
});
