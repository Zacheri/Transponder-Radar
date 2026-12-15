import { describe, it, expect } from "vitest";
import { CRAFT_SOURCE_ID, craftLayerDefs, iconSizeExpr } from "../src/map/layers.js";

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
