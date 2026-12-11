import { sunVec } from './sun';
import type { Building, Climate, Road, Scene, SunBin, Tree } from './types';

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

export const RADIUS = 170;

export interface RawBundle {
  name: string;
  lat: number;
  lon: number;
  countryCode?: string;
  osm: any;
  meteo: any;
}

export async function geocode(q: string): Promise<{ name: string; lat: number; lon: number; countryCode?: string } | null> {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) return null;
  const j = await r.json();
  if (!j.length) return null;
  const h = j[0];
  return {
    name: h.display_name.split(',').slice(0, 2).join(','),
    lat: +h.lat,
    lon: +h.lon,
    countryCode: h.address?.country_code,
  };
}

export async function fetchOsm(lat: number, lon: number): Promise<any> {
  const q = `[out:json][timeout:30];(way["building"](around:${RADIUS},${lat},${lon});way["highway"](around:${RADIUS + 60},${lat},${lon});node["natural"="tree"](around:${RADIUS + 20},${lat},${lon}););out geom;`;
  let lastErr: unknown;
  for (const ep of OVERPASS) {
    try {
      const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (r.ok) return await r.json();
      lastErr = new Error(`Overpass ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export async function fetchMeteo(lat: number, lon: number, year: number): Promise<any> {
  const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&start_date=${year}-01-01&end_date=${year}-12-31&hourly=temperature_2m,direct_normal_irradiance&timezone=auto`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
  return r.json();
}

// ---------- parsing ----------

function hash(n: number) {
  let x = (n ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function signedArea(r: [number, number][]) {
  let a = 0;
  for (let i = 0; i < r.length; i++) {
    const [x1, y1] = r[i];
    const [x2, y2] = r[(i + 1) % r.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

function parseHeight(tags: Record<string, string>, area: number, id: number): { h: number; est: boolean } {
  const h = parseFloat(tags.height);
  if (isFinite(h) && h > 1) return { h, est: false };
  const lv = parseFloat(tags['building:levels']);
  if (isFinite(lv) && lv > 0) return { h: lv * 3.2 + 0.8, est: false };
  const b = tags.building;
  if (b === 'roof' || b === 'carport') return { h: 4, est: true };
  if (b === 'garage' || b === 'garages' || b === 'shed' || b === 'hut') return { h: 3, est: true };
  // No height in OSM: estimate storeys from footprint so the scene is plausible.
  const u = hash(id);
  let levels: number;
  if (area < 40) levels = 1 + Math.floor(u * 2);
  else if (area < 250) levels = 2 + Math.floor(u * 3);
  else if (area < 1500) levels = 3 + Math.floor(u * 4);
  else levels = 4 + Math.floor(u * 6);
  return { h: levels * 3.2 + 0.8, est: true };
}

const ROAD_W: Record<string, number> = {
  motorway: 22, trunk: 18, primary: 14, secondary: 12, tertiary: 10, unclassified: 7,
  residential: 7, living_street: 6, service: 4.5, pedestrian: 6, footway: 2, path: 1.5,
  cycleway: 2, steps: 2, track: 3.5,
};

export function parseScene(raw: RawBundle): Scene {
  const { lat, lon } = raw;
  const kx = Math.cos((lat * Math.PI) / 180) * 111320;
  const ky = 110540;
  const P = (p: { lat: number; lon: number }): [number, number] => [(p.lon - lon) * kx, (p.lat - lat) * ky];

  const buildings: Building[] = [];
  const roads: Road[] = [];
  const trees: Tree[] = [];
  for (const el of raw.osm.elements as any[]) {
    const tags = el.tags || {};
    if (el.type === 'way' && tags.building && el.geometry) {
      let ring = (el.geometry as any[]).map(P);
      if (ring.length > 1) {
        const [a, b] = [ring[0], ring[ring.length - 1]];
        if (a[0] === b[0] && a[1] === b[1]) ring.pop();
      }
      if (ring.length < 3) continue;
      let area = signedArea(ring);
      if (Math.abs(area) < 8) continue;
      if (area < 0) {
        ring = ring.reverse();
        area = -area;
      }
      if (tags.building === 'construction' || tags['building:part']) continue;
      const { h, est } = parseHeight(tags, area, el.id);
      buildings.push({ id: el.id, ring, height: Math.min(h, 120), heightEstimated: est });
    } else if (el.type === 'way' && tags.highway && el.geometry) {
      const kind = tags.highway;
      if (!(kind in ROAD_W)) continue;
      let w = ROAD_W[kind];
      const lanes = parseFloat(tags.lanes);
      if (isFinite(lanes) && ['footway', 'path', 'steps', 'cycleway'].indexOf(kind) < 0) w = Math.max(w, lanes * 3.2);
      const ww = parseFloat(tags.width);
      if (isFinite(ww) && ww > 1) w = ww;
      roads.push({ id: el.id, pts: (el.geometry as any[]).map(P), width: w, kind });
    } else if (el.type === 'node' && tags.natural === 'tree') {
      const [x, y] = P(el);
      const ht = parseFloat(tags.height) || 9;
      const cd = parseFloat(tags.diameter_crown) || ht * 0.7;
      trees.push({ id: el.id, x, y, r: cd / 2, rv: ht * 0.3, hc: ht * 0.62, density: 0.75, existing: true });
    }
  }
  return { name: raw.name, lat, lon, countryCode: raw.countryCode, buildings, roads, trees };
}

export function parseClimate(meteo: any, coolT: number, hotT: number): Climate {
  const off = meteo.utc_offset_seconds * 1000;
  const time: number[] = meteo.hourly.time.map((t: string) => Date.parse(t + ':00Z') - off);
  const temp: number[] = meteo.hourly.temperature_2m.map((v: number | null) => v ?? 0);
  const dni: number[] = meteo.hourly.direct_normal_irradiance.map((v: number | null) => v ?? 0);
  // hottest day by daily mean
  let best = '', bestT = -1e9;
  for (let i = 0; i + 24 <= temp.length; i += 24) {
    let s = 0;
    for (let k = 0; k < 24; k++) s += temp[i + k];
    if (s / 24 > bestT) {
      bestT = s / 24;
      best = meteo.hourly.time[i].slice(0, 10);
    }
  }
  return {
    year: +meteo.hourly.time[0].slice(0, 4),
    utcOffset: meteo.utc_offset_seconds,
    time, temp, dni,
    hottestDay: best,
    coolingHours: temp.filter((t) => t >= coolT).length,
    hotHours: temp.filter((t) => t >= hotT).length,
  };
}

/** Bin a year of hourly sun positions into sky patches, weighted by cooling-relevant direct sun. */
export function buildSunBins(c: Climate, lat: number, lon: number, coolT: number, hotT: number): SunBin[] {
  const AZ = 36, AL = 12; // 10 x 7.5 degree sky patches
  const acc = new Map<number, { e: number; n: number; u: number; wc: number; wh: number }>();
  for (let i = 0; i < c.time.length; i++) {
    const T = c.temp[i];
    if (T < coolT) continue;
    const p = sunVec(new Date(c.time[i] + 30 * 60000), lat, lon);
    if (p.alt < (4 * Math.PI) / 180) continue;
    const { e, n, u } = p;
    let az = Math.atan2(e, n);
    if (az < 0) az += Math.PI * 2;
    const ai = Math.min(AZ - 1, Math.floor((az / (Math.PI * 2)) * AZ));
    const li = Math.min(AL - 1, Math.floor((p.alt / (Math.PI / 2)) * AL));
    const key = li * AZ + ai;
    const wc = c.dni[i];
    const wh = T >= hotT && p.alt > (10 * Math.PI) / 180 ? 1 : 0;
    if (wc <= 0 && wh === 0) continue;
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { e: 0, n: 0, u: 0, wc: 0, wh: 0 }));
    const w = wc + 1;
    a.e += e * w; a.n += n * w; a.u += u * w;
    a.wc += wc; a.wh += wh;
  }
  const bins: SunBin[] = [];
  for (const a of acc.values()) {
    const L = Math.hypot(a.e, a.n, a.u);
    bins.push({ d: [a.e / L, a.n / L, a.u / L], wCool: a.wc, wHot: a.wh });
  }
  return bins;
}
