<p align="center"><img src="docs/banner.jpg" alt="ShadeCast" width="100%"></p>

# ShadeCast

**ShadeCast shows city planners, schools and neighbourhood groups exactly where a new street tree will cut the most air-conditioning energy, using real buildings, real sun paths and last year's weather.**

[![Live demo](https://img.shields.io/badge/demo-live-2f7d5b)](https://aivietnam-aio-felixdoit.github.io/shadecast/)
[![Video](https://img.shields.io/badge/video-YouTube-c4302b)](https://youtu.be/bvGZYW2vPbw)
[![three.js](https://img.shields.io/badge/three.js-r187-black)](https://threejs.org/)
[![Green Shift Hacks](https://img.shields.io/badge/Devpost-Green%20Shift%20Hacks-003e54)](https://devpost.com/software/h-gok3qu)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

- **[Live demo](https://aivietnam-aio-felixdoit.github.io/shadecast/)**: runs in the browser, no install, no account, no API keys
- **[Demo video](https://youtu.be/bvGZYW2vPbw)**: 2 minutes 41 seconds
- **[Devpost submission](https://devpost.com/software/h-gok3qu)**: write-up and gallery
- Built from scratch during **Green Shift Hacks** (Devpost, December 2026)

## The problem

Cities, schools and volunteer groups plant trees every year, and most of them go wherever there is free space. But a tree's cooling value depends almost entirely on where it stands. A crown that shades a sun-baked west wall takes heat off an air conditioner all summer. The same tree a few metres away, in front of a wall that is already in shadow, saves close to nothing.

Space cooling uses about 10% of the world's electricity ([IEA, The Future of Cooling](https://www.iea.org/reports/the-future-of-cooling)), so this is not a small detail. The people choosing planting spots usually have no way to see the difference. Existing shade maps show where shade is today. They do not tell you which empty spot is worth a tree.

Intended users:

- City and ward tree officers choosing street-tree locations
- School and campus green teams with a fixed number of saplings
- Residents preparing a petition or a planting request for their street

## What it does

| Feature | Example |
|---|---|
| Load any street | Type an address, or pick Ho Chi Minh City, Phoenix, New Delhi or Seville. Buildings, roads and existing trees come from OpenStreetMap. |
| Yearly sun heat map | Every wall panel is coloured by how much direct sun it takes during hours above 26 °C in the last full year. |
| Find the best spots | One click picks the N best planting spots for a small, medium or large tree. On the Ho Chi Minh City block, 8 medium trees avoid an estimated **2,381 kWh** of AC electricity and **1.6 t CO₂** per year. |
| See why a spot works | Wall, roof and sidewalk panels whose sun is blocked by a new tree turn cyan. Click a tree in the list and the camera flies to the wall it shades. |
| Plant by hand | Hover anywhere: the tooltip shows that spot's yearly savings before you click. |
| Play the hottest day | Scrub or play through the hottest day of the year and watch the real shadows move. |
| Editable assumptions | AC efficiency, share of sun heat that becomes AC load, window ratio, glass SHGC, grid CO₂ factor and electricity price. Every number updates live. |
| Export | Download the plan as GeoJSON (lat/lon, size, kWh, kg CO₂ per tree), or copy a plain-text summary for an email or petition. |

<p align="center">
  <img src="docs/02-eight-best-spots.jpg" width="49%" alt="Eight best spots">
  <img src="docs/03-shaded-facade.jpg" width="49%" alt="Cyan panels show the sun each tree blocks">
</p>
<p align="center">
  <img src="docs/04-plant-by-hand.jpg" width="49%" alt="Hover preview while planting by hand">
  <img src="docs/07-phoenix.jpg" width="49%" alt="Phoenix with existing street trees">
</p>

## Environmental impact (judging criterion)

ShadeCast does not ask people to plant more trees. It makes each tree that gets planted do more. The benefit is avoided air-conditioning electricity, and the CO₂ from generating it, on top of the shade for people walking by.

**Results with default settings, 8 medium trees (11 m tall, 8.4 m crown):**

| Place | 8 trees picked by ShadeCast | 8 trees at random legal spots (expected) | Gain | Legal spots that save < 20 kWh/yr | kg CO₂ / yr avoided | Grid factor used |
|---|---|---|---|---|---|---|
| Ho Chi Minh City, District 3 | 2,381 kWh/yr | 702 kWh/yr | 3.4x | 26% of 535 | 1,621 | 0.681 (Viet Nam 2024) |
| Phoenix, Roosevelt | 2,126 kWh/yr | 662 kWh/yr | 3.2x | 23% of 409 | 793 | 0.373 (US eGRID 2022) |
| New Delhi, Lajpat Nagar | 1,521 kWh/yr | 431 kWh/yr | 3.5x | 41% of 459 | 1,202 | 0.79 (CEA FY2019-20) |
| Seville, San Bernardo | 1,830 kWh/yr | 432 kWh/yr | 4.2x | 37% of 265 | 866 | 0.473 (world avg, Ember 2024) |

"Random" is 8 times the mean saving of a single tree across every legal candidate spot in the study area, each scored on its own. That is generous to random planting, because random trees can also overlap each other's shade. The measurement script is described in [Evaluation](#evaluation).

Over a 20-year life, the Ho Chi Minh City plan adds up to about 32 t of CO₂ avoided, and around 28,700 m²·h of extra sidewalk shade per year during hours above 31 °C.

**Is the per-tree number believable?** US Forest Service studies report 40 to 300 kWh of avoided cooling per mature tree per year across US cities ([McPherson & Simpson](https://www.fs.usda.gov/psw/publications/mcpherson/psw_1996_mcpherson001_simpson.pdf)), and a measured Sacramento program found about 153 kWh per tree. With ShadeCast's defaults, the best spot in Phoenix scores 290 kWh, and the average legal spot scores 83 kWh. I set the default "sun heat that becomes AC load" (0.2) so that the best Phoenix spot lands inside that published range, and then used the same defaults everywhere.

## How it works

```mermaid
flowchart LR
  A[Address or preset] --> B[OpenStreetMap via Overpass<br/>buildings, roads, trees]
  A --> C[Open-Meteo archive<br/>8,760 hourly temperature + direct sun]
  C --> D[Sun positions per hour<br/>binned into ~100-170 sky patches,<br/>weighted by sun in hours >= 26 °C]
  B --> E[Wall, roof and sidewalk panels<br/>~7,000-10,000 per scene]
  D --> F[Web Worker: ray-cast every panel<br/>to every sky patch, blocked by<br/>buildings and existing trees]
  E --> F
  F --> G[Exposure table<br/>panel x sky patch]
  G --> H[Score a tree: rays through<br/>its crown ellipsoid]
  H --> I[Lazy greedy search<br/>over all candidate spots]
  I --> J[kWh = blocked sun x heat gain<br/>x AC share / COP<br/>CO₂ = kWh x grid factor]
```

1. **Scene** ([src/data.ts](src/data.ts)): buildings within 170 m are extruded from their OSM footprints. Height comes from `height` or `building:levels`; when both are missing, storeys are estimated from footprint size and the UI says what share was estimated.
2. **Sun and weather** ([src/data.ts](src/data.ts), [src/sun.ts](src/sun.ts)): for each of the 8,760 hours of the last full year, the sun position (SunCalc) is binned into a 10° x 7.5° sky patch. Each patch stores the direct-normal irradiance summed over cooling hours (≥ 26 °C) and the count of hot hours (≥ 31 °C).
3. **Exposure** ([src/model.worker.ts](src/model.worker.ts)): walls are split into 3 m x one-storey panels, roofs into 3.5 m squares, sidewalks into 4 m strips. Each panel casts a ray to each sky patch through a uniform grid of building edges (2D DDA). Existing OSM trees partly block rays.
4. **Tree scoring**: a crown is an ellipsoid with a density (share of direct sun it blocks, 0.7 to 0.85). A tree's value is the remaining sun it intercepts, so a second tree never gets credit for shade the first one already gives. An angular window test skips rays that cannot reach the crown.
5. **Search**: candidate spots are generated along both sides of every road and in open ground near buildings, away from walls, carriageways and existing trees. Because shading gains only shrink as trees are added, a lazy greedy search finds the N best spots in a few seconds.
6. **Energy**: indoor heat gain per m² of sunlit facade = WWR x SHGC + (1 - WWR) x α·U/h₀ (sol-air for the opaque part, α = 0.6, U = 2.0 W/m²K, h₀ = 17 W/m²K). Electricity = heat x share that becomes AC load / COP.
7. **Rendering** ([src/world.ts](src/world.ts)): three.js with real-time shadows from the actual sun position, and instanced panels for the heat map.

## What is real and what is estimated

| Part | Status |
|---|---|
| Building footprints, roads, existing trees | Real OpenStreetMap data |
| Hourly temperature and direct sun | Real Open-Meteo archive data for the last full year |
| Sun position for every hour | Computed (SunCalc) |
| Building heights | Real when tagged in OSM, otherwise estimated from footprint (shown in the UI) |
| Window ratio, glass, wall properties, AC share, COP | Assumptions, editable in the app |
| Tree crown sizes and density | Typical values for small, medium and large street trees, not species data |
| kWh and CO₂ results | Model estimates, not metered |

## Run it locally

Requires Node.js 20+ (tested with 22.23).

```bash
git clone https://github.com/AIVIETNAM-AIO-felixdoit/shadecast.git
cd shadecast
npm install
npm run dev          # http://localhost:5173
npm run build        # production build in dist/
npm run presets      # optional: refetch the cached demo cities from OSM + Open-Meteo
```

No `.env` and no API keys. The four demo cities are cached in `public/presets/` so the demo loads even if Overpass is busy. Searching a new place calls Nominatim, Overpass and Open-Meteo directly from the browser.

URL option: `?city=hcmc|phoenix|delhi|seville` opens a preset directly.

## Evaluation

The results table was produced against the production build:

1. Load each preset and wait for the model to finish.
2. Score a single medium tree at every candidate spot on its own (worker `preview` message) and record the kWh.
3. Reset, press "Find the best 8 spots", and read the total.

Timing on a laptop (Chrome, no GPU acceleration needed for the model): the exposure model takes about 1 to 8 seconds per scene (7,000 to 9,400 panels, 290k to 740k panel-sun pairs), and finding 8 spots takes a few seconds.

## Error handling

| Problem | Cause | What ShadeCast does |
|---|---|---|
| Overpass returns 429/502 | Public server busy | Tries three Overpass mirrors in turn; demo cities load from the local cache |
| Place has no mapped buildings | OSM coverage gap | Shows "No buildings mapped here" instead of an empty scene |
| Map or weather service unreachable | Network | Shows a clear message and keeps the current scene |
| Click on a building, road or too close to a wall or tree | Invalid spot | Spot is refused and the ghost tree turns red |
| Missing heights in OSM | Common outside Europe | Heights estimated, share of estimated buildings shown under the impact panel |

## Limitations

- Direct sun only. Diffuse sky light, evapotranspiration cooling and wind effects are ignored, so cooling from trees is probably undercounted on cloudy days and overcounted where walls are already well insulated or shaded by awnings.
- Heating penalties are ignored. Fine for hot climates; in cities with cold winters, a tree south of a house can raise heating use.
- No thermal mass: heat through walls is counted in the same hour it arrives.
- Building heights are often estimated, and interior use (offices, homes, empty) is unknown.
- Trees are drawn at mature size. A sapling needs years to give this shade.
- Planting spots do not know about underground utilities, overhead wires or sidewalk width. Treat the output as a shortlist to check on site.
- Not validated against metered building data. The defaults are matched to published US studies, not measured in Ho Chi Minh City.

## Built with

TypeScript, Vite, three.js, SunCalc, Web Workers, OpenStreetMap (Overpass API, Nominatim), Open-Meteo Historical Weather API, GitHub Pages.

## Data, libraries and licenses

- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL
- Weather data by [Open-Meteo.com](https://open-meteo.com/), CC BY 4.0
- [three.js](https://github.com/mrdoob/three.js) (MIT), [SunCalc](https://github.com/mourner/suncalc) (BSD-2-Clause), [Vite](https://vitejs.dev/) (MIT)
- Fonts: Fraunces, Inter, JetBrains Mono (SIL Open Font License, via Google Fonts)
- Grid factors: Viet Nam 0.681 kg CO₂e/kWh for 2024 ([Viet Nam News](https://vietnamnews.vn/environment/1716087/study-shows-coal-power-dominant-as-viet-nam-s-grid-emissions-climbed-in-2024.html)), US 823.1 lb/MWh ([EPA eGRID2022](https://www.epa.gov/system/files/documents/2024-01/egrid2022_summary_tables.pdf)), India 0.79 t/MWh FY2019-20 ([CEA](https://cea.nic.in/)), world 473 g/kWh ([Ember Global Electricity Review 2025](https://ember-energy.org/latest-insights/global-electricity-review-2025/global-electricity-trends/))

ShadeCast's own code is released under the [MIT License](LICENSE).
