export type Domain = "air" | "sea";

export type CraftKind =
  | "commercial"
  | "business"
  | "military"
  | "general"
  | "cargo"
  | "tanker"
  | "passenger"
  | "military_vessel"
  | "fishing"
  | "sailing"
  | "pleasure"
  | "tug_work"
  | "service"
  | "other";

export type AirKind = Extract<CraftKind, "commercial" | "business" | "military" | "general">;

export interface Craft {
  id: string;
  domain: Domain;
  kind: CraftKind;
  // MapLibre icon image name. Air: shape family resolved server-side
  // (server/icons.ts); sea: kind name (1:1). Optional — old history
  // snapshots and runs without an FAA provider leave it unset, and the
  // client falls back (src/data/features.ts).
  icon?: string;
  // Composite provenance: which feed currently wins this id's position
  // (multi-source composer, spec 2026-12-08 §2). Purely informational —
  // renderers must not branch on it.
  src?: string;
  lat: number;
  lon: number;
  speed: number | null;
  heading: number | null;
  // air (OpenSky)
  callsign?: string;
  altitude?: number | null;
  verticalRate?: number | null;
  squawk?: string | null;
  onGround?: boolean;
  spi?: boolean;
  originCountry?: string;
  // sea (aisstream.io)
  shipName?: string;
  imo?: number | null;
  callSign?: string;
  destination?: string;
  navStatus?: number | null;
  aisType?: number | null;
  updatedAt: number;
  stale: boolean;
}

export interface KindMeta {
  label: string;
  domain: Domain;
  icon: string; // MapLibre image name — sea: === kind, 1:1; air: fallback family (see KIND_FALLBACK_ICON)
  color: string; // fallback dot color
}

export const KINDS: Record<CraftKind, KindMeta> = {
  // color = the kind's default MAP ICON color (the color picker resets to
  // it). commercial #ffd500 and general #90a4ae were re-ruled 2026-11-06;
  // the rest are the pre-pick family/sea fills.
  commercial: { label: "Commercial", domain: "air", icon: "narrowbody", color: "#ffd500" },
  business: { label: "Business", domain: "air", icon: "bizjet", color: "#81d4fa" },
  military: { label: "Military", domain: "air", icon: "fighter", color: "#ef5350" },
  general: { label: "General", domain: "air", icon: "piston", color: "#90a4ae" },
  cargo: { label: "Cargo", domain: "sea", icon: "cargo", color: "#ffb74d" },
  tanker: { label: "Tanker", domain: "sea", icon: "tanker", color: "#ff8a65" },
  passenger: { label: "Passenger", domain: "sea", icon: "passenger", color: "#4dd0e1" },
  military_vessel: { label: "Military", domain: "sea", icon: "military_vessel", color: "#e57373" },
  fishing: { label: "Fishing", domain: "sea", icon: "fishing", color: "#aed581" },
  sailing: { label: "Sailing", domain: "sea", icon: "sailing", color: "#ba68c8" },
  pleasure: { label: "Pleasure", domain: "sea", icon: "pleasure", color: "#f06292" },
  tug_work: { label: "Tug / Work", domain: "sea", icon: "tug_work", color: "#fff176" },
  service: { label: "Service", domain: "sea", icon: "service", color: "#a1887f" },
  other: { label: "Other", domain: "sea", icon: "other", color: "#b0bec5" },
};

export const AIR_KINDS: CraftKind[] = ["commercial", "business", "military", "general"];
export const SEA_KINDS: CraftKind[] = [
  "cargo",
  "tanker",
  "passenger",
  "military_vessel",
  "fishing",
  "sailing",
  "pleasure",
  "tug_work",
  "service",
  "other",
];

// Icon fallback when no model data exists (all non-US air, SPI-only
// military, unknown codes): kind → shape family.
export const KIND_FALLBACK_ICON: Record<AirKind, string> = {
  commercial: "narrowbody",
  business: "bizjet",
  military: "fighter",
  general: "piston",
};

// Legacy icon-pack name prefixes. The pack runtime is retired (wave 25) —
// these spellings only appear in replay-snapshot `icon` values, which
// airframeKeyFromIcon collapses to the procedural airframe key.
export const PACK_NAME_PREFIXES = ["pw:", "rk:", "pd:"] as const;
export function isPackIconName(name: string): boolean {
  return PACK_NAME_PREFIXES.some((p) => name.startsWith(p));
}

// Procedural airframe icons (shared/airframes.ts): the air icon-image value
// is `af:<airframe key>` — a type key or a family name. The pack prefixes
// above stay resolvable: history snapshots predate this wave and carry them.
export const AF_PREFIX = "af:";
export const isAirframeIconName = (name: string): boolean => name.startsWith(AF_PREFIX);
export const afIconName = (base: string): string =>
  base.startsWith(AF_PREFIX) ? base : AF_PREFIX + base;
/** The airframe key an air icon value names: strips the `af:` namespace and
 *  the legacy pack prefixes; bare family names pass through. */
export function airframeKeyFromIcon(icon: string): string {
  if (icon.startsWith(AF_PREFIX)) return icon.slice(AF_PREFIX.length);
  for (const p of PACK_NAME_PREFIXES) {
    if (icon.startsWith(p)) return icon.slice(p.length);
  }
  return icon;
}

// Map icons are pre-rasterized with color baked in, so a per-category color
// cannot repaint an existing registration — the color travels in the image
// NAME. One silhouette base can serve two kinds at different colors
// (military C-21 and civil 737 → the same 737-700 art), which is why the
// key is per (base, color), not per kind.
export function colorKey(name: string, hex: string): string {
  return `${name}@${hex}`;
}
export function parseColorKey(key: string): { name: string; hex: string | null } {
  const i = key.lastIndexOf("@");
  if (i === -1) return { name: key, hex: null };
  const name = key.slice(0, i);
  const hex = key.slice(i + 1);
  if (name === "" || !/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`bad color key: ${key}`);
  return { name, hex };
}
