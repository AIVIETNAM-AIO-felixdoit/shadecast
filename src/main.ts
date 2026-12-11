import './style.css';
import { World } from './world';
import { RADIUS, buildSunBins, fetchMeteo, fetchOsm, geocode, parseClimate, parseScene, type RawBundle } from './data';
import type { Climate, Scene, SampleInfo, Tree, TreeResult, TreeSpec } from './types';

const COOL_T = 26; // °C outdoor: hours at/above this count as cooling hours
const HOT_T = 31; // °C: "hot hours" for sidewalk shade

const SPECIES: { id: string; ico: string; name: string; sub: string; spec: TreeSpec }[] = [
  { id: 's', ico: '🌿', name: 'Small', sub: '7 m tall', spec: { r: 2.6, rv: 2.0, hc: 4.9, density: 0.7 } },
  { id: 'm', ico: '🌳', name: 'Medium', sub: '11 m tall', spec: { r: 4.2, rv: 3.0, hc: 7.8, density: 0.8 } },
  { id: 'l', ico: '🌲', name: 'Large', sub: '16 m tall', spec: { r: 6.5, rv: 4.2, hc: 11.6, density: 0.85 } },
];

const PRESETS = [
  { id: 'hcmc', name: 'Ho Chi Minh City', q: 'Vo Van Tan, District 3', lat: 10.7798, lon: 106.6918, cc: 'vn' },
  { id: 'phoenix', name: 'Phoenix', q: 'Roosevelt, Phoenix', lat: 33.4593, lon: -112.077, cc: 'us' },
  { id: 'delhi', name: 'New Delhi', q: 'Lajpat Nagar', lat: 28.5677, lon: 77.2433, cc: 'in' },
  { id: 'seville', name: 'Seville', q: 'San Bernardo, Seville', lat: 37.3826, lon: -5.9963, cc: 'es' },
];

// Grid emission factors (kg CO2 per kWh). Sources listed in README.
const GRID: Record<string, { f: number; price: number; note: string }> = {
  vn: { f: 0.681, price: 0.08, note: 'Viet Nam grid 2024: 0.681 kg CO₂e/kWh (HUST & Ministry of Agriculture and Environment study).' },
  us: { f: 0.373, price: 0.16, note: 'US average 2022: 0.373 kg CO₂/kWh (EPA eGRID). Use your utility’s factor if you know it.' },
  in: { f: 0.79, price: 0.08, note: 'India grid: 0.79 kg CO₂/kWh weighted average (CEA CO₂ Baseline Database, FY2019-20). Edit for a newer figure.' },
  default: { f: 0.473, price: 0.12, note: 'World average 2024: 0.473 kg CO₂/kWh (Ember Global Electricity Review). Edit for your grid.' },
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const world = new World($('view'));
(window as any).world = world;
let worker: Worker | null = null;
let scene: Scene | null = null;
let climate: Climate | null = null;
let samples: SampleInfo | null = null;
let baseTotals = { wall: 0, roof: 0, walk: 0 };
let trees: Tree[] = [];
let results = new Map<number, TreeResult>();
let nextId = 1;
let species = SPECIES[1];
let plantMode = false;
let busy = false;
let currentPreset = '';

// ---------- params ----------
function params() {
  const n = (id: string) => parseFloat(($(id) as HTMLInputElement).value) || 0;
  const wwr = n('p_wwr'), shgc = n('p_shgc');
  // Indoor heat from sun on a facade: glazing transmits SHGC; opaque wall passes alpha*U/h_o (sol-air).
  const gWall = wwr * shgc + (1 - wwr) * (0.6 * 2.0) / 17;
  const gRoof = (0.7 * 2.5) / 17;
  return { cop: Math.max(0.5, n('p_cop')), ac: n('p_ac'), gWall, gRoof, grid: n('p_grid'), price: n('p_price') };
}
const kwhOf = (r: { wall: number; roof: number }) => {
  const p = params();
  return ((r.wall * p.gWall + r.roof * p.gRoof) / 1000) * p.ac / p.cop;
};

// ---------- UI setup ----------
for (const s of SPECIES) {
  const b = document.createElement('button');
  b.className = 'chip' + (s === species ? ' on' : '');
  b.innerHTML = `<div class="ico">${s.ico}</div><div class="t">${s.name}</div><div class="s">${s.sub}</div>`;
  b.onclick = () => {
    species = s;
    document.querySelectorAll('.chip').forEach((c) => c.classList.remove('on'));
    b.classList.add('on');
  };
  $('species').appendChild(b);
}
for (const p of PRESETS) {
  const b = document.createElement('button');
  b.textContent = p.name;
  b.dataset.id = p.id;
  b.onclick = () => loadPreset(p.id);
  $('presets').appendChild(b);
}
$('n').oninput = () => ($('nval').textContent = ($('n') as HTMLInputElement).value);

function toast(msg: string) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout((t as any)._h);
  (t as any)._h = setTimeout(() => t.classList.remove('show'), 2600);
}

function setLoading(on: boolean, text?: string, v?: number) {
  $('loading').classList.toggle('hide', !on);
  if (text) $('loadText').textContent = text;
  if (v !== undefined) $('loadBar').style.width = Math.round(v * 100) + '%';
}

// ---------- loading ----------
async function loadPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id)!;
  currentPreset = id;
  document.querySelectorAll('.presets button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.id === id));
  setLoading(true, `Loading ${p.name}…`, 0.02);
  let raw: RawBundle | null = null;
  try {
    const r = await fetch(`./presets/${id}.json`);
    if (r.ok) raw = await r.json();
  } catch { /* fall through to live */ }
  if (!raw) {
    try {
      raw = await loadLive(`${p.name} · ${p.q}`, p.lat, p.lon, p.cc);
    } catch (e) {
      setLoading(true, 'Could not reach the map/weather services. Try again in a minute.', 0);
      return;
    }
  }
  start(raw);
}

async function loadLive(name: string, lat: number, lon: number, cc?: string): Promise<RawBundle> {
  setLoading(true, 'Fetching buildings & roads from OpenStreetMap…', 0.05);
  const year = new Date().getUTCFullYear() - 1;
  const [osm, meteo] = await Promise.all([fetchOsm(lat, lon), fetchMeteo(lat, lon, year)]);
  return { name, lat, lon, countryCode: cc, osm, meteo };
}

$('search').onsubmit = async (e) => {
  e.preventDefault();
  const q = ($('q') as HTMLInputElement).value.trim();
  if (!q || busy) return;
  setLoading(true, `Finding “${q}”…`, 0.02);
  try {
    const g = await geocode(q);
    if (!g) { setLoading(false); toast('Place not found'); return; }
    currentPreset = '';
    document.querySelectorAll('.presets button').forEach((b) => b.classList.remove('on'));
    const raw = await loadLive(g.name, g.lat, g.lon, g.countryCode);
    start(raw);
  } catch {
    setLoading(true, 'Could not reach the map/weather services. Try again in a minute.', 0);
    setTimeout(() => setLoading(false), 2500);
  }
};

function start(raw: RawBundle) {
  busy = true;
  scene = parseScene(raw);
  climate = parseClimate(raw.meteo, COOL_T, HOT_T);
  if (!scene.buildings.length) {
    setLoading(false);
    busy = false;
    toast('No buildings mapped here in OpenStreetMap — try a denser area.');
    return;
  }
  const g = GRID[scene.countryCode || ''] || GRID.default;
  ($('p_grid') as HTMLInputElement).value = String(g.f);
  ($('p_price') as HTMLInputElement).value = String(g.price);
  $('gridNote').textContent = g.note;

  trees = [];
  results.clear();
  nextId = 1;
  renderList();
  world.build(scene, RADIUS);
  world.intro();
  setDay();

  const bins = buildSunBins(climate, scene.lat, scene.lon, COOL_T, HOT_T);
  worker?.terminate();
  worker = new Worker(new URL('./model.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = onWorker;
  setLoading(true, 'Tracing a year of sunlight across every wall…', 0.1);
  worker.postMessage({ type: 'init', buildings: scene.buildings, roads: scene.roads, trees: scene.trees, bins, radius: RADIUS });

  const est = scene.buildings.filter((b) => b.heightEstimated).length;
  $('meta').innerHTML =
    `<b>${scene.name}</b><br>${scene.buildings.length} buildings, ${scene.trees.length} mapped trees, ${scene.roads.length} streets · ` +
    `${climate.year} weather: ${climate.coolingHours.toLocaleString()} h ≥ ${COOL_T}°C, ${climate.hotHours.toLocaleString()} h ≥ ${HOT_T}°C.` +
    (est ? `<br>${Math.round((est / scene.buildings.length) * 100)}% of building heights estimated (not in OSM).` : '');
}

// Auto-placed trees arrive faster than the eye can follow; reveal them one by one.
const revealQueue: any[] = [];
let revealTimer = 0;
function pumpReveal() {
  const m = revealQueue.shift();
  if (!m) { revealTimer = 0; return; }
  handle(m);
  revealTimer = window.setTimeout(pumpReveal, m.type === 'auto' ? 650 : 0);
}
function onWorker(ev: MessageEvent) {
  const m = ev.data;
  if (m.type === 'auto' || m.type === 'autoDone') {
    if (m.type === 'auto') setLoading(false);
    revealQueue.push(m);
    if (!revealTimer) pumpReveal();
    return;
  }
  handle(m);
}
function handle(m: any) {
  switch (m.type) {
    case 'progress':
      setLoading(true, m.label || 'Tracing a year of sunlight across every wall…', 0.1 + m.value * 0.9);
      break;
    case 'ready': {
      samples = m.samples;
      world.setSamples(m.samples);
      baseTotals = { wall: 0, roof: 0, walk: 0 };
      for (let i = 0; i < m.samples.kind.length; i++) {
        const k = m.samples.kind[i];
        if (k === 0) baseTotals.wall += m.samples.base[i];
        else if (k === 1) baseTotals.roof += m.samples.base[i];
        else baseTotals.walk += m.samples.base[i];
      }
      setLoading(false);
      busy = false;
      (window as any).__ready = true;
      (window as any).__stats = m.stats;
      (window as any).__eval = { worker, candidates: m.candidates, kwhOf, spec: () => species.spec };
      console.log('model', JSON.stringify(m.stats));
      $('hint').textContent = `${m.candidates.length} possible planting spots found on sidewalks and yards.`;
      updateImpact();
      break;
    }
    case 'planted':
    case 'auto': {
      const t: Tree = m.tree;
      if (m.type === 'auto') { trees.push(t); world.addTree(t, true); }
      results.set(t.id, m.result);
      world.setHeat(m.cur);
      floatLabel(t, `+${Math.round(kwhOf(m.result)).toLocaleString()} kWh/yr`);
      renderList();
      updateImpact();
      if (m.type === 'auto') setLoading(false);
      break;
    }
    case 'autoDone':
      busy = false;
      ($('auto') as HTMLButtonElement).disabled = false;
      setLoading(false);
      (window as any).__autoDone = true;
      break;
    case 'recomputed':
      results.clear();
      for (const r of m.results as TreeResult[]) results.set(r.id, r);
      world.setHeat(m.cur);
      renderList();
      updateImpact();
      busy = false;
      break;
    case 'preview':
      showTip(m.result);
      break;
  }
}

// ---------- time of day ----------
function setDay() {
  if (!climate) return;
  const [y, mo, d] = climate.hottestDay.split('-').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  $('dayLabel').textContent = `Hottest day of ${climate.year} · ${dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
  applyTime();
}
function applyTime() {
  if (!climate) return;
  const mins = +($('time') as HTMLInputElement).value;
  const [y, mo, d] = climate.hottestDay.split('-').map(Number);
  const utc = Date.UTC(y, mo - 1, d, 0, mins) - climate.utcOffset * 1000;
  const p = world.setSunTime(new Date(utc));
  $('clock').textContent = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  if (p) $('alt').textContent = p.alt > 0 ? `sun ${Math.round((p.alt * 180) / Math.PI)}°` : 'night';
}
$('time').oninput = applyTime;
let playing = false;
let lastPlay = 0;
$('play').onclick = () => {
  playing = !playing;
  $('play').textContent = playing ? '❚❚' : '▶';
  lastPlay = performance.now();
};
$('heatToggle').onchange = () => world.setHeatVisible(($('heatToggle') as HTMLInputElement).checked);

// ---------- planting ----------
function insideBuilding(x: number, y: number) {
  if (!scene) return false;
  for (const b of scene.buildings) {
    const r = b.ring;
    let inside = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) return true;
  }
  return false;
}
function onCarriageway(x: number, y: number) {
  if (!scene) return false;
  for (const r of scene.roads) {
    if (['footway', 'path', 'steps', 'cycleway', 'pedestrian'].includes(r.kind)) continue;
    for (let i = 0; i + 1 < r.pts.length; i++) {
      const [x1, y1] = r.pts[i], [x2, y2] = r.pts[i + 1];
      const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / L2));
      if (Math.hypot(x - x1 - t * dx, y - y1 - t * dy) < r.width / 2 + 0.3) return true;
    }
  }
  return false;
}
function wallDist(x: number, y: number) {
  let best = 1e9;
  for (const b of scene!.buildings) {
    const r = b.ring;
    for (let i = 0; i < r.length; i++) {
      const [x1, y1] = r[i], [x2, y2] = r[(i + 1) % r.length];
      const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / L2));
      best = Math.min(best, Math.hypot(x - x1 - t * dx, y - y1 - t * dy));
    }
  }
  return best;
}
function spotOk(x: number, y: number) {
  if (!scene) return false;
  if (wallDist(x, y) < Math.max(1.8, species.spec.r * 0.55)) return false;
  if (Math.hypot(x, y) > RADIUS - 20) return false;
  if (insideBuilding(x, y) || onCarriageway(x, y)) return false;
  for (const t of [...scene.trees, ...trees]) if (Math.hypot(t.x - x, t.y - y) < Math.max(3, (t.r + species.spec.r) * 0.6)) return false;
  return true;
}

$('plantMode').onclick = () => {
  plantMode = !plantMode;
  $('plantMode').classList.toggle('on', plantMode);
  $('view').style.cursor = plantMode ? 'crosshair' : '';
  if (!plantMode) { world.setGhost(null); hideTip(); }
  $('hint').textContent = plantMode ? 'Hover to preview the savings, click to plant.' : '';
};

let downAt: { x: number; y: number } | null = null;
let lastPreview = 0;
let hover: { x: number; y: number; cx: number; cy: number } | null = null;
const view = $('view');
view.addEventListener('pointerdown', (e) => (downAt = { x: e.clientX, y: e.clientY }));
view.addEventListener('pointermove', (e) => {
  if (!plantMode || !samples) return;
  const g = world.pickGround(e.clientX, e.clientY);
  if (!g) return;
  const ok = spotOk(g.x, g.y);
  world.setGhost({ ...species.spec, ...g }, ok);
  hover = { ...g, cx: e.clientX, cy: e.clientY };
  const now = performance.now();
  if (ok && now - lastPreview > 90 && worker) {
    lastPreview = now;
    worker.postMessage({ type: 'preview', tree: { ...species.spec, id: -1, ...g } });
  } else if (!ok) showTip(null);
});
view.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
  if (!plantMode || !samples || !worker || busy) return;
  const g = world.pickGround(e.clientX, e.clientY);
  if (!g) return;
  if (!spotOk(g.x, g.y)) { toast('Can’t plant there (building, road, or too close to another tree)'); return; }
  const t: Tree = { ...species.spec, id: nextId++, x: g.x, y: g.y };
  trees.push(t);
  world.addTree(t, true);
  worker.postMessage({ type: 'plant', tree: t });
});

function showTip(r: TreeResult | null) {
  let tip = document.querySelector('.tip') as HTMLElement | null;
  if (!hover) return;
  if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; $('labels').appendChild(tip); }
  tip.style.left = hover.cx + 'px';
  tip.style.top = hover.cy + 'px';
  tip.innerHTML = r ? `This spot: <b>${Math.round(kwhOf(r))} kWh/yr</b>` : 'Not plantable here';
}
function hideTip() { document.querySelector('.tip')?.remove(); }

$('auto').onclick = () => {
  if (!worker || !samples || busy) return;
  busy = true;
  ($('auto') as HTMLButtonElement).disabled = true;
  const n = +($('n') as HTMLInputElement).value;
  const p = params();
  const goal = ($('goal') as HTMLSelectElement).value;
  const eWall = (p.gWall / 1000) * p.ac / p.cop, eRoof = (p.gRoof / 1000) * p.ac / p.cop;
  const energyBase = baseTotals.wall * eWall + baseTotals.roof * eRoof;
  const walkScale = baseTotals.walk > 0 ? energyBase / baseTotals.walk : 0;
  const weights =
    goal === 'energy' ? { wall: eWall, roof: eRoof, walk: walkScale * 0.02 }
    : goal === 'walk' ? { wall: eWall * 0.02, roof: eRoof * 0.02, walk: walkScale }
    : { wall: eWall, roof: eRoof, walk: walkScale };
  setLoading(true, 'Scoring every possible planting spot…', 0.05);
  worker.postMessage({ type: 'optimize', n, spec: species.spec, weights, startId: nextId });
  nextId += n;
};

function removeTree(id: number) {
  if (!worker || busy) return;
  trees = trees.filter((t) => t.id !== id);
  world.removeTree(id);
  busy = true;
  worker.postMessage({ type: 'reset', trees });
}
$('undo').onclick = () => { if (trees.length) removeTree(trees[trees.length - 1].id); };
$('clear').onclick = () => {
  if (!worker || busy) return;
  for (const t of trees) world.removeTree(t.id);
  trees = [];
  busy = true;
  worker.postMessage({ type: 'reset', trees });
};

// ---------- impact ----------
const shown = { kwh: 0, co2: 0, money: 0, walk: 0, life: 0 };
const target = { ...shown };
function totals() {
  let wall = 0, roof = 0, walk = 0;
  for (const r of results.values()) { wall += r.wall; roof += r.roof; walk += r.walk; }
  return { wall, roof, walk };
}
function updateImpact() {
  const p = params();
  const t = totals();
  const kwh = kwhOf(t);
  target.kwh = kwh;
  target.co2 = kwh * p.grid;
  target.money = kwh * p.price;
  target.walk = t.walk;
  target.life = (kwh * p.grid * 20) / 1000;
  renderList();
}
document.querySelectorAll('#assump input').forEach((i) => i.addEventListener('input', updateImpact));

function renderImpact() {
  let moving = false;
  for (const k of Object.keys(shown) as (keyof typeof shown)[]) {
    const d = target[k] - shown[k];
    if (Math.abs(d) > 0.01) { shown[k] += d * 0.1; moving = true; } else shown[k] = target[k];
  }
  if (!moving && (renderImpact as any)._done) return;
  (renderImpact as any)._done = !moving;
  $('kwh').textContent = Math.round(shown.kwh).toLocaleString();
  $('co2').textContent = Math.round(shown.co2).toLocaleString();
  $('money').textContent = '$' + Math.round(shown.money).toLocaleString();
  $('walk').textContent = shown.walk >= 10000 ? (shown.walk / 1000).toFixed(1) + 'k' : Math.round(shown.walk).toLocaleString();
  $('life').textContent = (shown.life < 10 ? shown.life.toFixed(1) : Math.round(shown.life)) + ' t';
}

function renderList() {
  const ol = $('treeList');
  ol.innerHTML = '';
  if (!trees.length) {
    ol.innerHTML = '<li class="empty">No trees yet. Let ShadeCast find the best spots, or plant your own.</li>';
    return;
  }
  const p = params();
  trees.forEach((t, i) => {
    const r = results.get(t.id);
    const kwh = r ? kwhOf(r) : 0;
    const li = document.createElement('li');
    li.innerHTML = `<span class="n">${i + 1}</span><span>${kwh ? Math.round(kwh * p.grid) + ' kg CO₂' : '…'}</span><span class="v">${r ? Math.round(kwh) + ' kWh' : ''}</span><button class="x" title="Remove">×</button>`;
    li.onclick = (e) => {
      if ((e.target as HTMLElement).classList.contains('x')) { removeTree(t.id); return; }
      world.focusTree(t);
    };
    ol.appendChild(li);
  });
}

// ---------- floating labels ----------
const labels: { el: HTMLElement; t: Tree; born: number }[] = [];
function floatLabel(t: Tree, text: string) {
  const el = document.createElement('div');
  el.className = 'flabel';
  el.textContent = text;
  $('labels').appendChild(el);
  labels.push({ el, t, born: performance.now() });
}
const pins = new Map<number, HTMLElement>();
world.onFrame = () => {
  const now = performance.now();
  if (playing) {
    const el = $('time') as HTMLInputElement;
    let v = +el.value + ((now - lastPlay) / 1000) * 70;
    if (v > +el.max) v = +el.min;
    el.value = String(v);
    applyTime();
  }
  lastPlay = now;
  for (let i = labels.length - 1; i >= 0; i--) {
    const L = labels[i];
    const age = (now - L.born) / 1000;
    const p = world.project(L.t.x, L.t.y, L.t.hc + L.t.rv + 2 + age * 2.5);
    L.el.style.left = p.x + 'px';
    L.el.style.top = p.y + 'px';
    L.el.style.opacity = String(age < 2.2 ? 1 : Math.max(0, 1 - (age - 2.2) / 0.6));
    if (age > 2.9) { L.el.remove(); labels.splice(i, 1); }
  }
  // numbered pins on planted trees
  const ids = new Set(trees.map((t) => t.id));
  for (const [id, el] of pins) if (!ids.has(id)) { el.remove(); pins.delete(id); }
  trees.forEach((t, i) => {
    let el = pins.get(t.id);
    if (!el) { el = document.createElement('div'); el.className = 'pin'; $('labels').appendChild(el); pins.set(t.id, el); }
    el.textContent = String(i + 1);
    const p = world.project(t.x, t.y, t.hc + t.rv + 0.8);
    el.style.left = p.x + 'px';
    el.style.top = p.y + 'px';
    el.style.display = p.vis ? '' : 'none';
  });
  renderImpact();
};

// ---------- export ----------
function treeLatLon(t: Tree) {
  const s = scene!;
  const kx = Math.cos((s.lat * Math.PI) / 180) * 111320;
  return [s.lon + t.x / kx, s.lat + t.y / 110540];
}
$('export').onclick = () => {
  if (!scene || !trees.length) { toast('Plant some trees first'); return; }
  const p = params();
  const fc = {
    type: 'FeatureCollection',
    properties: { place: scene.name, generator: 'ShadeCast', assumptions: p, weatherYear: climate?.year },
    features: trees.map((t, i) => {
      const r = results.get(t.id)!;
      const kwh = kwhOf(r);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: treeLatLon(t) },
        properties: { rank: i + 1, crown_diameter_m: +(t.r * 2).toFixed(1), height_m: +(t.hc + t.rv).toFixed(1), kwh_per_year: Math.round(kwh), kg_co2_per_year: Math.round(kwh * p.grid) },
      };
    }),
  };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' }));
  a.download = 'shadecast-plan.geojson';
  a.click();
};
$('copy').onclick = async () => {
  if (!scene || !trees.length) { toast('Plant some trees first'); return; }
  const p = params();
  const kwh = kwhOf(totals());
  const lines = [
    `ShadeCast tree plan for ${scene.name}`,
    `${trees.length} trees → about ${Math.round(kwh).toLocaleString()} kWh of air-conditioning saved per year, ${Math.round(kwh * p.grid).toLocaleString()} kg CO₂/yr, and ${Math.round(target.walk).toLocaleString()} m²·h of extra sidewalk shade during hours above 31°C.`,
    ...trees.map((t, i) => {
      const [lon, lat] = treeLatLon(t);
      return `#${i + 1}: ${lat.toFixed(6)}, ${lon.toFixed(6)} — ${Math.round(kwhOf(results.get(t.id)!))} kWh/yr`;
    }),
    `Model: real OSM buildings, sun paths and ${climate?.year} Open-Meteo weather; assumptions COP ${p.cop}, AC share ${p.ac}, grid ${p.grid} kg/kWh.`,
  ];
  await navigator.clipboard.writeText(lines.join('\n'));
  toast('Summary copied');
};

// ---------- boot ----------
const qp = new URLSearchParams(location.search);
renderList();
loadPreset(qp.get('city') && PRESETS.some((p) => p.id === qp.get('city')) ? qp.get('city')! : 'hcmc');
void currentPreset;
