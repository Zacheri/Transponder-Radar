import { describe, it, expect } from "vitest";
import { createPropertyExpression, v8 } from "@maplibre/maplibre-gl-style-spec";
import { CRAFT_SOURCE_ID, craftLayerDefs, iconSizeExpr, SEA_ICON_SIZE_MULT, WORLD_ICON_ANCHOR_MULT, WORLD_ICON_ANCHOR_ZOOM } from "../src/map/layers.js";

const SIZE_CURVE = ["interpolate", ["linear"], ["zoom"], 0, 0.5, 9, 1.1];

// Real maplibre evaluation of an icon-size expression at a zoom for a domain
// (the style-spec engine the runtime compiles through). The SIZE_CURVE shape
// mirrors the bare curve; evaluate() drives the compiled expression exactly
// as the symbol layout does — globals plus a feature context.
const SIZE_SPEC = (v8 as unknown as { layout_symbol: Record<string, unknown> }).layout_symbol["icon-size"];
const CURVE = (z: number): number => 0.5 + (Math.min(Math.max(z, 0), 9) / 9) * 0.6;
const evaluate = (expr: unknown[], zoom: number, domain: "air" | "sea"): number => {
  const r = createPropertyExpression(expr as never, SIZE_SPEC as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  const feature = {
    type: "Feature",
    properties: { domain },
    geometry: { type: "Point", coordinates: [0, 0] },
  };
  const ev = (r.value as unknown as {
    evaluate: (g: unknown, f: unknown, s: unknown, c: unknown, i: unknown[]) => number;
  }).evaluate;
  return ev.call(r.value, { zoom, now: 0 }, feature, {}, { z: Math.floor(zoom) }, []);
};

describe("iconSizeExpr", () => {
  it("pins the sea size multiplier at 2x the curve", () => {
    expect(SEA_ICON_SIZE_MULT).toBe(2);
  });

  it("at 100 % sea rides 2x the curve and air stays bare (per-stop domain branching)", () => {
    expect(iconSizeExpr(100)).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      0,
      ["case", ["==", ["get", "domain"], "sea"], 1, 0.5],
      9,
      ["case", ["==", ["get", "domain"], "sea"], 2.2, 1.1],
    ]);
  });

  it("at a scale the sea stops stay 2x bare and the multiplier rides air only", () => {
    expect(iconSizeExpr(150)).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      0,
      ["case", ["==", ["get", "domain"], "sea"], 1, 0.75],
      9,
      ["case", ["==", ["get", "domain"], "sea"], 2.2, 1.65],
    ]);
  });

  it("sea draws 2x the curve at every zoom and scale; air draws scale x curve", () => {
    for (const scale of [25, 100, 150, 500]) {
      for (const z of [0, 2, 3, 5, 7, 9, 11]) {
        expect(evaluate(iconSizeExpr(scale), z, "sea")).toBeCloseTo(2 * CURVE(z), 10);
        expect(evaluate(iconSizeExpr(scale), z, "air")).toBeCloseTo((scale / 100) * CURVE(z), 10);
      }
    }
  });

  it("air at 100 % evaluates byte-identically to the bare curve", () => {
    const bare = (z: number): number => evaluate(SIZE_CURVE, z, "air");
    for (const z of [0, 2, 3, 5, 7, 9, 11]) {
      expect(evaluate(iconSizeExpr(100), z, "air")).toBeCloseTo(bare(z), 12);
    }
  });

  it("craft-icons carries the expression by default and when scaled", () => {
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
