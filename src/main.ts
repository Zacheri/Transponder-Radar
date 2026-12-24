import { createMap } from "./map/map.js";
import { createKindIconRegistrar } from "./map/icons.js";
import { createAirframeIconLoader } from "./map/airframes-icons.js";
import { addCraftSource, addCraftLayers, iconSizeExpr, setCraftData, setPlaybackMode } from "./map/layers.js";
import {
  addTrackLayers,
  setTrailData,
  clearTrailData,
  setPredictedData,
  clearPredicted,
  setDestMarker,
  clearDestMarker,
  dropTrailSpikes,
  destMatchesFlight,
  trailBearingDeg,
  trimToCurrentFlight,
  lastFlightSegment,
  unwrapLongitudes,
} from "./map/trackLayers.js";
import { addHotzoneLayer, setHotzones } from "./map/hotzone.js";
import { addAisTileLayers, setAisTileBoxes } from "./map/aisTiles.js";
import { startMotionTick } from "./map/motion.js";
import { ClientStore } from "./data/store.js";
import { RadarSocket } from "./data/ws.js";
import type { AircraftInfo, FlightRoute, TrackPoint } from "./data/ws.js";
import { buildFeatureCollection, airframeIconBase, cullingBox, type FeatureBuildOpts } from "./data/features.js";
import { buildIconFilter } from "./data/filter.js";
import { createCoalescedRun } from "./data/coalesce.js";
import { decodeSupported, createDecodePool } from "./data/decode.js";
import { createPlaybackEngine, playbackRenderCap, type PlaybackApi } from "./data/playback.js";
import { AIR_KINDS, SEA_KINDS, KIND_FALLBACK_ICON, afIconName, colorKey } from "../shared/craft.js";
import type { AirKind, Craft, CraftKind } from "../shared/craft.js";
import { greatCircle, destinationPoint } from "../shared/geo.js";
import type { LonLat } from "../shared/geo.js";
import { effectiveColor, loadIconColors, saveIconColors, setKindColor, type IconColorState } from "./data/icon-colors.js";
import {
  clearSatelliteDateWanted,
  loadSatelliteBlend,
  markSatelliteDateExplicit,
  isSatelliteChoice,
  normalizeSatelliteDate,
  saveBasemap,
  saveSatelliteBlend,
  saveSatelliteDate,
  saveSatelliteProduct,
  type SatelliteProductKey,
  type BasemapChoice,
  type SatelliteDateHint,
} from "./data/basemap-cfg.js";
import { tileRanges, warmTarget } from "./data/tile-warm.js";
import {
  SAT_LAYER_ID,
  SAT_SOURCE_ID,
  applyBasemap,
  effectiveSatelliteBlend,
  browserSessionStorage,
  healStaleSatelliteDate,
  viewTileSpec,
  needsBasemapReload,
  plainSatProbe,
  setSatelliteBlend,
} from "./map/basemap.js";
import { loadMotion, saveMotion } from "./data/motion-cfg.js";
import { createTileWatch } from "./data/tilewatch.js";
import { createSatRecheck } from "./data/sat-recheck.js";
import { createAir3dLayer, type Air3dTrailPoint } from "./map/air3d.js";
import { createAir3dWiring } from "./map/air3d-wiring.js";
import { loadAir3dEnabled, loadAir3dExag, saveAir3dEnabled, saveAir3dExag } from "./data/air3d-cfg.js";
import { loadAirMesh3d, loadLabelsOnly, saveAirMesh3d, saveLabelsOnly } from "./data/airframe-cfg.js";
import {
  loadIconScale,
  loadIconSizeMode,
  sanitizeIconScale,
  saveIconScale,
  saveIconSizeMode,
  type IconSizeMode,
} from "./data/airframe-cfg.js";
import {
  loadLodDeep,
  loadLodStream,
  loadMapLod,
  saveLodDeep,
  saveLodStream,
  saveMapLod,
} from "./data/lod-cfg.js";
import { loadProjection } from "./data/projection-cfg.js";
import { bootRegions, commitRegion, dropRegion, setRegionBoost } from "./data/regions-actions.js";
import { type Region, type RegionKind } from "./data/regions.js";
import { addRegionLayers, createRegionDrawer, setRegionData } from "./map/regions.js";
import {
  clampZonesBoost,
  DEFAULT_ZONES_AUTO,
  parseZonesCfg,
  serializeZonesCfg,
  ZONES_BOOST_DEFAULT_MS,
  ZONES_CFG_KEY,
  type ZonesCfg,
} from "./ui/zones-cfg.js";
import { buildAisSections, buildZonesConfig } from "./data/zones-assembly.js";
import { RAM_CACHE_GB_DEFAULT, STORAGE_CAP_GB_DEFAULT } from "../shared/limits.js";
import { createPanel, type TrailBudget } from "./ui/panel.js";
import { createFilters } from "./ui/filters.js";
import { createHud } from "./ui/hud.js";
import { createFeedRate } from "./ui/pollrate.js";
import { createTimeline } from "./ui/timeline.js";
import { DEFAULT_VIEW_SEL, computeViewWindow, parseViewSel } from "./ui/format.js";
import type { ViewSel } from "./ui/format.js";
import { createSettings, type SettingsStats } from "./ui/settings.js";
import { createQuickSettings, type QuickSettingsPatch } from "./ui/quicksettings.js";
import { createTrafficPanel } from "./ui/traffic.js";
import { ReplayGate } from "./data/replay.js";
import { createBrowserTx } from "./data/browser-tx.js";

const container = document.getElementById("map");
if (!container) throw new Error("#map missing");

// The gear in the control-row opens the settings modal (created below — the
// closure resolves it after boot, socket-callback idiom).
const boot = await createMap(container, () => settingsUi.toggle());
const map = boot.map;
const mapControls = boot.controls;
// Browser-verify harness hook (scripts/browser-verify): dev builds expose the
// live map so cases can drive the shipped wiring headlessly. Dropped from
// production builds by the DEV guard.
if (import.meta.env.DEV) (globalThis as { __radarMap?: unknown }).__radarMap = map;
// Map display (spec 2026-11-30 §C): main owns the persisted basemap/date/
// blend trio; the drawer only edits. The resolved boot choice is the only
// carto-availability signal there is (no status field): an openfreemap boot
// means the last definitive probe said no carto → label overlay disabled
// (§F4). A satellite boot skipped the probe and assumes carto works — worst
// case the label tiles 502 and the satellite renders unblended.
const cartoAvailable = boot.basemap !== "openfreemap";
let basemapChoice = boot.basemap;
// The EFFECTIVE boot date from createMap's heal (fix wave 2026-12-07): on a
// boot-budget overrun it may carry a probe-cache render preference that
// storage never got — reading localStorage here instead would disagree with
// what the map is actually painting. The product half of the pair (wave 21)
// rides the same rule.
let satelliteDate = boot.satelliteDate;
let satelliteProduct = boot.satelliteProduct;
// The settings date row's verdict, mirrored here so updateImagery can
// re-apply the current state after a rebuild (setSatelliteDateHint is the
// only writer; boot.satelliteDateHint is its seed).
let satelliteDateHint: SatelliteDateHint = boot.satelliteDateHint;
let satelliteBlend = loadSatelliteBlend(localStorage);
const store = new ClientStore();
const infoCache = new Map<string, AircraftInfo | null>();
// Flight-context caches for the panel's read-through hooks (infoCache idiom).
const routeCache = new Map<string, FlightRoute | null>();
const budgetCache = new Map<string, TrailBudget>();
let lastFaaState: string | null = null;
// Dead-backend banner check timer (see onConnection).
let backendCheckTimer: ReturnType<typeof setTimeout> | null = null;
const panel = createPanel(document.getElementById("app") as HTMLElement, {
  getInfo: (id) => infoCache.get(id),
  requestInfo: (id) => socket?.sendAircraftInfo(id),
  getRoute: (id) => routeCache.get(id),
  getBudget: (id) => budgetCache.get(id),
  requestTrail: (id) => {
    if (id === trailId) sendTrail(false); // manual fetch: exempt from the auto budget
  },
  onDestClick: (dest) => {
    setDestMarker(map, dest);
    // Right padding clears the 280 px docked panel so the marker stays visible.
    map.flyTo({ center: [dest.lon, dest.lat], zoom: Math.max(map.getZoom(), 8), padding: { right: 304 } });
  },
  onClose: () => clearTrail(),
});
const hud = createHud(document.getElementById("app") as HTMLElement);
let visible = new Set<CraftKind>([...AIR_KINDS, ...SEA_KINDS]);
let filters: { setCounts(c: Map<CraftKind, number>): void } | null = null;
// Smooth motion: live frames dead-reckon air craft ahead of their last fix
// (spec 2026-11-23-smooth-motion). Boot-restored like radar.zonesCfg — the
// drawer owns the row, main owns the flag, persistence and the repaint tick.
let motionOn = loadMotion(localStorage);
let stopMotion: (() => void) | null = null;
// Icon size (percent, radar.iconScale): boot-restored like radar.motion. The
// flat craft-icons layer is built with it (style build below) and live
// changes ride setLayoutProperty.
let iconScale = loadIconScale(localStorage);
let iconSizeMode: IconSizeMode = loadIconSizeMode(localStorage);
// 3D altitude view (wave 15): boot-restored like radar.motion (default off),
// exaggeration "auto" or a manual 1–20. Main owns persistence and the apply
// glue (air3d-wiring); the Display rows only edit. Globe-only (R3): on
// mercator the layer stays out of the style and the rows go disabled.
let air3dOn = loadAir3dEnabled(localStorage);
let air3dExag: "auto" | number = loadAir3dExag(localStorage);
// Globe mesh rendering (wave 25, radar.airMesh3d, default ON): the air-mesh
// layer draws top-down procedural aircraft on the globe even with the 3D
// altitude view off; OFF forces the raster-quad path (and with altitude
// also off, the native flat icons). Boot-restored; the wiring owns runtime.
let airMesh3dOn = loadAirMesh3d(localStorage);
// Labels-only (radar.labelsOnly): craft icons hidden, text labels kept, and
// both 3D air modes stay out.
let labelsOnlyOn = loadLabelsOnly(localStorage);
// Map detail (LOD, wave 27): stages of raster render detail given up, plus
// the stream-at-the-cap and deep-warm switches. Boot-restored like
// radar.labelsOnly — the FIRST basemap style already honors the cap because
// map.ts reads radar.mapLod where it builds it (main reads it here for the
// settings rows). The warm-queue wiring is Task 3, so the stream/deep sinks
// stay persist-only until then.
let mapLod = loadMapLod(localStorage);
let lodStreamOn = loadLodStream(localStorage);
let lodDeepOn = loadLodDeep(localStorage);
// Map sections (spec 2026-11-26 §B): main owns the persisted list and the
// live draw drawer; the settings drawer renders rows and forwards arm/remove
// clicks. Armed state lives here — the drawer can also end from Escape, blur
// or a commit on the map, so main pushes it back via setRegionArmed.
let regions: Region[] = bootRegions(localStorage);
let regionArmed: RegionKind | null = null;
let regionDrawer: { cancel(): void } | null = null;
function paintRegions(): void {
  setRegionData(map, regions);
}
function syncRegionUi(): void {
  settingsUi.setRegions(regions);
  settingsUi.setRegionArmed(regionArmed);
}
function armRegion(kind: RegionKind | null): void {
  regionDrawer?.cancel();
  regionDrawer = null;
  regionArmed = kind;
  settingsUi.setRegionArmed(kind);
  if (!kind) return;
  regionDrawer = createRegionDrawer(map, {
    kind,
    onCommit: (rect) => {
      const res = commitRegion(regions, kind, rect, localStorage);
      regionDrawer = null;
      regionArmed = null;
      regions = res.list; // rejected commit → same list; repaint is a no-op
      paintRegions();
      syncRegionUi();
      refreshZonesSend();
      refreshAisSend();
    },
    onCancel: () => {
      regionDrawer = null;
      regionArmed = null;
      syncRegionUi();
    },
  });
}
// Hot-zone boost config (spec R3, v2): restored at boot, before the socket
// exists AND before the settings drawer is built (it renders the auto
// controls from this value). main owns persistence; the drawers only edit
// the value, keeping the config's single source here.
let zonesCfg: ZonesCfg =
  parseZonesCfg(localStorage.getItem(ZONES_CFG_KEY)) ?? {
    kinds: [],
    boostMs: ZONES_BOOST_DEFAULT_MS,
    auto: DEFAULT_ZONES_AUTO,
  };
zonesCfg.boostMs = clampZonesBoost(zonesCfg.boostMs);
// Map-display rows: the settings modal and the quick settings menu drive
// the SAME setters below — each change does its work once, then mirrorMapRows
// pushes the field onto both surfaces (the modal applier, registered through
// onQuickSettingsChange, and quickUi.sync; each is a no-emit display refresh,
// so neither echo-loops nor double-applies). Persistence and map logic stay
// exclusively here.
let applySettingsPatch: ((patch: QuickSettingsPatch) => void) | null = null;
function mirrorMapRows(patch: QuickSettingsPatch): void {
  applySettingsPatch?.(patch);
  quickUi.sync(patch);
}
const changeBasemap = (c: BasemapChoice): void => {
  const prev = basemapChoice;
  basemapChoice = c;
  saveBasemap(c, localStorage);
  if (needsBasemapReload(prev, c)) {
    location.reload();
    return;
  }
  // c cannot be openfreemap here: needsBasemapReload is true on that side.
  const raster = c as Exclude<typeof c, "openfreemap">;
  const blend = effectiveSatelliteBlend(satelliteBlend, cartoAvailable);
  applyBasemap(map, raster, { date: satelliteDate, product: satelliteProduct, blend, cartoAvailable, lodCap: mapLod });
  mirrorMapRows({ basemap: c });
  scheduleWarmAim(); // a new source ladder is a new warm target
};
const commitSatelliteDate = (iso: string): void => {
  satelliteDate = normalizeSatelliteDate(iso); // corrupt → default (yesterday)
  saveSatelliteDate(satelliteDate, localStorage);
  // A settings commit is an explicit pick: provenance marker cleared, so
  // the boot resolver/heal honor it verbatim forever (fix wave 2026-12-04),
  // and a boot-heal's remembered wish no longer applies (fix wave 2026-12-05).
  markSatelliteDateExplicit(localStorage);
  clearSatelliteDateWanted(localStorage);
  mirrorMapRows({ satelliteDate });
  applySatelliteDateHint({ kind: "none" });
  // The date rides the tile URL: re-apply the source so every tile refetches.
  if (basemapChoice === "gibs") {
    const blend = effectiveSatelliteBlend(satelliteBlend, cartoAvailable);
    applyBasemap(map, "gibs", { date: satelliteDate, product: satelliteProduct, blend, cartoAvailable, lodCap: mapLod });
  }
  scheduleWarmAim(); // the date (re)names the warm target
};
const changeSatelliteProduct = (p: SatelliteProductKey): void => {
  satelliteProduct = p;
  saveSatelliteProduct(p, localStorage);
  // A product commit is an explicit wish for the current (product, date)
  // pair — same marker as the date commit (wave 22 picker).
  markSatelliteDateExplicit(localStorage);
  mirrorMapRows({ satelliteProduct: p });
  applySatelliteDateHint({ kind: "none" });
  if (basemapChoice === "gibs") {
    const blend = effectiveSatelliteBlend(satelliteBlend, cartoAvailable);
    applyBasemap(map, "gibs", { date: satelliteDate, product: satelliteProduct, blend, cartoAvailable, lodCap: mapLod });
  }
  scheduleWarmAim(); // the product (re)names the warm target
};
const changeBlend = (v: number): void => {
  satelliteBlend = v;
  saveSatelliteBlend(v, localStorage);
  setSatelliteBlend(map, v, cartoAvailable, mapLod);
  mirrorMapRows({ blend: v });
};
const changeMotion = (on: boolean): void => {
  motionOn = on;
  saveMotion(on, localStorage);
  syncMotionTick();
  // flush, not void refresh(): immediate, and single-flight — an in-flight
  // refresh that started motion-ON can never land after this OFF rebuild
  refreshRun.flush();
  mirrorMapRows({ motion: on });
};
const changeIconScale = (v: number): void => {
  iconScale = sanitizeIconScale(v);
  saveIconScale(iconScale, localStorage);
  // The layer may be mid-rebuild (style event); setupStyleLayers re-applies
  // the current state when it lands, so a skip here is never a lost change.
  if (map.getLayer("craft-icons")) map.setLayoutProperty("craft-icons", "icon-size", iconSizeExpr(iconScale, iconSizeMode));
  air3d.setIconScale(iconScale); // air-3d span + LOD + pick radius (wave 25)
  mirrorMapRows({ iconScale });
};
const changeIconSizeMode = (mode: IconSizeMode): void => {
  iconSizeMode = mode;
  saveIconSizeMode(mode, localStorage);
  if (map.getLayer("craft-icons")) map.setLayoutProperty("craft-icons", "icon-size", iconSizeExpr(iconScale, iconSizeMode));
  air3d.setIconSizeMode(mode);
  map.triggerRepaint(); // the 3D bake switches meters reference
  mirrorMapRows({ iconSizeMode: mode });
};
const changeAir3d = (on: boolean): void => {
  saveAir3dEnabled(on, localStorage);
  applyAir3d(on);
  mirrorMapRows({ air3d: on });
};
const changeAirMesh3d = (on: boolean): void => {
  airMesh3dOn = on;
  saveAirMesh3d(on, localStorage);
  air3d.setMeshEnabled(on);
  map.triggerRepaint();
  mirrorMapRows({ airMesh3d: on });
};
const changeLabelsOnly = (on: boolean): void => {
  labelsOnlyOn = on;
  saveLabelsOnly(on, localStorage);
  applyLabelsOnly();
  air3d.setLabelsOnly(on);
  map.triggerRepaint();
  mirrorMapRows({ labelsOnly: on });
};
const changeAir3dExag = (v: "auto" | number): void => {
  // The live layer reads this through its getter closure — no re-apply.
  air3dExag = v;
  saveAir3dExag(v, localStorage);
  // With motion off and the feeds quiet no frame may be coming: nudge one
  // so the exaggeration change lands while the map otherwise sits still.
  map.triggerRepaint();
  mirrorMapRows({ air3dExag: v });
};
const changeMapLod = (n: number): void => {
  mapLod = n;
  saveMapLod(localStorage, n);
  // The cap lives in the raster sources' maxzoom, so it is applied by the
  // sanctioned rebuild (remove+add — the Settings date-commit path; setTiles
  // churn is the banned raster-crash class). openfreemap is a vector style:
  // it always renders at full detail, nothing to re-apply.
  if (basemapChoice !== "openfreemap") {
    const raster = basemapChoice as Exclude<typeof basemapChoice, "openfreemap">;
    const blend = effectiveSatelliteBlend(satelliteBlend, cartoAvailable);
    applyBasemap(map, raster, {
      date: satelliteDate,
      product: satelliteProduct,
      blend,
      cartoAvailable,
      lodCap: mapLod,
    });
  }
  mirrorMapRows({ mapLod: n });
};
const changeLodStream = (on: boolean): void => {
  lodStreamOn = on;
  saveLodStream(localStorage, on);
  mirrorMapRows({ lodStream: on });
  // Streaming just stopped: the sources snap to their caps, and the warm
  // queue becomes the only path to deep imagery — aim it now (the viewport
  // hasn't moved, so no moveend will). Turning it back ON needs nothing:
  // the sources stream deep again by themselves.
  if (!on) sendWarmAim();
};
const changeLodDeep = (on: boolean): void => {
  lodDeepOn = on;
  saveLodDeep(localStorage, on);
  mirrorMapRows({ lodDeep: on });
  // The deep flag rides every aim through sendWarmAim's read of lodDeepOn;
  // re-aim while streaming is off so the toggle reaches the queue at once
  // (the server dedupes the coords it already has).
  if (!lodStreamOn) sendWarmAim();
};
// Warm aim (wave 27-A): with streaming off the raster sources stay capped,
// so the ONLY path to deep imagery is the server's eager warm queue. Aim it
// at the settled viewport — own 1 s debounce (separate from the ais/adsb
// tile timers: different gates, different cadence), fired by moveend, the
// stream/deep flips above, and the basemap/date/product commits. Gates:
// streaming off, raster choice (openfreemap has no ladder to pre-fetch),
// !rewound and !document.hidden (the sat-recheck posture — a hidden tab
// warms nothing).
let warmTimer: number | null = null;
function sendWarmAim(): void {
  if (lodStreamOn || replay.rewound || document.hidden) return;
  const target = warmTarget(basemapChoice, satelliteProduct, satelliteDate);
  if (!target || !socket) return;
  const b = map.getBounds();
  const ranges = tileRanges({
    west: b.getWest(),
    south: b.getSouth(),
    east: b.getEast(),
    north: b.getNorth(),
    zoom: map.getZoom(),
    natural: target.natural,
    deep: lodDeepOn,
  });
  if (ranges.length === 0) return; // world view / over budget: next aim retries
  socket.sendTileWarm(target.source, target.date, ranges);
}
function scheduleWarmAim(): void {
  if (lodStreamOn) return; // streaming: no queue to aim, no timer to burn
  if (warmTimer != null) window.clearTimeout(warmTimer);
  warmTimer = window.setTimeout(() => {
    warmTimer = null;
    sendWarmAim();
  }, 1000);
}
// "Update imagery" (intra-day slices, 2026-12-08): re-fetch the shown
// (product, date) from scratch — the server drops its cached day, we drop
// our probe verdicts for that pair, and the source rebuilds through the
// sanctioned path (fresh tile cache; setTiles stays banned). Today is the
// point: GIBS adds slices all UTC day. A rejection rides to the date row's
// quiet offline flash on either surface; nothing else acts on it.
const updateImagery = async (): Promise<void> => {
  const res = await fetch(`/tiles/refresh/${satelliteProduct}/${satelliteDate}`);
  if (!res.ok) throw new Error(`tile refresh ${res.status}`);
  try {
    // Drop this pair's cached probe verdicts so the first post-refresh
    // boot/heal re-probes (sessionStorage, not StorageLike: key iteration).
    const raw = window.sessionStorage;
    const prefix = `radar.satProbe.${satelliteProduct}:${satelliteDate}`;
    for (let i = raw.length - 1; i >= 0; i--) {
      const key = raw.key(i);
      if (key?.startsWith(prefix)) raw.removeItem(key);
    }
  } catch {
    /* blocked storage: the TTL and the watchdog already bound staleness */
  }
  const raster = map.getStyle()?.layers.some((l) => l.id === SAT_LAYER_ID) ? "gibs" : "carto";
  const blend = effectiveSatelliteBlend(satelliteBlend, cartoAvailable);
  applyBasemap(map, raster, { date: satelliteDate, product: satelliteProduct, blend, cartoAvailable, lodCap: mapLod });
  applySatelliteDateHint(satelliteDateHint); // refresh re-applies the row state
};
// API keys (Data tab, 2026-12-09): the presence GET carries booleans only —
// no value ever passes through this seam either — and a save is one PUT that
// rewrites .env in place; the row's restart note honors restartRequired.
const loadKeys = async (): Promise<Record<string, boolean>> => {
  const res = await fetch("/settings/keys");
  if (!res.ok) throw new Error(`keys presence ${res.status}`);
  return (await res.json()) as Record<string, boolean>;
};
const saveKey = async (name: string, value: string): Promise<void> => {
  const res = await fetch("/settings/keys", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, value }),
  });
  if (!res.ok) throw new Error(`keys save ${res.status}`);
};
const settingsUi = createSettings(document.getElementById("app") as HTMLElement, {
  update: (p) => socket?.sendSettingsUpdate(p),
  removePin: (id) => socket?.sendPinRemove(id),
  parkHome: () => {
    const c = map.getCenter();
    socket?.sendSettingsUpdate({ homeRegion: { lat: c.lat, lon: c.lng } });
  },
  clearHome: () => socket?.sendSettingsUpdate({ homeRegion: null }),
  motionOn,
  setMotion: changeMotion,
  iconScaleInitial: iconScale,
  setIconScale: changeIconScale,
  iconSizeMode,
  setIconSizeMode: changeIconSizeMode,
  air3dOn,
  setAir3d: changeAir3d,
  air3dExag,
  setAir3dExag: changeAir3dExag,
  airMesh3dOn,
  setAirMesh3d: changeAirMesh3d,
  labelsOnlyOn,
  setLabelsOnly: changeLabelsOnly,
  mapLodInitial: mapLod,
  setMapLod: changeMapLod,
  lodStreamOn,
  setLodStream: changeLodStream,
  lodDeepOn,
  setLodDeep: changeLodDeep,
  globeInitial: isGlobeProjection(),
  onArmRegion: armRegion,
  removeRegion: (id) => {
    regions = dropRegion(regions, id, localStorage);
    paintRegions();
    syncRegionUi();
    refreshZonesSend();
    refreshAisSend();
  },
  // Traffic boost (spec 2026-11-27 §F): settings owns the auto knobs + rate
  // and the per-section editors; every change persists (zonesCfg /
  // radar.regions) and re-sends the wire config. No syncRegionUi from
  // onRegionBoost on purpose — the drawer keeps its own optimistic mirror,
  // and a rebuild mid-slider-drag would yank the control.
  zonesInitial: zonesCfg,
  getZones: () => zonesCfg,
  onZonesChange: applyZonesCfg,
  onRegionBoost: (id, boost) => {
    regions = setRegionBoost(regions, id, boost, localStorage);
    refreshZonesSend();
  },
  kindColor: (k) => iconColorFor(k),
  // Map display (spec 2026-11-30 §C): the rows only edit — every change goes
  // through the shared setters above (changeBasemap keeps the reload dance
  // and the §F4 effective-blend clamp; commitSatelliteDate owns the explicit
  // -pick provenance and the tile-URL re-apply).
  basemapInitial: basemapChoice,
  onBasemapChange: changeBasemap,
  satelliteDateInitial: satelliteDate,
  onSatelliteDate: commitSatelliteDate,
  satelliteProductInitial: satelliteProduct,
  onSatelliteProduct: changeSatelliteProduct,
  updateImagery,
  loadKeys,
  saveKey,
  blendInitial: satelliteBlend,
  satelliteDateHint: boot.satelliteDateHint,
  onBlend: changeBlend,
  cartoAvailable,
  // Gear aria-pressed mirrors the modal (gear click, Escape, scrim, ×).
  onVisibility: (open) => mapControls.setSettingsOpen(open),
  // Quick settings menu: capture the modal's mirror applier; main
  // invokes it from mirrorMapRows on every quick-menu row change.
  onQuickSettingsChange: (apply) => {
    applySettingsPatch = apply;
  },
});
settingsUi.setRegions(regions);

// Quick settings menu: the top-left dropdown of the Map-display rows
// (where the pre-modal filters drawer drew). Same setters as the modal rows,
// boot values from the same main-owned state.
const quickUi = createQuickSettings(document.getElementById("app") as HTMLElement, {
  basemapInitial: basemapChoice,
  satelliteDateInitial: satelliteDate,
  satelliteDateHint: boot.satelliteDateHint,
  blendInitial: satelliteBlend,
  motionOn,
  iconScaleInitial: iconScale,
  onIconScale: changeIconScale,
  iconSizeMode,
  onIconSizeMode: changeIconSizeMode,
  air3dOn,
  air3dExag,
  airMesh3dOn,
  globeInitial: isGlobeProjection(),
  cartoAvailable,
  updateImagery,
  onBasemapChange: changeBasemap,
  onSatelliteDate: commitSatelliteDate,
  satelliteProductInitial: satelliteProduct,
  onSatelliteProduct: changeSatelliteProduct,
  onBlend: changeBlend,
  onMotion: changeMotion,
  onAir3d: changeAir3d,
  onAir3dExag: changeAir3dExag,
  onAirMesh3d: changeAirMesh3d,
  labelsOnlyOn,
  onLabelsOnly: changeLabelsOnly,
  mapLodInitial: mapLod,
  onMapLod: changeMapLod,
  lodStreamOn,
  onLodStream: changeLodStream,
  lodDeepOn,
  onLodDeep: changeLodDeep,
});

// Single writer of the hint: settings renders it, the mirror feeds
// updateImagery's re-apply (never write settingsUi.setSatelliteDateHint
// directly again).
const applySatelliteDateHint = (hint: SatelliteDateHint): void => {
  satelliteDateHint = hint;
  settingsUi.setSatelliteDateHint(hint);
  quickUi.setSatelliteDateHint(hint);
};

// Both registrars are created once and survive style reloads: each holds
// its registered-key set and re-adds every image on style.load — insurance
// kept from the 4.x full-rebuild era; the v5 in-place toggle no longer
// loses craft art.
const kindRegistrar = createKindIconRegistrar(map);
const afLoader = createAirframeIconLoader(map);
// Color-keyed names registered on the map by the last refresh(); playback
// frames reuse it instead of touching the store.
let lastRegistered: ReadonlySet<string> | undefined;
// Per-category icon colors: user overrides from localStorage over the kind
// defaults (KINDS[].color).
let iconColorState: IconColorState = loadIconColors(localStorage);
const iconColorFor = (kind: CraftKind): string => effectiveColor(kind, iconColorState);
// 3D altitude view glue (wave 15). The layer's exaggeration and zoom are
// read through live closures at render, so a settings change needs no
// re-apply; the instance itself is created fresh per enable (air3d-wiring).
// Globe truth: the inline style carries the projection at creation, so
// getProjection() answers once the style applies — pre-apply it serializes
// nothing (controls.ts header), and the stored wish is exactly what the map
// will boot on, so it stands in honestly for the pre-apply window. (Function
// declaration: createSettings reads it before this line runs.)
function isGlobeProjection(): boolean {
  return (map.getProjection()?.type ?? loadProjection(localStorage)) === "globe";
}

// Viewport culling (wave 23): the globe worker indexes every baked point,
// so zoomed-in views bake only the padded, quantized culling box. The
// quantization gives pan hysteresis — the key changes only when the view
// meaningfully moves — and whole-globe views cull nothing.
let lastCullKey = "";
function viewCull(): FeatureBuildOpts["viewport"] | undefined {
  try {
    const b = map.getBounds();
    const cb = cullingBox(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
    if (cb === null) {
      lastCullKey = "full";
      return undefined;
    }
    lastCullKey = cb.key;
    return cb.box;
  } catch {
    return undefined; // mid-morph/no style: bake everything
  }
}
const air3d = createAir3dWiring({
  map,
  isGlobe: isGlobeProjection,
  colorFor: (kind) => iconColorFor(kind as CraftKind),
  // Wave 25 boot values for the mesh layer: runtime flips ride
  // setMeshEnabled/setIconScale (changeAirMesh3d/changeIconScale).
  meshEnabledInitial: () => airMesh3dOn,
  iconScaleInitial: () => iconScale,
  iconSizeModeInitial: () => iconSizeMode,
  labelsOnlyInitial: () => labelsOnlyOn,
  // Seed policy at layer creation (final review I-1): the live store must
  // never paint under the REPLAY badge, so a rewound enable seeds from the
  // last replay frame instead of a live refresh.
  isRewound: () => replay.rewound,
  hasReplayFrame: () => lastPlayFrame !== null,
  seedLive: () => refreshRun.request(),
  seedReplay: () => {
    if (!lastPlayFrame) return;
    air3d.feed(
      buildFeatureCollection([...lastPlayFrame.values()], {
        ...(lastRegistered !== undefined ? { iconRegistered: lastRegistered, colorFor: iconColorFor } : {}),
        viewport: currentCull(),
      }),
    );
  },
  // The fresh layer starts with no trail; replay whatever selection is live
  // (applyTrailLayers feeds both the flat source and the lifted pass, and
  // no-ops when nothing is selected).
  seedTrail: () => applyTrailLayers(),
  createLayer: (onSelfDisable) =>
    createAir3dLayer({
      exag: () => air3dExag,
      zoom: () => map.getZoom(),
      // Same source as the native trail's feature color (kind color); the
      // engine reads it at trail rebuild, and every selection change re-feeds.
      trailColor: () => (trailKind == null ? "#4fc3f7" : iconColorFor(trailKind)),
      onSelfDisable,
    }),
  onSelfDisabled: (placement) => {
    // R5 restore: the wiring tore the dead layer down and the flat icons are
    // back immediately. Flip the RIGHT checkbox to match — and persist
    // NOTHING: the stored wishes (radar.air3d / radar.airMesh3d) survive a
    // reload, so a reload retries and one click revives here.
    if (placement === "altitude") {
      air3dOn = false;
      settingsUi.setAir3dChecked(false);
      quickUi.sync({ air3d: false });
      console.warn("air-3d: render failed — 3D view turned off, flat icons restored");
    } else {
      airMesh3dOn = false;
      settingsUi.setAirMesh3dChecked(false);
      quickUi.sync({ airMesh3d: false });
      console.warn("air-3d: render failed — mesh view turned off, flat icons restored");
    }
  },
});
function applyAir3d(on: boolean): void {
  air3dOn = on;
  // Seeding the fresh layer is the wiring's create-step (replay-aware —
  // final review I-1). The boot call runs pre-style, so the layer is never
  // created and no seed closure (refreshRun/lastPlayFrame/replay) is touched.
  air3d.apply(on);
}
applyAir3d(air3dOn); // boot restore — deferred until craft-icons exists
// Labels-only (radar.labelsOnly): the flat air+sea icons hide with the
// craft-icons layer, the two text layers keep drawing. A style rebuild
// re-creates the layers at default visibility — setupStyleLayers re-applies,
// so a mid-build skip here is never a lost change.
function applyLabelsOnly(): void {
  if (!map.getLayer("craft-icons")) return;
  map.setLayoutProperty("craft-icons", "visibility", labelsOnlyOn ? "none" : "visible");
}
// Playback engine, created at module scope after the timeline; the rewind
// gates read it as null until then.
let engine: PlaybackApi | null = null;
// Latest rendered playback frame (id → craft); playback frames never
// touch the store, so click/click-fallback and panel updates read this.
let lastPlayFrame: Map<string, Craft> | null = null;
// Playback metadata mirrored from status frames (defensive defaults).
let metaSnapshotMs = 60000;
let metaStaleMs = 120000;
let histFrom: number | null = null;
let histTo: number | null = null;
// User-chosen view within history; persisted. viewWindow() re-intersects it
// with histFrom/histTo on every call, so status frames refresh it for free.
let viewSel: ViewSel = parseViewSel(localStorage.getItem("radar.viewSel")) ?? DEFAULT_VIEW_SEL;
const viewWindow = () => computeViewWindow(histFrom, histTo, viewSel);
// Rebuild + send the v2 zones config (auto knobs + section boosts). main
// calls it on every config change, on every section-list change and on
// every socket open (server state is memory-only); the settings UI calls it
// when a section's boost is edited.
export function refreshZonesSend(): void {
  socket?.sendZonesConfig(buildZonesConfig(regions, zonesCfg));
}
// ais.sections send (spec 2026-11-28 §C): the drawn AIS boxes aim the aiscast
// home tile. main calls it on every section-list change and on every socket
// open, same lifecycle as the zones config (server state is memory-only).
// The largest-first assembly + cap live in buildAisSections.
export function refreshAisSend(): void {
  socket?.sendAisSections(buildAisSections(regions));
}
function applyZonesCfg(cfg: ZonesCfg): void {
  zonesCfg = cfg;
  try {
    localStorage.setItem(ZONES_CFG_KEY, serializeZonesCfg(cfg));
  } catch {
    // storage unavailable
  }
  refreshZonesSend();
}
let lastSeekT: number | null = null;
// Monotonic seek seq echoed on timeline.state replies: a reply whose seq is
// below the last applied one comes from a superseded seek and is dropped.
let seekSeq = 0;
let appliedSeekSeq = 0;
// Flight-context selection (spec §F): the air craft whose trail layers and
// credit-guarded refresh loop are active, plus the last replies the layers
// render. Seq counters mirror seekSeq/appliedSeekSeq for the two reply kinds.
let trailId: string | null = null;
let trailKind: CraftKind | null = null;
let trailPath: TrackPoint[] = [];
let trailRoute: FlightRoute | null = null;
let trackTimer: number | null = null;
let openSkyPollMs = 90000;
// Latest status mirror: gate the aiscast follow-tile sends on the server's
// real secondary-enabled field (optional chain guards pre-secondary frames).
let aiscastEnabled = false;
let adsbFillEnabled = false;
// Latches once any status frame carries the T2 id/manual fields: rows then
// get live active/idle on every frame (empty set = all idle). Frames without
// either field never flip it — rows degrade silently to idle-unknown.
let sawManualZones = false;
let trackSeq = 0;
let appliedTrackSeq = 0;
let contextSeq = 0;
let appliedContextSeq = 0;
let lastStats: SettingsStats = {
  storageCapGb: STORAGE_CAP_GB_DEFAULT,
  ramCacheGb: RAM_CACHE_GB_DEFAULT,
  cacheUsedBytes: 0,
  usedBytes: 0,
  pinnedBytes: 0,
  pins: [],
  homeRegion: null,
};

async function refresh(): Promise<void> {
  const crafts = store.all();
  // Lazy registration: only names on the map are rasterized. Air craft get
  // the procedural airframe raster (sync), plus their kind's family raster
  // so the unresolvable-key fallback has art ready; sea craft are the
  // color-keyed kind rasters the kind registrar serves; the combined set is
  // the registered set for feature building.
  const kindKeys = new Set<string>();
  for (const c of crafts) {
    const hex = iconColorFor(c.kind);
    if (c.domain === "air") {
      afLoader.ensure(airframeIconBase(c), hex);
      afLoader.ensure(afIconName(KIND_FALLBACK_ICON[c.kind as AirKind]), hex);
    } else {
      kindKeys.add(colorKey(c.icon ?? c.kind, hex));
    }
  }
  const ok = await kindRegistrar.ensure(kindKeys);
  const registered = new Set([...afLoader.registered(), ...ok]);
  lastRegistered = registered;
  const opts: FeatureBuildOpts = { iconRegistered: registered, colorFor: iconColorFor };
  // Motion on live frames only (gated in rewind); one shared nowMs per pass.
  if (motionOn && !replay.rewound) opts.motion = { nowMs: Date.now() };
  opts.viewport = viewCull();
  const fc = buildFeatureCollection(crafts, opts);
  setCraftData(map, fc);
  // The 3D layer consumes the SAME effective positions (a no-op when the
  // layer is absent, so the flat path pays nothing). Never while rewound:
  // refresh() is built from the live store, and the spec (§C) pins the 3D
  // layer to replayed frames — its own onFrame feed covers the replay.
  if (!replay.rewound) air3d.feed(fc);
  let air = 0;
  let sea = 0;
  const counts = new Map<CraftKind, number>();
  for (const c of crafts) {
    if (c.domain === "air") air++;
    else sea++;
    counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  }
  hud.setCounts(air, sea);
  filters?.setCounts(counts);
  const id = panel.selectedId();
  if (id) {
    const c = store.get(id);
    if (c) panel.update(c);
    else {
      panel.hide();
      clearTrail();
    }
  }
  // Live update tick: re-anchor the prediction on the selected craft's new
  // position (FR24-follows-the-aircraft).
  if (trailId) applyTrailLayers();
}

// Store writes burst (snapshots + batched feeds); one map pass per frame.
const refreshRun = createCoalescedRun(refresh);

let lastHudFrame = 0;
let lastCountFrame = 0;

function onFrame(crafts: Craft[], t: number): void {
  lastPlayFrame = new Map(crafts.map((c) => [c.id, c]));
  const base = lastRegistered !== undefined ? { iconRegistered: lastRegistered, colorFor: iconColorFor } : {};
  const fc = buildFeatureCollection(crafts, { ...base, viewport: currentCull() });
  setCraftData(map, fc);
  air3d.feed(fc); // rewind paints replayed altitudes (spec §C)
  // Thumb tracks every frame; HUD and counts are throttled.
  timeline.setCursor(t);
  const nowMs = performance.now();
  if (nowMs - lastHudFrame >= 250) {
    lastHudFrame = nowMs;
    hud.setReplay(t);
  }
  if (nowMs - lastCountFrame >= 500) {
    lastCountFrame = nowMs;
    let air = 0;
    let sea = 0;
    const counts = new Map<CraftKind, number>();
    for (const c of crafts) {
      if (c.domain === "air") air++;
      else sea++;
      counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
    }
    hud.setCounts(air, sea);
    filters?.setCounts(counts);
    // Present-only: a selected craft missing from the frame stays visible.
    const id = panel.selectedId();
    if (id) {
      const c = lastPlayFrame.get(id);
      if (c) panel.update(c);
    }
    if (trailId) applyTrailLayers(); // throttle-follow the playback cursor
  }
}

const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

let socket: RadarSocket | null = null;
// Browser WAN-down harvest: one instance for the page life, created at the
// first socket open and kept across reconnects (the send closure resolves
// the current socket like every other sender). Always on regardless of
// panel visibility — 5 s cadence, cheap; watch-gating the server frames is
// the panel's concern.
let browserTx: { start(): void; stop(): void } | null = null;
const pollRate = createFeedRate(settingsUi.feedRates, {
  label: "Aircraft poll",
  ariaLabel: "Aircraft poll interval",
  minMs: 30000,
  maxMs: 900000,
  stepMs: 15000,
  defaultMs: 90000,
  creditsPerPoll: 4,
  send: (ms) => socket?.sendFeedRate("opensky", ms),
});
const shipRate = createFeedRate(settingsUi.feedRates, {
  label: "Ship updates",
  ariaLabel: "Ship update interval",
  title: "The vessel stream is continuous; this is how often the map applies vessel updates.",
  minMs: 60000,
  maxMs: 600000,
  stepMs: 60000,
  defaultMs: 120000,
  send: (ms) => socket?.sendFeedRate("ais", ms),
});
// ADS-B fill sliders (spec 2026-12-08 §3): rendered only while the server
// reports the fill enabled; the server clamps to [10 s, 120 s].
const adsbLolRate = createFeedRate(settingsUi.feedRates, {
  label: "ADSB fill (adsb.lol)",
  ariaLabel: "adsb.lol fill interval",
  title: "Viewport point-poll that fills ADS-B coverage gaps; OpenSky credits are untouched. Attribution: adsb.lol (ODbL).",
  minMs: 10000,
  maxMs: 120000,
  stepMs: 5000,
  defaultMs: 10000,
  send: (ms) => socket?.sendFeedRate("adsblol", ms),
});
const adsbFiRate = createFeedRate(settingsUi.feedRates, {
  label: "ADSB fill (adsb.fi)",
  ariaLabel: "adsb.fi fill interval",
  title: "Keyless viewport fill for coverage gaps. Attribution: adsb.fi. Limit: 1 request/s upstream.",
  minMs: 10000,
  maxMs: 120000,
  stepMs: 5000,
  defaultMs: 10000,
  send: (ms) => socket?.sendFeedRate("adsbfi", ms),
});
adsbLolRate.setEnabled(false);
adsbFiRate.setEnabled(false);
const replay = new ReplayGate();

// Traffic panel (spec 2026-11-25 R6): drawer sibling docked beside settings.
// The watch flag lives here, not in the panel — the server keeps watchers in
// memory only, so every socket open re-sends the current flag (zonesCfg
// re-send idiom). Created after the socket declaration so the panel's
// creation-time watch(true) reads null instead of hitting the TDZ.
let trafficWatched = false;
const trafficUi = createTrafficPanel(document.getElementById("app") as HTMLElement, {
  watch: (on) => {
    trafficWatched = on;
    socket?.sendTrafficWatch(on);
  },
});

// Trail auto-refresh cadence: half the aircraft poll, clamped to
// [30 s, 300 s] (user ruling), re-read on every (re)start.
const trailCadence = (): number => Math.min(300_000, Math.max(30_000, openSkyPollMs / 2));

// R3: zero track sends while the panel is closed, the tab is hidden, or the
// timeline is rewound. auto=false marks the manual (budget-exempt) fetch.
function sendTrail(auto: boolean): void {
  if (trailId == null || document.hidden || replay.rewound) return;
  socket?.sendFlightTrack(trailId, ++trackSeq, auto);
}

function stopTrailTimer(): void {
  if (trackTimer != null) {
    window.clearInterval(trackTimer);
    trackTimer = null;
  }
}

// The interval runs only while a trail is selected, visible and live; call
// stopTrailTimer() first to re-create it at a new cadence (pollMs change).
function syncTrailTimer(): void {
  const run = trailId != null && !document.hidden && !replay.rewound;
  if (run && trackTimer == null) trackTimer = window.setInterval(() => sendTrail(true), trailCadence());
  else if (!run) stopTrailTimer();
}

// Observer-only: must not touch lastCullKey (refresh() owns it), and NEVER
// bakes from here — under REPLAY the refresh gate holds live frames back;
// replay frames get their viewport inside onFrame.
function currentCull(): FeatureBuildOpts["viewport"] | undefined {
  try {
    const b = map.getBounds();
    return cullingBox(b.getWest(), b.getSouth(), b.getEast(), b.getNorth())?.box;
  } catch {
    return undefined;
  }
}

// Live + motion on ⇒ repaint every motion tick so dead-reckoned craft glide
// between polls; anything else disposes the loop (spec §B). Call it wherever
// the toggle or the rewind gate flips. Wave 23: the globe pays a full point
// reindex per repaint, so its tick is slower (the glide is still smoother
// than raw 1 Hz polls).
function motionTickMs(): number {
  return isGlobeProjection() ? 330 : 200;
}
let motionTickActiveMs = 0;
function syncMotionTick(): void {
  const run = motionOn && !replay.rewound;
  const wantMs = motionTickMs();
  if (run && (stopMotion == null || motionTickActiveMs !== wantMs)) {
    if (stopMotion != null) stopMotion();
    motionTickActiveMs = wantMs;
    stopMotion = startMotionTick(wantMs, () => refreshRun.request());
  } else if (!run && stopMotion != null) {
    stopMotion();
    stopMotion = null;
    motionTickActiveMs = 0;
  }
}

// Rewind display cursor: the playing engine's cursor, else the last applied
// seek; null while live.
function rewindCursor(): number | null {
  if (!replay.rewound) return null;
  const eng = engine;
  return eng && eng.state !== "idle" ? eng.cursor : lastSeekT;
}

// Redraw the three track layers for the selected trail: recorded path of the
// CURRENT FLIGHT only (trimToCurrentFlight — everything up to the last
// on-ground point is the previous flight), sliced to the rewind cursor while
// rewound, in the kind's icon color; the same trimmed points lift into the
// 3D trail pass (air3d.feedTrail, a no-op while 3D is off). Predicted
// geometry comes from the current position — great-circle to the arrival
// airport, else a 20-minute heading stub (Craft.speed is knots).
let destRouteOk = true;

// Single writer for the destination marker (fix wave 22): the route must
// pass the motion-consistency check applyTrailLayers runs, and every draw
// path (context reply, style rebuild) goes through this gate so the marker
// never shows a city the aircraft is leaving. The panel's chip fly-to is a
// deliberate click and bypasses the gate.
function syncDestMarker(): void {
  const arr = trailRoute?.arr;
  if (!trailId || !destRouteOk || arr == null || arr.lat == null || arr.lon == null) {
    clearDestMarker(map);
    return;
  }
  setDestMarker(map, { lon: arr.lon, lat: arr.lat, name: arr.name ?? arr.icao ?? arr.code });
}

function applyTrailLayers(): void {
  if (trailId == null || trailKind == null) return;
  const cursor = rewindCursor();
  const pts: LonLat[] = [];
  const lifted: Air3dTrailPoint[] = [];
  // Spikes first (single glitch fixes would otherwise cut the segment here
  // AND draw their giant diagonal), then trim (observed ground history)
  // then segment (unobserved hops): only the CURRENT flight draws — 24 h
  // merges otherwise stitch hops with teleports and park taxi loops at the
  // route ends (2026-12-03 ruling, spike order wave 22).
  const flight = lastFlightSegment(trimToCurrentFlight(dropTrailSpikes(trailPath)));
  for (const p of flight) {
    if (cursor != null && p.t > cursor) break;
    pts.push({ lon: p.lon, lat: p.lat });
    lifted.push({ lon: p.lon, lat: p.lat, altFt: p.alt }); // TrackPoint.alt is feet (R6)
  }
  // Both passes dateline-unwrap the SAME trimmed sequence (the lifted one
  // here, the flat one inside setTrailData), so the ground line and the
  // lifted line always draw the same short way round.
  air3d.feedTrail(unwrapLongitudes(lifted));
  setTrailData(map, pts, iconColorFor(trailKind));
  const craft = lastPlayFrame?.get(trailId) ?? store.get(trailId);
  let pred: LonLat[] | null = null;
  if (craft) {
    const here = { lon: craft.lon, lat: craft.lat };
    const arr = trailRoute?.arr;
    // A route that names an airport the aircraft is flying AWAY from is a
    // wrong-flight callsign collision (the ladder caches by callsign) —
    // hide the line and marker, fall back to the heading stub.
    const motion =
      trailBearingDeg(pts) ?? (craft.speed != null && craft.speed > 50 ? craft.heading : null);
    const arrKnown = arr != null && arr.lat != null && arr.lon != null;
    const arrOk = arrKnown && destMatchesFlight(here, { lon: arr!.lon!, lat: arr!.lat! }, motion);
    if (arrOk) {
      pred = greatCircle(here, { lon: arr!.lon!, lat: arr!.lat! });
    } else if (craft.speed != null && craft.speed > 0 && craft.heading != null) {
      pred = [here, destinationPoint(here, craft.heading, craft.speed * 1852 * (20 / 60))];
    }
    destRouteOk = !arrKnown || arrOk;
  } else {
    destRouteOk = true; // no craft evidence: keep the route's word
  }
  setPredictedData(map, pred);
  syncDestMarker();
}

// Close/change bump: in-flight replies for the old selection fall below the
// applied gates and are dropped (selection churn, spec Failure modes).
function bumpFlightSeqs(): void {
  appliedTrackSeq = ++trackSeq;
  appliedContextSeq = ++contextSeq;
}

// End the selected trail: stop the refresh, supersede in-flight replies and
// clear all three track sources.
function clearTrail(): void {
  if (trailId == null) return;
  trailId = null;
  trailKind = null;
  trailPath = [];
  trailRoute = null;
  destRouteOk = true;
  stopTrailTimer();
  bumpFlightSeqs();
  clearTrailData(map);
  air3d.clearTrail();
  clearPredicted(map);
  clearDestMarker(map);
}

// Air selection: re-selecting the same craft keeps the running interval;
// anything else ends the old trail, sends flight.context + the first auto
// track, draws the prediction stub right away and schedules refreshes.
function beginTrail(craft: Craft): void {
  if (craft.domain !== "air") {
    clearTrail();
    return;
  }
  if (trailId === craft.id) return;
  clearTrail();
  trailId = craft.id;
  trailKind = craft.kind;
  socket?.sendFlightContext(craft.id, ++contextSeq);
  sendTrail(true);
  applyTrailLayers();
  syncTrailTimer();
}

// One rAF loop drives engine ticks; idempotent start (state can re-emit
// buffering/playing), self-stops when playback leaves playing/buffering.
let rafId: number | null = null;
function startPlaybackLoop(): void {
  if (rafId != null) return;
  const step = (): void => {
    const eng = engine;
    if (!eng) {
      rafId = null;
      return;
    }
    eng.tick(performance.now());
    if (eng.state === "playing" || eng.state === "buffering") rafId = requestAnimationFrame(step);
    else rafId = null;
  };
  rafId = requestAnimationFrame(step);
}

const timeline = createTimeline(document.getElementById("app") as HTMLElement, {
  seek: (t) => {
    const eng = engine;
    if (eng && eng.state !== "idle") {
      eng.stop();
      setPlaybackMode(map, false);
    }
    lastPlayFrame = null;
    lastSeekT = t;
    replay.enterReplay();
    hud.setReplay(t);
    syncTrailTimer();
    syncMotionTick();
    applyTrailLayers();
    socket?.sendTimelineSeek(t, ++seekSeq);
  },
  goLive: () => {
    const eng = engine;
    if (eng && eng.state !== "idle") {
      eng.stop();
      setPlaybackMode(map, false);
    }
    lastPlayFrame = null;
    replay.requestLive();
    socket?.sendTimelineLive();
    // The timer + full trail restore with the live snapshot (onSnapshot);
    // sends stay suppressed until then (still rewound).
  },
  play: () => {
    const eng = engine;
    if (!eng) return;
    if (eng.state === "playing" || eng.state === "buffering") {
      eng.pause();
      return;
    }
    if (histTo == null) return;
    replay.enterReplay();
    syncTrailTimer(); // R3: playback is rewind — no trail traffic
    syncMotionTick(); // …and no motion extrapolation
    setPlaybackMode(map, true);
    const t0 = eng.state === "paused" ? eng.cursor : lastSeekT ?? viewWindow()?.to ?? histTo;
    eng.start(t0);
  },
  speed: (s) => {
    const eng = engine;
    if (eng) eng.setSpeed(s);
  },
  markAdd: (f, t) => socket?.sendPinAdd(f, t),
  markRemove: (id) => socket?.sendPinRemove(id),
  playAvailable: decodeSupported(),
  viewSelect: (sel) => {
    viewSel = sel ?? DEFAULT_VIEW_SEL;
    localStorage.setItem("radar.viewSel", JSON.stringify(viewSel));
    const v = viewWindow();
    timeline.setRange(v?.from ?? null, v?.to ?? null);
  },
});

// Mirror a persisted selection (e.g. custom) into the select; preset values
// map to their option, so this is a no-op display sync for preset restores.
timeline.setViewSel(viewSel);

// R3: a hidden tab stops trail traffic; returning resumes with an immediate
// refresh plus the interval.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopTrailTimer();
  else if (trailId) {
    sendTrail(true);
    syncTrailTimer();
  }
});

// Style-scoped setup: registered on BOTH style.load and load as
// idempotence insurance. The v5 projection toggle is in-place
// (setProjection — no setStyle rebuild), so style.load fires exactly
// once, but every adder below guards existing source/layer ids, so the
// double call on the first boot (style.load then load) stays harmless
// and a future style swap would still be covered. Registered before the
// socket connects so no style event can race past it.
function setupStyleLayers(): void {
  addCraftSource(map);
  addCraftLayers(map, buildIconFilter(visible), iconScale, iconSizeMode);
  applyLabelsOnly(); // style rebuild re-created the layers at default visibility
  addTrackLayers(map);
  addHotzoneLayer(map);
  addAisTileLayers(map); // after hotzone: lands above it, below craft-icons
  addRegionLayers(map); // after the ais-tile outlines: on top of them, below craft-icons
  paintRegions(); // boot-restored sections (spec §B restore)
  // Wave 15: re-apply the 3D layer after every style build (R3 — a rebuild
  // drops custom layers without asking) and re-sync the Display rows'
  // globe gating (a rebuild can land on either projection).
  applyAir3d(air3dOn);
  settingsUi.setGlobe(isGlobeProjection());
  quickUi.setGlobe(isGlobeProjection());
  if (engine != null && engine.state !== "idle") setPlaybackMode(map, true);
  if (trailId) {
    // Selected craft: re-anchor trail, prediction and dest marker from the
    // state already held — a style rebuild never re-fetches.
    applyTrailLayers();
    syncDestMarker();
  }
  void refresh();
}
map.on("style.load", setupStyleLayers);
map.on("load", setupStyleLayers);

// The socket is created once, at module scope: no style event (and
// nothing else) may ever skip or duplicate the connection.
socket = new RadarSocket(wsUrl, {
  onSnapshot: (crafts) => {
    replay.onSnapshot();
    if (!replay.rewound) timeline.setLive();
    store.applySnapshot(crafts);
    // LIVE restored (snapshot answering requestLive, or reconnect): the
    // trail interval and the unsliced trail come back with it.
    syncTrailTimer();
    syncMotionTick(); // motion resumes on LIVE restore, if toggled on
    if (trailId) {
      applyTrailLayers();
      sendTrail(true);
    }
  },
  onUpdate: (upsert, remove) => {
    if (replay.onUpdate()) store.applyUpdate(upsert, remove);
  },
  onConnection: (s) => {
    hud.setStatus(s);
    // Dead-backend honesty (fix 2026-12-11): after a close that survives a
    // beat, ask /health. No answer means the server is gone — the map keeps
    // painting its last snapshot, and trails/timeline (the only two
    // server-hungry interactions) silently stop: users read that as "trails
    // and playback broke", so say it out loud. The client keeps retrying;
    // any open clears the banner.
    if (s === "open") {
      if (backendCheckTimer != null) clearTimeout(backendCheckTimer);
      backendCheckTimer = null;
      hud.setBackendDown(false);
    } else if (s === "closed" && backendCheckTimer == null) {
      backendCheckTimer = setTimeout(() => {
        backendCheckTimer = null;
        void fetch("/health")
          .then((r) => r.ok || hud.setBackendDown(true))
          .catch(() => hud.setBackendDown(true));
      }, 6000);
    }
    // The server keeps the zones config in memory only: re-send the local
    // config on every open (first, reconnect, server restart). Same posture
    // for the AIS section aim (ais.sections).
    if (s === "open") {
      refreshZonesSend();
      refreshAisSend();
    }
    if (s === "open" && trafficWatched) socket?.sendTrafficWatch(true);
    if (s === "open" && !browserTx) {
      browserTx = createBrowserTx({ send: (down) => socket?.sendTrafficReport(down) });
      browserTx.start();
    }
    if (s === "open" && replay.rewound) {
      replay.exitReplay();
      hud.setReplay(null);
      timeline.setLive();
      lastPlayFrame = null;
      const eng = engine;
      if (eng && eng.state !== "idle") {
        eng.stop();
        setPlaybackMode(map, false);
      }
      syncTrailTimer();
      syncMotionTick();
    }
  },
  onStatus: (s) => {
    hud.setFeeds(s.feeds, s.serverTime);
    // One rect per hot zone, each in its own dominant kind's icon color
    // (<= 2, slot-stable order); empty/legacy clears them.
    const hz = s.hotzones ?? [];
    // Manual (section) entries paint nothing here — the regions layer
    // already strokes those rects; the hotzone layer stays auto-only.
    setHotzones(
      map,
      hz
        .filter((z) => !z.manual)
        .map((z) => ({
          center: z.center,
          halfW: z.halfW,
          halfH: z.halfH,
          count: z.count,
          color: iconColorFor(z.kind),
        })),
    );
    // Section live state (spec §D): manual hotzones ship only while active,
    // so the manual-active set is exactly the ids present; legacy frames
    // (no id/manual anywhere) leave the rows idle-unknown.
    if (!sawManualZones && hz.some((z) => z.id != null || z.manual != null)) sawManualZones = true;
    if (sawManualZones) {
      const activeIds = new Set<string>();
      for (const z of hz) if (z.manual && z.active !== false && z.id) activeIds.add(z.id);
      settingsUi.setRegionActivity(activeIds);
    }
    // AIS fill tile outlines; boxes: [] (disabled fill) clears from status,
    // and legacy frames without boxes clear via the ?? null.
    setAisTileBoxes(map, s.feeds?.ais?.secondary?.boxes ?? null);
    aiscastEnabled = s.feeds.ais.secondary?.enabled === true;
    pollRate.setMs(s.feeds.opensky.pollMs);
    shipRate.setMs(s.feeds.ais.flushMs ?? 120000); // ?? — legacy frames carry no flushMs
    // ADS-B fills (spec 2026-12-08 §3): sliders follow server truth; the aim
    // send joins the moveend debounce while any fill is enabled.
    adsbLolRate.setEnabled(s.feeds.adsblol?.enabled === true);
    adsbFiRate.setEnabled(s.feeds.adsbfi?.enabled === true);
    if (s.feeds.adsblol?.enabled) adsbLolRate.setMs(s.feeds.adsblol.pollMs);
    if (s.feeds.adsbfi?.enabled) adsbFiRate.setMs(s.feeds.adsbfi.pollMs);
    adsbFillEnabled = s.feeds.adsblol?.enabled === true || s.feeds.adsbfi?.enabled === true;
    if (s.feeds.opensky.pollMs !== openSkyPollMs) {
      openSkyPollMs = s.feeds.opensky.pollMs;
      stopTrailTimer();
      syncTrailTimer(); // re-create the refresh interval at the new cadence
    }
    if (s.faa.state === "ready" && lastFaaState !== "ready") {
      const purged: string[] = [];
      for (const [id, v] of infoCache) {
        if (v === null) {
          infoCache.delete(id);
          purged.push(id);
        }
      }
      if (purged.length) panel.resetInfoRequests(purged);
    }
    lastFaaState = s.faa.state;
    metaSnapshotMs = s.history.snapshotMs ?? 60000;
    metaStaleMs = s.staleMs ?? 120000;
    histFrom = s.history.from;
    histTo = s.history.to;
    // Re-intersect the view with history on every status frame.
    const v = viewWindow();
    timeline.setRange(v?.from ?? null, v?.to ?? null);
    lastStats = {
      storageCapGb: s.settings?.storageCapGb ?? STORAGE_CAP_GB_DEFAULT,
      ramCacheGb: s.settings?.ramCacheGb ?? RAM_CACHE_GB_DEFAULT,
      cacheUsedBytes: s.settings?.cacheUsedBytes ?? 0,
      usedBytes: s.history.usedBytes ?? 0,
      pinnedBytes: s.history.pinnedBytes ?? 0,
      pins: s.pins ?? [],
      homeRegion: s.settings?.homeRegion ?? null,
      secondaryEnabled: s.feeds.ais.secondary?.enabled ?? true, // legacy absent → enabled
      boostCreditsToday: s.feeds.opensky.boost?.creditsToday,
      journal: s.sources ? { bytes: s.sources.journalBytes, files: s.sources.journalFiles } : undefined,
      // Wave 27-B stale note: legacy frames have no tiles field (??-guarded).
      patchStaleDate: s.tiles?.patch?.staleDate ?? null,
    };
    settingsUi.setStats(lastStats);
    quickUi.sync({ patchStaleDate: lastStats.patchStaleDate });
  },
  onTimelineState: (time, crafts, seq) => {
    const eng = engine;
    if (time === null) {
      // Seek failed: leave rewind and ask for a fresh live snapshot, as LIVE does.
      replay.exitReplay();
      hud.setReplay(null);
      timeline.setLive();
      lastPlayFrame = null;
      if (eng && eng.state !== "idle") {
        eng.stop();
        setPlaybackMode(map, false);
      }
      replay.requestLive();
      socket?.sendTimelineLive();
      syncTrailTimer(); // rewind exited immediately: trail traffic resumes
      syncMotionTick();
      return;
    }
    const s = seq ?? 0;
    if (s < appliedSeekSeq) return;
    appliedSeekSeq = s;
    lastSeekT = time;
    store.applySnapshot(crafts);
    hud.setReplay(time);
    applyTrailLayers(); // trail/prediction slice to the seek cursor
  },
  onAircraftInfo: (id, info) => {
    infoCache.set(id, info);
    panel.setInfo(id, info);
  },
  onFlightContext: (id, route, seq) => {
    const s = seq ?? 0;
    if (s < appliedContextSeq) return;
    appliedContextSeq = s;
    routeCache.set(id, route);
    if (id === trailId) {
      trailRoute = route;
      applyTrailLayers(); // prediction may switch stub → great circle; gates the dest marker
    }
    panel.showContext(id, route);
  },
  onFlightTrack: (id, reply, seq) => {
    const s = seq ?? 0;
    if (s < appliedTrackSeq) return;
    appliedTrackSeq = s;
    budgetCache.set(id, reply.budget);
    if (id === trailId) {
      trailPath = reply.path;
      applyTrailLayers();
    }
    panel.showTrack(id, reply.budget);
  },
  onPins: (pins) => {
    timeline.setPins(pins);
    lastStats.pins = pins;
    settingsUi.setStats(lastStats);
  },
  onWindowChunk: (chunk) => {
    const eng = engine;
    if (eng) eng.feed(chunk);
  },
  onTraffic: (sample) => trafficUi.update(sample),
});
socket.connect();

// Engine + pool after the socket is assigned: requestWindow fires only
// from user-initiated play, so the socket is always ready by then.
// pool != null ⇔ decodeSupported() (checked once, here).
const pool = decodeSupported() ? createDecodePool() : null;
engine = createPlaybackEngine({
  snapshotMs: () => metaSnapshotMs,
  staleMs: () => metaStaleMs,
  historyFrom: () => viewWindow()?.from ?? null,
  historyTo: () => viewWindow()?.to ?? null,
  requestWindow: (r) => socket?.sendTimelineWindow(r.seq, r.from, r.to, r.stride, r.maxBytes),
  decode: pool ? (b) => pool.decode(b) : () => Promise.reject(new Error("decode unsupported")),
  onFrame,
  onState: (s) => {
    timeline.setPlaying(s === "playing" || s === "buffering");
    if (s === "playing" || s === "buffering") startPlaybackLoop();
  },
  now: () => performance.now(),
});
engine.setRenderCap(playbackRenderCap(isGlobeProjection()));

store.subscribe(() => refreshRun.request());

filters = createFilters(
  settingsUi.filtersHost,
  visible,
  (v) => {
    visible = v;
    // Pre-load toggles only update state; addCraftLayers applies the
    // filter built from it when the style first loads.
    if (!map.getLayer("craft-icons")) return;
    const f = buildIconFilter(v);
    // Single writer of the base filter (contracts §2.2): the wiring owns the
    // map-side writes on all three craft layers and re-composes the air-hide
    // predicate on top while 3D is live, so a filter edit during 3D never
    // reveals the hidden air subset — on the labels too (final review M-2:
    // ground-anchored air label text under a lifted silhouette is a visible
    // artifact; the spec's §F rulings predate that, see Shipped deviations).
    air3d.setKindFilter(f, v);
  },
  {
    getColor: (k) => effectiveColor(k, iconColorState),
    setColor: (k, hex) => {
      iconColorState = setKindColor(iconColorState, k, hex);
      saveIconColors(iconColorState, localStorage);
      // immediate (not coalesced): closes the window where playback frames
      // would reference a color key that is not registered yet
      void refresh();
    },
  },
  { initial: zonesCfg, getLive: () => zonesCfg, onZonesChange: applyZonesCfg },
);

// Craft interactions and the aiscast follow-tile also live outside the
// style setup: map-level handlers survive a style rebuild, and registering
// them per style.load would stack duplicates on every projection toggle.
map.on("click", "craft-icons", (e) => {
  // The region drawer disables dragPan, so maplibre's click suppression
  // never fires while armed: the release of a commit drag must not open
  // the panel.
  if (regionArmed) return;
  const f = e.features?.[0];
  if (!f) return;
  const id = f.properties.id as string;
  const craft = lastPlayFrame?.get(id) ?? store.get(id);
  if (craft) {
    panel.show(craft);
    beginTrail(craft);
  }
});
map.on("click", (e) => {
  if (regionArmed) return;
  // Wave 15 §B: a 3D pick wins before the flat query — air icons are hidden
  // while the layer is live, but sea craft still arrive here through the
  // unfiltered flat path. A miss (or an unknown id) falls through untouched.
  const hit = air3d.hitTest(e.point.x, e.point.y);
  if (hit != null) {
    const craft = lastPlayFrame?.get(hit) ?? store.get(hit);
    if (craft) {
      panel.show(craft);
      beginTrail(craft);
      return;
    }
  }
  const features = map.queryRenderedFeatures(e.point, { layers: ["craft-icons"] });
  if (!features.length) {
    panel.hide();
    clearTrail();
  }
});
// Hover cursor (wave 15 §B): craft-icons enter/leave drive the flat path;
// while 3D is live a map-level mousemove arbitrates both (the layer-scoped
// events never fire for a custom layer, and the 3D pick can sit over a sea
// icon). flatHover latches the last enter/leave so mousemove never stomps
// the pointer the flat handlers just set.
let flatHover = false;
map.on("mousemove", (e) => {
  if (regionArmed || !air3d.active()) return;
  const hit = air3d.hitTest(e.point.x, e.point.y);
  map.getCanvas().style.cursor = flatHover || hit != null ? "pointer" : "";
});
map.on("mouseenter", "craft-icons", () => {
  if (regionArmed) return;
  flatHover = true;
  map.getCanvas().style.cursor = "pointer";
});
map.on("mouseleave", "craft-icons", () => {
  if (regionArmed) return;
  flatHover = false;
  map.getCanvas().style.cursor = "";
});

// Projection changes (R3): the controls toggle's setProjection fires the
// bundle's projectiontransition (Style#migrateProjection) without any
// style.load — the only hook that needs nothing from controls.ts. Re-apply
// the 3D posture (globe → layer back, mercator → layer out + filter back)
// and re-gate the Display rows. Internal globe↔mercator renders fire it
// too; the posture recompute is idempotent there.
map.on("projectiontransition", () => {
  applyAir3d(air3dOn);
  settingsUi.setGlobe(isGlobeProjection());
  quickUi.setGlobe(isGlobeProjection());
  // Wave 23 caps differ per projection (globe reindexes on every playback
  // setData), and the motion tick period is baked when the loop is armed.
  engine?.setRenderCap(playbackRenderCap(isGlobeProjection()));
  syncMotionTick();
});

// Panning across a culling-cell edge re-bakes before craft pop in (wave 23).
// Cheap: the key compare happens per move frame; the re-bake is rAF-coalesced
// and only the culled neighborhood is rebuilt.
map.on("move", () => {
  if (replay.rewound) return;
  try {
    const b = map.getBounds();
    const cb = cullingBox(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
    if ((cb?.key ?? "full") !== lastCullKey) refreshRun.request();
  } catch {
    // mid-morph: nothing stable to compare against
  }
});

// Runtime satellite self-heal (fix wave 2026-12-05): GIBS re-publishes dated
// composites under the same URLs, so a date that booted real can rot into a
// 404 field WHILE a page sits open — and the boot heal cannot touch an open
// page (a three-day user saga of streaming 502s). This tile-error watchdog
// counts satellite tile-fetch failures and re-runs the heal. A DATE SWAP
// rebuilds the source via applyBasemap (remove+add, exactly the Settings
// date-commit path): the fresh tile cache cannot contain the errored/reloading
// coverage tiles whose texture-less draw crashes maplibre 5.24.1's raster
// path mid-reload (Firefox 2026-12-05: draw_raster texture-undefined +
// image_request abortController-undefined every frame; Chrome mirror
// `reading 'bind'` at draw_raster). An in-place RasterTileSource.setTiles
// reloads the POISONED cache and throws that burst — measured even on one
// clean swap with fade-duration 0 (harness 2026-12-07): never use it to heal.
// The same-date "probe says real but tiles fail" branch rebuilds (a fresh
// source, never a same-URL re-serve) and is rate-limited below; otherwise it
// warns and labels. gibs-only: cloudless is an undated mosaic.
let healing = false;
// Recovery-rebuild throttle (2026-12-24): clears 502-era tile holes when a
// fresh probe proves upstream recovered; the floor keeps a chronically
// failing upstream from churning the source at the watchdog's re-arm rate.
const RECOVERY_REBUILD_MIN_MS = 10 * 60_000;
let recoveryRebuildAt = 0;

async function selfHealSatellite(): Promise<void> {
  // gibs-only body: it probes/heals the dated client-rendered source. Patch
  // views have no client-side date to heal — the server's stitcher answers
  // fresh per request and granule masks self-refresh (refreshMs), while
  // tile errors ride the watchdog. W27-C owns the patch-view recheck body.
  if (healing || basemapChoice !== "gibs") return;
  const src = map.getSource(SAT_SOURCE_ID) as { serialize?: () => { tiles?: unknown[] } } | undefined;
  if (!src) return;
  healing = true;
  try {
    const serving = String(src.serialize?.()?.tiles?.[0] ?? "");
    // Template truth (wave 21): the source's tile URL carries BOTH the product
    // and the date — product-order alternation is longest-first so "gibs"
    // cannot win the match against "gibs-aqua".
    const tMatch = /\/tiles\/(gibs-aqua|gibs-noaa20|gibs)\/(\d{4}-\d{2}-\d{2})\//.exec(serving);
    const served = tMatch?.[2] ?? satelliteDate;
    const servedProduct = tMatch?.[1] ?? satelliteProduct;
    // Fresh probing (fix wave 2026-12-07): tile errors ARE the proof that
    // any cached probe verdict is stale, so the watchdog never trusts the
    // probe cache — plainSatProbe hits the network. No boot budget applies
    // (nothing renders blocked on this): a live-measured dead-day walk is
    // ~20 cold-miss tile fetches at the 2 s-per-tile upstream retry window,
    // so the day-walk gets 45 s (a 15 s budget overran in-harness and
    // forced the inconclusive path). The session only feeds the overrun
    // fallback (cached-real preference).
    const heal = await healStaleSatelliteDate(
      fetch,
      localStorage,
      undefined,
      undefined,
      45_000,
      plainSatProbe,
      browserSessionStorage(),
      // Live viewport: the region the user is actually looking at decides
      // whether a dark-straggler day is usable (wave 22).
      viewTileSpec(map.getCenter().lat, map.getCenter().lng, 5),
    );
    // Tile errors + template ≠ effective pair = the source itself is broken,
    // act even on an inconclusive verdict (harness 2026-12-07: the fresh
    // walk overran, the cached-real fallback made heal.date match the
    // effective date, and the still-live template kept streaming a dead
    // day the warn branch then mislabeled). The template is what the map
    // serves — that is what the errors put on trial. A same-DATE product
    // swap counts too: the template is a (product, date) pair.
    if (
      heal.healed ||
      heal.date !== satelliteDate ||
      heal.product !== satelliteProduct ||
      served !== heal.date ||
      servedProduct !== heal.product
    ) {
      satelliteDate = heal.date;
      satelliteProduct = heal.product;
      settingsUi.setSatelliteDate(satelliteDate);
      quickUi.setSatelliteDate(satelliteDate);
      settingsUi.setSatelliteProduct(satelliteProduct);
      quickUi.sync({ satelliteProduct });
      applySatelliteDateHint(heal.hint);
      if (served !== heal.date || servedProduct !== heal.product) {
        // Rebuild, do not re-serve: fresh source, fresh tile cache (see the
        // block comment — this is the crash-free swap; the Settings date
        // commit has always applied the date this way, and a product swap
        // changes the URL template identically).
        applyBasemap(map, "gibs", {
          date: satelliteDate,
          product: satelliteProduct,
          blend: effectiveSatelliteBlend(satelliteBlend, cartoAvailable),
          cartoAvailable,
          lodCap: mapLod,
        });
      }
      console.info(
        served === heal.date && servedProduct === heal.product
          ? `[radar] satellite self-heal: ${heal.product} ${heal.date} kept — template already serving, storage re-synced (tile-error watchdog)`
          : `[radar] satellite self-heal: ${servedProduct} ${served} → ${heal.product} ${heal.date} (tile-error watchdog)`,
      );
    } else if (heal.hint.kind !== "none") {
      // Same date, but the probe knows why it hurts — let the settings date
      // row say so (same plumbing as the boot heal's verdict).
      applySatelliteDateHint(heal.hint);
    } else if (heal.state === "real" && Date.now() - recoveryRebuildAt > RECOVERY_REBUILD_MIN_MS) {
      // Recovery rebuild (2026-12-24): the user saw "holes until zooming in"
      // because a tile that 502'd during an upstream re-publish window stays
      // a hole at that zoom until a pan/zoom requests it anew — a probe-REAL
      // verdict means upstream has recovered, and maplibre just needs fresh
      // tile objects. A REBUILD is the sanctioned structural path (fresh
      // source + fresh tile cache — the same posture as a swap heal); this
      // is NOT the banned same-URL setTiles re-serve. Rate-limited so a
      // chronically failing upstream can never churn the source.
      recoveryRebuildAt = Date.now();
      applyBasemap(map, "gibs", {
        date: satelliteDate,
        product: satelliteProduct,
        blend: effectiveSatelliteBlend(satelliteBlend, cartoAvailable),
        cartoAvailable,
        lodCap: mapLod,
      });
      applySatelliteDateHint({ kind: "none" });
      console.info(
        `[radar] satellite: ${satelliteProduct} ${satelliteDate} probes real again — basemap rebuilt to clear stale tile holes (tile-error watchdog)`,
      );
    } else {
      // A FRESH probe says the served date is real yet its tiles keep
      // failing (poisoned browser cache, or an upstream serving holes), and
      // recovery is throttled (or the verdict is inconclusive). Do NOT
      // re-serve the same URL: setTiles mid-error churn is the raster-crash
      // class above. Name the situation once per re-arm and reflect it on
      // the settings date row; a date change or reload is a user action now.
      applySatelliteDateHint({ kind: "no-data" });
      console.warn(
        `[radar] satellite: a fresh probe says ${satelliteDate} has imagery but its tiles keep failing — same-date re-serve skipped (mid-error setTiles churn crashes the raster renderer); pick another satellite date in Settings or reload if this persists.`,
      );
    }
  } catch {
    // Heal threw: stay put. The cooldown re-arm lets the next error burst
    // try again.
  } finally {
    healing = false;
  }
}

const tileWatch = createTileWatch({
  threshold: 8,
  windowMs: 15_000,
  onTrigger: () => void selfHealSatellite(),
});

// Tile outcomes (maplibre 5.24.1, bundle-verified): the source's per-tile
// fetch errors bubble to map 'error' events with sourceId merged in by the
// TileManager parent data (404s are silent there, but the tile cache maps
// upstream 404 → 502, so a dead date surfaces as a burst of errors); loaded
// tiles announce themselves as 'sourcedata' events carrying `tile`.
map.on("error", (e) => {
  if (basemapChoice !== "gibs" || (e as { sourceId?: unknown }).sourceId !== SAT_SOURCE_ID) return;
  tileWatch.error();
});
map.on("sourcedata", (e) => {
  if (basemapChoice !== "gibs") return;
  const ev = e as { sourceId?: unknown; tile?: unknown };
  if (ev.sourceId === SAT_SOURCE_ID && ev.tile !== undefined) tileWatch.success();
});

// Young-day dark recheck (wave 22): GIBS re-publishes young dates and can
// regress a day to placeholder-dark stragglers WHILE the page is open —
// HTTP 200s, so the error watchdog above never fires for it. Every 10 min,
// if the served date is ≤3 days old, re-run the fresh-probing self-heal;
// it swaps product/date (applyBasemap) exactly like the watchdog path.
const satRecheck = createSatRecheck({
  intervalMs: 600_000,
  maxAgeDays: 3,
  // Satellite family, not just gibs (wave 27-B): patch views ride GIBS
  // granules and can regress to dark stragglers the same way. The remaining
  // satellite choices (cloudless/esri/usgs) tick this check too and ride
  // selfHealSatellite's gibs-only no-op until W27-C.
  active: () => isSatelliteChoice(basemapChoice) && !document.hidden && !replay.rewound,
  effectiveDate: () => satelliteDate,
  today: () => new Date().toISOString().slice(0, 10),
  check: () => selfHealSatellite(),
  log: (m) => console.warn(`[radar] ${m}`),
});
satRecheck.start();

// aiscast follow tile: push the settled viewport center, 1 s debounce,
// only while the status says the fill feed is enabled.
let tileTimer: number | null = null;
map.on("moveend", () => {
  if (tileTimer != null) window.clearTimeout(tileTimer);
  tileTimer = window.setTimeout(() => {
    tileTimer = null;
    if (!socket || (!aiscastEnabled && !adsbFillEnabled)) return;
    const c = map.getCenter();
    if (aiscastEnabled) socket.sendAisTile(c.lat, c.lng);
    if (adsbFillEnabled) socket.sendAdsbTile(c.lat, c.lng);
  }, 1000);
  scheduleWarmAim(); // own timer (wave 27-A): the warm aim rides the same settle
});
