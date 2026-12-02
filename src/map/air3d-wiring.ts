import { AIR3D_LAYER_ID, hitTestAir3d } from "./air3d.js";
import type { Air3dCraft, Air3dLayer } from "./air3d.js";
import type { FeatureCollection } from "../data/features.js";

// Wave 15 T2 — the air-3d glue: idempotent enable (add/remove below
// craft-icons + the air-hide filter flip), globe-only gating (R3), the data
// feed from the settled feature-collection seam, the screen-space hit test
// behind click/hover, and the single-writer craft-icons filter composition
// (contracts §2.2 — features carry `domain`, there is no `air` property).
// The engine (air3d.ts) knows nothing about the map; nothing here touches GL.
//
// The instance is rebuilt on every enable: air3d.ts disposes its GL on
// onRemove and dispose is terminal, so a removed instance is never re-added.

const CRAFT_ICONS = "craft-icons";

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
};

export type Air3dWiring = {
  /** User toggle (settings drawer); persists nothing. */
  apply(on: boolean): void;
  /** Re-reconcile after a projection change or a style rebuild. */
  sync(): void;
  /** Push the freshly built feature collection (both settled seams). */
  feed(fc: FeatureCollection): void;
  /** The desired base craft-icons filter (single writer forwards it here). */
  setIconFilter(filter: unknown): void;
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
}): Air3dWiring {
  const { map } = deps;
  let enabled = false;
  let layer: Air3dLayer | null = null;
  // The craft-icons filter to restore on disable: captured at enable, kept
  // fresh through kind-filter edits while live (setIconFilter).
  let baseFilter: unknown;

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
      baseFilter = map.getFilter(CRAFT_ICONS);
      layer = deps.createLayer(selfDisabled);
      map.addLayer(layer, CRAFT_ICONS);
      map.setFilter(CRAFT_ICONS, composeAirHiddenFilter(baseFilter));
    } else if (!want && layer !== null) {
      map.removeLayer(AIR3D_LAYER_ID);
      layer.dispose();
      layer = null;
      if (map.getLayer(CRAFT_ICONS) != null) map.setFilter(CRAFT_ICONS, baseFilter);
    }
  }

  // R5 restore: the engine caught a throwing render and will never draw
  // again — tear down exactly like a user disable (drop the dead reference
  // so active() goes false and its frozen projected cache is unreachable,
  // restore the captured flat filter) and stay down until the user re-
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
        list.push({
          id: p.id,
          lon: f.geometry.coordinates[0],
          lat: f.geometry.coordinates[1],
          altFt: p.altitude, // feet pass through untouched (R6)
          icon: p.icon,
          color: deps.colorFor(p.kind),
        });
      }
      layer.setCraft(list);
    },

    setIconFilter(filter: unknown): void {
      baseFilter = filter;
      if (map.getLayer(CRAFT_ICONS) == null) return;
      map.setFilter(CRAFT_ICONS, layer === null ? filter : composeAirHiddenFilter(filter));
    },

    hitTest(x: number, y: number): string | null {
      return layer === null ? null : hitTestAir3d(x, y, layer.getProjected());
    },

    active(): boolean {
      return layer !== null;
    },
  };
}
