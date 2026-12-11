/// <reference lib="webworker" />
// Shading model. Runs off the main thread.
//
// For every facade / roof / sidewalk sample point and every sky patch the sun
// occupies during cooling hours, we record how much direct sun reaches the
// point (after buildings and existing trees). A new tree is scored by ray-casting
// those (point, sun-patch) pairs against its crown ellipsoid.
import type { Building, Candidate, Road, SunBin, Tree, TreeResult, TreeSpec } from './types';

declare const self: DedicatedWorkerGlobalScope;

const K = { Wall: 0, Roof: 1, Walk: 2 } as const;
type K = 0 | 1 | 2;

let bins: SunBin[] = [];
let maxH = 0;
let radius = 170;

// building edge grid
const CELL = 4;
let gx0 = 0, gy0 = 0, gw = 0, gh = 0;
let gridStart: Int32Array, gridItems: Int32Array;
let ex1: Float32Array, ey1: Float32Array, ex2: Float32Array, ey2: Float32Array, eH: Float32Array;
let polys: Building[] = [];
let roads: Road[] = [];

// samples
let nS = 0;
let sx: Float32Array, sy: Float32Array, sz: Float32Array, snx: Float32Array, sny: Float32Array, snz: Float32Array;
let skind: Uint8Array, sarea: Float32Array, sW: Float32Array, sHt: Float32Array;
// entries (sample -> exposed sun patches)
let eOff: Int32Array; // nS+1
let eBin: Uint16Array, eVal: Float32Array, eRem: Float32Array, eRem0: Float32Array;
// sample grid for tree queries
const SCELL = 10;
let sgx0 = 0, sgy0 = 0, sgw = 0, sgh = 0;
let sgStart: Int32Array, sgItems: Int32Array;

let candidates: Candidate[] = [];
let placed: Tree[] = []; // existing + planted, for spacing

function post(msg: any, transfer?: Transferable[]) {
  self.postMessage(msg, transfer || []);
}

// ---------- geometry helpers ----------

function pointInPoly(x: number, y: number, r: [number, number][]) {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1;
  const L2 = dx * dx + dy * dy || 1e-9;
  let t = ((px - x1) * dx + (py - y1) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function buildEdgeGrid() {
  let n = 0;
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (const b of polys) {
    n += b.ring.length;
    for (const [x, y] of b.ring) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  ex1 = new Float32Array(n); ey1 = new Float32Array(n); ex2 = new Float32Array(n); ey2 = new Float32Array(n); eH = new Float32Array(n);
  let k = 0;
  for (const b of polys) {
    const r = b.ring;
    for (let i = 0; i < r.length; i++) {
      const a = r[i], c = r[(i + 1) % r.length];
      ex1[k] = a[0]; ey1[k] = a[1]; ex2[k] = c[0]; ey2[k] = c[1]; eH[k] = b.height;
      k++;
    }
  }
  gx0 = minX - CELL; gy0 = minY - CELL;
  gw = Math.max(1, Math.ceil((maxX - minX) / CELL) + 3);
  gh = Math.max(1, Math.ceil((maxY - minY) / CELL) + 3);
  const lists: number[][] = Array.from({ length: gw * gh }, () => []);
  for (let e = 0; e < n; e++) {
    const x0 = Math.floor((Math.min(ex1[e], ex2[e]) - gx0) / CELL), x1 = Math.floor((Math.max(ex1[e], ex2[e]) - gx0) / CELL);
    const y0 = Math.floor((Math.min(ey1[e], ey2[e]) - gy0) / CELL), y1 = Math.floor((Math.max(ey1[e], ey2[e]) - gy0) / CELL);
    for (let cy = y0; cy <= y1; cy++)
      for (let cx = x0; cx <= x1; cx++) {
        // cheap conservative test: distance from cell centre to segment
        const ccx = gx0 + (cx + 0.5) * CELL, ccy = gy0 + (cy + 0.5) * CELL;
        if (distSeg(ccx, ccy, ex1[e], ey1[e], ex2[e], ey2[e]) <= CELL * 0.75) lists[cy * gw + cx].push(e);
      }
  }
  gridStart = new Int32Array(gw * gh + 1);
  let tot = 0;
  for (let i = 0; i < lists.length; i++) { gridStart[i] = tot; tot += lists[i].length; }
  gridStart[lists.length] = tot;
  gridItems = new Int32Array(tot);
  let p = 0;
  for (const l of lists) for (const e of l) gridItems[p++] = e;
}

const stamp = new Uint32Array(1 << 20);
let stampId = 1;
let stampArr: Uint32Array = stamp;

/** Is the ray from (px,py,pz) toward unit dir (dx,dy,dz) blocked by any building? */
function blockedByBuildings(px: number, py: number, pz: number, dx: number, dy: number, dz: number): boolean {
  if (pz >= maxH) return false;
  const h = Math.hypot(dx, dy);
  if (h < 1e-4) return false;
  const ux = dx / h, uy = dy / h, slope = dz / h;
  const Lmax = Math.min((maxH - pz) / Math.max(slope, 1e-4), radius * 2.4);
  stampId++;
  if (stampId === 0xffffffff) { stampArr.fill(0); stampId = 1; }
  // DDA
  let cx = Math.floor((px - gx0) / CELL), cy = Math.floor((py - gy0) / CELL);
  const stepX = ux > 0 ? 1 : -1, stepY = uy > 0 ? 1 : -1;
  const tDx = Math.abs(CELL / (ux || 1e-9)), tDy = Math.abs(CELL / (uy || 1e-9));
  let tMx = ux > 0 ? (gx0 + (cx + 1) * CELL - px) / ux : ux < 0 ? (gx0 + cx * CELL - px) / ux : 1e9;
  let tMy = uy > 0 ? (gy0 + (cy + 1) * CELL - py) / uy : uy < 0 ? (gy0 + cy * CELL - py) / uy : 1e9;
  let t = 0;
  while (t <= Lmax) {
    if (cx >= 0 && cy >= 0 && cx < gw && cy < gh) {
      const c = cy * gw + cx;
      for (let k = gridStart[c]; k < gridStart[c + 1]; k++) {
        const e = gridItems[k];
        if (e < stampArr.length) {
          if (stampArr[e] === stampId) continue;
          stampArr[e] = stampId;
        }
        // ray-segment intersection in 2D
        const sx_ = ex2[e] - ex1[e], sy_ = ey2[e] - ey1[e];
        const den = ux * sy_ - uy * sx_;
        if (Math.abs(den) < 1e-9) continue;
        const qx = ex1[e] - px, qy = ey1[e] - py;
        const tr = (qx * sy_ - qy * sx_) / den;
        if (tr <= 0.02) continue;
        const ts = (qx * uy - qy * ux) / den;
        if (ts < 0 || ts > 1) continue;
        if (pz + tr * slope < eH[e]) return true;
      }
    } else if ((cx < 0 && stepX < 0) || (cy < 0 && stepY < 0) || (cx >= gw && stepX > 0) || (cy >= gh && stepY > 0)) {
      return false;
    }
    if (tMx < tMy) { t = tMx; tMx += tDx; cx += stepX; } else { t = tMy; tMy += tDy; cy += stepY; }
  }
  return false;
}

/** Ray vs crown ellipsoid; true if the ray (t>0) passes through the crown. */
function hitsCrown(px: number, py: number, pz: number, dx: number, dy: number, dz: number, t: TreeSpec & { x: number; y: number }): boolean {
  const ox = (px - t.x) / t.r, oy = (py - t.y) / t.r, oz = (pz - t.hc) / t.rv;
  const vx = dx / t.r, vy = dy / t.r, vz = dz / t.rv;
  const A = vx * vx + vy * vy + vz * vz;
  const B = 2 * (ox * vx + oy * vy + oz * vz);
  const C = ox * ox + oy * oy + oz * oz - 1;
  if (C < 0) return true; // point inside crown
  const disc = B * B - 4 * A * C;
  if (disc < 0) return false;
  return -B + Math.sqrt(disc) > 0 && B < 0;
}

let binAz = new Float32Array(0), binAlt = new Float32Array(0);
const win = { full: false, phi: 0, delta: 0, aMin: 0, aMax: 0 };
/** Angular window (sun azimuth/altitude) in which a crown can be seen from a point. false = never. */
function crownWindow(t: TreeSpec & { x: number; y: number }, px: number, py: number, pz: number): boolean {
  const top = t.hc + t.rv;
  if (pz > top) return false;
  const dx = t.x - px, dy = t.y - py;
  const D = Math.hypot(dx, dy);
  if (D <= t.r * 1.05) { win.full = true; return true; }
  win.full = false;
  win.phi = Math.atan2(dx, dy);
  win.delta = Math.asin(Math.min(1, (t.r * 1.05) / D)) + 0.03;
  win.aMin = Math.atan2(t.hc - t.rv - pz, D + t.r) - 0.03;
  win.aMax = Math.atan2(top - pz, D - t.r * 1.05) + 0.03;
  return win.aMax > 0.06;
}
function binInWindow(b: number): boolean {
  if (win.full) return true;
  const a = binAlt[b];
  if (a < win.aMin || a > win.aMax) return false;
  let d = Math.abs(binAz[b] - win.phi);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d <= win.delta;
}

function nearestWall(x: number, y: number): number {
  const cx = Math.floor((x - gx0) / CELL), cy = Math.floor((y - gy0) / CELL);
  let best = 1e9;
  for (let j = cy - 3; j <= cy + 3; j++)
    for (let i = cx - 3; i <= cx + 3; i++) {
      if (i < 0 || j < 0 || i >= gw || j >= gh) continue;
      const c = j * gw + i;
      for (let k = gridStart[c]; k < gridStart[c + 1]; k++) {
        const e = gridItems[k];
        best = Math.min(best, distSeg(x, y, ex1[e], ey1[e], ex2[e], ey2[e]));
      }
    }
  return best;
}

function insideBuilding(x: number, y: number) {
  for (const b of polys) if (pointInPoly(x, y, b.ring)) return true;
  return false;
}

function onRoad(x: number, y: number, margin: number) {
  for (const r of roads) {
    if (['footway', 'path', 'steps', 'cycleway'].includes(r.kind)) continue;
    for (let i = 0; i + 1 < r.pts.length; i++) {
      if (distSeg(x, y, r.pts[i][0], r.pts[i][1], r.pts[i + 1][0], r.pts[i + 1][1]) < r.width / 2 + margin) return true;
    }
  }
  return false;
}

// ---------- init ----------

function init(msg: { buildings: Building[]; roads: Road[]; trees: Tree[]; bins: SunBin[]; radius: number }) {
  const T0 = performance.now();
  polys = msg.buildings;
  roads = msg.roads;
  bins = msg.bins;
  radius = msg.radius;
  maxH = polys.reduce((m, b) => Math.max(m, b.height), 0);
  binAz = Float32Array.from(bins.map((b) => Math.atan2(b.d[0], b.d[1])));
  binAlt = Float32Array.from(bins.map((b) => Math.asin(b.d[2])));
  buildEdgeGrid();
  stampArr = stamp.length >= ex1.length ? stamp : new Uint32Array(ex1.length);

  const R = radius - 8;
  const S: number[] = []; // x,y,z,nx,ny,nz,w,h,kind,area
  const push = (x: number, y: number, z: number, nx: number, ny: number, nz: number, w: number, h: number, k: K, a: number) => {
    if (Math.hypot(x, y) > R) return;
    S.push(x, y, z, nx, ny, nz, w, h, k, a);
  };
  const FL = 3.2;
  for (const b of polys) {
    const r = b.ring;
    for (let i = 0; i < r.length; i++) {
      const [x1, y1] = r[i], [x2, y2] = r[(i + 1) % r.length];
      const L = Math.hypot(x2 - x1, y2 - y1);
      if (L < 0.8) continue;
      const nx = (y2 - y1) / L, ny = -(x2 - x1) / L;
      const ns = Math.max(1, Math.round(L / 3));
      const step = L / ns;
      for (let s = 0; s < ns; s++) {
        const t = (s + 0.5) / ns;
        const x = x1 + (x2 - x1) * t + nx * 0.15, y = y1 + (y2 - y1) * t + ny * 0.15;
        for (let z = FL / 2; z < Math.min(b.height, 26); z += FL) {
          const hh = Math.min(FL, b.height - (z - FL / 2));
          push(x, y, z, nx, ny, 0, step, hh, K.Wall, step * hh);
        }
      }
    }
    if (b.height < 26) {
      let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
      for (const [x, y] of r) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
      const G = 3.5;
      for (let y = minY + G / 2; y < maxY; y += G)
        for (let x = minX + G / 2; x < maxX; x += G)
          if (pointInPoly(x, y, r)) push(x, y, b.height + 0.12, 0, 0, 1, G, G, K.Roof, G * G);
    }
  }
  // sidewalks
  for (const rd of roads) {
    if (['steps', 'track'].includes(rd.kind)) continue;
    const foot = ['footway', 'path', 'cycleway', 'pedestrian'].includes(rd.kind);
    for (let i = 0; i + 1 < rd.pts.length; i++) {
      const [x1, y1] = rd.pts[i], [x2, y2] = rd.pts[i + 1];
      const L = Math.hypot(x2 - x1, y2 - y1);
      if (L < 0.5) continue;
      const nx = (y2 - y1) / L, ny = -(x2 - x1) / L;
      const ns = Math.max(1, Math.round(L / 4));
      for (let s = 0; s < ns; s++) {
        const t = (s + 0.5) / ns;
        const bx = x1 + (x2 - x1) * t, by = y1 + (y2 - y1) * t;
        const sides = foot ? [0] : [-1, 1];
        for (const sd of sides) {
          const off = foot ? 0 : rd.width / 2 + 1.2;
          const x = bx + nx * off * sd, y = by + ny * off * sd;
          if (insideBuilding(x, y)) continue;
          push(x, y, 0.15, 0, 0, 1, L / ns, 2.4, K.Walk, (L / ns) * 2.4);
        }
      }
    }
  }
  nS = S.length / 10;
  sx = new Float32Array(nS); sy = new Float32Array(nS); sz = new Float32Array(nS);
  snx = new Float32Array(nS); sny = new Float32Array(nS); snz = new Float32Array(nS);
  sW = new Float32Array(nS); sHt = new Float32Array(nS);
  skind = new Uint8Array(nS); sarea = new Float32Array(nS);
  for (let i = 0; i < nS; i++) {
    const o = i * 10;
    sx[i] = S[o]; sy[i] = S[o + 1]; sz[i] = S[o + 2];
    snx[i] = S[o + 3]; sny[i] = S[o + 4]; snz[i] = S[o + 5];
    sW[i] = S[o + 6]; sHt[i] = S[o + 7]; skind[i] = S[o + 8]; sarea[i] = S[o + 9];
  }

  // baseline exposure
  const existing = msg.trees;
  const offs = new Int32Array(nS + 1);
  const bb: number[] = [], bv: number[] = [], br: number[] = [];
  const base = new Float32Array(nS);
  let lastPost = 0;
  for (let i = 0; i < nS; i++) {
    offs[i] = bb.length;
    const k = skind[i];
    const near: { t: Tree; full: boolean; phi: number; delta: number; aMin: number; aMax: number }[] = [];
    for (const t of existing) {
      if (Math.abs(t.x - sx[i]) > 120 || Math.abs(t.y - sy[i]) > 120) continue;
      if (crownWindow(t, sx[i], sy[i], sz[i])) near.push({ t, ...win });
    }
    for (let b = 0; b < bins.length; b++) {
      const bin = bins[b];
      const [dx, dy, dz] = bin.d;
      let w: number;
      if (k === K.Walk) {
        if (bin.wHot <= 0) continue;
        w = bin.wHot * sarea[i];
      } else {
        const cos = dx * snx[i] + dy * sny[i] + dz * snz[i];
        if (cos <= 0.02 || bin.wCool <= 0) continue;
        w = bin.wCool * cos * sarea[i];
      }
      if (blockedByBuildings(sx[i], sy[i], sz[i], dx, dy, dz)) continue;
      let rem = 1;
      for (const nw of near) {
        Object.assign(win, nw);
        if (binInWindow(b) && hitsCrown(sx[i], sy[i], sz[i], dx, dy, dz, nw.t)) rem *= 1 - nw.t.density;
      }
      bb.push(b); bv.push(w); br.push(rem);
      base[i] += w * rem;
    }
    const now = performance.now();
    if (now - lastPost > 120) {
      lastPost = now;
      post({ type: 'progress', value: i / nS });
    }
  }
  offs[nS] = bb.length;
  eOff = offs;
  eBin = Uint16Array.from(bb);
  eVal = Float32Array.from(bv);
  eRem0 = Float32Array.from(br);
  eRem = eRem0.slice();

  // sample grid
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (let i = 0; i < nS; i++) { minX = Math.min(minX, sx[i]); minY = Math.min(minY, sy[i]); maxX = Math.max(maxX, sx[i]); maxY = Math.max(maxY, sy[i]); }
  sgx0 = minX - 1; sgy0 = minY - 1;
  sgw = Math.ceil((maxX - minX + 2) / SCELL) + 1; sgh = Math.ceil((maxY - minY + 2) / SCELL) + 1;
  const sl: number[][] = Array.from({ length: sgw * sgh }, () => []);
  for (let i = 0; i < nS; i++) sl[Math.floor((sy[i] - sgy0) / SCELL) * sgw + Math.floor((sx[i] - sgx0) / SCELL)].push(i);
  sgStart = new Int32Array(sl.length + 1);
  let tot = 0;
  for (let i = 0; i < sl.length; i++) { sgStart[i] = tot; tot += sl[i].length; }
  sgStart[sl.length] = tot;
  sgItems = new Int32Array(tot);
  let p = 0;
  for (const l of sl) for (const v of l) sgItems[p++] = v;

  // candidate planting spots
  const cand: Candidate[] = [];
  const RC = radius - 30;
  const okSpot = (x: number, y: number) => {
    if (Math.hypot(x, y) > RC) return false;
    if (insideBuilding(x, y)) return false;
    const dw = nearestWall(x, y);
    if (dw < 2.2) return false;
    if (onRoad(x, y, 0.4)) return false;
    for (const t of existing) if (Math.hypot(t.x - x, t.y - y) < 5) return false;
    for (const c of cand) if (Math.hypot(c.x - x, c.y - y) < 6) return false;
    return true;
  };
  for (const rd of roads) {
    if (['footway', 'path', 'steps', 'cycleway', 'track'].includes(rd.kind)) continue;
    for (let i = 0; i + 1 < rd.pts.length; i++) {
      const [x1, y1] = rd.pts[i], [x2, y2] = rd.pts[i + 1];
      const L = Math.hypot(x2 - x1, y2 - y1);
      if (L < 1) continue;
      const nx = (y2 - y1) / L, ny = -(x2 - x1) / L;
      for (let s = 3; s < L; s += 7) {
        const bx = x1 + ((x2 - x1) * s) / L, by = y1 + ((y2 - y1) * s) / L;
        for (const sd of [-1, 1]) {
          const off = rd.width / 2 + 1.1;
          const x = bx + nx * off * sd, y = by + ny * off * sd;
          if (okSpot(x, y)) cand.push({ x, y });
        }
      }
    }
  }
  // open ground near buildings (yards, courtyards)
  for (let y = -RC; y <= RC; y += 7)
    for (let x = -RC; x <= RC; x += 7) {
      const jx = x + (((x * 73856093) ^ (y * 19349663)) % 100) / 100, jy = y + (((x * 83492791) ^ (y * 2654435)) % 100) / 100;
      if (Math.hypot(jx, jy) > RC) continue;
      const dw = nearestWall(jx, jy);
      if (dw > 14) continue;
      if (okSpot(jx, jy)) cand.push({ x: jx, y: jy });
    }
  candidates = cand;
  placed = existing.slice();

  const geom = new Float32Array(nS * 8);
  for (let i = 0; i < nS; i++) {
    geom.set([sx[i], sy[i], sz[i], snx[i], sny[i], snz[i], sW[i], sHt[i]], i * 8);
  }
  const kind = skind.slice();
  const area = sarea.slice();
  post(
    {
      type: 'ready',
      samples: { geom, kind, area, base },
      candidates: cand,
      stats: { samples: nS, entries: bb.length, bins: bins.length, ms: Math.round(performance.now() - T0) },
    },
    [geom.buffer, kind.buffer, area.buffer],
  );
}

// ---------- tree scoring ----------

interface W { wall: number; roof: number; walk: number }

function forEachSampleNear(t: TreeSpec & { x: number; y: number }, fn: (i: number) => void) {
  const top = t.hc + t.rv;
  const reach = t.r + top / Math.tan((9 * Math.PI) / 180);
  const x0 = Math.max(0, Math.floor((t.x - reach - sgx0) / SCELL)), x1 = Math.min(sgw - 1, Math.floor((t.x + reach - sgx0) / SCELL));
  const y0 = Math.max(0, Math.floor((t.y - reach - sgy0) / SCELL)), y1 = Math.min(sgh - 1, Math.floor((t.y + reach - sgy0) / SCELL));
  for (let cy = y0; cy <= y1; cy++)
    for (let cx = x0; cx <= x1; cx++) {
      const c = cy * sgw + cx;
      for (let k = sgStart[c]; k < sgStart[c + 1]; k++) {
        const i = sgItems[k];
        if (sz[i] > top) continue;
        fn(i);
      }
    }
}

function scoreTree(t: TreeSpec & { x: number; y: number }, apply: boolean): TreeResult {
  const res: TreeResult = { id: 0, wall: 0, roof: 0, walk: 0 };
  forEachSampleNear(t, (i) => {
    const px = sx[i], py = sy[i], pz = sz[i];
    if (!crownWindow(t, px, py, pz)) return;
    let acc = 0;
    for (let e = eOff[i]; e < eOff[i + 1]; e++) {
      const rem = eRem[e];
      if (rem < 0.01) continue;
      if (!binInWindow(eBin[e])) continue;
      const d = bins[eBin[e]].d;
      if (hitsCrown(px, py, pz, d[0], d[1], d[2], t)) {
        acc += eVal[e] * rem * t.density;
        if (apply) eRem[e] = rem * (1 - t.density);
      }
    }
    if (acc > 0) {
      const k = skind[i];
      if (k === K.Wall) res.wall += acc;
      else if (k === K.Roof) res.roof += acc;
      else res.walk += acc;
    }
  });
  return res;
}

function currentExposure(): Float32Array {
  const cur = new Float32Array(nS);
  for (let i = 0; i < nS; i++) {
    let s = 0;
    for (let e = eOff[i]; e < eOff[i + 1]; e++) s += eVal[e] * eRem[e];
    cur[i] = s;
  }
  return cur;
}

const val = (r: TreeResult, w: W) => r.wall * w.wall + r.roof * w.roof + r.walk * w.walk;

function spacingOk(x: number, y: number, r: number) {
  for (const p of placed) {
    const need = Math.max(4.5, (p.r + r) * 0.8);
    if (Math.hypot(p.x - x, p.y - y) < need) return false;
  }
  return true;
}

function optimize(n: number, spec: TreeSpec, w: W, startId: number) {
  // Lazy greedy: shading gains only shrink as trees are added (submodular), so stale scores are upper bounds.
  const heap: { c: Candidate; ub: number; round: number }[] = [];
  let i = 0, last = performance.now();
  for (const c of candidates) {
    if (!spacingOk(c.x, c.y, spec.r)) continue;
    if (nearestWall(c.x, c.y) < Math.max(2.2, spec.r * 0.75)) continue;
    const r = scoreTree({ ...spec, x: c.x, y: c.y }, false);
    heap.push({ c, ub: val(r, w), round: 0 });
    i++;
    if (performance.now() - last > 100) { last = performance.now(); post({ type: 'progress', value: (i / candidates.length) * 0.5, label: 'Scoring planting spots' }); }
  }
  heap.sort((a, b) => b.ub - a.ub);
  let id = startId;
  for (let round = 1; round <= n; round++) {
    let chosen: { c: Candidate; ub: number } | null = null;
    while (heap.length) {
      const top = heap[0];
      if (!spacingOk(top.c.x, top.c.y, spec.r)) { heap.shift(); continue; }
      if (top.round === round) { chosen = top; heap.shift(); break; }
      const r = scoreTree({ ...spec, x: top.c.x, y: top.c.y }, false);
      top.ub = val(r, w);
      top.round = round;
      // re-insert in order
      heap.shift();
      let lo = 0, hi = heap.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (heap[m].ub > top.ub) lo = m + 1; else hi = m; }
      heap.splice(lo, 0, top);
    }
    if (!chosen || chosen.ub <= 0) break;
    const tree: Tree = { ...spec, id: id++, x: chosen.c.x, y: chosen.c.y };
    const res = scoreTree(tree, true);
    res.id = tree.id;
    placed.push(tree);
    post({ type: 'auto', tree, result: res, cur: currentExposure(), round, n });
  }
  post({ type: 'autoDone' });
}

self.onmessage = (ev: MessageEvent) => {
  const m = ev.data;
  switch (m.type) {
    case 'init':
      init(m);
      break;
    case 'plant': {
      const t: Tree = m.tree;
      const res = scoreTree(t, true);
      res.id = t.id;
      placed.push(t);
      post({ type: 'planted', tree: t, result: res, cur: currentExposure() });
      break;
    }
    case 'preview': {
      const t: Tree = m.tree;
      const res = scoreTree(t, false);
      post({ type: 'preview', result: res, x: t.x, y: t.y });
      break;
    }
    case 'reset': {
      eRem.set(eRem0);
      placed = placed.filter((p) => p.existing);
      const results: TreeResult[] = [];
      for (const t of m.trees as Tree[]) {
        const r = scoreTree(t, true);
        r.id = t.id;
        results.push(r);
        placed.push(t);
      }
      post({ type: 'recomputed', results, cur: currentExposure() });
      break;
    }
    case 'optimize':
      optimize(m.n, m.spec, m.weights, m.startId);
      break;
  }
};
