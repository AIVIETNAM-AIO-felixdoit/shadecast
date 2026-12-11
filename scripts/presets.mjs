// Fetch OSM + Open-Meteo data for the demo presets so the live demo loads instantly.
// Usage: node scripts/presets.mjs [id...]
import { writeFileSync } from 'node:fs';
const RADIUS = 170;
const P = {
  hcmc: { name: 'Ho Chi Minh City · Vo Van Tan, District 3', lat: 10.7798, lon: 106.6918, cc: 'vn' },
  phoenix: { name: 'Phoenix · Roosevelt', lat: 33.4593, lon: -112.077, cc: 'us' },
  seville: { name: 'Seville · San Bernardo', lat: 37.3826, lon: -5.9963, cc: 'es' },
  delhi: { name: 'New Delhi · Lajpat Nagar', lat: 28.5677, lon: 77.2433, cc: 'in' },
};
const EP = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(P);
for (const id of ids) {
  const p = P[id];
  const q = `[out:json][timeout:30];(way["building"](around:${RADIUS},${p.lat},${p.lon});way["highway"](around:${RADIUS + 60},${p.lat},${p.lon});node["natural"="tree"](around:${RADIUS + 20},${p.lat},${p.lon}););out geom;`;
  let osm;
  for (let attempt = 0; attempt < 6 && !osm; attempt++) for (const ep of EP) {
    if (attempt) await new Promise((r) => setTimeout(r, 8000));
    const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ShadeCast/1.0' } });
    if (r.ok) { try { osm = await r.json(); break; } catch { /* html error page */ } }
    console.error(id, ep, r.status);
  }
  const m = await fetch(`https://archive-api.open-meteo.com/v1/archive?latitude=${p.lat}&longitude=${p.lon}&start_date=2025-01-01&end_date=2025-12-31&hourly=temperature_2m,direct_normal_irradiance&timezone=auto`);
  const meteo = await m.json();
  writeFileSync(`public/presets/${id}.json`, JSON.stringify({ name: p.name, lat: p.lat, lon: p.lon, countryCode: p.cc, osm, meteo }));
  const b = osm.elements.filter((e) => e.tags?.building).length;
  const t = osm.elements.filter((e) => e.tags?.natural === 'tree').length;
  console.log(id, 'buildings', b, 'trees', t, 'hours', meteo.hourly.time.length);
}
