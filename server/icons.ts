import type { AirKind } from "../shared/craft.js";
import { KIND_FALLBACK_ICON, afIconName } from "../shared/craft.js";
import { AIRFRAME_FAMILIES, airframeFor, type AirframeFamily } from "../shared/airframes.js";
import { CIVIL_RULES, MILITARY_RULES } from "./icon-tables.js";

/** Status-frame `icons` block. The pack is retired (wave 25); the server
 *  answers a constant `absent` — the type survives so the frame shape and
 *  the client mirror (src/data/ws.ts) stay pinned. */
export interface IconStatus {
  state: "ready" | "downloading" | "failed" | "absent";
  count: number;
  updatedAt: number | null;
  lastError: string | null;
}

export const AIR_FAMILY_ICONS = AIRFRAME_FAMILIES;
export type AirFamilyIcon = AirframeFamily;

export interface ResolveAirIconArgs {
  kind: AirKind; // typed to the air union — sea kinds cannot be passed
  callsign?: string | null;
  faaModel?: string | null; // FaaRecord.model, e.g. "737-8DR"
  faaMfr?: string | null; // FaaRecord.mfr, e.g. "BOEING"
}

/** Uppercase, strip spaces and hyphens (737-8DR → 7378DR, FALCON XP → FALCONXP). */
export function normalizeModel(v: string | null | undefined): string {
  return (v ?? "").toUpperCase().replace(/[\s-]/g, "");
}

const normMfr = (v: string | null | undefined): string => (v ?? "").toUpperCase();

/**
 * A table entry → `af:` image name: the entry's pack name (which carries the
 * airframe type key the procedural table is keyed by) when a spec exists for
 * it, else the entry's family. The procedural renderer needs no download —
 * the spec table IS the availability set.
 */
function resolveRule(rule: { pack?: string; family: string }): string {
  if (rule.pack !== undefined) {
    const key = rule.pack.slice(rule.pack.indexOf(":") + 1);
    if (airframeFor(key)) return afIconName(key);
  }
  return afIconName(rule.family);
}

// The military callsign table and the ordered FAA model table live in
// server/icon-tables.ts (MILITARY_RULES / CIVIL_RULES) — moved there in the
// icon-pack work so pack-name curation sits with the table data.

function militaryIcon(callsign: string | null | undefined): string {
  const cs = (callsign ?? "").toUpperCase();
  for (const r of MILITARY_RULES) if (r.re.test(cs)) return resolveRule(r);
  return afIconName("fighter");
}

/**
 * Resolve the MapLibre icon image name for an aircraft: always `af:`
 * namespaced — the matched entry's airframe key, or the kind's family.
 * Order: military kind → callsign table; civil → FAA model table; then
 * kind fallback.
 */
export function resolveAirIcon(args: ResolveAirIconArgs): string {
  const { kind, callsign, faaModel, faaMfr } = args;
  if (kind === "military") return militaryIcon(callsign);
  const model = normalizeModel(faaModel);
  if (model !== "") {
    const mfr = normMfr(faaMfr);
    for (const r of CIVIL_RULES) {
      if ((r.mfr === undefined || r.mfr.some((f) => mfr.includes(f))) && r.re.test(model)) {
        return resolveRule(r);
      }
    }
  }
  return afIconName(KIND_FALLBACK_ICON[kind]);
}
