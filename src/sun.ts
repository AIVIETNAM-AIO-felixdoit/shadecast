import * as SunCalc from 'suncalc';

/** Sun position as a unit vector in local ENU (x east, y north, z up). suncalc v2 returns degrees, azimuth clockwise from north. */
export function sunVec(date: Date, lat: number, lon: number) {
  const p = SunCalc.getPosition(date, lat, lon) as unknown as { azimuth: number; altitude: number };
  const alt = (p.altitude * Math.PI) / 180;
  const az = (p.azimuth * Math.PI) / 180;
  const ca = Math.cos(alt);
  return { alt, az, e: Math.sin(az) * ca, n: Math.cos(az) * ca, u: Math.sin(alt) };
}
