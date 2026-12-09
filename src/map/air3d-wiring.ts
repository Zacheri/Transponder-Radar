import { AIR3D_LAYER_ID, hitTestAir3d } from "./air3d.js";
import type { Air3dCraft, Air3dLayer, Air3dTrailPoint } from "./air3d.js";
import type { FeatureCollection } from "../data/features.js";

// Wave 15 T2 — the air-3d glue: idempotent enable (add/remove below
// craft-icons + the air-hide filter flip), globe-only gating (R3), the data
// feed from the settled feature-collection seam, the screen-space hit test
// behind click/hover, and the single-writer filter composition for the three
// craft layers (contracts §2.2 — features carry `domain`, there is no `air`
// property). The engine (air3d.ts) knows nothing about the map; nothing here
// touches GL.
//
// The instance is rebuilt on every enable: air3d.ts disposes its GL on
// onRemove and dispose is terminal, so a removed instance is never re-added.

const CRAFT_ICONS = "craft-icons";
// The native flat trail: while the 3D layer draws the lifted one, the flat
// layer is hidden (never removed — a visibility flip can't lose the source).
const TRAIL_LAYER = "flight-trail";

/**
 * The three craft layers share one kind filter (layers.ts builds all three
 * from the same def), so the wiring composes the air-hide predicate on all
 * three while 3D is live — ground-anchored air label text under a lifted
 * silhouette is a visible artifact (final review M-2).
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
  /** The host builds the engine layer, handing it the self-disable handler
   * (R5): a throwing render lands in `selfDisabled` below. */
  createLayer: (onSelfDisable: () => void) => Air3dLayer;
  /** Called after a self-disable teardown (host flips its checkbox, warns). */
  onSelfDisabled?: () => void;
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
  let enabled = false;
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

  function sync(): void {
    // A full style rebuild (setStyle/reload) drops the custom layer without
    // asking — drop the orphaned instance (its onRemove already released the
    // GL) and let the want-check below re-add a fresh one.
    if (layer !== null && map.getLayer(AIR3D_LAYER_ID) == null) {
      layer.dispose();
      layer = null;
    }
    const want = enabled && deps.isGlobe() && map.getLayer(CRAFT_ICONS) != null;
    if (want && layer === null) {
      // Capture each present layer's base; a layer not in the style keeps
      // whatever base setKindFilter recorded for it (boot-before-style).
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null) baseFilters.set(id, map.getFilter(id));
      }
      layer = deps.createLayer(selfDisabled);
      map.addLayer(layer, CRAFT_ICONS);
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null) map.setFilter(id, composeAirHiddenFilter(baseFilters.get(id)));
      }
      // Flat + lifted never draw the same trail: hide the native layer while
      // this one lives. Guarded — a style rebuild re-adds flight-trail only
      // once addTrackLayers has run (it does before every apply/sync).
      if (map.getLayer(TRAIL_LAYER) != null) map.setLayoutProperty(TRAIL_LAYER, "visibility", "none");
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
    } else if (!want && layer !== null) {
      map.removeLayer(AIR3D_LAYER_ID);
      layer.dispose();
      layer = null;
      for (const id of FILTERED_LAYERS) {
        if (map.getLayer(id) != null && baseFilters.has(id)) map.setFilter(id, baseFilters.get(id));
      }
      if (map.getLayer(TRAIL_LAYER) != null) map.setLayoutProperty(TRAIL_LAYER, "visibility", "visible");
    }
  }

  // R5 restore: the engine caught a throwing render and will never draw
  // again — tear down exactly like a user disable (drop the dead reference
  // so active() goes false and its frozen projected cache is unreachable,
  // restore the captured flat filters) and stay down until the user re-
  // enables. Persisting is the host's business, and it persists nothing:
  // the stored wish survives a reload, one click revives 3D here.
  function selfDisabled(): void {
    enabled = false;
    sync();
    deps.onSelfDisabled?.();
  }

  return {
    apply(on: boolean): void {
      enabled = on;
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
      // against stale positions.
      layer.notePointer();
      layer.syncProjected();
      return hitTestAir3d(x, y, layer.getProjected());
    },

    active(): boolean {
      return layer !== null;
    },
  };
}
