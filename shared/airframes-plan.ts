// Pure plan-ring → raster-space math: fit (bbox + uniform scale + padding),
// projection (y-flip so the nose, +y in meters, points up on screen), and
// path serialization. Shared by the canvas rasterizer (src/map/
// airframes-icons.ts) and the server-side catalog SVG (server/
// icons-catalog.ts) so what Node tests is exactly what draws.
//
// Rings come from shared/airframes-gen.ts in fixed part order (fuselage →
// wing → tail → fins → nacelles → rotordome); every ring fills independently
// (nonzero fill within one simple polygon), so only the order ever matters.

export interface PlanFit {
  /** meters → pixels */
  scale: number;
  /** screen x of model x=0 */
  ox: number;
  /** screen y of model y=0 (screen y = oy − model y × scale) */
  oy: number;
}

/** Uniform fit of all rings into a `size`-px box with `padFrac` padding per
 *  side, bbox-centered. Degenerate (empty) input fits at scale 1. */
export function fitPlanRings(rings: Float32Array[], size: number, padFrac = 0.04): PlanFit {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rings) {
    for (let i = 0; i + 1 < r.length; i += 2) {
      if (r[i] < minX) minX = r[i];
      if (r[i] > maxX) maxX = r[i];
      if (r[i + 1] < minY) minY = r[i + 1];
      if (r[i + 1] > maxY) maxY = r[i + 1];
    }
  }
  if (!Number.isFinite(minX)) return { scale: 1, ox: size / 2, oy: size / 2 };
  const w = maxX - minX;
  const h = maxY - minY;
  const inner = size * (1 - 2 * padFrac);
  const scale = w <= 0 && h <= 0 ? 1 : Math.min(w > 0 ? inner / w : Infinity, h > 0 ? inner / h : Infinity);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return { scale, ox: size / 2 - cx * scale, oy: size / 2 + cy * scale };
}

/** Ring → screen coords [x0, y0, x1, y1, …] under the fit (nose up). */
export function projectRing(ring: Float32Array, fit: PlanFit): number[] {
  const pts: number[] = new Array(ring.length);
  for (let i = 0; i + 1 < ring.length; i += 2) {
    pts[i] = fit.ox + ring[i] * fit.scale;
    pts[i + 1] = fit.oy - ring[i + 1] * fit.scale;
  }
  return pts;
}

/** Closed SVG path for projected points (`Z` closes the ring). */
export function ringPathD(pts: number[]): string {
  let d = `M ${pts[0].toFixed(3)} ${pts[1].toFixed(3)}`;
  for (let i = 2; i + 1 < pts.length; i += 2) d += ` L ${pts[i].toFixed(3)} ${pts[i + 1].toFixed(3)}`;
  return `${d} Z`;
}
