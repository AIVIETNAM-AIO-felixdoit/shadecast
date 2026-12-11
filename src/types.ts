// Shared types. Model space is local ENU in metres: x = east, y = north, z = up.

export interface Building {
  id: number;
  ring: [number, number][]; // CCW, not closed
  height: number;
  heightEstimated: boolean;
}

export interface Road {
  id: number;
  pts: [number, number][];
  width: number;
  kind: string;
}

export interface TreeSpec {
  /** crown horizontal radius (m) */
  r: number;
  /** crown vertical half-height (m) */
  rv: number;
  /** crown centre height (m) */
  hc: number;
  /** share of direct sun blocked by the crown, 0..1 */
  density: number;
}

export interface Tree extends TreeSpec {
  id: number;
  x: number;
  y: number;
  existing?: boolean;
}

export interface SunBin {
  /** unit vector pointing to the sun (ENU) */
  d: [number, number, number];
  /** sum of direct-normal irradiance over cooling hours in this bin (Wh/m^2 per year) */
  wCool: number;
  /** number of hot hours (T >= hot threshold) in this bin (h per year) */
  wHot: number;
}

export interface Scene {
  name: string;
  lat: number;
  lon: number;
  countryCode?: string;
  buildings: Building[];
  roads: Road[];
  trees: Tree[];
}

export interface Climate {
  year: number;
  utcOffset: number;
  /** epoch ms (UTC) for each hour */
  time: number[];
  temp: number[];
  dni: number[];
  hottestDay: string; // YYYY-MM-DD local
  coolingHours: number;
  hotHours: number;
}

export const SampleKind = { Wall: 0, Roof: 1, Walk: 2 } as const;

export interface SampleInfo {
  /** packed per sample: x,y,z,nx,ny,nz,w,h */
  geom: Float32Array;
  kind: Uint8Array;
  area: Float32Array;
  /** baseline exposure per sample (Wh/yr geometric, or m2*h for walk) */
  base: Float32Array;
}

export interface Candidate {
  x: number;
  y: number;
}

export interface Gains {
  wall: number; // fraction of incident solar on facade that becomes indoor heat
  roof: number;
}

export interface TreeResult {
  id: number;
  wall: number; // Wh/yr geometric sun blocked on walls
  roof: number;
  walk: number; // m2*h hot-hour shade added on sidewalks
}
