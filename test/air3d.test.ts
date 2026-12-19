import { describe, it, expect, vi } from "vitest";
import {
  AIR3D_LAYER_ID,
  FT_TO_M,
  GLOBE_RADIUS,
  MESH_INSTANCE_ROWS,
  MESH_LOD_PX,
  airMeshLOD,
  attitudeMatrix,
  autoExaggeration,
  bankFromTurnRate,
  buildAir3dBuffers,
  buildTrailBuffers,
  cameraMetersPerPx,
  createAir3dLayer,
  createPitchSmoother,
  createTurnTracker,
  flightPathAngle,
  hitTestAir3d,
  layoutAtlas,
  meshGeometry,
  meshInstanceRow,
  meshKeyFor,
  meshStaticData,
  weldNormals,
  projectCraftToScreen,
  worldMetersPerPx,
  type Air3dCraft,
} from "../src/map/air3d.js";
import { WORLD_ICON_ANCHOR_MULT, WORLD_ICON_ANCHOR_ZOOM } from "../src/map/layers.js";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const y45 = (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (45 * Math.PI) / 360))) / 360;

const craft = (over: Partial<Air3dCraft> = {}): Air3dCraft => ({
  id: "c1",
  lon: 0,
  lat: 0,
  altFt: null,
  icon: "narrowbody",
  color: "#4fc3f7",
  ...over,
});

// ---------------------------------------------------------------------------
// constants + autoExaggeration (R7)
// ---------------------------------------------------------------------------

describe("constants", () => {
  it("pins the contract values", () => {
    expect(AIR3D_LAYER_ID).toBe("air-3d");
    expect(FT_TO_M).toBe(0.3048);
    expect(GLOBE_RADIUS).toBe(6371008.8);
  });
});

describe("autoExaggeration", () => {
  // FL350 lift in screen px at zoom z — world-space formula, equator:
  // 1 m = 2^(z+8) / (2πR) px (the sphere circumference IS the world width).
  const fl350Px = (z: number): number => (35000 * 0.3048 * 2 ** (z + 8)) / (2 * Math.PI * 6371008.8);

  it("targets ~40 px for FL350 in the unclamped band", () => {
    expect(autoExaggeration(5) * fl350Px(5)).toBeCloseTo(40, 8);
    expect(autoExaggeration(6) * fl350Px(6)).toBeCloseTo(40, 8);
    expect(autoExaggeration(9) * fl350Px(9)).toBeCloseTo(40, 8);
    // Wave 22: the target rides THROUGH the high zoom — auto compresses
    // altitude below 1× rather than drawing leader lines off-screen.
    for (const z of [13, 15, 17, 20, 24]) expect(autoExaggeration(z) * fl350Px(z)).toBeCloseTo(40, 8);
  });

  it("pins the research anchors: true scale ≈2 px at z5 → 18.3× there", () => {
    expect(fl350Px(5)).toBeCloseTo(2.1832, 3);
    expect(autoExaggeration(5)).toBeCloseTo(18.3221, 3);
  });

  it("caps at 20×, and rides below 1 instead of flooring there (wave 22 fix)", () => {
    expect(autoExaggeration(0)).toBe(20);
    expect(autoExaggeration(3)).toBe(20);
    expect(autoExaggeration(4)).toBe(20);
    expect(autoExaggeration(10)).toBeCloseTo(0.5726, 3); // 40 px / ~69.9 px
    expect(autoExaggeration(13)).toBeLessThan(1);
    expect(autoExaggeration(17)).toBeLessThan(0.01); // ~4500 px of true lift → compressed
    expect(autoExaggeration(24)).toBeGreaterThan(0);
  });

  it("halves per zoom step in the unclamped band", () => {
    expect(autoExaggeration(6) * 2).toBeCloseTo(autoExaggeration(5), 10);
    expect(autoExaggeration(7) * 2).toBeCloseTo(autoExaggeration(6), 10);
  });
});

// ---------------------------------------------------------------------------
// layoutAtlas
// ---------------------------------------------------------------------------

const raster = (size: number) => ({ width: size, height: size, data: new Uint8Array(size * size * 4) });

describe("layoutAtlas", () => {
  it("packs mixed 48/96 px sources into a power-of-two atlas with UV fractions", () => {
    const images: Record<string, ReturnType<typeof raster>> = { a: raster(48), b: raster(96) };
    const atlas = layoutAtlas(["a", "b"], (n) => images[n]);
    expect(atlas.size).toBe(256); // 96 px + gap leaves no room for the 48 px cell on 128
    const half = 96 / 256;
    expect(atlas.uv.get("b")).toEqual({ x: 0, y: 0, w: half, h: half });
    // 1 px gap between cells stops LINEAR-filter bleed from the neighbour
    expect(atlas.uv.get("a")).toEqual({ x: 97 / 256, y: 0, w: 48 / 256, h: 48 / 256 });
    expect(atlas.uv.size).toBe(2);
    expect(atlas.images).toHaveLength(2);
    for (const img of atlas.images) {
      const uv = atlas.uv.get(img.name)!;
      expect(img.x).toBeCloseTo(uv.x * atlas.size, 10);
      expect(img.y).toBeCloseTo(uv.y * atlas.size, 10);
      expect(img.width).toBeCloseTo(uv.w * atlas.size, 10);
    }
  });

  it("omits names getImage cannot resolve, and cells with no room in any atlas (honest drop)", () => {
    const images: Record<string, { width: number; height: number; data?: Uint8Array }> = {
      ok: raster(48),
      huge: { width: 3000, height: 3000 },
    };
    const atlas = layoutAtlas(["ok", "missing", "huge"], (n) => images[n]);
    expect(atlas.uv.has("ok")).toBe(true);
    expect(atlas.uv.has("missing")).toBe(false);
    expect(atlas.uv.has("huge")).toBe(false); // > max atlas size
    expect(atlas.images.map((i) => i.name)).toEqual(["ok"]);
  });

  it("dedupes repeated names and handles an empty set", () => {
    const one = layoutAtlas(["a", "a", "a"], () => raster(48));
    expect(one.uv.size).toBe(1);
    expect(one.images).toHaveLength(1);
    const empty = layoutAtlas([], () => raster(48));
    expect(empty.uv.size).toBe(0);
    expect(empty.images).toEqual([]);
    expect(empty.size).toBe(64); // smallest atlas we ever allocate
  });
});

// ---------------------------------------------------------------------------
// buildAir3dBuffers
// ---------------------------------------------------------------------------

describe("buildAir3dBuffers", () => {
  it("converts feet→meters (R6) and multiplies elevation by exaggeration", () => {
    const b = buildAir3dBuffers([craft({ lon: 90, lat: 45, altFt: 35000 })], 2);
    expect(b.linePositions.length).toBe(6);
    expect(b.linePositions[0]).toBeCloseTo(0.75, 6);
    expect(b.linePositions[1]).toBeCloseTo(y45, 6);
    expect(b.linePositions[2]).toBe(0); // ground vertex
    expect(b.linePositions[3]).toBeCloseTo(0.75, 6);
    expect(b.linePositions[4]).toBeCloseTo(y45, 6);
    expect(b.linePositions[5]).toBeCloseTo(35000 * 0.3048 * 2, 2); // 21336 m
  });

  it("null altitude renders at ground with a 0-length stub, never skipped", () => {
    const b = buildAir3dBuffers([craft({ altFt: null }), craft({ id: "c2", altFt: 10000 })], 1);
    expect(b.linePositions.length).toBe(12); // both crafts, stub included
    expect(b.linePositions[0]).toBe(b.linePositions[3]);
    expect(b.linePositions[1]).toBe(b.linePositions[4]);
    expect(b.linePositions[2]).toBe(0);
    expect(b.linePositions[5]).toBe(0); // the stub: ground → ground
    expect(b.linePositions[11]).toBeCloseTo(10000 * 0.3048, 10);
  });

  it("clamps negative altitudes to ground", () => {
    const b = buildAir3dBuffers([craft({ altFt: -500 })], 1);
    expect(b.linePositions[5]).toBe(0);
  });

  it("writes per-craft colors from the hex string (lines premultiplied at 70 % alpha)", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(48));
    const b = buildAir3dBuffers([craft({ color: "#4fc3f7" })], 1, atlas);
    const r = 0x4f / 255;
    const g = 0xc3 / 255;
    const bl = 0xf7 / 255;
    const line = Array.from(b.lineColors);
    expect(line).toHaveLength(8); // both vertices, identical
    expect(line[0]).toBeCloseTo(r * 0.7, 6);
    expect(line[1]).toBeCloseTo(g * 0.7, 6);
    expect(line[2]).toBeCloseTo(bl * 0.7, 6);
    expect(line[3]).toBeCloseTo(0.7, 6);
    expect(line.slice(4)).toEqual(line.slice(0, 4)); // premultiplied (ONE, ONE_MINUS_SRC_ALPHA)
    const quad = Array.from(b.quadColors);
    expect(quad).toHaveLength(24); // 6 vertices × rgba
    expect(quad[0]).toBeCloseTo(r, 6);
    expect(quad[1]).toBeCloseTo(g, 6);
    expect(quad[2]).toBeCloseTo(bl, 6);
    expect(quad[3]).toBe(1);
  });

  it("parses #rgb shorthand and falls back to black for garbage", () => {
    const b = buildAir3dBuffers([craft({ id: "s", color: "#abc" }), craft({ id: "g", color: "banana" })], 1);
    expect(b.lineColors[0]).toBeCloseTo((0xaa / 255) * 0.7, 6);
    expect(b.lineColors[1]).toBeCloseTo((0xbb / 255) * 0.7, 6);
    expect(b.lineColors[2]).toBeCloseTo((0xcc / 255) * 0.7, 6);
    expect(b.lineColors[8]).toBe(0); // garbage color → black...
    expect(b.lineColors[11]).toBeCloseTo(0.7, 6); // ...visible (debuggable), never transparent
  });

  it("builds 6-vertex quads with UVs baked from the atlas layout (v flipped for GL texture space)", () => {
    const images = { narrowbody: raster(96) };
    const atlas = layoutAtlas(["narrowbody"], (n) => images[n as keyof typeof images]);
    expect(atlas.size).toBe(128); // 96 px cell + gap needs 128
    const b = buildAir3dBuffers([craft()], 1, atlas);
    expect(b.quadPositions.length).toBe(18); // 6 vertices × (x, y, elevation)
    expect(b.quadUvs.length).toBe(12); // 6 × (u, v)
    for (let v = 0; v < 6; v++) {
      expect(b.quadPositions[v * 3]).toBeCloseTo(0.5, 12);
      expect(b.quadPositions[v * 3 + 1]).toBeCloseTo(0.5, 12);
      expect(b.quadPositions[v * 3 + 2]).toBe(0);
    }
    const uv = atlas.uv.get("narrowbody")!;
    // corner order: bottom-left, bottom-right, top-right, bottom-left, top-right, top-left.
    // No UNPACK_FLIP_Y on upload, so image-bottom carries the LARGER v inside the cell.
    const uvs = Array.from(b.quadUvs);
    expect(uvs.slice(0, 2)).toEqual([uv.x, uv.y + uv.h]);
    expect(uvs.slice(2, 4)).toEqual([uv.x + uv.w, uv.y + uv.h]);
    expect(uvs.slice(4, 6)).toEqual([uv.x + uv.w, uv.y]);
    expect(uvs.slice(6, 8)).toEqual([uv.x, uv.y + uv.h]);
    expect(uvs.slice(8, 10)).toEqual([uv.x + uv.w, uv.y]);
    expect(uvs.slice(10, 12)).toEqual([uv.x, uv.y]);
  });

  it("writes each craft's quad positions into its OWN six slots (running cursor, C1)", () => {
    // 3 quad-bearing crafts at distinct longitudes + one unregistered icon: a
    // per-corner loop index (instead of a cursor) lands every craft's data in
    // slots 0-5 and leaves the rest zero — craft 2..N render at the origin.
    const images: Record<string, ReturnType<typeof raster>> = {
      narrowbody: raster(96),
      piston: raster(48),
      widebody: raster(96),
    };
    const atlas = layoutAtlas(["narrowbody", "piston", "widebody"], (n) => images[n]);
    const b = buildAir3dBuffers(
      [
        craft({ id: "a", lon: 0, icon: "narrowbody" }),
        craft({ id: "b", lon: 10, icon: "piston" }),
        craft({ id: "c", lon: 20, icon: "widebody" }),
        craft({ id: "d", icon: "unregistered" }), // no atlas cell → no slots
      ],
      1,
      atlas,
    );
    expect(b.quadPositions.length).toBe(54); // exactly 3 quaded crafts × 6 × xyz
    for (let v = 0; v < 6; v++) {
      expect(b.quadPositions[v * 3]).toBeCloseTo(0.5, 6); // craft a at its own lon
      expect(b.quadPositions[18 + v * 3]).toBeCloseTo(10 / 360 + 0.5, 6); // craft b at its own lon
      expect(b.quadPositions[36 + v * 3]).toBeCloseTo(20 / 360 + 0.5, 6); // craft c at its own lon
    }
    expect(Array.from(b.quadUvs).every((n) => Number.isFinite(n) && n >= 0)).toBe(true);
  });

  it("drops the quad but keeps the line when the icon name has no atlas cell", () => {
    const b = buildAir3dBuffers([craft({ altFt: 5000 })], 1, { size: 64, uv: new Map() });
    expect(b.linePositions.length).toBe(6);
    expect(b.quadPositions.length).toBe(0);
    expect(b.quadUvs.length).toBe(0);
    expect(b.quadColors.length).toBe(0);
  });

  it("omits all quads when no atlas layout is given", () => {
    const b = buildAir3dBuffers([craft()], 1);
    expect(b.quadPositions.length).toBe(0);
    expect(b.linePositions.length).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// buildTrailBuffers — the selected flight's trail lifted to its real altitudes
// ---------------------------------------------------------------------------

const tp = (lon: number, lat: number, altFt: number | null) => ({ lon, lat, altFt });

describe("buildTrailBuffers", () => {
  it("empty list → empty buffers", () => {
    const b = buildTrailBuffers([], 1, "#4fc3f7");
    expect(b.trailPositions.length).toBe(0);
    expect(b.trailColors.length).toBe(0);
  });

  it("lifts each point to feet→metres × exaggeration; null/negative altitudes ride the ground", () => {
    const b = buildTrailBuffers([tp(90, 45, 35000), tp(0, 0, null), tp(10, 10, -10)], 2, "#4fc3f7");
    expect(b.trailPositions.length).toBe(9); // LINE_STRIP: one vertex per point
    expect(b.trailPositions[0]).toBeCloseTo(0.75, 6);
    expect(b.trailPositions[1]).toBeCloseTo(y45, 6);
    expect(b.trailPositions[2]).toBeCloseTo(35000 * 0.3048 * 2, 2);
    expect(b.trailPositions[3]).toBeCloseTo(0.5, 6);
    expect(b.trailPositions[5]).toBe(0); // null alt → ground
    expect(b.trailPositions[8]).toBe(0); // negative alt → ground
  });

  it("colors every vertex with the trail color premultiplied at the native 0.9 opacity", () => {
    const b = buildTrailBuffers([tp(0, 0, 1000), tp(1, 1, 2000)], 1, "#4fc3f7");
    const r = 0x4f / 255;
    const g = 0xc3 / 255;
    const bl = 0xf7 / 255;
    expect(b.trailColors.length).toBe(8);
    expect(b.trailColors[0]).toBeCloseTo(r * 0.9, 6);
    expect(b.trailColors[1]).toBeCloseTo(g * 0.9, 6);
    expect(b.trailColors[2]).toBeCloseTo(bl * 0.9, 6);
    expect(b.trailColors[3]).toBeCloseTo(0.9, 6);
    expect(Array.from(b.trailColors.slice(4, 8))).toEqual(Array.from(b.trailColors.slice(0, 4)));
  });

  it("garbage color falls back to black (visible, never invisible)", () => {
    const b = buildTrailBuffers([tp(0, 0, 100)], 1, "banana");
    expect(b.trailColors[0]).toBe(0);
    expect(b.trailColors[1]).toBe(0);
    expect(b.trailColors[2]).toBe(0);
    expect(b.trailColors[3]).toBeCloseTo(0.9, 6);
  });
});

// ---------------------------------------------------------------------------
// projectCraftToScreen — CPU mirror of projectToSphere × lift × mainMatrix × c2p
// ---------------------------------------------------------------------------

// mainMatrix = translate(0.5, 0.25, 0) with a z→w term (m[11] = 1), column-major.
const MAIN = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0.5, 0.25, 0, 1]);
// clipSpaceToPixels for a 200×400 viewport: scale(w/2, -h/2, 1) · translate(1, -1, 0).
const C2P = new Float64Array([100, 0, 0, 0, 0, -200, 0, 0, 0, 0, 1, 0, 100, 200, 1, 1]);

describe("projectCraftToScreen", () => {
  it("globe: ground fix at (0,0) projects through sphere +z", () => {
    // spherePos ≈ (0,0,1): clip = (0.5, 0.25, 1, 1+1) → ndc (0.25, 0.125) → (1.25·100, 0.875·200)
    const p = projectCraftToScreen(craft(), 1, true, MAIN, C2P)!;
    expect(p.x).toBeCloseTo(125, 10);
    expect(p.y).toBeCloseTo(175, 10);
  });

  it("globe: altitude lifts radially (spherePos × (1 + alt·exag/GLOBE_RADIUS))", () => {
    const f = 1 + (35000 * 0.3048) / 6371008.8; // elevated z, and the homogeneous input w=1
    const p = projectCraftToScreen(craft({ altFt: 35000 }), 1, true, MAIN, C2P)!;
    // clip = (0.5, 0.25, f, f + 1): the m[11] term folds z into w
    expect(p.x).toBeCloseTo((0.5 / (f + 1) + 1) * 100, 9);
    expect(p.y).toBeCloseTo((1 - 0.25 / (f + 1)) * 200, 9);
    const f2 = 1 + (2 * 35000 * 0.3048) / 6371008.8; // exaggeration scales the lift
    const p2 = projectCraftToScreen(craft({ altFt: 35000 }), 2, true, MAIN, C2P)!;
    expect(p2.x).toBeCloseTo((0.5 / (f2 + 1) + 1) * 100, 9);
  });

  it("globe: off-center fixes take the sphere position (lon 90, lat 0 → +x)", () => {
    // spherePos ≈ (1,0,0): clip = (1.5, 0.25, 0, 1) → w=1 → (250, 150)
    const p = projectCraftToScreen(craft({ lon: 90, lat: 0 }), 1, true, MAIN, C2P)!;
    expect(p.x).toBeCloseTo(250, 10);
    expect(p.y).toBeCloseTo(150, 10);
  });

  it("mercator: flat lift path — elevation rides z through the matrix directly", () => {
    // clip = M · (0.5, 0.5, 0, 1) = (1, 0.75, 0, 1) → ndc (1, 0.75) → (200, 50)
    expect(projectCraftToScreen(craft(), 1, false, MAIN, C2P)).toEqual({ x: 200, y: 50 });
    const alt = 35000 * 0.3048;
    const p = projectCraftToScreen(craft({ altFt: 35000 }), 1, false, MAIN, C2P)!;
    expect(p.x).toBeCloseTo((1 / (alt + 1) + 1) * 100, 9);
    expect(p.y).toBeCloseTo((1 - 0.75 / (alt + 1)) * 200, 9);
  });

  it("returns null behind the camera (w ≤ 0) and on non-finite input", () => {
    const flip = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1]);
    expect(projectCraftToScreen(craft(), 1, true, flip, C2P)).toBeNull();
    expect(projectCraftToScreen(craft(), 1, false, flip, C2P)).toBeNull();
    expect(projectCraftToScreen(craft({ lon: NaN }), 1, true, MAIN, C2P)).toBeNull();
  });

  it("clamps mercator latitude like MercatorCoordinate does", () => {
    const p = projectCraftToScreen(craft({ lat: 89 }), 1, true, MAIN, C2P)!;
    expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });
});

describe("cameraMetersPerPx", () => {
  it("mercator: finite positive meters/px at the craft", () => {
    const m = cameraMetersPerPx(craft({ altFt: 20000 }), 1, false, MAIN, C2P);
    expect(m).not.toBeNull();
    expect(m!).toBeGreaterThan(0);
  });

  it("round-trips: meters-per-px × a probe's screen px = the probe's ground arc", () => {
    // A point a known ground distance east projects a measurable screen
    // distance; the helper's meters/px must map that screen distance back to
    // (about) the same ground arc — the invariant the icon bake relies on.
    const m = cameraMetersPerPx(craft(), 1, false, MAIN, C2P)!;
    const base = projectCraftToScreen(craft(), 1, false, MAIN, C2P)!;
    const east = projectCraftToScreen(craft({ lon: 0.01 }), 1, false, MAIN, C2P)!;
    const screenPx = Math.hypot(east.x - base.x, east.y - base.y);
    const arc = 0.01 * (Math.PI / 180) * GLOBE_RADIUS * Math.cos(0); // lat 0
    // The helper returns the WORST-case (max px/meter) axis, so its meters/px ×
    // the east screen distance is ≤ the arc (east is not necessarily the max).
    expect(screenPx * m).toBeLessThanOrEqual(arc * 1.001);
    expect(screenPx * m).toBeGreaterThan(0);
  });

  it("returns null behind the camera and on non-finite input", () => {
    const flip = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1]);
    expect(cameraMetersPerPx(craft(), 1, true, flip, C2P)).toBeNull();
    expect(cameraMetersPerPx(craft({ lon: NaN }), 1, true, MAIN, C2P)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// hitTestAir3d
// ---------------------------------------------------------------------------

describe("hitTestAir3d", () => {
  it("returns the nearest within radiusPx", () => {
    const projected = new Map([
      ["near", { x: 101, y: 100, altFt: 35000 }],
      ["far", { x: 200, y: 100, altFt: 30000 }],
    ]);
    expect(hitTestAir3d(105, 100, projected)).toBe("near");
  });

  it("returns null beyond the radius (inclusive at the edge)", () => {
    const projected = new Map([["c", { x: 110, y: 100, altFt: 1000 }]]);
    expect(hitTestAir3d(135, 100, projected)).toBeNull();
    expect(hitTestAir3d(134, 100, projected)).toBe("c"); // exactly 24 px
    expect(hitTestAir3d(120, 100, projected, 8)).toBeNull();
    expect(hitTestAir3d(117, 100, projected, 8)).toBe("c");
  });

  it("tie on distance breaks toward the ground position (lower altitude wins)", () => {
    const projected = new Map([
      ["high", { x: 105, y: 100, altFt: 35000 }],
      ["low", { x: 95, y: 100, altFt: 1000 }],
    ]);
    expect(hitTestAir3d(100, 100, projected)).toBe("low");
  });

  it("null altitude counts as ground in the tiebreak; equal ties keep insertion order", () => {
    const projected = new Map([
      ["a", { x: 10, y: 0, altFt: null }],
      ["b", { x: -10, y: 0, altFt: null }],
      ["c", { x: 10, y: 0, altFt: 5000 }],
    ]);
    expect(hitTestAir3d(0, 0, projected)).toBe("a");
  });

  it("empty projected → null", () => {
    expect(hitTestAir3d(0, 0, new Map())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// GL path — stubbed (no WebGL in node; sphere placement/occlusion stay browser-verified)
// ---------------------------------------------------------------------------

const MERC_PRELUDE =
  "const float PI = 3.141592653589793;\nuniform mat4 u_projection_matrix;\n" +
  "vec4 projectTileWithElevation(vec2 posInTile,float elevation) {return u_projection_matrix*vec4(posInTile,elevation,1.0);}\n" +
  "vec4 projectTileFor3D(vec2 posInTile,float elevation) {return projectTileWithElevation(posInTile,elevation);}\n";

const GLOBE_PRELUDE =
  "const float PI = 3.141592653589793;\nuniform mat4 u_projection_matrix;\n" +
  "#define GLOBE_RADIUS 6371008.8\nuniform highp vec4 u_projection_tile_mercator_coords;\n" +
  "vec4 interpolateProjectionFor3D(vec2 posInTile,vec3 spherePos,float elevation) {vec3 elevatedPos=spherePos*(1.0+elevation/GLOBE_RADIUS);return u_projection_matrix*vec4(elevatedPos,1.0);}\n" +
  "vec4 projectTileFor3D(vec2 posInTile,float elevation) {vec3 spherePos=projectToSphere(posInTile,posInTile);return interpolateProjectionFor3D(posInTile,spherePos,elevation);}\n";

function fakeGl(opts: { drawThrows?: unknown } = {}) {
  const ARRAY_BUFFER_REF = 0x8892;
  const calls: { op: string; args: unknown[] }[] = [];
  const shaders: { handle: number; type: unknown; src: string }[] = [];
  const byHandle = new Map<number, (typeof shaders)[number]>();
  let handle = 1;
  // WebGL object-lifetime/bounds model: buffers remember their uploaded
  // size, VAOs remember their attribute bindings, and drawArrays flags any
  // draw that would read past a buffer (Chrome: INVALID_OPERATION, the
  // entire draw is dropped — this caught the shared-corners bug live).
  let boundBuf: number | null = null;
  let boundVao: number | null = null;
  const bufBytes = new Map<number, number>();
  const vaoAttribs = new Map<number, Map<number, { buf: number | null; size: number; divisor: number; explicit: boolean; name: string | null }>>();
  // Named attrib locations: real WebGL assigns distinct indices; returning 0
  // for everything would collapse each VAO's table to its last binding and
  // make every bounds check below vacuous (and instanced meshes, whose static
  // and per-instance attributes live in the same VAO, uncheckable).
  const attribLoc = new Map<string, number>();
  const locNames = new Map<number, string>();
  const next = () => handle++;
  const rec = (op: string, ret?: unknown) => (...args: unknown[]) => {
    calls.push({ op, args });
    return ret;
  };
  const gl: Record<string, unknown> = {
    calls,
    shaders,
    vaoState: vaoAttribs,
    count: (op: string) => calls.filter((c) => c.op === op).length,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: ARRAY_BUFFER_REF,
    DYNAMIC_DRAW: 0x88e8,
    STATIC_DRAW: 0x88e4,
    LINES: 1,
    LINE_STRIP: 3,
    TRIANGLES: 4,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    createShader: (type: unknown) => {
      calls.push({ op: "createShader", args: [type] });
      const s = { handle: next(), type, src: "" };
      shaders.push(s);
      byHandle.set(s.handle, s);
      return s.handle;
    },
    shaderSource: (h: number, src: string) => {
      calls.push({ op: "shaderSource", args: [h, src] });
      byHandle.get(h)!.src = src;
    },
    compileShader: rec("compileShader"),
    getShaderParameter: rec("getShaderParameter", true),
    getShaderInfoLog: rec("getShaderInfoLog", ""),
    createProgram: (() => {
      let p = 0;
      return () => {
        calls.push({ op: "createProgram", args: [] });
        return 100 + p++;
      };
    })(),
    attachShader: rec("attachShader"),
    linkProgram: rec("linkProgram"),
    getProgramParameter: rec("getProgramParameter", true),
    getProgramInfoLog: rec("getProgramInfoLog", ""),
    deleteShader: rec("deleteShader"),
    useProgram: rec("useProgram"),
    getUniformLocation: (prog: unknown, name: string) => ({ prog, name }),
    getAttribLocation: (_prog: unknown, name: string) => {
      let loc = attribLoc.get(name);
      if (loc === undefined) {
        loc = attribLoc.size;
        attribLoc.set(name, loc);
        locNames.set(loc, name);
      }
      return loc;
    },
    uniformMatrix4fv: rec("uniformMatrix4fv"),
    uniform4fv: rec("uniform4fv"),
    uniform1f: rec("uniform1f"),
    uniform2f: rec("uniform2f"),
    uniform1i: rec("uniform1i"),
    createBuffer: () => {
      calls.push({ op: "createBuffer", args: [] });
      return next();
    },
    bindBuffer: (target: number, b: number | null) => {
      calls.push({ op: "bindBuffer", args: [target, b] });
      if (target === ARRAY_BUFFER_REF) boundBuf = b;
    },
    bufferData: (target: number, src: unknown, ...rest: unknown[]) => {
      calls.push({ op: "bufferData", args: [target, src, ...rest] });
      if (target === ARRAY_BUFFER_REF && boundBuf != null && src && typeof src === "object") {
        const view = src as ArrayBufferView;
        if (typeof view.byteLength === "number") bufBytes.set(boundBuf, view.byteLength);
      }
    },
    createVertexArray: () => {
      calls.push({ op: "createVertexArray", args: [] });
      return next();
    },
    bindVertexArray: (v: number | null) => {
      calls.push({ op: "bindVertexArray", args: [v] });
      boundVao = v;
    },
    enableVertexAttribArray: (loc: number) => {
      calls.push({ op: "enableVertexAttribArray", args: [loc] });
    },
    vertexAttribPointer: (loc: number, size: number, ...rest: unknown[]) => {
      calls.push({ op: "vertexAttribPointer", args: [loc, size, ...rest] });
      if (boundVao != null) {
        let m = vaoAttribs.get(boundVao);
        if (!m) vaoAttribs.set(boundVao, (m = new Map()));
        m.set(loc, { buf: boundBuf, size, divisor: 0, explicit: false, name: locNames.get(loc) ?? null });
      }
    },
    // Instancing model (wave 25 mesh pass): divisor is part of the attribute
    // state; drawArraysInstanced bounds-checks per-instance attributes
    // against the INSTANCE count and per-vertex ones against the vertex
    // count — the same class of silent INVALID_OPERATION as the pilot bug.
    // `explicit` records that the divisor was SET (a silent i_* at the GL
    // default 0 would draw every instance from row 0 — a whole-draw failure
    // that the bounds check alone cannot see).
    vertexAttribDivisor: (loc: number, divisor: number) => {
      calls.push({ op: "vertexAttribDivisor", args: [loc, divisor] });
      if (boundVao != null) {
        const a = vaoAttribs.get(boundVao)?.get(loc);
        if (a) {
          a.divisor = divisor;
          a.explicit = true;
        }
      }
    },
    drawArraysInstanced: (mode: number, first: number, count: number, instanceCount: number) => {
      calls.push({ op: "drawArraysInstanced", args: [mode, first, count, instanceCount] });
      if (opts.drawThrows) throw opts.drawThrows;
      if (boundVao != null && count > 0 && instanceCount > 0) {
        for (const [loc, a] of vaoAttribs.get(boundVao) ?? new Map()) {
          const bytes = a.buf == null ? 0 : (bufBytes.get(a.buf) ?? 0);
          const units = a.divisor === 1 ? instanceCount : first + count;
          const need = units * 4 * a.size;
          if (bytes < need) {
            calls.push({ op: "drawOutOfRange", args: [mode, loc, units, bytes, need, a.divisor] });
          }
        }
      }
    },
    createTexture: rec("createTexture", next()),
    bindTexture: rec("bindTexture"),
    texImage2D: rec("texImage2D"),
    texSubImage2D: rec("texSubImage2D"),
    texParameteri: rec("texParameteri"),
    activeTexture: rec("activeTexture"),
    pixelStorei: rec("pixelStorei"),
    drawArrays: (...args: unknown[]) => {
      calls.push({ op: "drawArrays", args });
      if (opts.drawThrows) throw opts.drawThrows;
      // Real WebGL INVALID_OPERATIONs a draw whose vertex index runs past a
      // bound attribute buffer (the whole draw fails, not just the overflow).
      const [mode, first, count] = args as [number, number, number];
      if (boundVao != null && count > 0) {
        for (const [loc, a] of vaoAttribs.get(boundVao) ?? new Map()) {
          const bytes = a.buf == null ? 0 : (bufBytes.get(a.buf) ?? 0);
          const need = (first + count) * 4 * a.size;
          if (bytes < need) calls.push({ op: "drawOutOfRange", args: [mode, loc, first + count, bytes, need] });
        }
      }
    },
    depthMask: rec("depthMask"),
    enable: rec("enable"),
    disable: rec("disable"),
    lineWidth: rec("lineWidth"),
    deleteProgram: rec("deleteProgram"),
    deleteBuffer: rec("deleteBuffer"),
    deleteVertexArray: rec("deleteVertexArray"),
    deleteTexture: rec("deleteTexture"),
    drawingBufferWidth: 200,
    drawingBufferHeight: 400,
  };
  return gl as unknown as WebGL2RenderingContext & {
    calls: typeof calls;
    shaders: typeof shaders;
    count: (op: string) => number;
  };
}

type FakeMap = {
  getImage: (name: string) => { width: number; height: number; data?: Uint8Array } | undefined;
  triggerRepaint: () => void;
  transform: { clipSpaceToPixelsMatrix: Float64Array };
};

function fakeMap(images: Record<string, { width: number; height: number; data?: Uint8Array }> = {}): FakeMap {
  return {
    getImage: (name) => images[name],
    triggerRepaint: () => undefined,
    transform: { clipSpaceToPixelsMatrix: C2P },
  };
}

function renderOptions(variant: "mercator" | "globe", projectionOverrides: Record<string, unknown> = {}) {
  return {
    farZ: 100,
    nearZ: 0.1,
    fov: 0.5,
    modelViewProjectionMatrix: new Float32Array(16),
    projectionMatrix: new Float32Array(16),
    shaderData: {
      variantName: variant,
      vertexShaderPrelude: variant === "globe" ? GLOBE_PRELUDE : MERC_PRELUDE,
      define: variant === "globe" ? "#define GLOBE" : "",
    },
    defaultProjectionData: {
      mainMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      tileMercatorCoords: [0, 0, 1, 1],
      clippingPlane: [0, 0, 1, 0],
      projectionTransition: 1,
      fallbackMatrix: new Float32Array(16),
      ...projectionOverrides,
    },
  };
}

const setCraftTwo = (layer: ReturnType<typeof createAir3dLayer>) =>
  layer.setCraft([
    craft({ id: "a", altFt: 35000, icon: "narrowbody" }),
    craft({ id: "b", altFt: null, icon: "piston" }),
  ]);

const twoIcons = { narrowbody: raster(96), piston: raster(48) };

describe("createAir3dLayer — GL stub", () => {
  it("satisfies the addLayer custom contract (id, type, render, renderingMode)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    expect(layer.id).toBe(AIR3D_LAYER_ID);
    expect(layer.type).toBe("custom");
    expect(layer.renderingMode).toBe("3d");
    expect(typeof layer.render).toBe("function");
    // 5.24.1 never calls these (contracts §5.7) — they must stay unimplemented
    const bag = layer as Record<string, unknown>;
    expect(bag.getId).toBeUndefined();
    expect(bag.isVisible).toBeUndefined();
    expect(bag.isActive).toBeUndefined();
  });

  it("onAdd compiles nothing and reads no deps", () => {
    let depReads = 0;
    const layer = createAir3dLayer({
      exag: () => (depReads++, "auto" as const),
      zoom: () => (depReads++, 5),
    });
    const gl = fakeGl();
    layer.onAdd!(fakeMap() as never, gl as never);
    expect(depReads).toBe(0);
    expect(gl.count("createShader")).toBe(0);
    expect(gl.count("createProgram")).toBe(0);
    expect(gl.count("bufferData")).toBe(0);
    expect(gl.count("texImage2D")).toBe(0);
    expect(layer.getProjected().size).toBe(0); // hit test answers empty before first render
  });

  it("first render compiles line+quad under the active variant and draws twice", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    const opts = renderOptions("globe");
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, opts as never);

    expect(gl.count("createProgram")).toBe(2); // line + quad pair
    const verts = gl.shaders.filter((s) => s.type === gl.VERTEX_SHADER);
    expect(verts.length).toBe(2);
    for (const v of verts) {
      expect(v.src.startsWith("#version 300 es")).toBe(true); // private in maplibre — ours
      expect(v.src).toContain(GLOBE_PRELUDE); // provided prelude included verbatim
      expect(v.src).toContain("#define GLOBE"); // provided define included
      expect(v.src).toContain("projectTileFor3D"); // and actually used
    }
    const frags = gl.shaders.filter((s) => s.type === gl.FRAGMENT_SHADER);
    expect(frags.length).toBe(2);
    for (const f of frags) expect(f.src.startsWith("#version 300 es")).toBe(true);

    const draws = gl.calls.filter((c) => c.op === "drawArrays");
    expect(draws.length).toBe(2);
    expect(draws[0].args[0]).toBe(gl.LINES);
    expect(draws[0].args[2]).toBe(4); // 2 crafts × 2 vertices (one is the null-alt stub)
    expect(draws[1].args[0]).toBe(gl.TRIANGLES); // WebGL has no QUADS: 6 tri-vertices per quad
    expect(draws[1].args[2]).toBe(12);

    const mats = gl.calls.filter((c) => c.op === "uniformMatrix4fv");
    expect(mats.length).toBeGreaterThanOrEqual(2); // mainMatrix bound for both programs
    expect(mats[0].args[2]).toBe(opts.defaultProjectionData.mainMatrix);
  });

  it("every drawn vertex index fits its bound attribute buffer", () => {
    // Regression (browser-verified 2026-12-03): a_shared static corner table
    // made the 2nd craft's corner reads run past the buffer — real WebGL
    // INVALID_OPERATIONs the whole TRIANGLES draw (icons vanish), a naive
    // fake GL does not.
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.setCraft([
      craft({ id: "a", altFt: 1000, icon: "narrowbody" }),
      craft({ id: "b", altFt: 2000, icon: "piston" }),
      craft({ id: "c", altFt: 3000, icon: "narrowbody" }),
    ]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.calls.filter((c) => c.op === "drawOutOfRange")).toEqual([]);
  });

  it("binds projection arrays as Float32 even when handed Float64Array", () => {
    // uniformMatrix4fv/uniform4fv accept Float32List only; Chrome silently
    // zero-coerces a Float64Array (no GL error) — maplibre 5.24.1 hands
    // fallbackMatrix as Float64Array, so a pass-through bind is a silent
    // garbage matrix (browser-verified: lines collapse to a degenerate blob).
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(
      gl as never,
      renderOptions("globe", {
        fallbackMatrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        tileMercatorCoords: Float64Array.from([0, 0, 1, 1]),
        clippingPlane: Float64Array.from([0, 0, 1, 0]),
      }) as never,
    );
    const vecs = gl.calls.filter((c) => c.op === "uniformMatrix4fv" || c.op === "uniform4fv");
    expect(vecs.length).toBeGreaterThanOrEqual(3);
    for (const v of vecs) expect(v.args[v.args.length - 1]).toBeInstanceOf(Float32Array);
  });

  it("builds the atlas lazily from the settled setCraft list and reuses it (R2)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    const map = fakeMap(twoIcons);
    layer.onAdd(map as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("texImage2D")).toBe(1);
    expect(gl.count("texSubImage2D")).toBe(2); // one cell per referenced name

    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("texImage2D")).toBe(1); // same name set → no rebuild
    expect(gl.count("texSubImage2D")).toBe(2);

    // setCraft before the image registers...
    layer.setCraft([craft({ id: "a", altFt: 35000, icon: "narrowbody" }), craft({ id: "c", icon: "widebody" })]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("texImage2D")).toBe(2); // attempted: widebody missing → omitted quads, honest
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("texImage2D")).toBe(2); // same (still-missing) set → no retry churn

    map.getImage = (n: string) => ({ narrowbody: raster(96), widebody: raster(96) })[n];
    layer.setCraft([craft({ id: "a", altFt: 35000, icon: "narrowbody" }), craft({ id: "c", icon: "widebody" })]);
    layer.render(gl as never, renderOptions("globe") as never); // settled seam → atlas gains the cell
    expect(gl.count("texImage2D")).toBe(3);
  });

  it("morph to the other variant compiles its pair without re-creating the layer (R1)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("createProgram")).toBe(2);

    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("createProgram")).toBe(2); // cached per variantName

    layer.render(gl as never, renderOptions("mercator") as never);
    expect(gl.count("createProgram")).toBe(4);
    const mercVerts = gl.shaders.filter((s) => s.type === gl.VERTEX_SHADER).slice(-2);
    for (const v of mercVerts) {
      expect(v.src).toContain(MERC_PRELUDE);
      expect(v.src).not.toContain("#define GLOBE"); // mercator ships define: ""
    }

    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("createProgram")).toBe(4); // both variants now cached — morph never re-shades
    expect(gl.calls.filter((c) => c.op === "drawArrays").length).toBe(8); // 4 renders × 2 draws
  });

  it("exaggeration change rebuilds the buffers on the next render", () => {
    let zoom = 5;
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => zoom });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    const uploads = gl.count("bufferData");
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("bufferData")).toBe(uploads);
    zoom = 7; // auto exag flips 18.3 → 4.6
    layer.render(gl as never, renderOptions("globe") as never);
    // one re-upload per attribute buffer: line pos/color + quad pos/uv/color
    expect(gl.count("bufferData")).toBe(uploads + 5);
  });

  it("caches screen projections per frame for the hit test (while pointer-warm)", () => {
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.notePointer(); // pick activity arms the per-frame mirror
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    const projected = layer.getProjected();
    expect(projected.size).toBe(2);
    const a = projected.get("a")!;
    const b = projected.get("b")!;
    expect(b.x).toBeCloseTo(125, 10); // null-alt craft sits at the ground fix
    expect(b.y).toBeCloseTo(175, 10);
    expect(b.altFt).toBeNull();
    expect(a.altFt).toBe(35000);
    expect(hitTestAir3d(a.x, a.y, projected)).toBe("a");
    expect(hitTestAir3d(b.x, b.y, projected)).toBe("b"); // ground craft wins its own pixel
  });

  it("render throw logs once, then self-disables in silence (R5)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
      const gl = fakeGl({ drawThrows: new Error("context loss") });
      layer.onAdd(fakeMap(twoIcons) as never, gl as never);
      setCraftTwo(layer);
      layer.render(gl as never, renderOptions("globe") as never);
      expect(warn).toHaveBeenCalledTimes(1);
      const ops = gl.calls.length;
      layer.render(gl as never, renderOptions("globe") as never);
      layer.render(gl as never, renderOptions("mercator") as never);
      expect(gl.calls.length).toBe(ops); // silent no-ops
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("onSelfDisable fires exactly once from the throwing render, never on later frames (R5 restore hook)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const onSelfDisable = vi.fn();
      const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5, onSelfDisable });
      const gl = fakeGl({ drawThrows: new Error("context loss") });
      layer.onAdd(fakeMap(twoIcons) as never, gl as never);
      setCraftTwo(layer);
      layer.render(gl as never, renderOptions("globe") as never);
      expect(onSelfDisable).toHaveBeenCalledTimes(1);
      layer.render(gl as never, renderOptions("globe") as never);
      layer.render(gl as never, renderOptions("mercator") as never);
      expect(onSelfDisable).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("onSelfDisable never fires while renders stay healthy", () => {
    const onSelfDisable = vi.fn();
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5, onSelfDisable });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(onSelfDisable).not.toHaveBeenCalled();
  });

  it("reuses the projected map and per-craft entries across frames (M3: no per-frame allocation churn)", () => {
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.notePointer(); // warm window: the mirror keeps rebuilding per frame
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    const first = layer.getProjected();
    const entryA = first.get("a")!;
    const yBefore = entryA.y;

    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    expect(layer.getProjected()).toBe(first); // the same live map, not a fresh one
    expect(layer.getProjected().get("a")).toBe(entryA); // entry mutated in place, not re-allocated

    // New data rewrites the SAME entry objects, and vanished craft are swept.
    layer.setCraft([craft({ id: "a", altFt: 35000, icon: "narrowbody", lat: 10 })]);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    expect(first.size).toBe(1);
    expect(layer.getProjected().get("a")).toBe(entryA);
    expect(entryA.y).not.toBe(yBefore); // rewritten with the new position
  });

  it("onRemove deletes the GL resources; renders after removal are silent", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.onRemove!(null as never, gl as never);
    expect(gl.count("deleteProgram")).toBe(2);
    expect(gl.count("deleteBuffer")).toBeGreaterThanOrEqual(2);
    expect(gl.count("deleteVertexArray")).toBeGreaterThanOrEqual(2);
    expect(gl.count("deleteTexture")).toBe(1);
    const ops = gl.calls.length;
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.calls.length).toBe(ops);
  });

  it("dispose is idempotent and mirrors onRemove", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap() as never, gl as never);
    layer.dispose();
    const deletes = gl.count("deleteBuffer") + gl.count("deleteTexture") + gl.count("deleteVertexArray");
    expect(deletes).toBeGreaterThan(0);
    const ops = gl.calls.length;
    layer.dispose();
    expect(gl.calls.length).toBe(ops);
  });
});

// ---------------------------------------------------------------------------
// perf wave (docs/superpowers/specs/2026-12-08-globe-perf-findings.md):
// probe cache (#1) + pre-projection cull (#2), hit-mirror idle gate (#3)
// ---------------------------------------------------------------------------

// MAIN without the z→w term: everything projects, and the positions differ
// from MAIN's (the camera-change assertions).
const MAIN2 = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5, 0.25, 0, 1]);

describe("probe cache and bake cull (perf wave #1 + #2)", () => {
  const four = () =>
    ["0", "12", "24", "36"].map((lon) => craft({ id: `c${lon}`, lon: Number(lon), altFt: 30000 }));

  function bakedLayer() {
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap({ narrowbody: raster(96) }) as never, gl as never);
    return { layer, gl };
  }

  it("same camera re-bakes on cache hits; a camera change drops the generation", () => {
    const { layer, gl } = bakedLayer();
    const list = four();
    layer.setCraft(list);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    let s = layer.probeStats();
    expect([s.misses, s.hits, s.culled]).toEqual([4, 0, 0]); // cold bake probes every bucket

    layer.setCraft([...list]); // data frame, same camera
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    s = layer.probeStats();
    expect([s.misses, s.hits]).toEqual([4, 4]); // re-bake reads the cache, no new probes

    layer.setCraft([...list]);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN2 }) as never);
    s = layer.probeStats();
    expect([s.misses, s.hits]).toEqual([8, 4]); // new generation: re-probe, nothing reused
  });

  it("a far-side craft is culled before the probe extras (counted, never probed)", () => {
    const { layer, gl } = bakedLayer();
    layer.setCraft([
      craft({ id: "near", altFt: 30000 }),
      craft({ id: "far", lon: 180, altFt: 30000 }), // w ≤ 0 under MAIN → base null
    ]);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    const s = layer.probeStats();
    expect(s.culled).toBe(1);
    expect(s.hits + s.misses).toBe(1);
  });
});

describe("hit-mirror idle gate (perf wave #3)", () => {
  function mirrorLayer() {
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    return { layer, gl };
  }

  const craftA: Air3dCraft = { id: "a", lon: 0, lat: 0, altFt: 35000, icon: "narrowbody", color: "#4fc3f7" };

  it("idle render frames skip the mirror; syncProjected rebuilds on demand", () => {
    const { layer, gl } = mirrorLayer();
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    expect(layer.getProjected().size).toBe(0); // no pointer, no per-frame pass
    layer.syncProjected();
    const p = layer.getProjected();
    expect(p.size).toBe(2);
    expect(p.get("b")!.x).toBeCloseTo(125, 10); // the warm path's exact positions
    expect(p.get("b")!.y).toBeCloseTo(175, 10);
  });

  it("a pick after idle + camera motion reads the LAST RENDERED camera", () => {
    const { layer, gl } = mirrorLayer();
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    layer.syncProjected();
    const staleX = layer.getProjected().get("a")!.x;
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN2 }) as never);
    expect(layer.getProjected().get("a")!.x).toBe(staleX); // idle frame: cache untouched
    layer.syncProjected();
    const want = projectCraftToScreen(craftA, 1, true, MAIN2, C2P)!;
    const e = layer.getProjected().get("a")!;
    expect(e.x).not.toBe(staleX);
    expect(e.x).toBeCloseTo(want.x, 9);
    expect(e.y).toBeCloseTo(want.y, 9);
  });

  it("pointer activity keeps the mirror current on every render frame (hover)", () => {
    const { layer, gl } = mirrorLayer();
    layer.notePointer();
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    expect(layer.getProjected().size).toBe(2);
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN2 }) as never);
    const want = projectCraftToScreen(craftA, 1, true, MAIN2, C2P)!;
    const e = layer.getProjected().get("a")!;
    expect(e.x).toBeCloseTo(want.x, 9); // current with the newest camera, no sync needed
  });

  it("setCraft invalidates: a sync after a data change reflects the new list", () => {
    const { layer, gl } = mirrorLayer();
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    layer.syncProjected();
    expect(layer.getProjected().size).toBe(2);
    layer.setCraft([craft({ id: "z", lon: 12, altFt: 5000, icon: "piston" })]);
    layer.syncProjected(); // no render between: the sync itself must rebuild
    expect([...layer.getProjected().keys()]).toEqual(["z"]);
  });

  it("a pointermove re-arms per-frame updates after the warm window closes", () => {
    let t = 10_000;
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5, now: () => t });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.notePointer();
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN }) as never);
    expect(layer.getProjected().size).toBe(2);
    t += 5_000; // pointer cold
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN2 }) as never);
    const frozen = layer.getProjected().get("a")!.y;
    layer.notePointer(); // the pointermove that precedes a hover pick
    layer.render(gl as never, renderOptions("globe", { mainMatrix: MAIN2 }) as never);
    const want = projectCraftToScreen(craftA, 1, true, MAIN2, C2P)!;
    expect(layer.getProjected().get("a")!.y).not.toBe(frozen);
    expect(layer.getProjected().get("a")!.y).toBeCloseTo(want.y, 9);
  });
});

describe("draw order: icons atop leader lines (user ruling 2026-12-02)", () => {
  it("icons draw in the same depth-clean bubble as lines/trail (write OFF, test ON)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);

    const ops = gl.calls.map((c) => c.op);
    const lineDraw = ops.indexOf("drawArrays"); // LINES is the first draw
    const quadDraw = ops.indexOf("drawArrays", ops.indexOf("useProgram", lineDraw) + 1);
    expect(gl.calls[lineDraw].args[0]).toBe(gl.LINES);
    expect(gl.calls[quadDraw].args[0]).toBe(gl.TRIANGLES);
    const masks = gl.calls.filter((c) => c.op === "depthMask");
    expect(masks.map((m) => m.args[0])).toEqual([false, true]);
    // Off BEFORE the first line, restored only AFTER the icon quad — the whole
    // air-3d pass draws with depth write off (the render-through/Z-fight fix);
    // a restore BEFORE the quad would let icons write depth and Z-fight coplanar
    // craft. Depth TEST is never toggled, so the globe prepass still occludes.
    expect(ops.indexOf("depthMask")).toBeLessThan(lineDraw); // off BEFORE any draw
    expect(ops.lastIndexOf("depthMask")).toBeGreaterThan(quadDraw); // restore AFTER icons
  });

  it("a throwing line draw still restores the depth mask (painter cache desync guard)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl({ drawThrows: new Error("boom") });
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never); // swallows (R5)
    const masks = gl.calls.filter((c) => c.op === "depthMask");
    expect(masks.length).toBeGreaterThanOrEqual(2);
    expect(masks[masks.length - 1].args[0]).toBe(true);
  });
});

describe("maplibre getImage() wrapper shapes (browser contract — the planes-gone bug)", () => {
  // Bundle-verified (5.24.1 dist): Style#addImage stores a StyleImage entry —
  // {data: raster with dims, pixelRatio, version, userImage: <registered
  // object>} — and map.getImage returns THAT entry: no top-level width/height.
  const styleImage = (base: ReturnType<typeof raster>) => ({
    data: { width: base.width, height: base.height, data: base.data },
    pixelRatio: 2,
    version: 1,
    userImage: base,
  });

  it("layoutAtlas places browser-form entries (userImage/raster resolution)", () => {
    const images: Record<string, unknown> = { w: styleImage(raster(96)) };
    const atlas = layoutAtlas(["w"], (n) => images[n] as never);
    expect(atlas.uv.has("w")).toBe(true);
    expect(atlas.images[0].width).toBe(96);
  });

  it("an entry with no pixels and no raster still drops honestly", () => {
    const atlas = layoutAtlas(["bad"], () => ({ pixelRatio: 1, data: undefined }) as never);
    expect(atlas.uv.size).toBe(0);
  });

  it("the engine draws quads from browser-form entries (regression: planes vanished, lines stayed)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    const raw: Record<string, ReturnType<typeof raster>> = twoIcons;
    const map = fakeMap({});
    map.getImage = (n: string) => (raw[n] ? (styleImage(raw[n]) as never) : undefined);
    layer.onAdd(map as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    const quads = gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.TRIANGLES);
    expect(quads.length).toBe(1);
    expect(quads[0].args[2]).toBeGreaterThan(0);
    expect(gl.count("texSubImage2D")).toBeGreaterThan(0); // real pixels uploaded
  });

  it("an empty atlas warns exactly once while refs stay unresolvable (never silent)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap({}) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("atlas")).length).toBe(1);
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// lifted trail (wave-15 follow-on): the selected flight's trail drawn at its
// real altitudes — third pass, line program, between leader lines and icons
// ---------------------------------------------------------------------------

describe("createAir3dLayer — lifted trail", () => {
  it("setTrail draws a third pass (line → trail → icons), LINE_STRIP with one vertex per point", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.setTrail([tp(0, 0, 1000), tp(1, 1, 2000), tp(2, 2, null)]);
    layer.render(gl as never, renderOptions("globe") as never);

    const draws = gl.calls.filter((c) => c.op === "drawArrays");
    expect(draws.length).toBe(3);
    expect(draws[0].args[0]).toBe(gl.LINES);
    expect(draws[1].args[0]).toBe(gl.LINE_STRIP);
    expect(draws[1].args[2]).toBe(3); // one vertex per trail point
    expect(draws[2].args[0]).toBe(gl.TRIANGLES);

    // Same depth-clean bubble as the leader lines AND the icons: the whole pass
    // draws with depth write off, restored only after every draw (the
    // render-through fix — icons no longer write depth, so coplanar craft don't
    // Z-fight). Depth TEST is never toggled, so terrain still occludes.
    const ops = gl.calls.map((c) => c.op);
    const masks = gl.calls.filter((c) => c.op === "depthMask");
    expect(masks.map((m) => m.args[0])).toEqual([false, true]);
    const lastDraw = ops.lastIndexOf("drawArrays"); // icons (TRIANGLES) is last
    expect(ops.indexOf("depthMask")).toBeLessThan(ops.indexOf("drawArrays")); // off first
    expect(ops.lastIndexOf("depthMask")).toBeGreaterThan(lastDraw); // restore AFTER all
  });

  it("the trail draws with no craft at all (independent pass)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap() as never, gl as never);
    layer.setTrail([tp(0, 0, 500), tp(1, 0, 1000)]);
    layer.render(gl as never, renderOptions("globe") as never);
    const draws = gl.calls.filter((c) => c.op === "drawArrays");
    expect(draws.length).toBe(1);
    expect(draws[0].args[0]).toBe(gl.LINE_STRIP);
    expect(draws[0].args[2]).toBe(2);
  });

  it("a single trail point cannot form a line → no trail pass", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap() as never, gl as never);
    layer.setTrail([tp(0, 0, 500)]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.calls.filter((c) => c.op === "drawArrays").length).toBe(0);
  });

  it("setTrail([]) clears the pass; settled renders never re-upload the trail", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.setTrail([tp(0, 0, 500), tp(1, 0, 1000)]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.LINE_STRIP).length).toBe(1);
    const uploads = gl.count("bufferData");

    layer.render(gl as never, renderOptions("globe") as never); // settled: no re-upload
    expect(gl.count("bufferData")).toBe(uploads);
    const stripOf = () => gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.LINE_STRIP).length;
    const stripBefore = stripOf();
    const drawsBefore = gl.calls.filter((c) => c.op === "drawArrays").length;

    layer.setTrail([]);
    layer.render(gl as never, renderOptions("globe") as never);
    // The pass is gone: this frame draws lines+icons only (no new strip).
    const added = gl.calls.filter((c) => c.op === "drawArrays").slice(drawsBefore);
    expect(added.map((d) => d.args[0])).toEqual([gl.LINES, gl.TRIANGLES]);
    expect(stripOf()).toBe(stripBefore);
  });

  it("an exaggeration change rebuilds the trail buffers alongside the craft ones", () => {
    let zoom = 5;
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => zoom });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.setTrail([tp(0, 0, 500), tp(1, 0, 1000)]);
    layer.render(gl as never, renderOptions("globe") as never);
    const uploads = gl.count("bufferData");
    zoom = 7; // auto exag flips
    layer.render(gl as never, renderOptions("globe") as never);
    // 5 craft attribute buffers + 2 trail buffers re-uploaded
    expect(gl.count("bufferData")).toBe(uploads + 7);
  });
});

// ---------------------------------------------------------------------------
// attitude (orientation wave): yaw/pitch/roll from ADS-B truth — heading,
// flight-path angle from vertical rate + speed, bank from the turn tracker
// ---------------------------------------------------------------------------

const col = (m: ArrayLike<number>, i: number): [number, number, number] => [m[i * 3], m[i * 3 + 1], m[i * 3 + 2]];

describe("attitudeMatrix", () => {
  it("is the identity at zero attitude (nose-up fallback preserved)", () => {
    expect(Array.from(attitudeMatrix(0, 0, 0)).map((v) => v + 0)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it("is orthonormal and right-handed across the attitude domain", () => {
    for (const [yaw, pitch, roll] of [
      [0, 0, 0], [90, 0, 0], [180, 0, 0], [-135, 0, 0], [45, 40, 0], [0, -40, 0], [0, 0, 60],
      [37, 15, -22], [210, -44, 59], [-300, 45, -60], [88, 30, 30],
    ]) {
      const m = attitudeMatrix(yaw, pitch, roll);
      const u = col(m, 0);
      const v = col(m, 1);
      const w = col(m, 2);
      const len = (t: number[]) => Math.hypot(...t);
      expect(len(u)).toBeCloseTo(1);
      expect(len(v)).toBeCloseTo(1);
      expect(len(w)).toBeCloseTo(1);
      expect(u[0] * v[0] + u[1] * v[1] + u[2] * v[2]).toBeCloseTo(0);
      expect(u[0] * w[0] + u[1] * w[1] + u[2] * w[2]).toBeCloseTo(0);
      expect(v[0] * w[0] + v[1] * w[1] + v[2] * w[2]).toBeCloseTo(0);
      // det = u · (v × w) = +1
      const cross: [number, number, number] = [
        v[1] * w[2] - v[2] * w[1],
        v[2] * w[0] - v[0] * w[2],
        v[0] * w[1] - v[1] * w[0],
      ];
      expect(u[0] * cross[0] + u[1] * cross[1] + u[2] * cross[2]).toBeCloseTo(1);
    }
  });

  it("maps the object axes by yaw about up: nose +Y object-up, wings ±X", () => {
    // North: right = east, nose = north, object-up = local up.
    const n = attitudeMatrix(0, 0, 0);
    expect(col(n, 0).map((v) => v + 0)).toEqual([1, 0, 0]);
    expect(col(n, 1).map((v) => v + 0)).toEqual([0, 1, 0]);
    expect(col(n, 2).map((v) => v + 0)).toEqual([0, 0, 1]);
    // East: right = south, nose = east.
    const e = attitudeMatrix(90, 0, 0);
    expect(col(e, 0)[1]).toBeCloseTo(-1);
    expect(col(e, 1)[0]).toBeCloseTo(1);
    // West: nose = west, right = north.
    const w = attitudeMatrix(-90, 0, 0);
    expect(col(w, 1)[0]).toBeCloseTo(-1);
    expect(col(w, 0)[1]).toBeCloseTo(1);
  });

  it("pitch +γ tilts the nose up (object +Y gains world-up)", () => {
    const m = attitudeMatrix(0, 30, 0);
    expect(col(m, 1)[2]).toBeCloseTo(Math.sin(Math.PI / 6));
  });

  it("a climbing nose (γ then ψ) matches the closed-form flight vector", () => {
    const g = 5 * Math.PI / 180;
    const psi = 37 * Math.PI / 180;
    const m = attitudeMatrix(37, 5, 0);
    const nose = col(m, 1);
    expect(nose[0]).toBeCloseTo(Math.cos(g) * Math.sin(psi));
    expect(nose[1]).toBeCloseTo(Math.cos(g) * Math.cos(psi));
    expect(nose[2]).toBeCloseTo(Math.sin(g));
  });

  it("right roll (φ > 0) drops the right (object +X) wing", () => {
    const m = attitudeMatrix(0, 0, 30);
    expect(col(m, 0)[2]).toBeCloseTo(-0.5);
  });
});

describe("flightPathAngle", () => {
  it("CLIMB 1500 fpm at 450 kt ≈ 1.9° (hand-check: 7.62 m/s over 231.5 m/s)", () => {
    expect(flightPathAngle(1500, 450)).toBeCloseTo(1.885, 2);
  });

  it("descends negative at the same magnitude", () => {
    expect(flightPathAngle(-1500, 450)).toBeCloseTo(-1.885, 2);
  });

  it("clamps to ±45° (ADS-B noise) and returns 0 on absent/stalled data", () => {
    expect(flightPathAngle(200000, 100)).toBe(45);
    expect(flightPathAngle(-200000, 100)).toBe(-45);
    expect(flightPathAngle(null, 450)).toBe(0);
    expect(flightPathAngle(500, null)).toBe(0);
    expect(flightPathAngle(500, 0)).toBe(0);
    expect(flightPathAngle(Number.NaN, 450)).toBe(0);
  });
});

describe("bankFromTurnRate", () => {
  it("standard rate turn (3°/s) at 120 kt ≈ 18° bank", () => {
    // ω = π/60 rad/s, v = 61.73 m/s, g = 9.80665: atan(ωv/g) = 18.24°.
    // (Hand-check vs the FAA rule of thumb TAS/10 + TAS/20 = 12 + 6 = 18°.)
    expect(bankFromTurnRate(3, 120, 1000)).toBeCloseTo(18.24, 1);
  });

  it("sign follows the turn direction, and bank grows with speed at fixed ω", () => {
    expect(bankFromTurnRate(-3, 120, 1000)).toBeCloseTo(-18.24, 1);
    expect(bankFromTurnRate(3, 240, 1000)).toBeGreaterThan(bankFromTurnRate(3, 120, 1000));
  });

  it("clamps to ±60°", () => {
    expect(bankFromTurnRate(360, 500, 1000)).toBe(60);
    expect(bankFromTurnRate(-360, 500, 1000)).toBe(-60);
  });

  it("is 0 without a sample, speed, or finite input", () => {
    expect(bankFromTurnRate(3, null, 1000)).toBe(0);
    expect(bankFromTurnRate(3, 120, null)).toBe(0);
    expect(bankFromTurnRate(3, 120, 0)).toBe(0);
    expect(bankFromTurnRate(Number.NaN, 120, 1000)).toBe(0);
  });
});

describe("createTurnTracker", () => {
  it("first sighting records no bank and seeds the history", () => {
    const t = createTurnTracker();
    t.update("x", 90, 250, 0);
    expect(t.bankDeg("x")).toBe(0);
  });

  it("a sustained turn converges to the matching standard-rate bank", () => {
    const t = createTurnTracker();
    // 1° per 5 s = 0.2°/s at 250 kt → atan(0.00349·128.6/9.80665) ≈ 2.62°.
    // The tracker EMAs the measured turn rate (orientation-spam fix), so a
    // SUSTAINED turn reaches the physical bank after enough samples — prove the
    // EMA is unbiased at steady state (not a permanent under-bank).
    const expectBank = (180 / Math.PI) * Math.atan(((0.2 * Math.PI) / 180) * (250 * 0.514444) / 9.80665);
    for (let i = 0; i < 80; i++) t.update("x", 90 + i, 250, i * 5000);
    expect(t.bankDeg("x", 79 * 5000)).toBeCloseTo(expectBank, 4);
  });

  it("per-frame heading jitter damps to well under the raw signal", () => {
    // The "spazzing" report: ADS-B track noise flips heading ±0.5° frame to
    // frame; the RAW per-frame Δheading drives a bank that swings sign every
    // frame. The rate EMA (α 0.3) holds consecutive-frame bank change to a
    // small fraction of that. Compare EMA-tracker max delta against the raw
    // (α 1) tracker fed the identical sequence — the fix must move the number.
    const jitter = [90, 90.5, 89.5, 90.5, 89.5, 90.5, 89.5, 90.5, 89.5, 90, 91, 89, 91, 89, 90];
    const maxDelta = (tracker: { update(...a: [string, number, number, number]): void; bankDeg(id: string, t: number): number }) => {
      let prev = tracker.bankDeg("x", 0);
      let peak = 0;
      for (let i = 0; i < jitter.length; i++) {
        tracker.update("x", jitter[i], 250, i * 2000);
        const b = tracker.bankDeg("x", i * 2000);
        peak = Math.max(peak, Math.abs(b - prev));
        prev = b;
      }
      return peak;
    };
    // A raw tracker: α 1 (each frame's rate taken whole) — a stand-in for the
    // pre-fix sign-flipping flicker.
    const raw = (() => {
      let rate = 0;
      let prevH: number | null = null;
      let prevT = 0;
      const bank = (_id: string, _t: number) => {
        const r = (rate * Math.PI) / 180;
        return (180 / Math.PI) * Math.atan((r * (250 * 0.514444)) / 9.80665);
      };
      return {
        update(_id: string, h: number, _kt: number, t: number) {
          if (prevH != null && t > prevT) rate = ((((h - prevH + 540) % 360) - 180) / ((t - prevT) / 1000));
          prevH = h;
          prevT = t;
        },
        bankDeg: bank,
      };
    })();
    const smoothedPeak = maxDelta(createTurnTracker());
    const rawPeak = maxDelta(raw);
    // The EMA must cut the consecutive-frame swing by a clear margin (≥ 40%).
    expect(smoothedPeak).toBeLessThan(rawPeak * 0.6);
  });

  it("a >90° frame-to-frame jump is a glitch: history resets, no bank", () => {
    const t = createTurnTracker();
    t.update("x", 10, 250, 0);
    t.update("x", 15, 250, 5000);
    t.update("x", 200, 250, 10000); // 185° jump
    expect(t.bankDeg("x")).toBe(0);
    // …and the NEXT sane sample is treated as a first sighting, not a turn.
    t.update("x", 202, 250, 15000);
    expect(t.bankDeg("x")).toBe(0);
  });

  it("wraps the heading circle (358°→2° is a right turn, not a 356° one)", () => {
    const t = createTurnTracker();
    // Keep stepping +4° across the wrap so the rate EMA converges: the point
    // under test is the SIGN (a right turn, never a −356° one).
    let h = 358;
    for (let i = 0; i < 80; i++) {
      h = (h + 4) % 360;
      t.update("x", h, 250, i * 5000);
    }
    const expectBank = (180 / Math.PI) * Math.atan(((0.8 * Math.PI) / 180) * (250 * 0.514444) / 9.80665);
    const bank = t.bankDeg("x", 79 * 5000);
    expect(bank).toBeGreaterThan(0);
    expect(bank).toBeCloseTo(expectBank, 4);
  });

  it("decays entries left without updates, and forgets them after ~60 s", () => {
    const t = createTurnTracker();
    for (let i = 0; i < 4; i++) t.update("x", 90 + i, 250, i * 5000);
    const bank = t.bankDeg("x", 15_000);
    expect(bank).toBeGreaterThan(0);
    expect(t.bankDeg("x", 30_000)).toBeCloseTo(bank * Math.exp(-15_000 / 30_000), 9);
    expect(t.bankDeg("x", 75_001)).toBe(0); // >60 s past the last update
    // A stale craft restarts clean (no huge Δt rate spike) when it returns.
    t.update("x", 120, 250, 70_000);
    expect(t.bankDeg("x", 70_000)).toBe(0);
  });

  it("an absent id answers 0", () => {
    expect(createTurnTracker().bankDeg("nobody")).toBe(0);
  });
});

describe("createPitchSmoother", () => {
  it("seeds the first sighting at the raw value (no slew from 0)", () => {
    const p = createPitchSmoother();
    expect(p.smooth("x", 12)).toBe(12);
  });

  it("EMAs successive frames toward a sustained climb instead of snapping", () => {
    const p = createPitchSmoother();
    p.smooth("x", 0);
    const one = p.smooth("x", 20); // first sample after 0
    // α 0.3 of a +20 step = +6, not the raw 20 → the nod is damped.
    expect(one).toBeCloseTo(6, 6);
    // …and it converges to the sustained value over time.
    let v = one;
    for (let i = 0; i < 60; i++) v = p.smooth("x", 20);
    expect(v).toBeCloseTo(20, 4);
  });

  it("damps alternating vertical-rate flicker to a small amplitude", () => {
    // Vertical rate flickers ±20° equivalent around 0 level-to-level; the
    // smoother holds the output near the mean, never reaching the raw swing.
    const p = createPitchSmoother();
    const seq = [0, 20, -20, 20, -20, 20, -20, 20, -20, 0];
    let peak = 0;
    for (const raw of seq) peak = Math.max(peak, Math.abs(p.smooth("x", raw)));
    expect(peak).toBeLessThan(15); // raw peak 20
  });

  it("prune forgets craft that are no longer live", () => {
    const p = createPitchSmoother();
    p.smooth("x", 10);
    p.smooth("y", 10);
    expect(p.size()).toBe(2);
    p.prune(["x"]); // y left the map
    expect(p.size()).toBe(1);
    p.prune([]); // x left too
    expect(p.size()).toBe(0);
  });
});

describe("worldMetersPerPx", () => {
  it("is the 2πR circumference over the 256·2^z CSS-px world", () => {
    expect(worldMetersPerPx(0)).toBeCloseTo((2 * Math.PI * 6371008.8) / 256, 1);
    expect(worldMetersPerPx(1)).toBeCloseTo((2 * Math.PI * 6371008.8) / 512, 1);
    expect(worldMetersPerPx(5)).toBeCloseTo((2 * Math.PI * 6371008.8) / (256 * 32), 1);
  });
});

// ---------------------------------------------------------------------------
// oriented quads: per-corner positions in the local ENU frame, ground clamp
// ---------------------------------------------------------------------------

const at45 = { lat: 45, lon: 0 };
// Realistic zoom-5-ish scale (globe z5 ≈ 118.9 m per CSS px at dpr 1): keeps
// the corner offsets >> float32 ulp(0.5) so the baked positions are exact
// enough to assert directly.
const MPP = 100;
const HALF_M = 24 * MPP; // raster(96) → CSS half 24 px
const K45 = 1 / (2 * Math.PI * GLOBE_RADIUS * Math.cos(Math.PI / 4)); // merc units per meter, lat 45 (conformal)
const D45 = HALF_M * K45;

describe("buildAir3dBuffers — oriented quads", () => {
  it("backward compat: legacy craft without attitude data render nose-up at the old footprint", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(96));
    const b = buildAir3dBuffers([craft(at45)], 1, atlas, { metersPerPx: MPP });
    // Nose-up (object +Y = north), half = 2400 m → ±D45 merc units per axis,
    // flat on the center elevation. Corner order BL, BR, TR, BL, TR, TL.
    const x = (v: number) => b.quadPositions[v * 3];
    const y = (v: number) => b.quadPositions[v * 3 + 1];
    const z = (v: number) => b.quadPositions[v * 3 + 2];
    expect(x(0)).toBeCloseTo(0.5 - D45, 6);
    expect(x(1)).toBeCloseTo(0.5 + D45, 6);
    expect(x(2)).toBeCloseTo(0.5 + D45, 6);
    expect(x(5)).toBeCloseTo(0.5 - D45, 6);
    expect(y(0)).toBeCloseTo(y45 + D45, 6); // BL = south (merc y grows south)
    expect(y(2)).toBeCloseTo(y45 - D45, 6); // TR = north
    for (let v = 0; v < 6; v++) expect(z(v)).toBe(0);
  });

  it("heading rotates the footprint: the nose (object-up) corner follows the track", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(96));
    const bN = buildAir3dBuffers([craft({ ...at45, headingK: 0 })], 1, atlas, { metersPerPx: MPP });
    const bE = buildAir3dBuffers([craft({ ...at45, headingK: 90 })], 1, atlas, { metersPerPx: MPP });
    // Square footprint: equal spreads either way…
    const spread = (b: Float32Array, comp: number): number => {
      let lo = Infinity;
      let hi = -Infinity;
      for (let v = 0; v < 6; v++) {
        lo = Math.min(lo, b[v * 3 + comp]);
        hi = Math.max(hi, b[v * 3 + comp]);
      }
      return hi - lo;
    };
    expect(spread(bN.quadPositions, 0)).toBeCloseTo(spread(bE.quadPositions, 0), 6);
    // …but the TR corner (nose + right wing) swaps: heading 0 puts it north
    // (y < center), heading 90 puts it east… south-of-center. Its y flips
    // across the center y while its x stays on the east side.
    const yTR = (b: { quadPositions: Float32Array }) => b.quadPositions[2 * 3 + 1];
    const xTR = (b: { quadPositions: Float32Array }) => b.quadPositions[2 * 3];
    expect(yTR(bN)).toBeLessThan(y45); // nose north
    expect(yTR(bE)).toBeGreaterThan(y45); // right wing now points south
    expect(xTR(bN)).toBeGreaterThan(0.5);
    expect(xTR(bE)).toBeGreaterThan(0.5);
  });

  it("pitch +45° (clamped) climbs the nose corners and sinks the tail corners", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(96));
    const b = buildAir3dBuffers(
      [craft({ ...at45, altFt: 35000, headingK: 0, speedKt: 450, vRateFpm: 1e9 })],
      1,
      atlas,
      { metersPerPx: MPP },
    );
    const z = (v: number) => b.quadPositions[v * 3 + 2];
    const center = 35000 * FT_TO_M;
    const dU = HALF_M * Math.SQRT1_2; // sin45 of the half-diagonal's fwd part
    // γ clamps to 45°; fwd is north: TR/TL climb, BL/BR sink, symmetric.
    expect(z(2) - center).toBeCloseTo(dU, 0);
    expect(center - z(0)).toBeCloseTo(dU, 0);
    expect(z(2)).toBeGreaterThan(center);
    expect(z(0)).toBeLessThan(center);
  });

  it("ground clip: every corner elevation ≥ 0 at zero altitude (wings bend up, never sink)", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(96));
    for (const headingK of [0, 45, 90, 135, 180, 225, 270, 315]) {
      for (const over of [
        { vRateFpm: 60000, speedKt: 250 }, // clamps to +45° climb
        { vRateFpm: -60000, speedKt: 250 }, // hard dive
        { headingK: headingK + 22, vRateFpm: 60000, speedKt: 250, id: `r${headingK}` },
      ]) {
        const b = buildAir3dBuffers([craft({ ...at45, id: `g${headingK}`, altFt: 0, headingK, ...over })], 1, atlas, { metersPerPx: MPP });
        let belowGround = 0;
        for (let v = 0; v < 6; v++) if (b.quadPositions[v * 3 + 2] < 0) belowGround++;
        expect(belowGround).toBe(0);
      }
    }
  });

  it("ground clamping is invisible at cruise altitude (corners ride their computed elevation)", () => {
    const atlas = layoutAtlas(["narrowbody"], () => raster(96));
    const b = buildAir3dBuffers(
      [craft({ ...at45, altFt: 10000, headingK: 45, speedKt: 450, vRateFpm: 60000 })],
      1,
      atlas,
      { metersPerPx: MPP },
    );
    const zs: number[] = [];
    for (let v = 0; v < 6; v++) zs.push(b.quadPositions[v * 3 + 2]);
    expect(Math.min(...zs)).toBeGreaterThan(0);
    // |Δz| ≤ half-diagonal (2400·√2 ≈ 3394) below the 3048 m center → no clamp.
    expect(zs.every((z) => Math.abs(z - 10000 * FT_TO_M) <= HALF_M * Math.SQRT2)).toBe(true);
  });

  it("the leader line keeps its ground→center-altitude endpoints untouched by attitude", () => {
    const b = buildAir3dBuffers([craft({ ...at45, altFt: 35000, headingK: 90, vRateFpm: 60000 })], 1);
    expect(b.linePositions[2]).toBe(0);
    expect(b.linePositions[5]).toBeCloseTo(35000 * FT_TO_M, 2);
  });
});

// ---------------------------------------------------------------------------
// GL shell: oriented rendering wiring
// ---------------------------------------------------------------------------

describe("createAir3dLayer — orientation wiring", () => {
  it("the quad vertex source projects per-corner positions (no clip-space billboard)", () => {
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    const quadVert = gl.shaders.filter((s) => s.type === gl.VERTEX_SHADER).find((s) => s.src.includes("a_uv"))!;
    // Geometry moved CPU-side: the vertex program is the line projection plus
    // UVs — corners arrive already oriented in world space.
    expect(quadVert.src).toContain("projectTileFor3D(a_pos.xy, a_pos.z)");
    expect(quadVert.src).not.toContain("a_corner");
    expect(quadVert.src).not.toContain("a_size");
    expect(quadVert.src).not.toContain("u_pixel_ratio");
    expect(quadVert.src).not.toContain("u_icon_scale");
    expect(quadVert.src).not.toContain("u_viewport");
    expect(quadVert.src).not.toContain("offset_px");
  });

  it("no corner/size buffers: every vertex in bounds, no viewport uniform", () => {
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => "auto", zoom: () => 5 });
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.setCraft([
      craft({ id: "a", altFt: 1000, icon: "narrowbody" }),
      craft({ id: "b", altFt: 2000, icon: "piston" }),
      craft({ id: "c", altFt: 3000, icon: "narrowbody", headingK: 90 }),
    ]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.calls.filter((c) => c.op === "drawOutOfRange")).toEqual([]);
    expect(gl.calls.some((c) => c.op === "uniform2f")).toBe(false); // u_viewport gone
  });

  it("zoom changes rebuild the buffers (world-meter corners follow the scale)", () => {
    let zoom = 5;
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => zoom });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
    layer.render(gl as never, renderOptions("globe") as never);
    const uploads = gl.count("bufferData");
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("bufferData")).toBe(uploads); // settled frame: no re-upload
    zoom = 7; // mpp halves → corner meters must be rebuilt
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("bufferData")).toBeGreaterThan(uploads);
  });

  it("the turn store stays bounded across churned craft (swept ids flush, no leak)", () => {
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    for (let i = 0; i < 400; i++) {
      layer.setCraft([
        craft({ id: "a", altFt: 35000, icon: "narrowbody", headingK: 90 + (i % 2), speedKt: 250 }),
        craft({ id: `sweep${i}`, altFt: 1000, icon: "piston", headingK: 10, speedKt: 100 }),
      ]);
      layer.render(gl as never, renderOptions("globe") as never);
    }
    expect(layer.trackedCount()).toBeLessThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// wave 25 — globe mesh pass (LOD partition, per-type instances, placement)
// ---------------------------------------------------------------------------

describe("mesh LOD + helpers (pure)", () => {
  it("splits exactly at MESH_LOD_PX: boundary reads mesh", () => {
    expect(MESH_LOD_PX).toBe(36);
    expect(airMeshLOD(MESH_LOD_PX)).toBe("mesh");
    expect(airMeshLOD(MESH_LOD_PX - 0.01)).toBe("raster");
    expect(airMeshLOD(0)).toBe("raster");
  });

  it("meshKeyFor collapses every icon spelling to one airframe key", () => {
    expect(meshKeyFor("af:B738@#4fc3f7")).toBe("B738"); // color-keyed procedural
    expect(meshKeyFor("af:narrowbody")).toBe("narrowbody");
    expect(meshKeyFor("pw:B737")).toBe("B737"); // legacy replay snapshot
    expect(meshKeyFor("B737")).toBe("B737");
  });

  it("meshGeometry: table keys build, unknown keys cache null", () => {
    const g = meshGeometry("B738");
    expect(g).not.toBeNull();
    expect(g!.positions.length % 9).toBe(0); // triangle soup
    expect(g!.positions.length).toBe(g!.normals.length);
    expect(meshGeometry("definitely-not-an-airframe")).toBeNull();
  });

  it("meshInstanceRow writes the 16-float row layout", () => {
    const row = new Float32Array(16);
    meshInstanceRow(row, 0, 0.5, 0.25, 1200, [1, 2, 3, 4, 5, 6, 7, 8, 9], [0.25, 0.5, 0.75], 9.5);
    expect(Array.from(row)).toEqual([0.5, 0.25, 1200, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0.25, 0.5, 0.75, 9.5]);
    expect(MESH_INSTANCE_ROWS).toBe(16);
  });

  // The stick/sliver pin: the VAO reads a_vert[3]+a_norm[3] per vertex at a
  // 24-byte stride, so the static upload MUST be a per-VERTEX interleave.
  // A component-wise write reads (px, nx, py): the length axis rides the up
  // axis and every face collapses to a line top-down (2026-12-17 repro).
  it("meshStaticData interleaves [pos×3 | norm×3] per vertex at the VAO stride", () => {
    const geom = meshGeometry("B738")!;
    const out = meshStaticData(geom);
    const p = geom.positions;
    const n = weldNormals(p, geom.normals);
    expect(out.length).toBe(p.length * 2);
    let maxHalf = 0;
    for (let i = 0; i < p.length; i++) maxHalf = Math.max(maxHalf, Math.abs(p[i]));
    const s = maxHalf > 0 ? 1 / maxHalf : 1;
    for (let v = 0; v < p.length; v += 3) {
      const o = v * 2;
      for (let c = 0; c < 3; c++) {
        expect(out[o + c]).toBeCloseTo(p[v + c] * s, 6);
        expect(out[o + 3 + c]).toBeCloseTo(n[v + c], 6);
      }
    }
  });

  // Lattice-band fix pin: the generator emits flat per-face normals (wasm
  // parity compares them bit-exact), so smoothing lives in the renderer:
  // coincident soup vertices share one averaged normal, which turns the
  // 8-facet fuselage tube into a continuous gradient at magnification.
  it("weldNormals averages coincident vertices and leaves isolated ones alone", () => {
    const positions = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 5, 5, 5]);
    const normals = Float32Array.from([0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
    const out = weldNormals(positions, normals);
    // the two (0,0,0) vertices: (0,1,0)+(1,0,0) = (1,1,0) normalized
    const len = Math.hypot(1, 1, 0);
    expect(out[0]).toBeCloseTo(1 / len, 6);
    expect(out[1]).toBeCloseTo(1 / len, 6);
    expect(out[2]).toBeCloseTo(0, 6);
    expect(out[6]).toBeCloseTo(1 / len, 6);
    expect(out[7]).toBeCloseTo(1 / len, 6);
    expect(out[8]).toBeCloseTo(0, 6);
    // isolated vertices keep their own normal
    expect(out[3]).toBeCloseTo(1, 6);
    expect(out[9]).toBeCloseTo(0, 6);
    expect(out[10]).toBeCloseTo(0, 6);
    expect(out[11]).toBeCloseTo(1, 6);
  });

  it("weldNormals falls back to the face normal when neighbours cancel", () => {
    const positions = Float32Array.from([0, 0, 0, 0, 0, 0]);
    const normals = Float32Array.from([0, 1, 0, 0, -1, 0]);
    const out = weldNormals(positions, normals);
    expect(out[0]).toBeCloseTo(0, 6);
    expect(out[1]).toBeCloseTo(1, 6);
    expect(out[2]).toBeCloseTo(0, 6);
    expect(out[3]).toBeCloseTo(0, 6);
    expect(out[4]).toBeCloseTo(-1, 6);
    expect(out[5]).toBeCloseTo(0, 6);
  });

  it("welding changes B738 tube normals but not positions (parity untouched)", () => {
    const geom = meshGeometry("B738")!;
    const welded = weldNormals(geom.positions, geom.normals);
    expect(welded.length).toBe(geom.normals.length);
    let changed = 0;
    for (let i = 0; i < welded.length; i++) {
      if (Math.abs(welded[i] - geom.normals[i]) > 1e-6) changed++;
    }
    expect(changed).toBeGreaterThan(0); // the soup really shares vertices
    for (let v = 0; v < welded.length; v += 3) {
      const l = Math.hypot(welded[v], welded[v + 1], welded[v + 2]);
      expect(l).toBeGreaterThan(0.999);
      expect(l).toBeLessThan(1.001);
    }
  });
});

// A mesh-capable craft set: two table-backed icons (one atlas raster over the
// LOD threshold, one under) at zoom 7.5, where iconScaleAt(zoom) is exactly
// 1 — the atlas raster's CSS size (width/pixelRatio) IS the LOD size.
const MESH_ZOOM = 7.5;
const meshIcons = {
  "af:B738@#4fc3f7": raster(72), // 36 css → MESH at the inclusive threshold
  "af:narrowbody@#4fc3f7": raster(70), // 35 css → raster quad
  "af:piston@#4fc3f7": raster(72), // mesh, second type
};
const meshCraft = (id: string, icon: string, over: Partial<Air3dCraft> = {}): Air3dCraft =>
  craft({ id, lon: 0, lat: 0, altFt: 10000, icon, color: "#4fc3f7", ...over });

function meshLayer(images: Record<string, ReturnType<typeof raster>> = meshIcons) {
  const gl = fakeGl();
  const layer = createAir3dLayer({ exag: () => 1, zoom: () => MESH_ZOOM });
  layer.onAdd(fakeMap(images) as never, gl as never);
  layer.setMeshes(true);
  return { gl, layer };
}

// The mesh bake's per-type instance upload is the LAST bufferData of a
// rebuild (lines, quads, then instances) — decode it back to rows.
const lastMeshRows = (gl: ReturnType<typeof fakeGl>): Float32Array => {
  const ups = gl.calls.filter(
    (c) => c.op === "bufferData" && c.args[1] instanceof Float32Array && (c.args[1] as Float32Array).length % 16 === 0,
  );
  const row = ups[ups.length - 1]?.args[1] as Float32Array | undefined;
  expect(row).toBeInstanceOf(Float32Array);
  return row!;
};

describe("createAir3dLayer — wave 25 mesh pass", () => {
  it("partitions the feed at the LOD threshold: one instanced draw, one quad, no vanish", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([
      meshCraft("m1", "af:B738@#4fc3f7"),
      meshCraft("r1", "af:narrowbody@#4fc3f7"), // 0.5 css under the threshold
    ]);
    layer.render(gl as never, renderOptions("globe") as never);

    const inst = gl.calls.filter((c) => c.op === "drawArraysInstanced");
    expect(inst.length).toBe(1);
    expect(inst[0].args[0]).toBe(gl.TRIANGLES);
    expect(inst[0].args[3]).toBe(1); // one instance
    const quads = gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.TRIANGLES);
    expect(quads.length).toBe(1);
    expect(quads[0].args[2]).toBe(6); // exactly one quad — the raster half
    expect(gl.calls.filter((c) => c.op === "drawOutOfRange")).toEqual([]);
    expect(layer.meshStats()).toEqual({ types: 1, instances: 1, rasterCraft: 1 });
  });

  it("threshold walks BOTH directions across a setCraft", () => {
    const { gl, layer } = meshLayer();
    // At/above threshold: mesh.
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("drawArraysInstanced")).toBe(1);
    // 0.5 px under: raster. (Same craft identity, size moved below.)
    const small = fakeGl();
    const layer2 = createAir3dLayer({ exag: () => 1, zoom: () => MESH_ZOOM });
    layer2.onAdd(fakeMap({ "af:B738@#4fc3f7": raster(23) }) as never, small as never);
    layer2.setMeshes(true);
    layer2.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer2.render(small as never, renderOptions("globe") as never);
    expect(small.count("drawArraysInstanced")).toBe(0);
    expect(small.calls.some((c) => c.op === "drawArrays" && c.args[0] === small.TRIANGLES && c.args[2] === 6)).toBe(true);
    expect(small.calls.filter((c) => c.op === "drawOutOfRange")).toEqual([]);
  });

  it("no-spec keys ride the raster path even at mesh sizes; hatch off never instances", () => {
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => MESH_ZOOM });
    layer.onAdd(fakeMap({ "af:notakey@#4fc3f7": raster(96) }) as never, gl as never);
    layer.setMeshes(true);
    layer.setCraft([meshCraft("x1", "af:notakey@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("drawArraysInstanced")).toBe(0);
    expect(layer.meshStats().rasterCraft).toBe(1);

    // Hatch OFF with a mesh-capable set: everything quads, zero instances.
    const off = meshLayer();
    off.layer.setMeshes(false);
    off.layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7"), meshCraft("m2", "af:piston@#4fc3f7")]);
    off.layer.render(off.gl as never, renderOptions("globe") as never);
    expect(off.gl.count("drawArraysInstanced")).toBe(0);
    const q = off.gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === off.gl.TRIANGLES);
    expect(q[0].args[2]).toBe(12); // both craft as quads — nothing vanished
  });

  it("one instance buffer per type: n+1 craft of a type is one more instance, not one more draw", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([
      meshCraft("a", "af:B738@#4fc3f7"),
      meshCraft("b", "af:B738@#4fc3f7"),
      meshCraft("c", "af:piston@#4fc3f7"),
    ]);
    layer.render(gl as never, renderOptions("globe") as never);
    const inst = gl.calls.filter((c) => c.op === "drawArraysInstanced");
    expect(inst.length).toBe(2); // two types → two draws
    expect(inst.map((c) => c.args[3]).sort()).toEqual([1, 2]); // piston 1, B738 2
    expect(layer.meshStats()).toEqual({ types: 2, instances: 3, rasterCraft: 0 });
    expect(gl.calls.filter((c) => c.op === "drawOutOfRange")).toEqual([]);
  });

  it("instance row: attitude basis at altitude, flattened identity on the surface, z from exag", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7", { headingK: 90, vRateFpm: 3000, speedKt: 450 })]);
    layer.render(gl as never, renderOptions("globe") as never);
    let row = lastMeshRows(gl);
    expect(row[0]).toBeCloseTo(0.5, 6); // mercator x at lon 0
    expect(row[1]).toBeCloseTo(0.5, 6); // mercator y at lat 0
    expect(row[2]).toBeCloseTo(10000 * FT_TO_M, 6); // altitude placement rides exag=1
    // The pitch smoother seeds on its FIRST sample (the climb angle survives
    // the EMA init), and there is no turn history yet → bank 0.
    const want = attitudeMatrix(90, flightPathAngle(3000, 450), 0);
    for (let i = 0; i < 9; i++) expect(row[3 + i]).toBeCloseTo(want[i], 5);
    expect(row[12]).toBeCloseTo(0x4f / 255, 4); // color decoded
    expect(row[15]).toBeGreaterThan(0); // world half-span in meters

    // Surface placement: z collapses and the attitude flattens even with the
    // same climb rate (top-down — pitch/roll are zeroed by placement).
    const surf = meshLayer();
    surf.layer.setPlacement("surface");
    surf.layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7", { headingK: 90, vRateFpm: 3000, speedKt: 450 })]);
    surf.layer.render(surf.gl as never, renderOptions("globe") as never);
    row = lastMeshRows(surf.gl);
    expect(row[2]).toBe(0);
    const flatWant = attitudeMatrix(90, 0, 0); // heading survives, pitch/roll do not
    for (let i = 0; i < 9; i++) expect(row[3 + i]).toBeCloseTo(flatWant[i], 5);
  });

  it("iconScale doubles the world span and the pick radius", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    const half1 = lastMeshRows(gl)[15];
    expect(layer.getPickRadiusPx()).toBe(24);
    layer.setIconScale(200);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(lastMeshRows(gl)[15]).toBeCloseTo(half1 * 2, 6);
    expect(layer.getPickRadiusPx()).toBe(48);
    layer.setIconScale(Number.NaN); // garbage never clobbers
    expect(layer.getPickRadiusPx()).toBe(48);
  });

  it("altitude mode still draws meshes too (carry-over 5): leader lines survive for mesh craft", () => {
    const { gl, layer } = meshLayer(); // default placement = altitude
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7", { altFt: 35000 })]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("drawArraysInstanced")).toBe(1);
    const lines = gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.LINES);
    expect(lines[0].args[2]).toBe(2); // ground→altitude leader line still bakes
  });

  it("leader lines bake from the full feed while only the raster half quads", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7", { altFt: 35000 }), meshCraft("r1", "af:narrowbody@#4fc3f7", { altFt: 35000 })]);
    layer.render(gl as never, renderOptions("globe") as never);
    const lines = gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.LINES);
    expect(lines[0].args[2]).toBe(4); // BOTH craft keep their line (mesh + raster)
    const quads = gl.calls.filter((c) => c.op === "drawArrays" && c.args[0] === gl.TRIANGLES);
    expect(quads[0].args[2]).toBe(6); // only the raster half quad-draws
  });

  it("mesh VAOs bind static geometry at divisor 0 and instance rows at divisor 1", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    const divisors = gl.calls.filter((c) => c.op === "vertexAttribDivisor").map((c) => c.args[1]);
    expect(divisors).toContain(0);
    expect(divisors).toContain(1);
    // The geometry upload is a STATIC_DRAW; instances are DYNAMIC_DRAW.
    const statics = gl.calls.filter((c) => c.op === "bufferData" && c.args[2] === gl.STATIC_DRAW);
    const dynamic = gl.calls.filter((c) => c.op === "bufferData" && c.args[2] === gl.DYNAMIC_DRAW);
    expect(statics.length).toBeGreaterThan(0);
    expect(dynamic.length).toBeGreaterThan(0);
  });

  it("the static geometry upload carries the per-vertex interleave the VAO reads", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    const statics = gl.calls.filter((c) => c.op === "bufferData" && c.args[2] === gl.STATIC_DRAW);
    const want = meshStaticData(meshGeometry("B738")!);
    expect(statics.length).toBeGreaterThan(0);
    const up = statics[statics.length - 1].args[1] as Float32Array;
    expect(up.length).toBe(want.length);
    expect(Array.from(up)).toEqual(Array.from(want));
  });

  it("dispose releases every mesh buffer and VAO (projection-flip leak guard)", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7"), meshCraft("m2", "af:piston@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(gl.count("drawArraysInstanced")).toBe(2);
    expect(gl.count("createBuffer")).toBeGreaterThan(gl.count("deleteBuffer"));
    layer.dispose();
    expect(gl.count("deleteBuffer")).toBe(gl.count("createBuffer"));
    expect(gl.count("deleteVertexArray")).toBe(gl.count("createVertexArray"));
    expect(gl.count("deleteProgram")).toBe(gl.count("createProgram"));
  });

  it("self-disable contract survives the mesh pass (one warn, then silent)", () => {
    const gl = fakeGl({ drawThrows: new Error("boom") });
    const onSelfDisable = vi.fn();
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => MESH_ZOOM, onSelfDisable });
    layer.onAdd(fakeMap(meshIcons) as never, gl as never);
    layer.setMeshes(true);
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    layer.render(gl as never, renderOptions("globe") as never);
    layer.render(gl as never, renderOptions("globe") as never);
    expect(onSelfDisable).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("createAir3dLayer — wave 25 review fixes", () => {
  it("one type group with mixed colors bakes PER-INSTANCE rgb (no list[0] bleed)", () => {
    const { gl, layer } = meshLayer({
      "af:B738@#4fc3f7": raster(72),
      "af:B738@#ef5350": raster(72),
    });
    layer.setCraft([
      meshCraft("m1", "af:B738@#4fc3f7", { color: "#4fc3f7" }),
      meshCraft("m2", "af:B738@#ef5350", { color: "#ef5350" }),
    ]);
    layer.render(gl as never, renderOptions("globe") as never);
    const rows = lastMeshRows(gl);
    expect(rows.length).toBe(32); // ONE type group, two instances
    expect(rows[12]).toBeCloseTo(0x4f / 255, 4); // row 0 civil
    expect(rows[13]).toBeCloseTo(0xc3 / 255, 4);
    expect(rows[14]).toBeCloseTo(0xf7 / 255, 4);
    expect(rows[16 + 12]).toBeCloseTo(0xef / 255, 4); // row 1 military tint
    expect(rows[16 + 13]).toBeCloseTo(0x53 / 255, 4);
    expect(rows[16 + 14]).toBeCloseTo(0x50 / 255, 4);
  });

  it("uiIconScale folds into the raster-half quad too (no seam pop at 150 %)", () => {
    // raster(7) = 3.5 css: raster-half at 100 % AND at 150 % (LOD scales).
    const rasterOnly = { "af:narrowbody@#4fc3f7": raster(7) };
    const spanAt = (scalePct: number): number => {
      const { gl, layer } = meshLayer(rasterOnly);
      if (scalePct !== 100) layer.setIconScale(scalePct);
      layer.setCraft([meshCraft("r1", "af:narrowbody@#4fc3f7", { altFt: null })]); // z=0: span is pure icon size
      layer.render(gl as never, renderOptions("globe") as never);
      const ups = gl.calls.filter(
        (c) => c.op === "bufferData" && c.args[1] instanceof Float32Array && (c.args[1] as Float32Array).length === 18,
      );
      expect(ups.length).toBe(1); // exactly the quad-positions upload
      const pos = Array.from(ups[0].args[1] as Float32Array);
      const xy = pos.filter((_, i) => i % 3 !== 2); // z is 0 for a surface craft
      return Math.max(...xy) - Math.min(...xy);
    };
    expect(spanAt(150) / spanAt(100)).toBeCloseTo(1.5, 6);
  });
  it("every instanced (i_*) attribute gets an EXPLICIT divisor (no silent GL default)", () => {
    const { gl, layer } = meshLayer();
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7"), meshCraft("m2", "af:piston@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    const instanceAttrs = [...((gl as unknown as { vaoState: Map<number, Map<number, { name: string | null; divisor: number; explicit: boolean }>>}).vaoState)
      .values()]
      .flatMap((m) => [...m.values()])
      .filter((a) => a.name?.startsWith("i_"));
    expect(instanceAttrs.length).toBeGreaterThanOrEqual(6); // the six instance attrs, seen per VAO
    for (const a of instanceAttrs) expect(a.explicit && a.divisor === 1).toBe(true);
  });
});



describe("world-locked 3D size (setIconSizeMode)", () => {
  // Bake halfM for the mesh-capable craft at a given zoom under a size mode.
  const halfMAt = (zoom: number, mode: "screen" | "world", pct?: number): number => {
    const gl = fakeGl();
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => zoom });
    layer.onAdd(fakeMap(meshIcons) as never, gl as never);
    layer.setMeshes(true);
    if (mode === "world") layer.setIconSizeMode("world");
    if (pct !== undefined) layer.setIconScale(pct);
    layer.setCraft([meshCraft("m1", "af:B738@#4fc3f7")]);
    layer.render(gl as never, renderOptions("globe") as never);
    return lastMeshRows(gl)[15];
  };

  it("world mode bakes zoom-independent meters: rows identical across zooms", () => {
    expect(halfMAt(11, "world")).toBe(halfMAt(7.5, "world"));
  });

  it("screen mode stays zoom-normalized (rows move across zooms)", () => {
    expect(halfMAt(11, "screen")).not.toBe(halfMAt(7.5, "screen"));
  });

  it("the locked half-span is the anchor zoom's screen meters (36 css @ z8)", () => {
    const anchorMpp = worldMetersPerPx(WORLD_ICON_ANCHOR_ZOOM) * WORLD_ICON_ANCHOR_MULT;
    // z9 keeps the craft above the mesh LOD boundary at any zoom (the LOD
    // decision rides the screen-px curve in both size modes).
    expect(halfMAt(9, "world")).toBeCloseTo((36 * anchorMpp) / 2, 3);
  });

  it("the ui scale rides the locked meters (200 % doubles the half-span)", () => {
    expect(halfMAt(9, "world", 200) / halfMAt(9, "world")).toBeCloseTo(2, 9);
  });
});
