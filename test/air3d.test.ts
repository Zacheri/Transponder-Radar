import { describe, it, expect, vi } from "vitest";
import {
  AIR3D_LAYER_ID,
  FT_TO_M,
  GLOBE_RADIUS,
  autoExaggeration,
  buildAir3dBuffers,
  buildTrailBuffers,
  layoutAtlas,
  projectCraftToScreen,
  hitTestAir3d,
  createAir3dLayer,
  type Air3dCraft,
} from "../src/map/air3d.js";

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
  });

  it("pins the research anchors: true scale ≈2 px at z5 → 18.3× there", () => {
    expect(fl350Px(5)).toBeCloseTo(2.1832, 3);
    expect(autoExaggeration(5)).toBeCloseTo(18.3221, 3);
  });

  it("clamps to [1, 20]", () => {
    expect(autoExaggeration(0)).toBe(20);
    expect(autoExaggeration(3)).toBe(20);
    expect(autoExaggeration(4)).toBe(20);
    expect(autoExaggeration(10)).toBe(1);
    expect(autoExaggeration(24)).toBe(1);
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
    // a_size = raster CSS half-size at icon-size 1 (96 px @ pixelRatio 2 → 48 css px → half 24)
    expect(b.quadSizes.length).toBe(6);
    expect(b.quadSizes[2]).toBeCloseTo(24, 12);
  });

  it("writes each craft's quad size into its OWN six slots (running cursor, C1)", () => {
    // 3 quad-bearing crafts with mixed raster sizes + one unregistered icon:
    // a per-corner loop index (instead of a cursor) lands every craft's size
    // in slots 0-5 and leaves the rest zero — craft 2..N render as dots.
    const images: Record<string, ReturnType<typeof raster>> = {
      narrowbody: raster(96),
      piston: raster(48),
      widebody: raster(96),
    };
    const atlas = layoutAtlas(["narrowbody", "piston", "widebody"], (n) => images[n]);
    const b = buildAir3dBuffers(
      [
        craft({ id: "a", icon: "narrowbody" }), // 96 px → CSS half 24
        craft({ id: "b", icon: "piston" }), // 48 px → CSS half 12
        craft({ id: "c", icon: "widebody" }), // 96 px → CSS half 24
        craft({ id: "d", icon: "unregistered" }), // no atlas cell → no slots
      ],
      1,
      atlas,
    );
    expect(b.quadSizes.length).toBe(18); // exactly 3 quaded crafts × 6
    for (let v = 0; v < 6; v++) {
      expect(b.quadSizes[v]).toBeCloseTo(24, 9);
      expect(b.quadSizes[6 + v]).toBeCloseTo(12, 9);
      expect(b.quadSizes[12 + v]).toBeCloseTo(24, 9);
    }
    expect(Array.from(b.quadSizes).some((s) => s === 0)).toBe(false); // nothing left unwritten
  });

  it("drops the quad but keeps the line when the icon name has no atlas cell", () => {
    const b = buildAir3dBuffers([craft({ altFt: 5000 })], 1, { size: 64, uv: new Map() });
    expect(b.linePositions.length).toBe(6);
    expect(b.quadPositions.length).toBe(0);
    expect(b.quadUvs.length).toBe(0);
    expect(b.quadColors.length).toBe(0);
    expect(b.quadSizes.length).toBe(0);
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
  const vaoAttribs = new Map<number, Map<number, { buf: number | null; size: number }>>();
  const next = () => handle++;
  const rec = (op: string, ret?: unknown) => (...args: unknown[]) => {
    calls.push({ op, args });
    return ret;
  };
  const gl: Record<string, unknown> = {
    calls,
    shaders,
    count: (op: string) => calls.filter((c) => c.op === op).length,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: ARRAY_BUFFER_REF,
    DYNAMIC_DRAW: 0x88e8,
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
    getAttribLocation: (_prog: unknown, _name: string) => 0,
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
    bufferData: (target: number, src: unknown) => {
      calls.push({ op: "bufferData", args: [target, src] });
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
        m.set(loc, { buf: boundBuf, size });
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
    // one re-upload per attribute buffer: line pos/color + quad pos/uv/size/color
    // + the per-quad corner table (it grows with quadCount)
    expect(gl.count("bufferData")).toBe(uploads + 7);
  });

  it("caches screen projections per frame for the hit test", () => {
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 5 });
    const gl = fakeGl();
    layer.onAdd(fakeMap(twoIcons) as never, gl as never);
    setCraftTwo(layer);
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

describe("draw order: icons atop leader lines (user ruling 2026-12-02)", () => {
  it("leader lines depth-test but never write depth, restored before the icon draw", () => {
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
    expect(ops.indexOf("depthMask")).toBeLessThan(lineDraw); // off BEFORE any line writes
    expect(ops.lastIndexOf("depthMask")).toBeLessThan(quadDraw); // restored BEFORE icons
    expect(ops.lastIndexOf("depthMask")).toBeGreaterThan(lineDraw);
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

    // Same depth rule as the leader lines: depth-test, never write, restored
    // before the icon draw.
    const ops = gl.calls.map((c) => c.op);
    const masks = gl.calls.filter((c) => c.op === "depthMask");
    expect(masks.map((m) => m.args[0])).toEqual([false, true]);
    const trailDraw = ops.lastIndexOf("drawArrays"); // TRIANGLES is last
    expect(ops.indexOf("depthMask")).toBeLessThan(ops.indexOf("drawArrays"));
    expect(ops.lastIndexOf("depthMask")).toBeLessThan(trailDraw);
    expect(ops.lastIndexOf("depthMask")).toBeGreaterThan(ops.indexOf("drawArrays"));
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
    // 6 craft attribute buffers + the corner table + 2 trail buffers re-uploaded
    expect(gl.count("bufferData")).toBe(uploads + 9);
  });
});
