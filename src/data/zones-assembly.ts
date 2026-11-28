import { clampZonesBoost, type ZonesCfg } from "../ui/zones-cfg.js";
import { isValidBox, type Region, type RegionBox } from "./regions.js";
import { AIS_SECTIONS_MAX, type ZonesConfigV2Wire, type ZonesSectionWire } from "./ws.js";

// zones.config v2 assembly (spec 2026-11-27 §E): the single pure source of
// the wire config — auto knobs pass through verbatim, sections come from the
// user's boosted ADS-B regions. main.ts calls it on every change and on
// every socket open.

// Wire cap (spec §D): more boosted sections than this cannot be funded from
// the surplus anyway.
export const ZONES_MAX_SECTIONS = 6;

export function buildZonesConfig(regions: Region[], cfg: ZonesCfg): ZonesConfigV2Wire {
  const sections: ZonesSectionWire[] = [];
  for (const r of regions) {
    if (sections.length >= ZONES_MAX_SECTIONS) break;
    // AIS is a push feed — there is no poll to fund, so AIS sections never
    // reach the wire (the server would poll them pointlessly otherwise).
    if (r.kind !== "adsb" || !r.boost?.enabled || !isValidBox(r.b)) continue;
    sections.push({
      id: r.id,
      kinds: r.boost.kinds,
      boostMs: clampZonesBoost(r.boost.boostMs),
      b: r.b,
    });
  }
  return { kinds: cfg.kinds, boostMs: cfg.boostMs, auto: cfg.auto, sections };
}

const boxArea = (b: RegionBox): number => (b[1][0] - b[0][0]) * (b[1][1] - b[0][1]);

/**
 * ais.sections assembly (spec 2026-11-28 §C): the drawn AIS boxes aiming the
 * aiscast home tile. Largest-area-first so the wire cap keeps the boxes the
 * home slot actually wants; Array#sort is stable, so area ties keep creation
 * order. Only valid AIS boxes ship — ADS-B boxes never touch the AIS feed.
 */
export function buildAisSections(regions: Region[]): RegionBox[] {
  const boxes = regions.filter((r) => r.kind === "ais" && isValidBox(r.b)).map((r) => r.b);
  boxes.sort((a, b) => boxArea(b) - boxArea(a));
  return boxes.slice(0, AIS_SECTIONS_MAX);
}
