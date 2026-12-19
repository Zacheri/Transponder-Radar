import { describe, it, expect } from "vitest";
import { CRAFT_SOURCE_ID, craftLayerDefs, iconSizeExpr, WORLD_ICON_ANCHOR_MULT, WORLD_ICON_ANCHOR_ZOOM } from "../src/map/layers.js";

const SIZE_CURVE = ["interpolate", ["linear"], ["zoom"], 0, 0.5, 9, 1.1];

describe("iconSizeExpr", () => {
  it("returns the bare curve at 100 % (the default style stays byte-identical)", () => {
    expect(iconSizeExpr(100)).toEqual(SIZE_CURVE);
  });

  it("at a scale the sea branch stays bare and the multiplier rides air only", () => {
    expect(iconSizeExpr(150)).toEqual([
      "case",
      ["==", ["get", "domain"], "sea"],
      SIZE_CURVE,
      ["*", 1.5, SIZE_CURVE],
    ]);
    expect(iconSizeExpr(50)[3]).toEqual(["*", 0.5, SIZE_CURVE]);
  });

  it("craft-icons carries the bare curve by default and the wrapped expression when scaled", () => {
    const at = (defs: ReturnType<typeof craftLayerDefs>) =>
      (defs.find((l) => l.id === "craft-icons")!.layout as Record<string, unknown>)["icon-size"];
    expect(at(craftLayerDefs(["all"]))).toEqual(iconSizeExpr(100));
    expect(at(craftLayerDefs(["all"], 150))).toEqual(iconSizeExpr(150));
  });
});

describe("craftLayerDefs", () => {
  it("defines the three symbol layers on the craft source", () => {
    const defs = craftLayerDefs(["all"]);
    expect(defs.map((l) => l.id)).toEqual(["craft-icons", "craft-labels", "craft-sublabels"]);
    for (const l of defs) {
      expect((l as { source?: unknown }).source).toBe(CRAFT_SOURCE_ID);
      expect(l.type).toBe("symbol");
    }
  });

  it("gives every text layer a font served by both basemap glyph sets", () => {
    const defs = craftLayerDefs(["all"]);
    const textLayers = defs.filter(
      (l) => (l.layout as Record<string, unknown> | undefined)?.["text-field"],
    );
    expect(textLayers).toHaveLength(2);
    for (const l of textLayers) {
      expect((l.layout as Record<string, unknown>)["text-font"]).toEqual(["Noto Sans Regular"]);
    }
  });

  it("minzooms the text layers to their opacity-ramp starts (minzoom skips placement; visibility/text-opacity do not)", () => {
    const byId = Object.fromEntries(craftLayerDefs(["all"]).map((l) => [l.id, l as { minzoom?: number }]));
    expect(byId["craft-icons"].minzoom).toBeUndefined(); // icons stay placed at every zoom
    expect(byId["craft-labels"].minzoom).toBe(4); // text-opacity ramp starts (4, 0)
    expect(byId["craft-sublabels"].minzoom).toBe(8); // text-opacity ramp starts (8, 0)
  });
});

describe("iconSizeExpr world mode", () => {
  // World-lock: one constant world size ⇒ screen px ∝ 2^zoom, anchored so
  // the size at WORLD_ICON_ANCHOR_ZOOM equals the scale's screen size there,
  // clamped to a [1, 512] px band on the 48 px raster reference — baked in
  // as constant-output plateau stops (maplibre forbids wrapping ["zoom"]
  // arithmetic: it must feed a top-level interpolate).

  // Faithful mirror of maplibre's exponential interpolate (base 2, clamp
  // outside the stop range): value = v1 + (v2 − v1)·(2^f − 1).
  const valAt = (w: unknown[], z: number): number => {
    const s = w.slice(3) as number[];
    if (z <= s[0]) return s[1];
    for (let i = 0; i + 3 < s.length; i += 2) {
      if (z <= s[i + 2]) {
        const f = s[i + 2] === s[i] ? 1 : (z - s[i]) / (s[i + 2] - s[i]);
        return s[i + 1] + (s[i + 3] - s[i + 1]) * (Math.pow(2, f) - 1);
      }
    }
    return s[s.length - 1];
  };

  it("top-level base-2 interpolate with zoom clamped to [0, 22] stops", () => {
    const world = iconSizeExpr(100, "world");
    expect(world[0]).toBe("interpolate");
    expect(world[1]).toEqual(["exponential", 2]);
    expect(world[2]).toEqual(["zoom"]);
    const s = world.slice(3) as number[];
    expect(s[0]).toBe(0);
    expect(s[s.length - 2]).toBe(22);
  });

  it("anchored screen size at the anchor zoom, exact doubling per zoom", () => {
    const w = iconSizeExpr(100, "world");
    expect(valAt(w, WORLD_ICON_ANCHOR_ZOOM)).toBeCloseTo(WORLD_ICON_ANCHOR_MULT, 9);
    // Doubling pins stay inside the band: at 100 % the high plateau starts
    // near z11.4, so 8→11 is the last exact doubling.
    for (const z of [3, 5, 8, 10]) {
      expect(valAt(w, z + 1)).toBeCloseTo(valAt(w, z) * 2, 9);
    }
    expect(valAt(w, 11)).toBeCloseTo(valAt(w, 8) * 8, 9);
  });

  it("the [1, 512] px band (factor 1/48…512/48) holds at every zoom and scale", () => {
    for (const scale of [50, 100, 500]) {
      const w = iconSizeExpr(scale, "world");
      for (let z = 0; z <= 22; z++) {
        const px = valAt(w, z) * 48; // device px on the 48 px reference raster
        expect(px).toBeGreaterThanOrEqual(1 - 1e-9);
        expect(px).toBeLessThanOrEqual(512 + 1e-9);
      }
      // The band actually binds at both ends (plateaus, not just stops).
      expect(valAt(w, 0) * 48).toBeCloseTo(1, 9);
      expect(valAt(w, 22) * 48).toBeCloseTo(512, 9);
    }
  });

  it("the scale rides the anchor factor linearly", () => {
    expect(valAt(iconSizeExpr(200, "world"), WORLD_ICON_ANCHOR_ZOOM)).toBeCloseTo(
      valAt(iconSizeExpr(100, "world"), WORLD_ICON_ANCHOR_ZOOM) * 2,
      10,
    );
  });

  it("craftLayerDefs carries it through, defaults stay screen", () => {
    const at = (defs: ReturnType<typeof craftLayerDefs>) =>
      (defs.find((l) => l.id === "craft-icons")!.layout as Record<string, unknown>)["icon-size"];
    expect(at(craftLayerDefs(["all"], 100, "world"))).toEqual(iconSizeExpr(100, "world"));
  });
});
