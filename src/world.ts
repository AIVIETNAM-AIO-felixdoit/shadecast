import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { sunVec } from './sun';
import type { Scene, SampleInfo, Tree } from './types';

// model ENU (x east, y north, z up) -> three (x, y up, z south)
export const T = (x: number, y: number, z = 0) => new THREE.Vector3(x, z, -y);

type Tween = { t0: number; dur: number; fn: (k: number) => void; done?: () => void };

const easeOutBack = (x: number) => {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};
const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

function heatColor(v: number, out: THREE.Color) {
  // 0 = no sun (cool) .. 1 = full sun (hot)
  const stops: [number, number, number, number][] = [
    [0.0, 0.11, 0.35, 0.55],
    [0.18, 0.2, 0.62, 0.72],
    [0.45, 0.98, 0.82, 0.36],
    [0.72, 0.97, 0.5, 0.2],
    [1.0, 0.86, 0.13, 0.17],
  ];
  v = Math.max(0, Math.min(1, v));
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const a = stops[i - 1], b = stops[i];
      const k = (v - a[0]) / (b[0] - a[0]);
      out.setRGB(a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k, THREE.SRGBColorSpace);
      return out;
    }
  }
  return out;
}

export class World {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  sun = new THREE.DirectionalLight(0xfff1dc, 3.2);
  hemi = new THREE.HemisphereLight(0xdfefff, 0xb8a888, 1.1);
  ground: THREE.Mesh;
  city = new THREE.Group();
  treesG = new THREE.Group();
  heat: THREE.InstancedMesh | null = null;
  mats: THREE.Matrix4[] = [];
  hidden: Uint8Array = new Uint8Array(0);
  ghost: THREE.Group;
  ghostMat: THREE.MeshStandardMaterial;
  tweens: Tween[] = [];
  treeObjs = new Map<number, THREE.Group>();
  heatVisible = true;
  data: Scene | null = null;
  samples: SampleInfo | null = null;
  heatCur: Float32Array | null = null;
  heatShown: Float32Array | null = null;
  heatTarget: Float32Array | null = null;
  norm = [1, 1, 1];
  radius = 170;
  sunDir = new THREE.Vector3(0, 1, 0);
  onFrame: (() => void) | null = null;
  buildingMat = new THREE.MeshStandardMaterial({ color: 0xf3efe6, roughness: 0.85, metalness: 0 });
  private crownMat = new THREE.MeshStandardMaterial({ color: 0x4f9d4a, roughness: 0.9, flatShading: true });
  private crownMat2 = new THREE.MeshStandardMaterial({ color: 0x3f8a3d, roughness: 0.9, flatShading: true });
  private oldCrownMat = new THREE.MeshStandardMaterial({ color: 0x2f6b3a, roughness: 0.95, flatShading: true });
  private trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a32, roughness: 1 });
  private crownGeo: THREE.BufferGeometry;

  private host: HTMLElement;
  constructor(host: HTMLElement) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    host.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(38, 1, 1, 4000);
    this.camera.position.set(260, 300, 320);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = 1.42;
    this.controls.minDistance = 40;
    this.controls.maxDistance = 900;

    this.scene.background = new THREE.Color(0xd9e8ef);
    this.scene.fog = new THREE.Fog(0xd9e8ef, 520, 1300);
    this.scene.add(this.hemi);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.35;
    this.scene.add(this.sun, this.sun.target);

    this.ground = new THREE.Mesh(
      new THREE.CircleGeometry(1400, 96).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xe6e0d2, roughness: 1 }),
    );
    this.ground.receiveShadow = true;
    this.scene.add(this.ground, this.city, this.treesG);

    // crown geometry: a few jittered blobs merged
    const blobs: THREE.BufferGeometry[] = [];
    const offs = [
      [0, 0.05, 0, 0.78], [0.42, -0.12, 0.18, 0.55], [-0.38, -0.05, -0.25, 0.58],
      [0.05, 0.38, -0.12, 0.5], [-0.12, -0.25, 0.42, 0.5],
    ];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (const [x, y, z, s] of offs) {
      const g = new THREE.IcosahedronGeometry(s, 1);
      const p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const k = 1 + (rnd() - 0.5) * 0.22;
        p.setXYZ(i, p.getX(i) * k + x, p.getY(i) * k + y, p.getZ(i) * k + z);
      }
      blobs.push(g.toNonIndexed());
    }
    this.crownGeo = mergeGeometries(blobs)!;
    this.crownGeo.computeVertexNormals();

    this.ghostMat = new THREE.MeshStandardMaterial({ color: 0x7ee081, transparent: true, opacity: 0.55, depthWrite: false });
    this.ghost = this.makeTree({ id: -1, x: 0, y: 0, r: 4, rv: 3, hc: 7, density: 0.8 }, this.ghostMat, this.ghostMat);
    this.ghost.visible = false;
    this.ghost.traverse((o) => ((o as THREE.Mesh).castShadow = false));
    this.scene.add(this.ghost);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(host);
    this.resize();
    this.renderer.setAnimationLoop((t) => this.frame(t));
  }

  resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px';
    this.renderer.domElement.style.height = h + 'px';
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }

  tween(dur: number, fn: (k: number) => void, done?: () => void) {
    this.tweens.push({ t0: performance.now(), dur, fn, done });
  }

  private frame(_t: number) {
    const now = performance.now();
    this.tweens = this.tweens.filter((tw) => {
      const k = Math.min(1, (now - tw.t0) / tw.dur);
      tw.fn(k);
      if (k >= 1) { tw.done?.(); return false; }
      return true;
    });
    this.stepHeat();
    this.controls.update();
    this.onFrame?.();
    this.renderer.render(this.scene, this.camera);
  }

  clear() {
    for (const g of [this.city, this.treesG]) {
      g.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry && m.geometry !== this.crownGeo) m.geometry.dispose();
      });
      g.clear();
    }
    if (this.heat) { this.scene.remove(this.heat); this.heat.geometry.dispose(); this.heat = null; }
    this.treeObjs.clear();
  }

  build(data: Scene, radius: number) {
    this.clear();
    this.data = data;
    this.radius = radius;
    // roads
    const roadMat = new THREE.MeshStandardMaterial({ color: 0x4a4e55, roughness: 0.95 });
    const footMat = new THREE.MeshStandardMaterial({ color: 0xcdc6b5, roughness: 1 });
    const walkMat = new THREE.MeshStandardMaterial({ color: 0xd8d2c4, roughness: 1 });
    const roadGeos: THREE.BufferGeometry[] = [], footGeos: THREE.BufferGeometry[] = [], walkGeos: THREE.BufferGeometry[] = [];
    const ribbon = (pts: [number, number][], w: number, y: number) => {
      const pos: number[] = [], idx: number[] = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const L = Math.hypot(dx, dy) || 1;
        const nx = dy / L, ny = -dx / L;
        const [x, yy] = pts[i];
        pos.push(x + nx * w / 2, y, -(yy + ny * w / 2), x - nx * w / 2, y, -(yy - ny * w / 2));
        if (i > 0) { const k = i * 2; idx.push(k - 2, k, k - 1, k - 1, k, k + 1); }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      // ensure up-facing normals
      const n = g.attributes.normal;
      for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
      return g;
    };
    const joint = (x: number, y: number, w: number, h: number) => new THREE.CircleGeometry(w / 2, 16).rotateX(-Math.PI / 2).translate(x, h, -y);
    for (const r of data.roads) {
      const foot = ['footway', 'path', 'steps', 'cycleway', 'pedestrian'].includes(r.kind);
      if (foot) {
        footGeos.push(ribbon(r.pts, r.width, 0.06));
      } else {
        walkGeos.push(ribbon(r.pts, r.width + 5, 0.04));
        roadGeos.push(ribbon(r.pts, r.width, 0.08));
        for (const p of r.pts) { roadGeos.push(joint(p[0], p[1], r.width, 0.081)); walkGeos.push(joint(p[0], p[1], r.width + 5, 0.041)); }
      }
    }
    const addMerged = (geos: THREE.BufferGeometry[], mat: THREE.Material) => {
      if (!geos.length) return;
      const ok = geos.map((g) => (g.index ? g.toNonIndexed() : g));
      ok.forEach((g) => { g.deleteAttribute('uv'); });
      const m = new THREE.Mesh(mergeGeometries(ok)!, mat);
      m.receiveShadow = true;
      this.city.add(m);
    };
    addMerged(walkGeos, walkMat);
    addMerged(footGeos, footMat);
    addMerged(roadGeos, roadMat);

    // buildings
    const bGeos: THREE.BufferGeometry[] = [];
    for (const b of data.buildings) {
      const s = new THREE.Shape(b.ring.map(([x, y]) => new THREE.Vector2(x, y)));
      const g = new THREE.ExtrudeGeometry(s, { depth: b.height, bevelEnabled: false });
      g.rotateX(-Math.PI / 2);
      g.deleteAttribute('uv');
      bGeos.push(g.index ? g.toNonIndexed() : g);
    }
    if (bGeos.length) {
      const m = new THREE.Mesh(mergeGeometries(bGeos)!, this.buildingMat);
      m.castShadow = true;
      m.receiveShadow = true;
      this.city.add(m);
    }
    // study-area ring
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(radius - 1.2, radius, 128).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x2f7d5b, transparent: true, opacity: 0.35 }),
    );
    ring.position.y = 0.1;
    this.city.add(ring);

    for (const t of data.trees) this.addTree(t, false);

    const S = radius + 60;
    const sc = this.sun.shadow.camera;
    sc.left = -S; sc.right = S; sc.top = S; sc.bottom = -S; sc.near = 1; sc.far = 1600;
    sc.updateProjectionMatrix();
  }

  makeTree(t: Tree, crown: THREE.Material, crown2?: THREE.Material) {
    const g = new THREE.Group();
    const trunkH = Math.max(1.5, t.hc - t.rv * 0.4);
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.18 + t.r * 0.025, 0.28 + t.r * 0.035, trunkH, 7), this.trunkMat);
    trunk.position.y = trunkH / 2;
    trunk.castShadow = true;
    const c = new THREE.Mesh(this.crownGeo, crown);
    c.scale.set(t.r * 1.05, t.rv * 1.15, t.r * 1.05);
    c.position.y = t.hc;
    c.rotation.y = (t.id * 1.7) % 6.28;
    c.castShadow = true;
    c.receiveShadow = true;
    g.add(trunk, c);
    if (crown2) {
      const c2 = new THREE.Mesh(this.crownGeo, crown2);
      c2.scale.set(t.r * 0.62, t.rv * 0.7, t.r * 0.62);
      c2.position.set(t.r * 0.15, t.hc + t.rv * 0.45, t.r * 0.1);
      c2.rotation.y = (t.id * 2.9) % 6.28;
      c2.castShadow = true;
      g.add(c2);
    }
    g.position.copy(T(t.x, t.y));
    return g;
  }

  addTree(t: Tree, animate: boolean) {
    const g = t.existing ? this.makeTree(t, this.oldCrownMat) : this.makeTree(t, this.crownMat, this.crownMat2);
    this.treesG.add(g);
    this.treeObjs.set(t.id, g);
    if (animate) {
      g.scale.setScalar(0.001);
      this.tween(900, (k) => g.scale.setScalar(Math.max(0.001, easeOutBack(k))));
      // pulse ring
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.8, 1.2, 48).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0x8fffa0, transparent: true, opacity: 0.9, depthWrite: false }),
      );
      ring.position.copy(T(t.x, t.y, 0.25));
      this.scene.add(ring);
      this.tween(1200, (k) => {
        const s = 1 + k * t.r * 2.2;
        ring.scale.setScalar(s);
        (ring.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - k);
      }, () => { this.scene.remove(ring); ring.geometry.dispose(); });
    }
    return g;
  }

  removeTree(id: number) {
    const g = this.treeObjs.get(id);
    if (!g) return;
    this.treeObjs.delete(id);
    this.tween(300, (k) => g.scale.setScalar(Math.max(0.001, 1 - k)), () => this.treesG.remove(g));
  }

  setSamples(s: SampleInfo) {
    this.samples = s;
    const n = s.kind.length;
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.88, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, side: THREE.DoubleSide, depthWrite: false });
    const im = new THREE.InstancedMesh(geo, mat, n);
    this.mats = [];
    this.hidden = new Uint8Array(n);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
    const z = new THREE.Vector3(0, 0, 1), nv = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const o = i * 8;
      const g = s.geom;
      p.copy(T(g[o], g[o + 1], g[o + 2]));
      nv.set(g[o + 3], g[o + 5], -g[o + 4]).normalize();
      q.setFromUnitVectors(z, nv);
      const k = s.kind[i];
      if (k === 0) { sc.set(g[o + 6] * 0.86, g[o + 7] * 0.8, 1); p.addScaledVector(nv, 0.05); }
      else if (k === 1) sc.set(g[o + 6] * 0.86, g[o + 7] * 0.86, 1);
      else sc.set(g[o + 6] * 0.9, g[o + 7] * 0.9, 1);
      m.compose(p, q, sc);
      im.setMatrixAt(i, m);
      this.mats.push(m.clone());
    }
    im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    im.frustumCulled = false;
    this.heat = im;
    this.scene.add(im);
    im.visible = this.heatVisible;

    // normalisation: 95th percentile of per-m2 exposure
    const per = (arr: Float32Array, kinds: number[]) => {
      const v: number[] = [];
      for (let i = 0; i < n; i++) if (kinds.includes(s.kind[i])) v.push(arr[i] / s.area[i]);
      v.sort((a, b) => a - b);
      return v.length ? Math.max(1e-6, v[Math.floor(v.length * 0.95)]) : 1;
    };
    this.norm = [per(s.base, [0]), per(s.base, [1]), per(s.base, [2])];
    this.heatShown = s.base.slice();
    this.heatTarget = s.base.slice();
    this.paintHeat();
  }

  setHeat(cur: Float32Array) {
    if (!this.heatTarget) return;
    this.heatTarget = cur;
  }

  private stepHeat() {
    if (!this.heat || !this.heatShown || !this.heatTarget || !this.samples) return;
    let changed = false;
    const a = this.heatShown, b = this.heatTarget;
    for (let i = 0; i < a.length; i++) {
      const d = b[i] - a[i];
      if (Math.abs(d) > 1e-3 * (Math.abs(b[i]) + 1)) { a[i] += d * 0.08; changed = true; }
      else if (d !== 0) { a[i] = b[i]; changed = true; }
    }
    if (changed) this.paintHeat();
  }

  private paintHeat() {
    const s = this.samples!, im = this.heat!, c = new THREE.Color(), roofBase = new THREE.Color(0xf3efe6), walkBase = new THREE.Color(0xd8d2c4);
    const cool = new THREE.Color(0x22d3ee);
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    let moved = false;
    for (let i = 0; i < s.kind.length; i++) {
      const k = s.kind[i];
      const b = s.base[i];
      const drop = b > 0 ? Math.max(0, 1 - this.heatShown![i] / b) : 0;
      const g = Math.min(1, drop * 1.8);
      if (k === 0) {
        heatColor(Math.pow(b / s.area[i] / this.norm[0], 0.85), c);
        c.lerp(cool, g);
      } else {
        c.copy(k === 1 ? roofBase : walkBase).lerp(cool, Math.min(1, g * 1.3));
        const hide = g < 0.04 ? 1 : 0;
        if (hide !== this.hidden[i]) {
          this.hidden[i] = hide;
          im.setMatrixAt(i, hide ? zero : this.mats[i]);
          moved = true;
        }
      }
      im.setColorAt(i, c);
    }
    if (moved) im.instanceMatrix.needsUpdate = true;
    im.instanceColor!.needsUpdate = true;
  }

  setHeatVisible(v: boolean) {
    this.heatVisible = v;
    if (this.heat) this.heat.visible = v;
  }

  setSunTime(date: Date) {
    if (!this.data) return;
    const p = sunVec(date, this.data.lat, this.data.lon);
    const { e, n, u } = p;
    this.sunDir.copy(T(e, n, u)).normalize();
    this.sun.position.copy(this.sunDir).multiplyScalar(700);
    this.sun.target.position.set(0, 0, 0);
    const day = Math.max(0, Math.min(1, u * 4));
    this.sun.intensity = 3.4 * day;
    this.sun.color.setHSL(0.09, 0.6 + 0.3 * (1 - day), 0.82 + 0.1 * day);
    this.hemi.intensity = 0.35 + 0.85 * Math.max(0.15, Math.min(1, u * 3 + 0.2));
    const sky = new THREE.Color().setHSL(0.56, 0.35, 0.35 + 0.5 * Math.max(0.1, Math.min(1, u * 3 + 0.1)));
    (this.scene.background as THREE.Color).copy(sky);
    this.scene.fog!.color.copy(sky);
    return p;
  }

  pickGround(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit)) return null;
    return { x: hit.x, y: -hit.z };
  }

  project(x: number, y: number, z: number): { x: number; y: number; vis: boolean } {
    const v = T(x, y, z).project(this.camera);
    const r = this.renderer.domElement.getBoundingClientRect();
    return { x: (v.x * 0.5 + 0.5) * r.width, y: (-v.y * 0.5 + 0.5) * r.height, vis: v.z < 1 };
  }

  setGhost(t: { x: number; y: number; r: number; rv: number; hc: number } | null, ok = true) {
    if (!t) { this.ghost.visible = false; return; }
    this.ghost.visible = true;
    this.ghost.position.copy(T(t.x, t.y));
    const [trunk, crown, crown2] = this.ghost.children as THREE.Mesh[];
    const trunkH = Math.max(1.5, t.hc - t.rv * 0.4);
    trunk.scale.set(1, trunkH / 5.8, 1);
    trunk.position.y = trunkH / 2;
    crown.scale.set(t.r * 1.05, t.rv * 1.15, t.r * 1.05);
    crown.position.y = t.hc;
    crown2.scale.set(t.r * 0.62, t.rv * 0.7, t.r * 0.62);
    crown2.position.set(t.r * 0.15, t.hc + t.rv * 0.45, t.r * 0.1);
    this.ghostMat.color.set(ok ? 0x7ee081 : 0xff6b6b);
  }

  flyTo(pos: THREE.Vector3, target: THREE.Vector3, dur = 2200) {
    const p0 = this.camera.position.clone(), t0 = this.controls.target.clone();
    this.tween(dur, (k) => {
      const e = easeInOut(k);
      this.camera.position.lerpVectors(p0, pos, e);
      this.controls.target.lerpVectors(t0, target, e);
    });
  }

  /** Fly to a planted tree, looking obliquely at the surfaces it shades. */
  focusTree(t: { x: number; y: number; r: number; hc: number }, dur = 1600) {
    let cx = 0, cy = 0, wsum = 0;
    const s = this.samples;
    if (s && this.heatTarget) {
      for (let i = 0; i < s.kind.length; i++) {
        const o = i * 8;
        const dx = s.geom[o] - t.x, dy = s.geom[o + 1] - t.y;
        if (dx * dx + dy * dy > 45 * 45 || s.base[i] <= 0) continue;
        const drop = 1 - this.heatTarget[i] / s.base[i];
        if (drop < 0.15) continue;
        const wgt = drop * s.area[i];
        cx += s.geom[o] * wgt; cy += s.geom[o + 1] * wgt; wsum += wgt;
      }
    }
    let ux = 1, uy = -1;
    if (wsum > 0) { ux = cx / wsum - t.x; uy = cy / wsum - t.y; }
    const L = Math.hypot(ux, uy) || 1;
    ux /= L; uy /= L;
    // camera: on the tree's side, swung 70 degrees off the tree->wall axis
    const a = (70 * Math.PI) / 180;
    const vx = -(ux * Math.cos(a) - uy * Math.sin(a)), vy = -(ux * Math.sin(a) + uy * Math.cos(a));
    const D = 44 + t.r * 3.2;
    const mid = T(t.x + ux * 4, t.y + uy * 4, t.hc * 0.55);
    this.flyTo(T(t.x + vx * D, t.y + vy * D, D * 0.62), mid, dur);
  }

  intro() {
    const R = this.radius;
    this.camera.position.set(R * 0.3, R * 5.5, R * 0.5);
    this.controls.target.set(0, 0, 0);
    this.flyTo(new THREE.Vector3(R * 1.25, R * 1.25, R * 1.55), new THREE.Vector3(0, 0, 0), 2800);
  }
}
