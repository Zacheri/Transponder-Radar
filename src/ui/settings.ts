import { GB } from "../../shared/limits.js";
import { creditsPerDay } from "../../shared/credits.js";
import { AIR_KINDS, KINDS } from "../../shared/craft.js";
import type { AirKind, CraftKind } from "../../shared/craft.js";
import {
  clampSatelliteBlend,
  isBasemapChoice,
  isSatelliteChoice,
  isPatchChoice,
  shiftIsoDate,
  todayIso,
  type BasemapChoice,
  type SatelliteDateHint,
} from "../data/basemap-cfg.js";
import { EXAG_MAX, EXAG_MIN } from "../data/air3d-cfg.js";
import { ICON_SCALE_MAX, ICON_SCALE_MIN, ICON_SCALE_STEP } from "../data/airframe-cfg.js";
import { MAP_LOD_MAX } from "../data/lod-cfg.js";
import {
  AUTO_CREATE_MAX,
  AUTO_CREATE_MIN,
  clampZonesBoost,
  ZONES_BOOST_DEFAULT_MS,
  ZONES_BOOST_MAX_MS,
  ZONES_BOOST_MIN_MS,
  type ZonesCfg,
} from "./zones-cfg.js";
import {
  REGION_COLORS,
  REGION_KINDS,
  regionLabel,
  sizeDeg,
  type Region,
  type RegionBoost,
  type RegionKind,
} from "../data/regions.js";
import type { Pin } from "../data/ws.js";
import type { QuickSettingsPatch } from "./quicksettings.js";
import { formatBytes, formatPinRange } from "./format.js";

const TAB_KEY = "radar.settingsTab";
const PARK_TEXT = "Park AIS fill tile here";
const PARK_TEXT_NOKEY = "Needs AISCAST_API_KEY";
// Date-row copy (exported: the quick settings menu renders the same rows and
// must never drift from these labels/hints).
export const DATE_LABEL = "Satellite date";
export const DATE_LABEL_NO_IMAGERY = "Satellite date (no imagery for this date)";
export const DATE_LABEL_NO_DATA = "Satellite date (no satellite imagery available yet)";
export const DATE_LABEL_HINT_DEFAULT =
  "NASA imagery for the current day fills in through the day — yesterday is the newest complete day.";
export const DATE_LABEL_NO_IMAGERY_HINT =
  "No satellite imagery is published for this date. Pick another date, or reload once NASA publishes it.";
export const DATE_LABEL_SWITCHED_HINT =
  "This day is published later; the newest real imagery is shown automatically.";
export const DATE_LABEL_NO_DATA_HINT =
  "No satellite imagery is published for any recent day — check back later.";
// Intra-day slices (2026-12-08): the effective date is TODAY — honest copy
// while it grows (the hint kinds win over this note; see syncDateLabel).
export const DATE_LABEL_TODAY = "Satellite date (fills in through the day)";
// Patch-view stale note (wave 27-B): the last stitch that painted from the
// stale fallback day. Exact text is a contract shared with quicksettings.
export const PATCH_STALE_NOTE = (date: string): string => `stale \u2014 ${date}`;
export const DATE_LABEL_TODAY_HINT =
  "Today's imagery grows as satellite passes arrive — use Update imagery to fetch the newest slices.";
// Aircraft icon-size row (exported: the quick settings menu renders the same
// label and must never drift).
export const ICON_SCALE_LABEL = "Icon size";
export const AIR_MESH3D_LABEL = "Aircraft 3D models";
export const LABELS_ONLY_LABEL = "Labels only";
export const LABELS_ONLY_HINT =
  "Hide craft icons and show only their labels — declutter the map at the cost of silhouettes.";
export const WORLD_LOCK_LABEL = "World-locked icons";
export const WORLD_LOCK_HINT =
  "Icons become real-world objects: one fixed size on the ground, growing as you zoom in. Off keeps them a constant size on screen.";

// Map-detail (LOD) rows (wave 27, exported: the quick settings menu renders
// the same rows and must never drift). The readout spelling lives here for
// the same reason.
export const MAP_LOD_LABEL = "Map detail";
export const LOD_STREAM_LABEL = "Stream at this detail";
export const LOD_DEEP_LABEL = "Pre-warm deeper zooms";
export const LOD_RASTER_NOTE = "Vector basemaps always render at full detail.";

export function lodValueText(n: number): string {
  return n > 0 ? `+${n} stages coarse` : "Full detail";
}

// Exported for the quick settings menu (same options, same order).
export const BASEMAP_OPTIONS: Array<[BasemapChoice, string]> = [
  ["carto", "Dark — CARTO"],
  ["openfreemap", "Dark — OpenFreeMap"],
  ["gibs", "Satellite — true color (NASA GIBS)"],
  ["cloudless", "Satellite — cloudless (Sentinel-2)"],
  ["esri", "Satellite — Esri (street level)"],
  ["usgs", "Satellite — USGS (US, street level)"],
  ["patch-latest", "Satellite — patchwork: newest verified"],
  ["patch-best", "Satellite — patchwork: highest resolution"],
];

// GIBS true-color products (wave 21 routes, picker UI wave 22 2026-12-09:
// product gaps are routine — pick the healthy sensor without leaving the
// map). Literal union mirrors map/basemap.ts SatProduct (kept structural so
// this UI module never imports maplibre).
export type SatProductChoice = "gibs" | "gibs-aqua" | "gibs-noaa20";
export const SATELLITE_PRODUCT_OPTIONS: Array<[SatProductChoice, string]> = [
  ["gibs-aqua", "Aqua MODIS (250 m)"],
  ["gibs-noaa20", "NOAA20 VIIRS (750 m)"],
  ["gibs", "Terra MODIS (250 m, legacy)"],
];
export function isSatProductChoice(v: string): v is SatProductChoice {
  return SATELLITE_PRODUCT_OPTIONS.some(([p]) => p === v);
}

// API keys (Data tab, 2026-12-09): one row per key the server's
// /settings/keys routes manage (names must match server/keys.ts). The link
// is the page where the key is signed up for and acquired.
export const API_KEY_ROWS: { name: string; label: string; url: string }[] = [
  { name: "OPENSKY_CLIENT_ID", label: "OpenSky client ID (aircraft feed)", url: "https://opensky-network.org/my-opensky/account" },
  { name: "OPENSKY_CLIENT_SECRET", label: "OpenSky client secret (aircraft feed)", url: "https://opensky-network.org/my-opensky/account" },
  { name: "AISSTREAM_API_KEY", label: "aisstream.io (primary ships feed)", url: "https://aisstream.io" },
  { name: "AISCAST_API_KEY", label: "ais.openwaters.io (ships fill feed)", url: "https://ais.openwaters.io" },
  { name: "CARTO_API_KEY", label: "Carto basemaps (label overlay)", url: "https://carto.com/basemaps/apikey" },
  { name: "ADSBLOL_API_KEY", label: "adsb.lol (aircraft fill feed)", url: "https://adsb.lol/mmb" },
];

// Tabbed dialog: every control lives in exactly one pane (panes are
// display:none, never lazy-created, so refs — and setStats pushes — stay
// live while a tab or the whole modal is closed).
const TABS = [
  { id: "map", label: "Map" },
  { id: "filters", label: "Filters" },
  { id: "feeds", label: "Feeds" },
  { id: "boost", label: "Boost" },
  { id: "sections", label: "Sections" },
  { id: "data", label: "Data" },
] as const;
type TabId = (typeof TABS)[number]["id"];

// shared/craft declares AIR_KINDS as CraftKind[] (the filter drawer owns
// that typing); the members are air-only, narrowed here for RegionBoost.
const AIR_ONLY = AIR_KINDS as AirKind[];

export interface SettingsStats {
  storageCapGb: number;
  ramCacheGb: number;
  cacheUsedBytes: number;
  usedBytes: number;
  pinnedBytes: number;
  pins: Pin[];
  homeRegion?: { lat: number; lon: number } | null;
  // Server-sourced truth: false → the fill feed has no AISCAST key.
  // Undefined (legacy status frames) is treated as enabled.
  secondaryEnabled?: boolean;
  // BoostStatus v2 creditsToday (spec 2026-11-27 §C, memory-only). Undefined
  // until the T2 server ships → the "Y cr today" group readout stays hidden.
  boostCreditsToday?: number;
  // Raw source journal census (wave 22); undefined → the Data-tab line hides.
  journal?: { bytes: number; files: number };
  // Patch-view stale truth (wave 27-B): status tiles.patch.staleDate — the
  // date the last stitch painted from the stale fallback. Null/undefined →
  // the date row shows no note.
  patchStaleDate?: string | null;
}

export interface SettingsApi {
  setStats: (s: SettingsStats) => void;
  setRegions: (regions: Region[]) => void;
  setRegionArmed: (kind: RegionKind | null) => void;
  // Ids of sections the server is polling right now (status.hotzones manual
  // entries); renders as the active/idle badge in expanded boost editors.
  setRegionActivity: (ids: Set<string>) => void;
  // Re-arm the satellite-date input's committed baseline from outside
  // (main's corrupt→today heal); never emits.
  setSatelliteDate: (iso: string) => void;
  // Mirror the effective GIBS product after an external change (boot heal /
  // watchdog product swap); never emits.
  setSatelliteProduct: (p: SatProductChoice) => void;
  // Boot-probe verdict on the effective satellite date (fix wave 2026-12-05):
  // drives the date row's label and the placeholder hint's Use button; never
  // emits.
  setSatelliteDateHint: (hint: SatelliteDateHint) => void;
  // Pushed from main on every projection change (wave 15 R3): mercator
  // disables the 3D rows with the honest hint; never emits.
  setGlobe: (on: boolean) => void;
  // Mirrors a self-disable into the checkbox without persisting (R5
  // restore: the stored wish survives); never emits.
  setAir3dChecked: (on: boolean) => void;
  // Same mirror for the wave 25 mesh hatch's checkbox; never emits.
  setAirMesh3dChecked: (on: boolean) => void;
  feedRates: HTMLElement;
  /** Filters tab pane contents host — main mounts createFilters here. */
  filtersHost: HTMLElement;
  // Modal chrome: the control-row gear toggles; Escape/scrim/× close() via
  // the same seam. isOpen drives aria-pressed through onVisibility.
  open: () => void;
  close: () => void;
  toggle: () => void;
  isOpen: () => boolean;
}

function debouncedNumber(input: HTMLInputElement, apply: (n: number) => void): (sent: number) => void {
  let timer: number | null = null;
  let lastSent: number | null = null;
  input.addEventListener("input", () => {
    if (timer != null) clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      const v = Number(input.value);
      if (input.value === "" || !Number.isFinite(v) || v === lastSent) return;
      lastSent = v;
      apply(v);
    }, 500);
  });
  // Hook for values pushed in from outside; records them as sent so they aren't re-sent.
  return (sent) => {
    lastSent = sent;
  };
}

/**
 * Typed-number inputs commit on Enter only — an input listener posting
 * debounced keystrokes applies half-typed values (user report: it "applied
 * the first digit"). Escape and blur restore the committed value; the display
 * reformats only on a committed Enter. The returned hook records values
 * pushed in from outside (status echo) as the committed baseline.
 */
function commitOnEnter(input: HTMLInputElement, apply: (n: number) => void): (sent: number) => void {
  let committed: number | null = null;
  const restore = (): void => {
    if (committed != null) input.value = String(committed);
  };
  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      restore();
      return;
    }
    if (e.key !== "Enter") return;
    const v = Number(input.value);
    if (input.value === "" || !Number.isFinite(v)) return;
    committed = v;
    input.value = String(v);
    apply(v);
  });
  input.addEventListener("blur", restore);
  return (sent) => {
    committed = sent;
  };
}

export function createSettings(
  root: HTMLElement,
  opts: {
    update: (patch: { storageCapGb?: number; ramCacheGb?: number }) => void;
    removePin: (id: string) => void;
    parkHome: () => void;
    clearHome: () => void;
    motionOn: boolean;
    setMotion: (on: boolean) => void;
    // Icon size (50–500 %): boot value + change sink (main owns persistence
    // and the setLayoutProperty; the row only edits).
    iconScaleInitial: number;
    setIconScale: (v: number) => void;
    // World-locked icons (radar.iconSizeMode): the flat curve and the 3D
    // bake both switch meters reference. Boot value + change sink.
    iconSizeMode: "screen" | "world";
    setIconSizeMode: (mode: "screen" | "world") => void;
    // 3D altitude view (wave 15 §C): boot values + change sinks (main owns
    // persistence and the apply glue). Exaggeration is "auto" (zoom-driven)
    // or a manual 1–20. globeInitial seeds the mercator-disabled posture;
    // live flips arrive via setGlobe.
    air3dOn: boolean;
    setAir3d: (on: boolean) => void;
    air3dExag: "auto" | number;
    setAir3dExag: (v: "auto" | number) => void;
    // Aircraft 3D models (wave 25, radar.airMesh3d): globe-only hatch that
    // swaps the globe's air icons for procedural meshes (rasters below the
    // LOD size); boot value + change sink, main owns persistence.
    airMesh3dOn: boolean;
    setAirMesh3d: (on: boolean) => void;
    // Labels only (radar.labelsOnly): hide the craft icons (flat and 3D),
    // keep their text labels. Boot value + change sink; main owns persistence.
    labelsOnlyOn: boolean;
    setLabelsOnly: (on: boolean) => void;
    // Map detail (LOD, wave 27): stages of raster render detail to give up
    // (0 = Full detail), stream-only-at-the-cap, and the eager deep warm.
    // Boot values + change sinks; main owns persistence.
    mapLodInitial: number;
    setMapLod: (n: number) => void;
    lodStreamOn: boolean;
    setLodStream: (on: boolean) => void;
    lodDeepOn: boolean;
    setLodDeep: (on: boolean) => void;
    globeInitial: boolean;
    onArmRegion: (kind: RegionKind | null) => void;
    removeRegion: (id: string) => void;
    // Traffic boost (spec 2026-11-27 §F): boot value for the auto controls,
    // the live-config getter (emits merge their own fields onto it so the
    // filters drawer's kinds — or anything edited elsewhere — survive), and
    // the change sink (main persists + re-sends zones.config).
    zonesInitial: ZonesCfg;
    getZones: () => ZonesCfg;
    onZonesChange: (cfg: ZonesCfg) => void;
    // One section's boost edited in its row editor; null clears the boost.
    onRegionBoost: (id: string, boost: RegionBoost | null) => void;
    // Activation-kind checkbox tint (filters' accentColor idiom); optional —
    // absent renders untinted.
    kindColor?: (kind: CraftKind) => string;
    // Map display (spec 2026-11-30 §C): basemap choice + the satellite date
    // and blend settings. The drawer owns only rows; persistence and map
    // application are main's (single-source idiom).
    basemapInitial: BasemapChoice;
    onBasemapChange: (choice: BasemapChoice) => void;
    satelliteDateInitial: string; // ISO YYYY-MM-DD (already normalized)
    onSatelliteDate: (iso: string) => void;
    // GIBS product picker (wave 22): the sensor behind the true-color tiles.
    satelliteProductInitial?: SatProductChoice;
    onSatelliteProduct?: (p: SatProductChoice) => void;
    // "Update imagery" on the date row (intra-day slices, 2026-12-08): main
    // fetches GET /tiles/refresh/<product>/<date>, clears that pair's probe
    // cache and rebuilds the satellite source through the sanctioned path.
    // A rejection (offline) only costs the button a brief disabled flash.
    updateImagery: () => Promise<void>;
    blendInitial: number; // 0–100
    onBlend: (blend: number) => void;
    // Satellite blend (0–100): 100 = pure satellite; below it the transparent
    // label overlay rides at (100 − blend) % over the imagery. The slider is
    // live only while a satellite basemap is picked (drawer honesty, fix wave
    // 2026-12-01). False → there are no label tiles to overlay (spec §F4): it
    // stays disabled at 100 (pure satellite) even then. Absent → available.
    cartoAvailable?: boolean;
    // The boot heal's verdict on the effective satellite date (fix wave
    // 2026-12-05): labels the date row honestly — a swapped explicit wish,
    // a placeholder day with a one-click way out, or nothing published yet.
    satelliteDateHint?: SatelliteDateHint;
    // Fires on every open/close (including Escape/scrim), so the gear can
    // keep aria-pressed honest without owning the dialog.
    onVisibility?: (open: boolean) => void;
    // API keys (Data tab, 2026-12-09): presence + write seams — main owns
    // the /settings/keys fetches; values never ride the GET (booleans only)
    // and the component stores nothing. loadKeys runs once at boot, not
    // every open.
    loadKeys: () => Promise<Record<string, boolean>>;
    saveKey: (name: string, value: string) => Promise<void>;
    // Quick settings menu: called once at build with this modal's mirror
    // callback — main invokes it when a quick-menu row changes; the fields
    // apply here WITHOUT emitting (no echo loop; main owns the single source).
    onQuickSettingsChange?: (apply: (patch: QuickSettingsPatch) => void) => void;
  },
): SettingsApi {
  // Modal chrome: a scrim (click = close) around a centered role=dialog.
  const scrim = document.createElement("div");
  scrim.className = "settings-scrim";
  scrim.hidden = true;
  const dialog = document.createElement("div");
  dialog.className = "settings-modal";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Settings");
  const head = document.createElement("div");
  head.className = "settings-modal-head";
  const title = document.createElement("span");
  title.className = "settings-modal-title";
  title.textContent = "Settings";
  const minBtn = document.createElement("button");
  minBtn.type = "button";
  minBtn.className = "settings-modal-min";
  minBtn.setAttribute("aria-label", "Minimize settings");
  minBtn.setAttribute("aria-expanded", "true");
  minBtn.textContent = "\u2013";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "settings-modal-close";
  closeBtn.setAttribute("aria-label", "Close settings");
  closeBtn.textContent = "\u00D7";
  closeBtn.addEventListener("click", () => setOpen(false));
  head.append(title, minBtn, closeBtn);

  // Tabbed sections: Map · Feeds · Boost · Sections · Data. Panes are
  // display:none when inactive — never lazy-created — so every control ref
  // stays live and setStats keeps landing while its tab is hidden.
  const tabs = document.createElement("div");
  tabs.className = "settings-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Settings sections");
  const body = document.createElement("div");
  body.className = "settings-modal-body";
  const tabBtns = new Map<TabId, HTMLButtonElement>();
  const panes = new Map<TabId, HTMLElement>();
  for (const t of TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "settings-tab";
    btn.setAttribute("role", "tab");
    btn.id = `settings-tab-${t.id}`;
    btn.setAttribute("aria-controls", `settings-panel-${t.id}`);
    btn.textContent = t.label;
    btn.addEventListener("click", () => selectTab(t.id, true));
    btn.addEventListener("keydown", (e: KeyboardEvent) => onTabKey(e, t.id));
    tabs.appendChild(btn);
    tabBtns.set(t.id, btn);
    const pane = document.createElement("div");
    pane.className = "settings-tab-pane";
    pane.id = `settings-panel-${t.id}`;
    pane.setAttribute("role", "tabpanel");
    pane.setAttribute("aria-labelledby", `settings-tab-${t.id}`);
    panes.set(t.id, pane);
    body.appendChild(pane);
  }

  let currentTab: TabId = "map";
  try {
    const saved = localStorage.getItem(TAB_KEY);
    if (saved && TABS.some((t) => t.id === saved)) currentTab = saved as TabId;
  } catch {
    // storage unavailable → default
  }
  // applyTab is pure state; only the user-driven selectTab persists, so a
  // corrupt stored value never rewrites storage before the first switch.
  function applyTab(id: TabId): void {
    currentTab = id;
    for (const t of TABS) {
      const on = t.id === id;
      const btn = tabBtns.get(t.id) as HTMLButtonElement;
      btn.setAttribute("aria-selected", String(on));
      btn.setAttribute("tabindex", on ? "0" : "-1");
      (panes.get(t.id) as HTMLElement).classList.toggle("is-active", on);
    }
  }
  function selectTab(id: TabId, persist: boolean): void {
    applyTab(id);
    if (!persist) return;
    try {
      localStorage.setItem(TAB_KEY, id);
    } catch {
      // storage unavailable
    }
  }
  function onTabKey(e: KeyboardEvent, id: TabId): void {
    const i = TABS.findIndex((t) => t.id === id);
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    const nextId = TABS[next].id;
    selectTab(nextId, true);
    (tabBtns.get(nextId) as HTMLButtonElement).focus();
  }
  applyTab(currentTab);

  const group = document.createElement("div");
  group.className = "settings-group";
  const groupTitle = document.createElement("div");
  groupTitle.className = "settings-group-title";
  groupTitle.textContent = "Timeline";
  group.appendChild(groupTitle);

  const storageRow = document.createElement("div");
  storageRow.className = "settings-row";
  const storageLabel = document.createElement("label");
  storageLabel.textContent = "Storage cap";
  const storageInput = document.createElement("input");
  storageInput.type = "number";
  storageInput.min = "0.5";
  storageInput.max = "1000";
  storageInput.step = "0.5";
  storageInput.setAttribute("aria-label", "Storage cap (GB)");
  const storageUnit = document.createElement("span");
  storageUnit.className = "settings-unit";
  storageUnit.textContent = "GB";
  const storageLine = document.createElement("div");
  storageLine.className = "settings-line";
  const warnLine = document.createElement("div");
  warnLine.className = "settings-line";
  storageRow.append(storageLabel, storageInput, storageUnit, storageLine, warnLine);
  group.appendChild(storageRow);

  const cacheRow = document.createElement("div");
  cacheRow.className = "settings-row";
  const cacheLabel = document.createElement("label");
  cacheLabel.textContent = "Snapshot cache";
  const cacheInput = document.createElement("input");
  cacheInput.type = "range";
  cacheInput.min = "0";
  cacheInput.max = "16";
  cacheInput.step = "1";
  cacheInput.value = "0";
  cacheInput.setAttribute("aria-label", "Snapshot cache (GB)");
  const cacheVal = document.createElement("span");
  cacheVal.className = "settings-value";
  cacheVal.textContent = "off";
  const cacheLine = document.createElement("div");
  cacheLine.className = "settings-line";
  cacheRow.append(cacheLabel, cacheInput, cacheVal, cacheLine);
  group.appendChild(cacheRow);

  // Raw source journals (wave 22): the per-source archive on disk.
  const sourcesLine = document.createElement("div");
  sourcesLine.className = "settings-line";
  group.appendChild(sourcesLine);

  const pins = document.createElement("div");
  pins.className = "settings-pins";
  pins.textContent = "(none)";
  group.appendChild(pins);

  // API keys (Data tab, 2026-12-09): masked write-only rows — the inputs
  // never hold a fetched value (the GET returns presence booleans only),
  // Save is armed by typing, and the note tells the restart truth the server
  // answers with ({saved, restartRequired}). The component stores nothing.
  const keysGroup = document.createElement("div");
  keysGroup.className = "settings-group";
  const keysTitle = document.createElement("div");
  keysTitle.className = "settings-group-title";
  keysTitle.textContent = "API keys";
  keysGroup.appendChild(keysTitle);
  const keyInputs = new Map<string, HTMLInputElement>();
  for (const row of API_KEY_ROWS) {
    const r = document.createElement("div");
    r.className = "settings-row settings-key-row";
    const label = document.createElement("label");
    label.textContent = row.label;
    const input = document.createElement("input");
    input.type = "password";
    input.setAttribute("aria-label", row.name);
    input.setAttribute("autocomplete", "off");
    input.placeholder = "not set";
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "settings-btn settings-key-reveal";
    reveal.textContent = "Show";
    reveal.setAttribute("aria-label", `Reveal ${row.name}`);
    reveal.addEventListener("click", () => {
      const shown = input.type === "text";
      input.type = shown ? "password" : "text";
      reveal.textContent = shown ? "Show" : "Hide";
    });
    const save = document.createElement("button");
    save.type = "button";
    save.className = "settings-btn";
    save.textContent = "Save";
    save.setAttribute("aria-label", `Save ${row.name}`);
    save.disabled = true;
    const link = document.createElement("a");
    link.href = row.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "get a key";
    const note = document.createElement("div");
    note.className = "settings-line settings-key-note";
    input.addEventListener("input", () => {
      save.disabled = false;
    });
    save.addEventListener("click", () => {
      save.disabled = true;
      const value = input.value.trim();
      void opts.saveKey(row.name, value).then(
        () => {
          input.value = "";
          note.textContent = `${value === "" ? "cleared" : "saved"} — restart npm run dev to take effect`;
        },
        () => {
          save.disabled = false;
          note.textContent = "save failed";
        },
      );
    });
    r.append(label, input, reveal, save, link, note);
    keysGroup.appendChild(r);
    keyInputs.set(row.name, input);
  }
  const keysHint = document.createElement("div");
  keysHint.className = "settings-line";
  keysHint.textContent = "OpenSky needs both the client ID and the secret from the same API client.";
  keysGroup.appendChild(keysHint);
  // Presence once at boot (static until a save): it only labels placeholders.
  void opts.loadKeys().then(
    (presence) => {
      for (const [name, input] of keyInputs) input.placeholder = presence[name] ? "saved" : "not set";
    },
    () => {
      for (const input of keyInputs.values()) input.placeholder = "unknown";
    },
  );

  // Filters pane IS the host: createFilters renders chromeless into it
  // (main mounts at boot; panes are eager, never lazy).
  const feedGroup = document.createElement("div");
  feedGroup.className = "settings-group";
  const feedTitle = document.createElement("div");
  feedTitle.className = "settings-group-title";
  feedTitle.textContent = "Feed rates";
  feedGroup.appendChild(feedTitle);

  const fillGroup = document.createElement("div");
  fillGroup.className = "settings-group";
  const fillTitle = document.createElement("div");
  fillTitle.className = "settings-group-title";
  fillTitle.textContent = "AIS fill";
  const homeRow = document.createElement("div");
  homeRow.className = "settings-row";
  const homeLabel = document.createElement("label");
  homeLabel.textContent = "Home tile";
  const homeVal = document.createElement("span");
  homeVal.className = "settings-value settings-home-value";
  homeVal.textContent = "not parked";
  const parkBtn = document.createElement("button");
  parkBtn.type = "button";
  parkBtn.className = "settings-btn";
  parkBtn.textContent = PARK_TEXT;
  parkBtn.addEventListener("click", () => opts.parkHome());
  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "settings-btn";
  clearBtn.textContent = "Clear";
  clearBtn.addEventListener("click", () => opts.clearHome());
  homeRow.append(homeLabel, homeVal, parkBtn, clearBtn);
  fillGroup.append(fillTitle, homeRow);

  const displayGroup = document.createElement("div");
  displayGroup.className = "settings-group";
  const displayTitle = document.createElement("div");
  displayTitle.className = "settings-group-title";
  displayTitle.textContent = "Display";
  const motionRow = document.createElement("div");
  motionRow.className = "settings-row";
  const motionLabel = document.createElement("label");
  const motionInput = document.createElement("input");
  motionInput.type = "checkbox";
  motionInput.checked = opts.motionOn;
  motionInput.setAttribute("aria-label", "Smooth motion");
  motionInput.addEventListener("change", () => opts.setMotion(motionInput.checked));
  const motionText = document.createElement("span");
  motionText.textContent = "Smooth motion";
  motionLabel.append(motionInput, motionText);
  motionRow.appendChild(motionLabel);

  // Icon size (blend-row pattern): the slider's own min/max/step keep every
  // emitted value legal; the mirror in the quick-menu applier just re-syncs.
  const iconScaleRow = document.createElement("div");
  iconScaleRow.className = "settings-row";
  const iconScaleLabel = document.createElement("label");
  iconScaleLabel.textContent = ICON_SCALE_LABEL;
  iconScaleLabel.title =
    "Scales craft icons on the map (50–500 %). Screen mode keeps ships at the default size; world-locked mode scales everything.";
  const iconScaleInput = document.createElement("input");
  iconScaleInput.type = "range";
  iconScaleInput.min = String(ICON_SCALE_MIN);
  iconScaleInput.max = String(ICON_SCALE_MAX);
  iconScaleInput.step = String(ICON_SCALE_STEP);
  iconScaleInput.value = String(opts.iconScaleInitial);
  iconScaleInput.setAttribute("aria-label", ICON_SCALE_LABEL);
  const iconScaleVal = document.createElement("span");
  iconScaleVal.className = "settings-value";
  iconScaleVal.textContent = `${iconScaleInput.value} %`;
  iconScaleInput.addEventListener("input", () => {
    const n = Number(iconScaleInput.value);
    if (!Number.isFinite(n)) return;
    iconScaleVal.textContent = `${n} %`;
    opts.setIconScale(n);
  });
  iconScaleRow.append(iconScaleLabel, iconScaleInput, iconScaleVal);

  // Map detail (LOD, wave 27): stages of raster detail to give up — the
  // slider's own min/max/step keep every emitted value legal, same posture
  // as the icon-size row above it. The deep-warm row rides only while
  // streaming is OFF (its machinery exists exactly then — wave 27 design);
  // hidden while stream is on, the value is ignored too.
  const lodRow = document.createElement("div");
  lodRow.className = "settings-row";
  const lodLabel = document.createElement("label");
  lodLabel.textContent = MAP_LOD_LABEL;
  const lodInput = document.createElement("input");
  lodInput.type = "range";
  lodInput.min = "0";
  lodInput.max = String(MAP_LOD_MAX);
  lodInput.step = "1";
  lodInput.value = String(opts.mapLodInitial);
  lodInput.setAttribute("aria-label", MAP_LOD_LABEL);
  const lodVal = document.createElement("span");
  lodVal.className = "settings-value";
  lodVal.textContent = lodValueText(opts.mapLodInitial);
  lodInput.addEventListener("input", () => {
    const n = Number(lodInput.value);
    if (!Number.isFinite(n)) return;
    lodVal.textContent = lodValueText(n);
    opts.setMapLod(n);
  });
  lodRow.append(lodLabel, lodInput, lodVal);

  const lodStreamRow = document.createElement("div");
  lodStreamRow.className = "settings-row";
  const lodStreamLabel = document.createElement("label");
  const lodStreamCb = document.createElement("input");
  lodStreamCb.type = "checkbox";
  lodStreamCb.checked = opts.lodStreamOn;
  lodStreamCb.setAttribute("aria-label", LOD_STREAM_LABEL);
  const lodStreamText = document.createElement("span");
  lodStreamText.textContent = LOD_STREAM_LABEL;
  lodStreamLabel.append(lodStreamCb, lodStreamText);
  lodStreamRow.append(lodStreamLabel);
  lodStreamCb.addEventListener("change", () => {
    opts.setLodStream(lodStreamCb.checked);
    syncLodDeepRow();
  });

  const lodDeepRow = document.createElement("div");
  lodDeepRow.className = "settings-row settings-lod-deep-row";
  const lodDeepLabel = document.createElement("label");
  const lodDeepCb = document.createElement("input");
  lodDeepCb.type = "checkbox";
  lodDeepCb.checked = opts.lodDeepOn;
  lodDeepCb.setAttribute("aria-label", LOD_DEEP_LABEL);
  const lodDeepText = document.createElement("span");
  lodDeepText.textContent = LOD_DEEP_LABEL;
  lodDeepLabel.append(lodDeepCb, lodDeepText);
  lodDeepRow.append(lodDeepLabel);
  lodDeepCb.addEventListener("change", () => opts.setLodDeep(lodDeepCb.checked));

  const lodNote = document.createElement("span");
  lodNote.className = "settings-line settings-note";
  lodNote.textContent = LOD_RASTER_NOTE;

  function syncLodDeepRow(): void {
    lodDeepRow.hidden = lodStreamCb.checked;
  }
  syncLodDeepRow();

  // 3D altitude view (wave 15 §C): globe-only (R3) — every row here goes
  // disabled with the honest hint while mercator, and the exaggeration pair
  // additionally while 3D is off. The 3D checkbox keeps the stored wish as
  // its check state even when disabled, so the toggle survives a flat detour.
  const air3dRow = document.createElement("div");
  air3dRow.className = "settings-row";
  const air3dLabel = document.createElement("label");
  const air3dCb = document.createElement("input");
  air3dCb.type = "checkbox";
  air3dCb.checked = opts.air3dOn;
  air3dCb.setAttribute("aria-label", "3D altitude view");
  const air3dText = document.createElement("span");
  air3dText.textContent = "3D altitude view";
  air3dLabel.append(air3dCb, air3dText);
  const air3dHint = document.createElement("div");
  air3dHint.className = "settings-line settings-air3d-hint";
  air3dRow.append(air3dLabel, air3dHint);
  air3dCb.addEventListener("change", () => {
    opts.setAir3d(air3dCb.checked);
    syncAir3dRows();
  });

  const exagAutoRow = document.createElement("div");
  exagAutoRow.className = "settings-row";
  const exagAutoLabel = document.createElement("label");
  const exagAutoCb = document.createElement("input");
  exagAutoCb.type = "checkbox";
  exagAutoCb.checked = opts.air3dExag === "auto";
  exagAutoCb.setAttribute("aria-label", "Auto exaggeration");
  const exagAutoText = document.createElement("span");
  exagAutoText.textContent = "Auto exaggeration";
  exagAutoLabel.append(exagAutoCb, exagAutoText);
  exagAutoRow.appendChild(exagAutoLabel);
  exagAutoCb.addEventListener("change", () => {
    // Turning auto OFF emits the slider's current number; the drawer cannot
    // know the zoom-driven auto value, so a one-step flip is the honest seed.
    const n = Number(exagInput.value);
    opts.setAir3dExag(exagAutoCb.checked ? "auto" : Number.isFinite(n) ? n : 5);
    syncAir3dRows();
  });

  const exagRow = document.createElement("div");
  exagRow.className = "settings-row";
  const exagLabel = document.createElement("label");
  exagLabel.textContent = "Altitude exaggeration";
  const exagInput = document.createElement("input");
  exagInput.type = "range";
  exagInput.min = String(EXAG_MIN);
  exagInput.max = String(EXAG_MAX);
  exagInput.step = "1";
  exagInput.value = String(typeof opts.air3dExag === "number" ? opts.air3dExag : 5);
  exagInput.setAttribute("aria-label", "Altitude exaggeration");
  const exagVal = document.createElement("span");
  exagVal.className = "settings-value";
  exagVal.textContent = `${exagInput.value} ×`;
  exagInput.addEventListener("input", () => {
    // Disabled inputs fire nothing in a real browser; guard for parity.
    if (exagAutoCb.checked) return;
    const n = Number(exagInput.value);
    if (!Number.isFinite(n)) return;
    const v = Math.min(EXAG_MAX, Math.max(EXAG_MIN, Math.round(n)));
    exagInput.value = String(v);
    exagVal.textContent = `${v} ×`;
    opts.setAir3dExag(v);
  });
  exagRow.append(exagLabel, exagInput, exagVal);

  // Aircraft 3D models (wave 25, radar.airMesh3d): the globe's air layer
  // (meshes above the LOD threshold, rasters below). Globe-only like the
  // altitude rows; independent of the 3D checkbox — with altitude OFF the
  // meshes stand top-down in place of the flat icons.
  const airMesh3dRow = document.createElement("div");
  airMesh3dRow.className = "settings-row";
  const airMesh3dLabel = document.createElement("label");
  const airMesh3dCb = document.createElement("input");
  airMesh3dCb.type = "checkbox";
  airMesh3dCb.checked = opts.airMesh3dOn;
  airMesh3dCb.setAttribute("aria-label", AIR_MESH3D_LABEL);
  const airMesh3dText = document.createElement("span");
  airMesh3dText.textContent = AIR_MESH3D_LABEL;
  airMesh3dLabel.append(airMesh3dCb, airMesh3dText);
  const airMesh3dHint = document.createElement("div");
  airMesh3dHint.className = "settings-line settings-airmesh-hint";
  airMesh3dRow.append(airMesh3dLabel, airMesh3dHint);
  airMesh3dCb.addEventListener("change", () => {
    opts.setAirMesh3d(airMesh3dCb.checked);
    syncAir3dRows();
  });

  // Labels only (radar.labelsOnly): hides the craft icons everywhere (flat
  // and 3D) and keeps their text labels; both 3D modes stay off while it is
  // on. Applies on every projection, so no globe gating.
  const labelsRow = document.createElement("div");
  labelsRow.className = "settings-row";
  const labelsLabel = document.createElement("label");
  const labelsCb = document.createElement("input");
  labelsCb.type = "checkbox";
  labelsCb.checked = opts.labelsOnlyOn;
  labelsCb.setAttribute("aria-label", LABELS_ONLY_LABEL);
  const labelsText = document.createElement("span");
  labelsText.textContent = LABELS_ONLY_LABEL;
  labelsLabel.append(labelsCb, labelsText);
  labelsLabel.title = LABELS_ONLY_HINT;
  labelsRow.append(labelsLabel);
  labelsCb.addEventListener("change", () => opts.setLabelsOnly(labelsCb.checked));

  // World-locked icons (radar.iconSizeMode): constant world size on both the
  // flat layer and the 3D bake. Applies on every projection, so no globe gating.
  const worldRow = document.createElement("div");
  worldRow.className = "settings-row";
  const worldLabel = document.createElement("label");
  const worldCb = document.createElement("input");
  worldCb.type = "checkbox";
  worldCb.checked = opts.iconSizeMode === "world";
  worldCb.setAttribute("aria-label", WORLD_LOCK_LABEL);
  const worldText = document.createElement("span");
  worldText.textContent = WORLD_LOCK_LABEL;
  worldLabel.append(worldCb, worldText);
  worldLabel.title = WORLD_LOCK_HINT;
  worldRow.append(worldLabel);
  worldCb.addEventListener("change", () =>
    opts.setIconSizeMode(worldCb.checked ? "world" : "screen"),
  );

  let globeOn = opts.globeInitial;
  function syncAir3dRows(): void {
    const dead = !globeOn;
    const off = dead || !air3dCb.checked;
    const disable = (ctl: HTMLInputElement, row: HTMLElement, isOff: boolean): void => {
      ctl.disabled = isOff;
      ctl.setAttribute("aria-disabled", String(isOff));
      row.classList.toggle("settings-row-disabled", isOff);
    };
    disable(air3dCb, air3dRow, dead);
    air3dHint.textContent = dead ? "Switch to globe to enable" : "";
    disable(exagAutoCb, exagAutoRow, off);
    disable(exagInput, exagRow, off || exagAutoCb.checked);
    disable(airMesh3dCb, airMesh3dRow, dead);
    airMesh3dHint.textContent = dead ? "Switch to globe to enable" : "";
  }

  displayGroup.append(
    displayTitle,
    motionRow,
    iconScaleRow,
    lodRow,
    lodStreamRow,
    lodDeepRow,
    lodNote,
    air3dRow,
    exagAutoRow,
    exagRow,
    airMesh3dRow,
    labelsRow,
    worldRow,
  );
  syncAir3dRows();

  // Map display (spec 2026-11-30 §C): basemap select (the drawer's only
  // select, stand-down idiom), satellite date (commit-on-enter + day arrows
  // + Today, GIBS-only — the date rides the tile URL; spec §D: never the
  // craft timeline), and the blend slider (<100 stacks satellite over carto).
  const mapGroup = document.createElement("div");
  mapGroup.className = "settings-group";
  const mapTitle = document.createElement("div");
  mapTitle.className = "settings-group-title";
  mapTitle.textContent = "Map display";

  const bmRow = document.createElement("div");
  bmRow.className = "settings-row";
  const bmLabel = document.createElement("label");
  bmLabel.textContent = "Basemap";
  const bmSel = document.createElement("select");
  bmSel.className = "settings-basemap-select";
  bmSel.setAttribute("aria-label", "Basemap");
  for (const [v, label] of BASEMAP_OPTIONS) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    bmSel.appendChild(o);
  }
  let basemap = opts.basemapInitial;
  bmSel.value = basemap;
  bmRow.append(bmLabel, bmSel);

  // settings-date-row: the quick panel's narrow width stacks this row's
  // label over the controls (style.css); scoped there, inert in the modal.
  const dateRow = document.createElement("div");
  dateRow.className = "settings-row settings-date-row";
  const dateLabel = document.createElement("label");
  dateLabel.textContent = DATE_LABEL;
  // Same-day GIBS composites fill in progressively through the UTC day —
  // the default is yesterday (the newest complete day); say so once.
  dateLabel.title = DATE_LABEL_HINT_DEFAULT;
  // Fix wave 2026-12-05: the date row renders the boot heal's verdict (see
  // SatelliteDateHint) — an explicit wish swapped away is named, a
  // placeholder day gets a one-click way out, and a dead upstream says so.
  let dateHint: SatelliteDateHint = opts.satelliteDateHint ?? { kind: "none" };
  const dateInput = document.createElement("input");
  dateInput.type = "date";
  dateInput.setAttribute("aria-label", "Satellite date");
  let committedDate = opts.satelliteDateInitial;
  dateInput.value = committedDate;
  // A date after today names a UTC day GIBS has not started; the native
  // picker caps at max and shiftIsoDate clamps the arrows to match.
  dateInput.max = todayIso();
  // Locks every write the satellite rows can emit (date keys, calendar
  // change, arrows, Update imagery, product select): outside a gibs view
  // the rows must not emit — patch views let the server pick the day, the
  // mosaic sources have no date at all. Disabled controls fire nothing in
  // a real browser; this guard is the Node-env parity mirror (the
  // blendLocked idiom).
  let dateLocked = false;
  const restoreDate = (): void => {
    dateInput.value = committedDate;
  };
  dateInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      restoreDate();
      return;
    }
    if (e.key !== "Enter") return;
    if (dateLocked || dateInput.value === "") return;
    committedDate = dateInput.value;
    opts.onSatelliteDate(committedDate);
  });
  // The native calendar popup commits with `change` and no keydown at all —
  // without this listener every calendar pick was silently dropped (and
  // blur-restored), so only persisted dates ever rendered.
  dateInput.addEventListener("change", () => {
    if (dateLocked) return;
    if (dateInput.value === "" || dateInput.value === committedDate) return;
    committedDate = dateInput.value;
    opts.onSatelliteDate(committedDate);
  });
  dateInput.addEventListener("blur", restoreDate);
  const dayBtn = (label: string, text: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "settings-btn settings-date-btn";
    b.setAttribute("aria-label", label);
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  };
  const commitDate = (iso: string): void => {
    if (dateLocked) return;
    committedDate = iso;
    dateInput.value = iso;
    opts.onSatelliteDate(iso);
  };
  const prevBtn = dayBtn("Previous day", "←", () => commitDate(shiftIsoDate(committedDate, -1)));
  const nextBtn = dayBtn("Next day", "→", () => commitDate(shiftIsoDate(committedDate, 1)));
  const todayBtn = dayBtn("Today", "Today", () => commitDate(todayIso()));
  // Intra-day slices (2026-12-08): fetch the newest slices for the effective
  // (product, date) — main drops the server's cached day (GET /tiles/refresh),
  // clears the probe cache and rebuilds the source. Offline-quiet: a
  // rejected seam flashes the button disabled for 2 s, then the date row's
  // own enable posture is recomputed. No toast, no crash.
  const updateBtn = dayBtn("Update satellite imagery", "Update imagery", () => {
    if (dateLocked) return; // a locked row never writes (parity mirror)
    void Promise.resolve(opts.updateImagery()).catch(() => {
      updateBtn.disabled = true;
      updateBtn.setAttribute("aria-disabled", "true");
      setTimeout(() => syncSatelliteRows(), 2000);
    });
  });
  updateBtn.title = "Fetch the newest slices for the shown day — today fills in as satellite passes arrive.";
  // One-click exit from a placeholder day (fix wave 2026-12-05): commits the
  // newest real day through the same seam as the arrows — main persists it
  // as an explicit pick (marker cleared, wish cleared).
  const useBtn = dayBtn("Use newest satellite day", "", () => {
    if (dateHint.kind === "placeholder") commitDate(dateHint.useDate);
  });
  useBtn.hidden = true;
  const syncDateLabel = (): void => {
    if (dateHint.kind === "switched") {
      dateLabel.textContent = `${DATE_LABEL} (${dateHint.wanted} has no imagery \u2014 showing ${committedDate})`;
      dateLabel.title = DATE_LABEL_SWITCHED_HINT;
    } else if (dateHint.kind === "placeholder") {
      dateLabel.textContent = DATE_LABEL_NO_IMAGERY;
      dateLabel.title = DATE_LABEL_NO_IMAGERY_HINT;
    } else if (dateHint.kind === "no-data") {
      dateLabel.textContent = DATE_LABEL_NO_DATA;
      dateLabel.title = DATE_LABEL_NO_DATA_HINT;
    } else if (committedDate === todayIso()) {
      // Hint kinds win: the today note only renders on an otherwise-clean row.
      dateLabel.textContent = DATE_LABEL_TODAY;
      dateLabel.title = DATE_LABEL_TODAY_HINT;
    } else {
      dateLabel.textContent = DATE_LABEL;
      dateLabel.title = DATE_LABEL_HINT_DEFAULT;
    }
    useBtn.hidden = dateHint.kind !== "placeholder";
    if (dateHint.kind === "placeholder") {
      const text = `Use ${dateHint.useDate}`;
      useBtn.textContent = text;
      useBtn.setAttribute("aria-label", text);
    }
  };
  syncDateLabel();
  // Patch-view stale truth (wave 27-B): rendered from the status frame only
  // while a patch view is the effective basemap (see syncPatchStale).
  const patchStale = document.createElement("span");
  patchStale.className = "settings-value settings-patch-stale";
  patchStale.hidden = true;
  let patchStaleDate: string | null = null;
  const syncPatchStale = (): void => {
    // "Last stitch's truth this process" (informational — the field can go
    // fresh again on the next stitch), and patch views only: a gibs/mosaic
    // frame carrying a stale patch date describes a view nobody is looking
    // at. Every read of the frame field is ??-guarded upstream.
    const show = patchStaleDate !== null && isPatchChoice(basemap);
    patchStale.hidden = !show;
    patchStale.textContent = show && patchStaleDate !== null ? PATCH_STALE_NOTE(patchStaleDate) : "";
  };
  dateRow.append(dateLabel, dateInput, prevBtn, nextBtn, todayBtn, updateBtn, useBtn, patchStale);

  // Product row (wave 22): which sensor's true-color tiles render. Gaps are
  // product-specific (Aqua dark ≠ no imagery — NOAA20 often has the day);
  // changing it rebuilds the source on the same date.
  const productRow = document.createElement("div");
  productRow.className = "settings-row settings-product-row";
  const productLabel = document.createElement("label");
  productLabel.textContent = "Satellite product";
  productLabel.title = "Which satellite's imagery to show. When one sensor has a gap (a dark region), try another.";
  const productSel = document.createElement("select");
  productSel.className = "settings-product-select";
  productSel.setAttribute("aria-label", "Satellite product");
  for (const [v, label] of SATELLITE_PRODUCT_OPTIONS) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    productSel.appendChild(o);
  }
  productSel.value = opts.satelliteProductInitial ?? "gibs-aqua";
  productSel.addEventListener("change", () => {
    if (dateLocked) return; // the row locks with the date row (parity mirror)
    if (!isSatProductChoice(productSel.value)) {
      productSel.value = opts.satelliteProductInitial ?? "gibs-aqua"; // garbage never reaches main
      return;
    }
    opts.onSatelliteProduct?.(productSel.value);
  });
  productRow.append(productLabel, productSel);

  const blendRow = document.createElement("div");
  blendRow.className = "settings-row";
  const blendLabel = document.createElement("label");
  blendLabel.textContent = "Satellite blend";
  const blendInput = document.createElement("input");
  blendInput.type = "range";
  blendInput.min = "0";
  blendInput.max = "100";
  blendInput.step = "1";
  blendInput.value = String(opts.blendInitial);
  blendInput.setAttribute("aria-label", "Satellite blend");
  blendLabel.title = "100 % is pure satellite. Lower values mix map labels over the imagery — the imagery always keeps its full brightness.";
  const blendVal = document.createElement("span");
  blendVal.className = "settings-value";
  blendVal.textContent = `${blendInput.value} %`;
  let blendLocked = false;
  blendInput.addEventListener("input", () => {
    // Disabled inputs fire nothing in a real browser; guard for parity.
    if (blendLocked) return;
    const n = Number(blendInput.value);
    if (!Number.isFinite(n)) return;
    const v = clampSatelliteBlend(n);
    blendInput.value = String(v);
    blendVal.textContent = `${v} %`;
    opts.onBlend(v);
  });
  blendRow.append(blendLabel, blendInput, blendVal);

  // The row group belongs to the satellite family (wave 27-B widened the
  // gate from gibs-only): patch views show the date row for its note — the
  // server picks the day, so the row stays label-only (all controls locked).
  // Carto/OpenFreeMap still hide the rows entirely.
  function syncSatelliteRows(): void {
    const off = !isSatelliteChoice(basemap);
    const ctlOff = basemap !== "gibs"; // date controls: gibs only, by design
    for (const ctl of [dateInput, prevBtn, nextBtn, todayBtn, updateBtn, useBtn, productSel]) {
      ctl.disabled = ctlOff;
      ctl.setAttribute("aria-disabled", String(ctlOff));
    }
    dateLocked = ctlOff;
    dateRow.classList.toggle("settings-row-disabled", off);
    productRow.classList.toggle("settings-row-disabled", ctlOff);
    syncPatchStale();
  }
  // A transparent label overlay only exists over satellite imagery: outside
  // a satellite view there is nothing to blend (drawer honesty, like the date
  // row), and with no carto there are no label tiles at all (spec §F4).
  const cartoOk = opts.cartoAvailable !== false;
  if (!cartoOk) {
    blendInput.value = "100";
    blendVal.textContent = "100 %";
  }
  function syncBlendRow(): void {
    const off = !isSatelliteChoice(basemap) || !cartoOk;
    blendInput.disabled = off;
    blendInput.setAttribute("aria-disabled", String(off));
    blendRow.classList.toggle("settings-row-disabled", off);
    blendLocked = off;
  }
  bmSel.addEventListener("change", () => {
    if (!isBasemapChoice(bmSel.value)) {
      bmSel.value = basemap; // garbage never reaches main
      return;
    }
    basemap = bmSel.value as BasemapChoice;
    syncSatelliteRows();
    syncBlendRow();
    opts.onBasemapChange(basemap);
  });
  syncSatelliteRows();
  syncBlendRow();

  mapGroup.append(mapTitle, bmRow, dateRow, productRow, blendRow);

  // Map sections (spec 2026-11-26 §B): rows render from caller data; armed
  // state is main's (the drawer can end via Escape/blur/commit on the map),
  // so clicks only forward, and setRegionArmed is the single re-render path.
  // Traffic boost (spec 2026-11-27 §F) sits directly above them.
  //
  // Emit posture for both boost surfaces: every change merges its own fields
  // onto opts.getZones() — the LIVE config main holds — never onto a
  // creation-time snapshot, so a kinds edit in the filters drawer (or an
  // auto edit made moments ago) can never be clobbered by a stale spread.
  const zc = opts.zonesInitial;
  function emitZones(patch: Partial<ZonesCfg>): void {
    opts.onZonesChange({ ...opts.getZones(), ...patch });
  }
  const liveAuto = () => opts.getZones().auto;

  const boostGroup = document.createElement("div");
  boostGroup.className = "settings-group settings-boost-group";
  const boostTitle = document.createElement("div");
  boostTitle.className = "settings-group-title";
  boostTitle.textContent = "Traffic boost";
  const boostToday = document.createElement("span");
  boostToday.className = "settings-boost-today";
  boostTitle.appendChild(boostToday);

  const autoRow = document.createElement("div");
  autoRow.className = "settings-row";
  const autoLabel = document.createElement("label");
  const autoCb = document.createElement("input");
  autoCb.type = "checkbox";
  autoCb.checked = zc.auto.enabled;
  autoCb.setAttribute("aria-label", "Auto hot zones");
  autoCb.addEventListener("change", () => {
    emitZones({ auto: { ...liveAuto(), enabled: autoCb.checked } });
    syncAutoEnabled();
  });
  const autoText = document.createElement("span");
  autoText.textContent = "Auto hot zones";
  autoLabel.append(autoCb, autoText);
  autoRow.appendChild(autoLabel);

  const minRow = document.createElement("div");
  minRow.className = "settings-row settings-boost-min";
  const minLabel = document.createElement("label");
  minLabel.textContent = "Form when ≥ N";
  const minInput = document.createElement("input");
  minInput.type = "range";
  minInput.min = String(AUTO_CREATE_MIN);
  minInput.max = String(AUTO_CREATE_MAX);
  minInput.step = "1";
  minInput.value = String(zc.auto.createMin);
  minInput.setAttribute("aria-label", "Auto zone formation minimum");
  minInput.addEventListener("input", () => {
    const n = Number(minInput.value);
    const v = Number.isFinite(n)
      ? Math.min(AUTO_CREATE_MAX, Math.max(AUTO_CREATE_MIN, Math.round(n)))
      : zc.auto.createMin;
    minInput.value = String(v);
    minVal.textContent = String(v);
    emitZones({ auto: { ...liveAuto(), createMin: v } });
  });
  const minVal = document.createElement("span");
  minVal.className = "settings-value";
  minVal.textContent = String(zc.auto.createMin);
  minRow.append(minLabel, minInput, minVal);

  // Auto-enable off makes every auto-specific control meaningless: disabled
  // + dimmed (aria-disabled for AT, the class for the visual).
  function syncAutoEnabled(): void {
    const off = !autoCb.checked;
    const apply = (ctl: HTMLInputElement | HTMLSelectElement, row: HTMLElement): void => {
      ctl.disabled = off;
      ctl.setAttribute("aria-disabled", String(off));
      row.classList.toggle("settings-row-disabled", off);
    };
    apply(minInput, minRow);
    apply(rateInput, rateRow);
    apply(sdSel, sdRow);
  }

  // Auto poll rate — moved from the filters drawer (spec §F).
  const rateRow = document.createElement("div");
  rateRow.className = "settings-row";
  const rateLabel = document.createElement("label");
  rateLabel.textContent = "Auto poll rate";
  const rateInput = document.createElement("input");
  rateInput.type = "range";
  rateInput.min = String(ZONES_BOOST_MIN_MS);
  rateInput.max = String(ZONES_BOOST_MAX_MS);
  rateInput.step = "5000";
  rateInput.value = String(zc.boostMs);
  rateInput.setAttribute("aria-label", "Auto poll interval");
  const rateVal = document.createElement("span");
  rateVal.className = "settings-value";
  rateVal.textContent = `${zc.boostMs / 1000} s`;
  rateInput.addEventListener("input", () => {
    // Self-clamping: a programmatic out-of-range value must not leak out.
    const ms = clampZonesBoost(Number(rateInput.value));
    rateInput.value = String(ms);
    rateVal.textContent = `${ms / 1000} s`;
    emitZones({ boostMs: ms });
  });
  rateRow.append(rateLabel, rateInput, rateVal);

  // Stand-down select (timeline.ts select idiom): boosted sections gate auto.
  const sdRow = document.createElement("div");
  sdRow.className = "settings-row";
  const sdLabel = document.createElement("label");
  sdLabel.textContent = "Stand down";
  const sdSel = document.createElement("select");
  sdSel.setAttribute("aria-label", "Auto stand-down");
  const SD_OPTIONS: Array<[0 | 1 | 2, string]> = [
    [0, "never"],
    [1, "after 1 boosted section"],
    [2, "after 2 boosted sections"],
  ];
  for (const [v, label] of SD_OPTIONS) {
    const o = document.createElement("option");
    o.value = String(v);
    o.textContent = label;
    sdSel.appendChild(o);
  }
  sdSel.value = String(zc.auto.standdownAt);
  sdSel.addEventListener("change", () => {
    emitZones({ auto: { ...liveAuto(), standdownAt: Number(sdSel.value) as 0 | 1 | 2 } });
  });
  sdRow.append(sdLabel, sdSel);

  boostGroup.append(boostTitle, autoRow, minRow, rateRow, sdRow);
  syncAutoEnabled();

  const regionGroup = document.createElement("div");
  regionGroup.className = "settings-group";
  const regionTitle = document.createElement("div");
  regionTitle.className = "settings-group-title";
  regionTitle.textContent = "Map sections";
  const regionBtnRow = document.createElement("div");
  regionBtnRow.className = "settings-row";
  const regionRows = document.createElement("div");
  let armed: RegionKind | null = null;
  const regionBtns = new Map<RegionKind, HTMLButtonElement>();
  for (const kind of REGION_KINDS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "settings-btn settings-region-arm";
    btn.textContent = `+ ${regionLabel(kind)}`;
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => {
      // Arming means drawing on the map behind the scrim, so the modal steps
      // aside on any press that leaves a kind armed — only the re-press that
      // DISARMS keeps the modal open (the user stays to manage rows).
      const willArm = armed !== kind;
      opts.onArmRegion(armed === kind ? null : kind);
      if (willArm) setOpen(false);
    });
    regionBtns.set(kind, btn);
    regionBtnRow.appendChild(btn);
  }
  regionGroup.append(regionTitle, regionBtnRow, regionRows);

  // 1 decimal, trimmed ("12° × 7°"); the || 0 keeps -0 from printing "-0".
  const fmtDeg = (n: number): string => {
    const s = (Math.round(n * 10) / 10 || 0).toFixed(1);
    return s.endsWith(".0") ? s.slice(0, -2) : s;
  };

  // Section boost editors (spec 2026-11-27 §F): expansion ids and the live
  // poll set are component-local — expansion is not persisted, and the
  // active/idle badge only renders once a T2 status frame has been seen
  // (activeIds stays null on legacy frames → idle-unknown, no badge).
  let lastRegions: Region[] = [];
  const expanded = new Set<string>();
  let activeIds: Set<string> | null = null;

  function renderEditor(r: Region): HTMLElement {
    const ed = document.createElement("div");
    ed.className = "settings-region-editor";
    const cur = r.boost;
    let curMs = clampZonesBoost(cur?.boostMs ?? ZONES_BOOST_DEFAULT_MS);

    const enRow = document.createElement("div");
    enRow.className = "settings-row";
    const enLabel = document.createElement("label");
    const enCb = document.createElement("input");
    enCb.type = "checkbox";
    enCb.checked = cur?.enabled ?? false;
    enCb.setAttribute("aria-label", "Enable boost");
    const enText = document.createElement("span");
    enText.textContent = "Boost this section";
    enLabel.append(enCb, enText);
    enRow.appendChild(enLabel);

    const emitBoost = (): void => {
      const next: RegionBoost = {
        enabled: enCb.checked,
        kinds: AIR_ONLY.filter((k) => kindBoxes.get(k)?.checked),
        boostMs: curMs,
      };
      // Optimistic mirror: main's round-trip through setRegions only lands
      // on the next commit/remove, and mid-slider-drag a rebuild would
      // yank the control — so keep the local copy fresh and never re-render
      // from here.
      lastRegions = lastRegions.map((x) => (x.id === r.id ? { ...x, boost: next } : x));
      opts.onRegionBoost(r.id, next);
    };

    // Activation kinds: data-boost-kind, NEVER data-kind (filters' All/None
    // querySelectorAll scopes to [data-kind]; a collision would let it
    // toggle these). Tinted through the color api, filters idiom.
    const kindBoxes = new Map<AirKind, HTMLInputElement>();
    const kindRows: HTMLElement[] = [];
    for (const k of AIR_ONLY) {
      const row = document.createElement("div");
      row.className = "settings-row settings-boost-kind";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = cur?.kinds.includes(k) ?? false;
      cb.dataset.boostKind = k;
      if (opts.kindColor) cb.style.accentColor = opts.kindColor(k);
      cb.addEventListener("change", emitBoost);
      const txt = document.createElement("span");
      txt.textContent = KINDS[k].label;
      row.append(cb, txt);
      kindBoxes.set(k, cb);
      kindRows.push(row);
    }
    enCb.addEventListener("change", () => {
      emitBoost();
      renderReadout();
    });

    const rateRow = document.createElement("div");
    rateRow.className = "settings-row";
    const rateLbl = document.createElement("label");
    rateLbl.textContent = "Rate";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = String(ZONES_BOOST_MIN_MS);
    slider.max = String(ZONES_BOOST_MAX_MS);
    slider.step = "5000";
    slider.value = String(curMs);
    slider.setAttribute("aria-label", "Section boost interval");
    const rateVal = document.createElement("span");
    rateVal.className = "settings-value";
    rateVal.textContent = `${curMs / 1000} s`;
    slider.addEventListener("input", () => {
      curMs = clampZonesBoost(Number(slider.value));
      slider.value = String(curMs);
      rateVal.textContent = `${curMs / 1000} s`;
      emitBoost();
      renderReadout();
    });
    rateRow.append(rateLbl, slider, rateVal);

    // Money readout: the box's own estimate at the chosen rate (cost follows
    // AREA — kinds only gate WHEN it polls, never what it costs), plus the
    // live poll badge once T2 status is in.
    const readout = document.createElement("div");
    readout.className = "settings-row settings-region-readout";
    const crText = document.createElement("span");
    const liveText = document.createElement("span");
    liveText.className = "settings-region-live";
    readout.append(crText, liveText);
    const d = sizeDeg(r);
    function renderReadout(): void {
      const est = Math.round(creditsPerDay(d.lon, d.lat, curMs));
      crText.textContent = `~${est.toLocaleString("en-US")} cr/day`;
      const state = !enCb.checked || activeIds === null ? null : activeIds.has(r.id);
      liveText.textContent = state === null ? "" : state ? "active" : "idle";
      // The CSS accent is `.settings-region-live.active` — class follows the
      // text, or the rule never applies.
      liveText.classList.toggle("active", state === true);
    }
    renderReadout();

    ed.append(enRow, ...kindRows, rateRow, readout);
    return ed;
  }

  function renderRegions(): void {
    regionRows.replaceChildren();
    if (lastRegions.length === 0) {
      const hint = document.createElement("div");
      hint.className = "settings-line settings-region-empty";
      hint.textContent = "No sections yet — add one, then drag on the map.";
      regionRows.appendChild(hint);
      return;
    }
    for (const r of lastRegions) {
      const row = document.createElement("div");
      row.className = "settings-region-row";
      row.title = `${regionLabel(r.kind)} — click to remove`;
      const chip = document.createElement("span");
      chip.className = "settings-region-chip";
      chip.style.backgroundColor = REGION_COLORS[r.kind];
      const name = document.createElement("span");
      name.className = "settings-region-name";
      name.textContent = regionLabel(r.kind);
      const size = document.createElement("span");
      size.className = "settings-region-size";
      const d = sizeDeg(r);
      size.textContent = `${fmtDeg(d.lon)}° × ${fmtDeg(d.lat)}°`;
      row.append(chip, name, size);
      // Chevron on ADS-B rows only (AIS is push — nothing to fund). It stops
      // propagation because the row itself REMOVES the section.
      if (r.kind === "adsb") {
        const chev = document.createElement("button");
        chev.type = "button";
        chev.className = "settings-btn settings-region-expand";
        chev.textContent = expanded.has(r.id) ? "▾" : "▸";
        chev.setAttribute("aria-expanded", String(expanded.has(r.id)));
        chev.setAttribute("aria-label", "Boost settings");
        chev.title = "Boost settings";
        chev.addEventListener("click", (e: Event) => {
          e.stopPropagation();
          if (expanded.has(r.id)) expanded.delete(r.id);
          else expanded.add(r.id);
          renderRegions();
        });
        row.appendChild(chev);
      }
      row.addEventListener("click", () => opts.removeRegion(r.id));
      regionRows.append(row);
      if (r.kind === "adsb" && expanded.has(r.id)) regionRows.appendChild(renderEditor(r));
    }
  }

  function setRegions(regions: Region[]): void {
    for (const id of [...expanded]) if (!regions.some((r) => r.id === id)) expanded.delete(id);
    lastRegions = regions;
    renderRegions();
  }

  function setRegionActivity(ids: Set<string>): void {
    const prev = activeIds;
    if (prev && prev.size === ids.size && [...ids].every((i) => prev.has(i))) return;
    activeIds = ids;
    renderRegions();
  }

  function setRegionArmed(kind: RegionKind | null): void {
    armed = kind;
    for (const [k, btn] of regionBtns) {
      const on = k === kind;
      btn.classList.toggle("settings-btn-armed", on);
      btn.setAttribute("aria-pressed", String(on));
    }
  }

  setRegions([]);

  (panes.get("map") as HTMLElement).append(mapGroup, displayGroup);
  (panes.get("feeds") as HTMLElement).appendChild(feedGroup);
  (panes.get("boost") as HTMLElement).appendChild(boostGroup);
  (panes.get("sections") as HTMLElement).append(regionGroup, fillGroup);
  (panes.get("data") as HTMLElement).append(group, keysGroup);
  dialog.append(head, tabs, body);
  scrim.appendChild(dialog);
  root.appendChild(scrim);

  // Minimize: the dialog shrinks to its title bar and the scrim stops
  // swallowing pointer events, so the map is live behind an open-but-collapsed
  // modal. The modal stays OPEN (gear aria-pressed untouched); Escape restores
  // instead of closing while minimized, and reopening always shows it expanded.
  let minimized = false;
  function setMinimized(on: boolean, moveFocus = true): void {
    if (on === minimized) return;
    minimized = on;
    dialog.classList.toggle("settings-modal--min", on);
    scrim.classList.toggle("settings-scrim--min", on);
    tabs.hidden = on;
    body.hidden = on;
    minBtn.setAttribute("aria-expanded", String(!on));
    minBtn.setAttribute("aria-label", on ? "Expand settings" : "Minimize settings");
    if (!moveFocus) return;
    if (on) minBtn.focus();
    else (tabBtns.get(currentTab) as HTMLButtonElement).focus();
  }
  minBtn.addEventListener("click", () => setMinimized(!minimized));

  // Open/close posture. While open, focus starts inside the dialog and Tab
  // is trapped between the first and last focusable; Escape closes; the
  // opener regains focus on close. The gear owns aria-pressed, fed by
  // onVisibility — the dialog never reaches into the control row.
  let opened = false;
  let lastFocus: HTMLElement | null = null;
  function focusables(): HTMLElement[] {
    return Array.from(dialog.querySelectorAll("button, input, select, [tabindex]")) as HTMLElement[];
  }
  function setOpen(on: boolean): void {
    if (on === opened) return;
    opened = on;
    scrim.hidden = !on;
    // A reopened modal is always shown expanded (close resets the transient
    // collapse); restoring without a focus move keeps the gear's focus return.
    if (minimized) setMinimized(false, false);
    if (on) {
      const ae = document.activeElement as HTMLElement | null;
      lastFocus = ae && typeof ae.focus === "function" ? ae : null;
      (tabBtns.get(currentTab) as HTMLButtonElement).focus();
    } else if (lastFocus) {
      lastFocus.focus();
      lastFocus = null;
    }
    opts.onVisibility?.(opened);
  }
  scrim.addEventListener("click", (e: Event) => {
    // Clicks on dialog contents bubble through the scrim: only a click on
    // the backdrop itself closes.
    if (!e || e.target === scrim) setOpen(false);
  });
  dialog.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      // While minimized, Escape restores the panel first; closing takes a
      // second press (or the × / scrim / gear).
      if (minimized) {
        setMinimized(false);
        return;
      }
      setOpen(false);
      return;
    }
    if (e.key !== "Tab") return;
    // Hidden tabs/body leave no Tab stops; closest is absent in the bare
    // DOM shims, where the class-based hide still keeps real browsers right.
    const items = focusables().filter((el) => !(typeof el.closest === "function" ? el.closest("[hidden]") : null));
    if (items.length === 0) return;
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const ae = document.activeElement as HTMLElement | null;
    if (e.shiftKey && ae === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && ae === last) {
      e.preventDefault();
      first.focus();
    }
  });

  const markStorageSent = commitOnEnter(storageInput, (v) => opts.update({ storageCapGb: v }));

  const markCacheSent = debouncedNumber(cacheInput, (v) => opts.update({ ramCacheGb: v }));

  let lastPinSig: string | null = null;
  function renderPins(list: Pin[]): void {
    const sig = list.map((p) => `${p.id}:${p.from}:${p.to}`).join("|");
    if (sig === lastPinSig) return;
    lastPinSig = sig;
    pins.replaceChildren();
    if (list.length === 0) {
      pins.textContent = "(none)";
      return;
    }
    for (const pin of list) {
      const row = document.createElement("div");
      row.className = "settings-pin-row";
      const range = document.createElement("span");
      range.textContent = formatPinRange(pin.from, pin.to);
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "settings-pin-remove";
      rm.textContent = "×";
      rm.setAttribute("aria-label", "Remove pinned range");
      rm.addEventListener("click", () => opts.removePin(pin.id));
      row.append(range, rm);
      pins.appendChild(row);
    }
  }

  function setStats(s: SettingsStats): void {
    if (document.activeElement !== storageInput) {
      storageInput.value = String(s.storageCapGb);
      markStorageSent(s.storageCapGb);
    }
    if (document.activeElement !== cacheInput) {
      cacheInput.value = String(s.ramCacheGb);
      markCacheSent(s.ramCacheGb);
    }
    cacheVal.textContent = s.ramCacheGb === 0 ? "off" : `${s.ramCacheGb} GB`;
    storageLine.textContent = `using ${formatBytes(s.usedBytes)} (pinned ${formatBytes(s.pinnedBytes)})`;
    cacheLine.textContent = `holding ${formatBytes(s.cacheUsedBytes)}`;
    sourcesLine.textContent = s.journal
      ? `Raw sources: ${formatBytes(s.journal.bytes)} in ${s.journal.files} files (data/sources/)`
      : "";
    const over = s.usedBytes - s.storageCapGb * GB;
    warnLine.classList.toggle("warn", over > 0);
    warnLine.textContent = over > 0 ? `⚠ pinned data exceeds cap by ${formatBytes(over)}` : "";
    homeVal.textContent = s.homeRegion ? `${s.homeRegion.lat.toFixed(2)}, ${s.homeRegion.lon.toFixed(2)}` : "not parked";
    // Patch-view stale note: store the frame truth, render through the
    // basemap gate (syncPatchStale) so a patch-frame never labels a gibs
    // row and vice versa.
    patchStaleDate = s.patchStaleDate ?? null;
    syncPatchStale();
    // No-key state is server-sourced (secondaryEnabled false), never guessed;
    // re-applied on every setStats so a later key addition re-enables it.
    const noKey = s.secondaryEnabled === false;
    parkBtn.disabled = noKey;
    parkBtn.textContent = noKey ? PARK_TEXT_NOKEY : PARK_TEXT;
    // Group-level credit readout (BoostStatus v2): shown once here, never
    // per row; absent/zero (pre-T2 server) renders nothing.
    boostToday.textContent = (s.boostCreditsToday ?? 0) > 0 ? `${s.boostCreditsToday} cr today` : "";
    renderPins(s.pins);
  }

  function setSatelliteDate(iso: string): void {
    committedDate = iso;
    dateInput.value = iso;
    syncDateLabel(); // the today note tracks the date from every seam
  }

  function setSatelliteProduct(p: SatProductChoice): void {
    productSel.value = p;
  }

  // A fresh commit changes the date the boot verdict was about — main turns
  // the hint off at the commit seam; this setter is the idempotent mirror.
  function setSatelliteDateHint(hint: SatelliteDateHint): void {
    dateHint = hint;
    syncDateLabel();
  }

  function setGlobe(on: boolean): void {
    globeOn = on;
    syncAir3dRows();
  }

  // R5 self-disable restore: mirror reality into the checkbox without
  // emitting anything — the persisted wish (radar.air3d) stays untouched.
  function setAir3dChecked(on: boolean): void {
    air3dCb.checked = on;
    syncAir3dRows();
  }

  // Quick settings menu: hand main the applier that mirrors quick-menu
  // row changes into these controls — posture refreshed, nothing emitted.
  opts.onQuickSettingsChange?.((patch) => {
    if (patch.basemap !== undefined && isBasemapChoice(patch.basemap) && patch.basemap !== basemap) {
      basemap = patch.basemap;
      bmSel.value = basemap;
      syncSatelliteRows();
      syncBlendRow();
    }
    if (patch.satelliteDate !== undefined) setSatelliteDate(patch.satelliteDate);
    if (patch.blend !== undefined && !blendLocked) {
      blendInput.value = String(patch.blend);
      blendVal.textContent = `${patch.blend} %`;
    }
    if (patch.air3d !== undefined) air3dCb.checked = patch.air3d;
    if (patch.air3dExag !== undefined) {
      exagAutoCb.checked = patch.air3dExag === "auto";
      if (typeof patch.air3dExag === "number") {
        exagInput.value = String(patch.air3dExag);
        exagVal.textContent = `${patch.air3dExag} ×`;
      }
    }
    if (patch.motion !== undefined) motionInput.checked = patch.motion;
    if (patch.airMesh3d !== undefined) airMesh3dCb.checked = patch.airMesh3d;
    if (patch.labelsOnly !== undefined) labelsCb.checked = patch.labelsOnly;
    if (patch.iconSizeMode !== undefined) worldCb.checked = patch.iconSizeMode === "world";
    if (patch.iconScale !== undefined) {
      iconScaleInput.value = String(patch.iconScale);
      iconScaleVal.textContent = `${patch.iconScale} %`;
    }
    if (patch.mapLod !== undefined) {
      lodInput.value = String(patch.mapLod);
      lodVal.textContent = lodValueText(patch.mapLod);
    }
    if (patch.lodStream !== undefined) lodStreamCb.checked = patch.lodStream;
    if (patch.lodDeep !== undefined) lodDeepCb.checked = patch.lodDeep;
    syncLodDeepRow();
    if (patch.globe !== undefined) globeOn = patch.globe;
    syncAir3dRows();
  });

  function setAirMesh3dChecked(on: boolean): void {
    airMesh3dCb.checked = on;
  }

  return {
    setStats,
    setRegions,
    setRegionArmed,
    setRegionActivity,
    setSatelliteDate,
    setSatelliteProduct,
    setSatelliteDateHint,
    setGlobe,
    setAir3dChecked,
    setAirMesh3dChecked,
    feedRates: feedGroup,
    filtersHost: panes.get("filters") as HTMLElement,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!opened),
    isOpen: () => opened,
  };
}
