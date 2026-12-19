import { AIR3D_LAYER_ID, hitTestAir3d } from "./air3d.js";
import type { Air3dCraft, Air3dLayer, Air3dPlacement, Air3dTrailPoint } from "./air3d.js";
import type { FeatureCollection } from "../data/features.js";

// Wave 15 T2 — the air-3d glue: idempotent enable (add/remove below
// craft-icons + the air-hide filter flip), globe-only gating (R3), the data
// feed from the settled feature-collection seam, the screen-space hit test
// behind click/hover, and the single-writer filter composition for the three
// craft layers (contracts §2.2 — features carry `domain`, there is no `air`
// property). The engine (air3d.ts) knows nothing about the map; nothing here
// touches GL.
//
// Wave 25 — the layer now owns ALL globe air drawing. Two settings feed one
// layer: `enabled` (the wave-15 3D altitude wish) selects the "altitude"
// placement, and the radar.airMesh3d hatch (`meshEnabled`, default ON) keeps
// the layer alive on the globe even with altitude OFF, placing air on the
// surface as procedural meshes (raster quads below the LOD threshold or with
// the hatch OFF). Placement: altitude wins when both are on. The air-hide
// filter follows LAYER PRESENCE (both placements render the air the flat
// layers would double-draw); the native flat trail yields only to the
// altitude placement's lifted trail.
//
// The instance is rebuilt on every enable: air3d.ts disposes its GL on
// onRemove and dispose is terminal, so a removed instance is never re-added.
// A mode flip that keeps the layer alive (placement or meshes change) is
// applied IN PLACE — same instance, same buffers, no seed storm; only the
// projection flip disposes (the want-check tears down on flat and rebuilds
// on globe, and dispose is what pins "no stale GPU buffers after a flip").

const CRAFT_ICONS = "craft-icons";
// The native flat trail: while the 3D layer draws the lifted one, the flat
// layer is hidden (never removed — a visibility flip can't lose the source).
const TRAIL_LAYER = "flight-trail";

/**
 * The three craft layers share one kind filter (layers.ts builds all three
 * from the same def), so the wiring composes the air-hide predicate on all
 * three while the layer is live — ground-anchored air label text under a
 * lifted silhouette is a visible artifact (final review M-2), and surface-
 * placed mesh icons would double-draw with their flat twins.
 */
const FILTERED_LAYERS = [CRAFT_ICONS, "craft-labels", "craft-sublabels"];

/** The air-hide predicate composed on top of the kind filter. */
export const AIR3D_AIR_HIDE_FILTER = ["!=", ["get", "domain"], "air"];

/**
 * The craft-icons filter with the air subset hidden on top of `base` (the
 * base is captured, never rebuilt — contracts §2.2's single-writer rule).
 */
export function composeAirHiddenFilter(base: unknown): unknown[] {
  return base == null ? [...AIR3D_AIR_HIDE_FILTER] : ["all", base, [...AIR3D_AIR_HIDE_FILTER]];
}

/** The map surface the glue touches (the real Map satisfies it). */
export type Air3dWiringMap = {
  getLayer(id: string): unknown;
  addLayer(layer: unknown, beforeId?: string): void;
  removeLayer(id: string): void;
  getFilter(id: string): unknown;
  setFilter(id: string, filter: unknown): void;
  setLayoutProperty(id: string, property: string, value: unknown): void;
};

export type Air3dWiring = {
  /** User toggle (settings drawer); persists nothing. */
  apply(on: boolean): void;
  /** radar.airMesh3d escape hatch: false forces the raster-quad path on the
   * globe (with altitude also off, the layer goes away entirely and the
   * native flat icons return). Persists nothing; the host stores the wish. */
  setMeshEnabled(on: boolean): void;
  /** radar.iconScale (50–500): forwarded live for span + pick radius. */
  setIconScale(pct: number): void;
  /** radar.iconSizeMode: forwarded live for the bake's meters reference. */
  setIconSizeMode(mode: "screen" | "world"): void;
  /** Labels-only mode (radar.labelsOnly): while on, the layer stays out no
   *  matter what the mode wishes say; turning it off re-syncs. */
  setLabelsOnly(on: boolean): void;
  /** Re-reconcile after a projection change or a style rebuild. */
  sync(): void;
  /** Push the freshly built feature collection (both settled seams). */
  feed(fc: FeatureCollection): void;
  /** Push the selected flight's trail for the lifted (3D) pass. No-op with
   * no layer — main always feeds both flat and 3D, zero cost while off. */
  feedTrail(points: readonly Air3dTrailPoint[]): void;
  /** Drop the lifted trail (selection closed). */
  clearTrail(): void;
  /** The desired base filter for the three craft layers (the single writer
   * forwards it here; the wiring owns the map-side writes). `kinds`
   * — the same edit's visible-kind set — additionally gates the lifted feed:
   * while the 3D layer is live it IS the aircraft display, so hidden kinds
   * must not draw through it (2026-12-04 filter regression). */
  setKindFilter(filter: unknown, kinds?: ReadonlySet<string> | null): void;
  /** Live 3D pick at screen px; null when the layer is absent or misses. */
  hitTest(x: number, y: number): string | null;
  active(): boolean;
};

export function createAir3dWiring(deps: {
  map: Air3dWiringMap;
  isGlobe: () => boolean;
  colorFor: (kind: string) => string;
  /** Boot value of radar.airMesh3d (main reads it; later flips ride
   * setMeshEnabled). */
  meshEnabledInitial?: () => boolean;
  /** Boot value of radar.iconScale. */
  iconScaleInitial?: () => number;
  /** Boot value of radar.labelsOnly: labels-only is the air craft display
   *  with the icons hidden, so the 3D layer stays out while it is on
   *  (runtime flips ride setLabelsOnly). */
  labelsOnlyInitial?: () => boolean;
  /** Boot value of radar.iconSizeMode (runtime flips ride setIconSizeMode). */
  iconSizeModeInitial?: () => "screen" | "world";
  /** The host builds the engine layer, handing it the self-disable handler
   * (R5): a throwing render lands in `selfDisabled` below. */
  createLayer: (onSelfDisable: () => void) => Air3dLayer;
  /** Called after a self-disable teardown (host flips its checkbox, warns).
   * Receives the placement that died so the host mirrors the RIGHT checkbox:
   * altitude death flips 3D off, surface death flips the mesh hatch off.
   * Nothing persists — the stored wishes survive a reload. */
  onSelfDisabled?: (placement: Air3dPlacement) => void;
  /** Seed policy, invoked whenever a layer is CREATED (final review I-1):
   * a live refresh is WRONG data while rewound — the spec demands replayed
   * frames. The host decides nothing: the wiring asks and dispatches. */
  isRewound: () => boolean;
  hasReplayFrame: () => boolean;
  seedLive: () => void;
  seedReplay: () => void;
  /** Trail seed, invoked whenever a layer is CREATED: the host re-plays the
   * currently selected trail into the fresh layer (a just-created layer has
   * no trail until the next selection, so this is a create-event handshake). */
  seedTrail: () => void;
}): Air3dWiring {
  const { map } = deps;
  let enabled = false; // the wave-15 3D altitude wish
  let meshEnabled = deps.meshEnabledInitial ? deps.meshEnabledInitial() : false;
  let iconScale = deps.iconScaleInitial ? deps.iconScaleInitial() : 100;
  let labelsOnly = deps.labelsOnlyInitial ? deps.labelsOnlyInitial() : false;
  let iconSizeMode: "screen" | "world" = deps.iconSizeModeInitial ? deps.iconSizeModeInitial() : "screen";
  let layer: Air3dLayer | null = null;
  // The base filters to restore on disable: captured per layer at enable,
  // kept fresh through kind-filter edits while live (setKindFilter). The
  // bases are captured, never rebuilt — contracts §2.2's single-writer rule.
  const baseFilters = new Map<string, unknown>();
  // The visible-kind set recorded by the newest kind-filter edit (null =
  // never recorded → all allowed). It gates the lifted FEED, not just the
  // layer filters: while the 3D layer is live it draws the air subset the
  // flat layers hide, and it drew hidden kinds until 2026-12-04.
  let visibleKinds: ReadonlySet<string> | null = null;

  const placementFor = (): Air3dPlacement => (enabled ? "altitude" : "surface");

  /** The native flat trail yields to the lifted pass in altitude placement
   * only — surface placement never draws a lifted trail, so the flat layer
   * stays visible there. */
  function syncTrailVisibility(): void {
    if (map.getLayer(TRAIL_LAYER) == null) return;
    const lifted = layer !== null && enabled;
    map.setLayoutProperty(TRAIL_LAYER, "visibility", lifted ? "none" : "visible");
  }

  function sync(): void {
    // A full style rebuild (setStyle/reload) drops the custom layer without
    // asking — drop the orphaned instance (its onRemove already released the
    // GL) and let the want-check below re-add a fresh one.
    if (layer !== null && map.getLayer(AIR3D_LAYER_ID) == null) {
      layer.dispose();
      layer = null;
    }
    // Wave 25: on the globe the layer owns air whenever EITHER mode is on —
    // altitude (lifted) or the mesh hatch (surface). Flat never hosts it
    // (R3); with both off the native flat icons render air. Labels-only (the
    // user's own air display: labels, no icons) vetoes the layer regardless
    // of what the mode wishes say.
    const want =
      !labelsOnly && deps.isGlobe() && (enabled || meshEnabled) && map.getLayer(CRAFT_ICONS) != null;
    if (want && layer === null) {
      // Capture each present layer's base; a layer not in the style keeps
      // whatever base setKindFilter recorded for it (boot-before-style).
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null) baseFilters.set(id, map.getFilter(id));
      }
      layer = deps.createLayer(selfDisabled);
      layer.setPlacement(placementFor());
      layer.setMeshes(meshEnabled);
      layer.setIconScale(iconScale);
      layer.setIconSizeMode(iconSizeMode);
      map.addLayer(layer, CRAFT_ICONS);
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null) map.setFilter(id, composeAirHiddenFilter(baseFilters.get(id)));
      }
      syncTrailVisibility();
      // Seed the fresh layer NOW — the next data tick could be a poll cycle
      // away. While rewound the live store is the wrong picture (spec §C:
      // the layer paints replayed altitudes), so seed from the last replay
      // frame; with none yet, stay silent until the next onFrame.
      if (deps.isRewound()) {
        if (deps.hasReplayFrame()) deps.seedReplay();
      } else {
        deps.seedLive();
      }
      deps.seedTrail();
    } else if (want && layer !== null) {
      // Mode flip that keeps the layer alive (air3d ↔ mesh-only, or the
      // hatch while altitude runs): apply IN PLACE — placement/meshes are
      // idempotent engine setters; no dispose, no re-seed. The filters do
      // not change (layer presence alone decides the air-hide), only the
      // trail handshake follows the placement.
      layer.setPlacement(placementFor());
      layer.setMeshes(meshEnabled);
      syncTrailVisibility();
    } else if (!want && layer !== null) {
      // Teardown — the ONLY path that disposes while the page lives (user
      // OFF or the projection flip): dispose() deletes every GPU object the
      // engine made, and the captured base filters come back verbatim.
      map.removeLayer(AIR3D_LAYER_ID);
      layer.dispose();
      layer = null;
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null && baseFilters.has(id)) map.setFilter(id, baseFilters.get(id));
      }
      syncTrailVisibility();
    }
  }

  // R5 restore: the engine caught a throwing render and will never draw
  // again — tear down exactly like a user disable (drop the dead reference
  // so active() goes false and its frozen projected cache is unreachable,
  // restore the captured flat filters) and stay down until the user re-
  // enables. The placement that died tells the host WHICH wish to mirror
  // off in the UI; persisting is the host's business, and it persists
  // nothing: the stored wishes survive a reload, one click revives here.
  function selfDisabled(): void {
    const placement = placementFor();
    if (placement === "altitude") enabled = false;
    else meshEnabled = false;
    // The engine that threw is TERMINAL (its internal `disabled` never
    // resets), so it must be unmounted like any other disable — including
    // when the OTHER placement is still wished (the C1 bug: reusing it in
    // place mounted a corpse — air hidden from the flat layers with nothing
    // drawing it, picks ghosting). Restore the bases BEFORE dropping the
    // instance so a survivor rebuild (sync below, from a FRESH engine)
    // re-captures the true bases, not the composed filter.
    if (layer !== null) {
      if (map.getLayer(AIR3D_LAYER_ID) != null) map.removeLayer(AIR3D_LAYER_ID);
      layer.dispose();
      layer = null;
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null && baseFilters.has(id)) map.setFilter(id, baseFilters.get(id));
      }
      syncTrailVisibility();
    }
    sync();
    deps.onSelfDisabled?.(placement);
  }

  return {
    apply(on: boolean): void {
      enabled = on;
      sync();
    },

    setMeshEnabled(on: boolean): void {
      if (on === meshEnabled) return;
      meshEnabled = on;
      sync();
    },

    setIconScale(pct: number): void {
      if (!Number.isFinite(pct) || pct <= 0 || pct === iconScale) return;
      iconScale = pct;
      if (layer !== null) layer.setIconScale(pct);
    },

    setIconSizeMode(mode: "screen" | "world"): void {
      if (mode === iconSizeMode) return;
      iconSizeMode = mode;
      if (layer !== null) layer.setIconSizeMode(mode);
    },

    setLabelsOnly(on: boolean): void {
      if (on === labelsOnly) return;
      labelsOnly = on;
      sync();
    },

    sync,

    feed(fc: FeatureCollection): void {
      if (layer === null) return; // layer absent → skip the mapping cost
      const list: Air3dCraft[] = [];
      for (const f of fc.features) {
        const p = f.properties;
        if (p.domain !== "air") continue;
        if (visibleKinds !== null && !visibleKinds.has(p.kind)) continue;
        list.push({
          id: p.id,
          lon: f.geometry.coordinates[0],
          lat: f.geometry.coordinates[1],
          altFt: p.altitude, // feet pass through untouched (R6)
          icon: p.icon,
          color: deps.colorFor(p.kind),
          // Attitude sources (orientation wave): raw heading/speed/vertical
          // rate, omitted when absent so legacy nose-up craft keep the
          // 5-field shape (and the tracker never sees a null-heading sample).
          ...(p.heading != null ? { headingK: p.heading } : {}),
          ...(p.speed != null ? { speedKt: p.speed } : {}),
          ...(p.verticalRate != null ? { vRateFpm: p.verticalRate } : {}),
        });
      }
      layer.setCraft(list);
    },

    feedTrail(points: readonly Air3dTrailPoint[]): void {
      if (layer === null) return; // 3D off → zero cost (main always feeds both)
      layer.setTrail(points);
    },

    clearTrail(): void {
      if (layer === null) return;
      layer.setTrail([]);
    },

    setKindFilter(filter: unknown, kinds?: ReadonlySet<string> | null): void {
      visibleKinds = kinds ?? null;
      for (const id of FILTERED_LAYERS) {
        baseFilters.set(id, filter);
        if (map.getLayer(id) == null) continue;
        map.setFilter(id, layer === null ? filter : composeAirHiddenFilter(filter));
      }
    },

    hitTest(x: number, y: number): string | null {
      if (layer === null) return null;
      // Freshness (perf wave #3): the pick marks pointer activity (render
      // frames keep the mirror current while warm) and syncs the mirror to
      // the last rendered camera first — a click after idle never picks
      // against stale positions. The radius rides the UI icon scale.
      layer.notePointer();
      layer.syncProjected();
      return hitTestAir3d(x, y, layer.getProjected(), layer.getPickRadiusPx());
    },

    active(): boolean {
      return layer !== null;
    },
  };
}
