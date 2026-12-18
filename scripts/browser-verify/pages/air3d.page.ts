import maplibregl from "maplibre-gl";
import { createAir3dLayer } from "../../../src/map/air3d.js";

// In-page air3d verify case — executed BY THE BROWSER via the dev server's
// Vite transform (`await import('/scripts/browser-verify/pages/air3d.page.ts')`),
// which is why it imports maplibre and the app's own engine module on the
// exact same module graph the app uses. It builds a scratch globe map (inline
// empty style — no tiles, no network), registers a test raster through
// map.addImage exactly like airframes-icons.ts, feeds two aircraft, and wraps
// layer.render BEFORE addLayer so the painter's real GL context arrives
// through an instrumenting Proxy. The audit records shader sources, compile/
// link logs, uniform values, buffer/attrib wiring, texture uploads (with an
// alpha scan of the uploaded bytes), draw calls, then readPixels-backs both
// the atlas texture (temp FBO) and the default framebuffer around the
// aircraft's projected screen position — direct evidence for every candidate
// reason the icon quads could be invisible (zero-alpha texture, zero-size or
// off-screen quads, missing draws, self-disable, wrong attribute wiring).

export type Evidence = {
  ok: boolean;
  errors: string[];
  rawCalls: string[];
  webgl: string;
  consoleWarns: string[];
  frames: number;
  variants: string[];
  projectionData: { variant: string; tileMercatorCoords: number[]; transition: number } | null;
  shaders: { kind: string; ok: boolean; log: string }[];
  quadVertexSource: string;
  attribs: { kind: string; enabled: number[]; sizes: Record<number, number> }[];
  uniforms: { frame: number; name: string; value: string }[];
  texImage: { w: number; h: number }[];
  bufferData: { buf: string; bytes: number | null }[];
  texUploads: { x: number; y: number; w: number; h: number; bytes: number; alphaNonZero: number; alphaMax: number }[];
  draws: { frame: number; program: string; mode: number; count: number }[];
  meshDraws: { frame: number; program: string; mode: number; count: number; instances: number }[];
  meshScan: Record<string, { samples: number; orange: number }>;
  atlasReadback: { w: number; h: number; status: number; alphaNonZero: number; alphaMax: number; rgbNonZero: number } | null;
  iconPixels: { samples: number; red: number; green: number; bright: number } | null;
  linePixels: { samples: number; red: number; maxR: number } | null;
  canvasScan: { samples: number; iconRed: number; lineRed: number; bright: number } | null;
  histogram: string;
  probe: { lineMid: number; triangle: number; lineFar: number } | null;
  probeState?: Record<string, unknown>;
  uploadsDump: string[];
  matrices: string[];
  canvasPng?: string;
  projected: { id: string; x: number; y: number }[];
  glErrors: number[];
  callErrors: string[];
};

const ICON = "verify:icon";
// Off globe-center on purpose: directly under the camera the altitude lift
// runs along the view axis, so the leader line has zero SCREEN length and
// can render no fragments at all (which is geometry, not the bug).
const AIR = [
  { id: "air-1", lon: 0, lat: 12, altFt: 35000, icon: ICON, color: "#ff0000" },
  { id: "air-2", lon: 14, lat: 40, altFt: 12000, icon: ICON, color: "#ff0000" },
];
const MAP_CENTER: [number, number] = [0, 40];

// Wave 25 mesh phase: B738 rides the procedural-mesh pipeline (the icon
// resolves through airframeKeyFromIcon to the B738 table spec). Orange
// (#ff8800) is the mesh-only signature: the raster quad would render the
// white test raster tinted orange too, so the instanced-draw evidence plus
// the meshScan keys separate the passes; the 128px raster is 64 css px
// (meshSizeCss divides by the fixed RASTER_PIXEL_RATIO), ×iconScaleAt(z1.5)
// 0.6 = 38.4 css — mesh half of the LOD split (MESH_LOD_PX 36) at the page's
// fixed zoom.
const MESH_ICON = "af:B738@#ff8800";
const MESH_CRAFT = [
  { id: "mesh-1", lon: -10, lat: 12, altFt: 20000, icon: MESH_ICON, color: "#ff8800" },
  { id: "mesh-2", lon: 24, lat: 35, altFt: 8000, icon: MESH_ICON, color: "#ff8800" },
];

// White square raster (like pack pre-color art: white silhouette + alpha):
// opaque block inside a transparent frame → icon renders RED (craft color ×
// white tex), leader line renders 0.7-red. Size 128 device px = 64 css
// (meshSizeCss divides by the fixed RASTER_PIXEL_RATIO) × iconScaleAt(z1.5)
// 0.6 = 38.4 css ≥ MESH_LOD_PX 36 → the mesh phase meshes at the page zoom.
function testRaster(size = 128): ImageData {
  const lo = Math.round(size / 6);
  const hi = size - lo;
  const d = new ImageData(size, size);
  for (let y = lo; y < hi; y++) {
    for (let x = lo; x < hi; x++) {
      const i = (y * size + x) * 4;
      d.data[i] = 255;
      d.data[i + 1] = 255;
      d.data[i + 2] = 255;
      d.data[i + 3] = 255;
    }
  }
  return d;
}

type FrameBox = { x: number; y: number; w: number; h: number };

// Wave 25 mesh scan: orange fragments (tint #ff8800 × lighting ≥ ~0.82 →
// r≥210) — the 0.7 leader line (178,95,0) is excluded by the r floor, so
// only actual mesh pixels count.
function scanMesh(st: AuditState): void {
  const gl = st.gl;
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  const px = new Uint8Array(w * h * 4);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch {
    return;
  }
  let orange = 0;
  for (let i = 0; i < px.length; i += 4) {
    const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
    if (r >= 210 && g <= 180 && b <= 80) orange++;
  }
  const prev = st.ev.meshScan[st.meshPhase] ?? { samples: 0, orange: 0 };
  st.ev.meshScan[st.meshPhase] = { samples: prev.samples + 1, orange: Math.max(prev.orange, orange) };
}

function scanCanvas(st: AuditState): void {  const gl = st.gl;
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  const px = new Uint8Array(w * h * 4);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch {
    return;
  }
  let iconRed = 0; // r>=230, g/b<=90 — craft-color quad over black
  let lineRed = 0; // 120<=r<=215, g<=90, b<=90 — 0.7-red leader line
  let bright = 0;
  const hist = new Map<string, { n: number; at: [number, number] }>();
  for (let i = 0; i < px.length; i += 4) {
    const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
    if (r > 10 || g > 10 || b > 10) bright++;
    if (r >= 230 && g <= 90 && b <= 90) iconRed++;
    else if (r >= 120 && r <= 215 && g <= 90 && b <= 90) lineRed++;
    if (r > 30 && r > g && r > b) {
      const key = `${Math.round(r / 16) * 16},${Math.round(g / 16) * 16},${Math.round(b / 16) * 16}`;
      const e = hist.get(key) ?? { n: 0, at: [(i / 4) % w, h - Math.floor(i / 4 / w)] };
      e.n++;
      hist.set(key, e);
    }
  }
  st.ev.histogram = [...hist.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 10)
    .map(([k, v]) => `${k}:${v.n}@${v.at[0]},${v.at[1]}`)
    .join(" ");
  const prev = st.ev.canvasScan;
  st.ev.canvasScan = {
    samples: (prev?.samples ?? 0) + 1,
    iconRed: Math.max(prev?.iconRed ?? 0, iconRed),
    lineRed: Math.max(prev?.lineRed ?? 0, lineRed),
    bright: Math.max(prev?.bright ?? 0, bright),
  };
  if (!st.ev.canvasPng) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const img = new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength);
    const flipped = new ImageData(w, h);
    for (let y = 0; y < h; y++) flipped.data.set(img.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    c.getContext("2d")!.putImageData(flipped, 0, 0);
    st.ev.canvasPng = c.toDataURL("image/png");
  }
}

interface AuditState {
  ev: Evidence;
  gl: WebGL2RenderingContext;
  locNames: Map<WebGLUniformLocation, string>;
  progKinds: Map<WebGLProgram, string>;
  programsCreated: number;
  bufNames: Map<WebGLBuffer, string>;
  bufsCreated: number;
  currentProgram: WebGLProgram | null;
  currentFrame: number;
  atlasTex: WebGLTexture | null;
  atlasDims: { w: number; h: number } | null;
  probeProg: WebGLProgram | null;
  probeVao: WebGLVertexArrayObject | null;
  attribsByKind: Map<string, { enabled: Set<number>; sizes: Record<number, number> }>;
  frame: number;
  /** Wave 25: which mesh phase the render wrapper should pixel-scan ("alt",
   *  "surf"), or "none" (raster-only phase). */
  meshPhase: "none" | "alt" | "surf";
}

function alphaScan(view: ArrayBufferView | null | undefined): { bytes: number; alphaNonZero: number; alphaMax: number } {
  if (!view) return { bytes: 0, alphaNonZero: 0, alphaMax: 0 };
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let alphaNonZero = 0;
  let alphaMax = 0;
  for (let i = 3; i < bytes.length; i += 4) {
    const a = bytes[i];
    if (a > 0) alphaNonZero++;
    if (a > alphaMax) alphaMax = a;
  }
  return { bytes: bytes.length, alphaNonZero, alphaMax };
}

function makeAudit(gl: WebGL2RenderingContext, ev: Evidence): { proxy: WebGL2RenderingContext; st: AuditState } {
  const st: AuditState = {
    ev,
    gl,
    locNames: new Map(),
    progKinds: new Map(),
    programsCreated: 0,
    bufNames: new Map(),
    bufsCreated: 0,
    currentProgram: null,
    currentFrame: 0,
    atlasTex: null,
    atlasDims: null,
    probeProg: null,
    probeVao: null,
    attribsByKind: new Map(),
    frame: 0,
    meshPhase: "none",
  };
  const kind = () => (st.currentProgram ? (st.progKinds.get(st.currentProgram) ?? "?") : "?");
  // Shader-creation ops run BEFORE createProgram/useProgram, so neither
  // current nor last program names them. The layer compiles strictly
  // sequentially (create → src → compile → src → compile → link), so the
  // program under construction is number #(<links so far>); NAMES is that
  // sequence: line, quad, then mesh at the first mesh draw (wave 25).
  const NAMES = ["line", "quad", "mesh"];
  const buildKind = () => NAMES[st.ev.shaders.filter((s) => s.kind.endsWith("/link")).length] ?? "?";
  const short = (v: unknown): string => {
    if (typeof v === "object" && v !== null) {
      const b = st.bufNames.get(v as WebGLBuffer);
      if (b) return b;
      return Object.prototype.toString.call(v).slice(8, -1);
    }
    if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(3);
    return String(v);
  };
  const raw = (op: string, args: unknown[]) => {
    if (st.frame >= 3) return; // frames 1-2 get the full trace
    if (st.ev.rawCalls.length >= 1500) return;
    st.ev.rawCalls.push(`${st.frame}|${op}(${args.map(short).join(",")})`);
  };
  const attribRec = (k: string) => {
    let r = st.attribsByKind.get(k);
    if (!r) {
      r = { enabled: new Set(), sizes: {} };
      st.attribsByKind.set(k, r);
    }
    return r;
  };

  const proxy = new Proxy(gl, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown;
      if (typeof v !== "function") return v;
      const impl = implFor(String(prop), v as (this: unknown, ...args: unknown[]) => unknown) as (
        this: unknown,
        ...args: unknown[]
      ) => unknown;
      return (...args: unknown[]) => {
        const r = impl.apply(gl, args);
        if (st.frame <= 2) {
          const e = gl.getError();
          if (e && st.ev.callErrors.length < 60)
            st.ev.callErrors.push(`${st.frame}|${String(prop)}(${args.map(short).join(",")}) → ${e}`);
        }
        return r;
      };
    },
  }) as WebGL2RenderingContext;

  function implFor(prop: string, fn: (this: unknown, ...args: unknown[]) => unknown) {
      const pass = (...args: unknown[]) => {
        raw(prop, args);
        return fn.apply(gl, args);
      };
      switch (prop) {
        case "createProgram":
          return () => {
            const p = fn.call(gl) as WebGLProgram | null;
            // Compile order per the layer's first render: line, quad, then
            // mesh at the first mesh draw (wave 25).
            const n = st.programsCreated++;
            if (p) st.progKinds.set(p, NAMES[n] ?? `prog${n}`);
            return p;
          };
        case "useProgram":
          return (p: WebGLProgram | null) => {
            st.currentProgram = p ?? null;
            raw("useProgram", [st.progKinds.get(p as WebGLProgram) ?? "?"]);
            return fn.call(gl, p);
          };
        case "shaderSource":
          return (sh: WebGLShader, src: string) => {
            const k = buildKind();
            const frag = src.includes("fragColor");
            if (!frag && src.includes("a_uv")) st.ev.quadVertexSource = src;
            st.ev.shaders.push({ kind: `${k}/${frag ? "frag" : "vert"}`, ok: true, log: `len=${src.length}` });
            return fn.call(gl, sh, src);
          };
        case "compileShader":
          return (sh: WebGLShader) => {
            const r = fn.call(gl, sh);
            const ok = Boolean(gl.getShaderParameter(sh, gl.COMPILE_STATUS));
            const log = gl.getShaderInfoLog(sh) ?? "";
            if (!ok) st.ev.shaders.push({ kind: `${buildKind()}/compile`, ok: false, log });
            else st.ev.shaders.push({ kind: `${buildKind()}/compile`, ok: true, log: "" });
            return r;
          };
        case "linkProgram":
          return (p: WebGLProgram) => {
            const r = fn.call(gl, p);
            const ok = Boolean(gl.getProgramParameter(p, gl.LINK_STATUS));
            st.ev.shaders.push({ kind: `${buildKind()}/link`, ok, log: gl.getProgramInfoLog(p) ?? "" });
            return r;
          };
        case "getUniformLocation":
          return (p: WebGLProgram, name: string) => {
            const l = fn.call(gl, p, name) as WebGLUniformLocation | null;
            if (l) st.locNames.set(l, name);
            return l;
          };
        case "getAttribLocation":
          return (p: WebGLProgram, name: string) => fn.call(gl, p, name) as number;
        case "enableVertexAttribArray":
          return (loc: number) => {
            attribRec(kind()).enabled.add(loc);
            return fn.call(gl, loc);
          };
        case "vertexAttribPointer":
          return (loc: number, size: number, ...rest: never[]) => {
            attribRec(kind()).sizes[loc] = size;
            return fn.call(gl, loc, size, ...rest);
          };
        case "uniformMatrix4fv":
          return (l: WebGLUniformLocation, transpose: boolean, v: Float32List) => {
            const nm = st.locNames.get(l) ?? "?";
            if (st.frame === 2 && st.ev.matrices.length < 8) {
              const kind = st.currentProgram ? (st.progKinds.get(st.currentProgram) ?? "?") : "?";
              st.ev.matrices.push(`${kind}/${nm}: ${Array.from(v as Float32Array).map((n) => n.toFixed(3)).join(",")}`);
            }
            return fn.call(gl, l, transpose, v as never);
          };
        case "uniform1f":
          return (l: WebGLUniformLocation, x: number) => {
            recordUniform(st, l, String(x));
            return fn.call(gl, l, x);
          };
        case "uniform1i":
          return (l: WebGLUniformLocation, x: number) => {
            recordUniform(st, l, String(x));
            return fn.call(gl, l, x);
          };
        case "uniform2f":
          return (l: WebGLUniformLocation, x: number, y: number) => {
            recordUniform(st, l, `[${x}, ${y}]`);
            return fn.call(gl, l, x, y);
          };
        case "uniform4fv":
          return (l: WebGLUniformLocation, v: Float32List | number[]) => {
            recordUniform(st, l, Array.from(v as number[]).map((n) => Math.round(n * 1000) / 1000).join(","));
            return fn.call(gl, l, v as never);
          };
        case "createBuffer":
          return () => {
            const b = fn.call(gl) as WebGLBuffer | null;
            if (b) st.bufNames.set(b, `buf${st.bufsCreated++}`);
            return b;
          };
        case "bufferData":
          return (...args: never[]) => {
            const src = (args as unknown as (ArrayBufferView | number | null)[])[1];
            const bytes = typeof src === "number" ? src : src instanceof ArrayBuffer || ArrayBuffer.isView(src) ? (src as { byteLength: number }).byteLength : null;
            if (args.length === 3 && ArrayBuffer.isView(args[1])) {
              // bufferData(target, src, usage): attribute the size to the
              // ARRAY_BUFFER binding air3d always sets first.
              const bound = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
              const name = (bound && st.bufNames.get(bound)) ?? "?";
              st.ev.bufferData.push({ buf: name, bytes });
              raw("bufferData", [name, bytes]);
              if (name === "buf0" && st.ev.uploadsDump.length === 0) {
                const arr = args[1] as Float32Array;
                st.ev.uploadsDump.push(`linePositions[:12]=${Array.from(arr.slice(0, 12)).map((n) => n.toFixed(4)).join(",")}`);
              }
            }
            return fn.apply(gl, args);
          };
        case "createTexture":
          return () => {
            const tex = fn.call(gl) as WebGLTexture | null;
            if (tex && !st.atlasTex) st.atlasTex = tex;
            return tex;
          };
        case "texImage2D":
          return (...args: never[]) => {
            const a = args as unknown as number[];
            if (a.length === 9 && typeof a[3] === "number") {
              st.atlasDims = { w: a[3], h: a[4] };
              st.ev.texImage.push(st.atlasDims);
            }
            return fn.apply(gl, args);
          };
        case "texSubImage2D":
          return (...args: never[]) => {
            const a = args as unknown as (number | ArrayBufferView)[];
            const scan = alphaScan(a[8] as ArrayBufferView);
            st.ev.texUploads.push({
              x: a[2] as number,
              y: a[3] as number,
              w: a[4] as number,
              h: a[5] as number,
              ...scan,
            });
            return fn.apply(gl, args);
          };
        case "drawArrays":
          return (mode: number, first: number, count: number) => {
            st.ev.draws.push({ frame: st.frame, program: kind(), mode, count });
            raw("drawArrays", [mode, first, count]);
            return fn.call(gl, mode, first, count);
          };
        case "drawArraysInstanced":
          return (mode: number, first: number, count: number, instanceCount: number) => {
            st.ev.meshDraws.push({ frame: st.frame, program: kind(), mode, count, instances: instanceCount });
            raw("drawArraysInstanced", [mode, first, count, instanceCount]);
            return fn.call(gl, mode, first, count, instanceCount);
          };
        default:
          return pass;
      }
  }
  return { proxy, st };
}

function recordUniform(st: AuditState, loc: WebGLUniformLocation | null, value: string): void {
  const name = loc ? (st.locNames.get(loc) ?? "?") : "(null-loc)";
  if (name.startsWith("u_projection") && name !== "u_projection_transition") return; // noise: bound every frame
  st.ev.uniforms.push({ frame: st.frame, name, value });
}

function readBox(gl: WebGL2RenderingContext, box: FrameBox): Uint8Array | null {
  const px = new Uint8Array(box.w * box.h * 4);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(box.x, box.y, box.w, box.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch {
    return null;
  }
  return px;
}

function sampleDefaultFramebuffer(st: AuditState, layer: { getProjected(): ReadonlyMap<string, { x: number; y: number }> }, map: maplibregl.Map): void {
  const gl = st.gl;
  const dpr = gl.drawingBufferWidth / (map.getContainer().clientWidth || 1);
  const apex = layer.getProjected().get("air-1");
  const ground = map.project(new maplibregl.LngLat(AIR[0].lon, AIR[0].lat));
  if (!apex) return;
  // Icon sample: a 12×12 box 8 px right of the quad centre — inside the
  // raster's opaque block (~±12 px), clear of the 1.5 px leader line.
  const ix = Math.round(apex.x * dpr) + 8 - 6;
  const iy = Math.round(gl.drawingBufferHeight - apex.y * dpr) - 6;
  const iconPx = readBox(gl, { x: ix, y: iy, w: 12, h: 12 });
  if (iconPx) {
    let red = 0;
    let green = 0;
    let bright = 0;
    for (let i = 0; i < iconPx.length; i += 4) {
      const [r, g, b] = [iconPx[i], iconPx[i + 1], iconPx[i + 2]];
      if (r > 10) bright++;
      if (r >= 230 && g <= 90 && b <= 90) red++;
      if (g >= 150) green++;
    }
    const prev = st.ev.iconPixels;
    st.ev.iconPixels = {
      samples: (prev?.samples ?? 0) + 1,
      red: Math.max(prev?.red ?? 0, red),
      green: Math.max(prev?.green ?? 0, green),
      bright: Math.max(prev?.bright ?? 0, bright),
    };
  }
  // Control: sweep thin boxes along the ground→apex segment of air-1; the
  // 1.5 px line can miss a single fixed box, a sweep cannot miss the segment.
  let lineHits = 0;
  let lineMaxR = 0;
  const steps = 32;
  // Interior of the segment only (s 6..26): the ground-end fragments sit at
  // the globe prepass's exact depth (an LEQUAL tie SwiftShader resolves as
  // fail), and the apex end rides under the icon quad — the honest question
  // is whether the elevated middle of the line lands on screen.
  for (let s = 6; s < 27; s++) {
    const px2 = apex.x + ((ground.x - apex.x) * s) / steps;
    const py2 = apex.y + ((ground.y - apex.y) * s) / steps;
    const bx = Math.round(px2 * dpr) - 3;
    const by = Math.round(gl.drawingBufferHeight - py2 * dpr) - 3;
    const box = readBox(gl, { x: bx, y: by, w: 6, h: 6 });
    if (!box) continue;
    for (let i = 0; i < box.length; i += 4) {
      lineMaxR = Math.max(lineMaxR, box[i]);
      if (box[i] >= 60 && box[i + 1] <= 90 && box[i + 2] <= 90) lineHits++;
    }
  }
  if (lineHits || lineMaxR > 30) {
    st.ev.linePixels = {
      samples: (st.ev.linePixels?.samples ?? 0) + 1,
      red: Math.max(st.ev.linePixels?.red ?? 0, lineHits),
      maxR: Math.max(st.ev.linePixels?.maxR ?? 0, lineMaxR),
    };
  }
}

function readAtlas(st: AuditState): void {
  const gl = st.gl;
  const dims = st.atlasDims;
  if (!st.atlasTex || !dims || st.ev.atlasReadback) return;
  const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
  const fb = gl.createFramebuffer();
  if (!fb) return;
  try {
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, st.atlasTex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status === gl.FRAMEBUFFER_COMPLETE) {
      const px = new Uint8Array(dims.w * dims.h * 4);
      gl.readPixels(0, 0, dims.w, dims.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let alphaNonZero = 0;
      let alphaMax = 0;
      let rgbNonZero = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] > 0) alphaNonZero++;
        if (px[i + 3] > alphaMax) alphaMax = px[i + 3];
        if (px[i] + px[i + 1] + px[i + 2] > 0) rgbNonZero++;
      }
      st.ev.atlasReadback = { w: dims.w, h: dims.h, status, alphaNonZero, alphaMax, rgbNonZero };
    } else {
      st.ev.atlasReadback = { w: dims.w, h: dims.h, status, alphaNonZero: -1, alphaMax: -1, rgbNonZero: -1 };
    }
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb as WebGLFramebuffer | null);
    gl.bindTexture(gl.TEXTURE_2D, prevTex as WebGLTexture | null);
    gl.deleteFramebuffer(fb);
  }
}

function probeDraw(st: AuditState): void {
  // Draws KNOWN screen geometry in the painter's exact post-render state:
  // a green horizontal line across the centre (z=0.5) + a green centre
  // triangle (z=0.5) + a green line near far (z=0.99). If the triangle
  // shows but the lines do not, LINES fragments lose the depth test in
  // maplibre's 3D depth state; if both show, the app's own line geometry
  // (positions/projection) is what misses the screen.
  const gl = st.gl;
  if (st.probeProg) {
    // continue: buffers exist, just draw again
  } else {
    const vs = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vs, "#version 300 es\nlayout(location=0) in vec3 a_pos;\nvoid main(){gl_Position=vec4(a_pos,1.0);}\n");
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
    gl.shaderSource(fs, "#version 300 es\nprecision mediump float;\nout vec4 fragColor;\nvoid main(){fragColor=vec4(0.0,1.0,0.0,1.0);}\n");
    gl.compileShader(fs);
    const p = gl.createProgram()!;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    st.probeProg = p;
    st.probeVao = gl.createVertexArray();
    gl.bindVertexArray(st.probeVao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const zc = 0.5;
    const zf = 0.99;
    const verts = new Float32Array([
      // line across the middle (z mid)
      -0.9, -0.9, zc, 0.9, -0.9, zc,
      // triangle centre (z mid)
      -0.1, 0.1, zc, 0.1, 0.1, zc, 0.0, -0.1, zc,
      // line across the middle (z near far)
      -0.9, 0.5, zf, 0.9, 0.5, zf,
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }
  gl.useProgram(st.probeProg);
  gl.lineWidth(1); // test the wide-line-support hypothesis (app leaves 1.5 set)
  gl.bindVertexArray(st.probeVao);
  const state = {
    lineWidth: gl.getParameter(gl.LINE_WIDTH),
    depthFunc: gl.getParameter(gl.DEPTH_FUNC),
    depthMask: gl.getParameter(gl.DEPTH_WRITEMASK),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    depthRange: Array.from(gl.getParameter(gl.DEPTH_RANGE) as Float32Array),
    blend: gl.isEnabled(gl.BLEND),
    scissor: gl.isEnabled(gl.SCISSOR_TEST),
    rasterizer: gl.getParameter(gl.RASTERIZER_DISCARD)??"-"
  };
  st.ev.probeState = state;
  gl.drawArrays(gl.LINES, 0, 2);
  gl.drawArrays(gl.TRIANGLES, 2, 3);
  gl.drawArrays(gl.LINES, 5, 2);
  gl.bindVertexArray(null);
  // sample green along each probe line + inside the triangle
  const h = gl.drawingBufferHeight;
  const w = gl.drawingBufferWidth;
  const sample = (ndcY: number): number => {
    const py = Math.round(((1 + ndcY) / 2) * h); // readPixels origin is bottom-left
    const px = new Uint8Array(w * 3 * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, py - 1, w, 3, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let g = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i + 1] > 150 && px[i] < 90) g++;
    return g;
  };
  st.ev.probe = {
    lineMid: sample(-0.9),
    triangle: (() => {
      const px = new Uint8Array(100 * 100 * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(Math.round(w / 2 - 50), Math.round(h / 2 - 50), 100, 100, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let g = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 1] > 150 && px[i] < 90) g++;
      return g;
    })(),
    lineFar: sample(0.5),
  };
}

function pumpFrames(map: maplibregl.Map, done: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      if (done()) return resolve(true);
      if (performance.now() - t0 > timeoutMs) return resolve(false);
      map.once("render", tick);
      map.triggerRepaint();
    };
    map.once("render", tick);
    map.triggerRepaint();
  });
}

export async function run(): Promise<Evidence> {
  const ev: Evidence = {
    ok: false,
    errors: [],
    rawCalls: [],
    webgl: "",
    consoleWarns: [],
    frames: 0,
    variants: [],
    projectionData: null,
    shaders: [],
    quadVertexSource: "",
    attribs: [],
    uniforms: [],
    texImage: [],
    bufferData: [],
    texUploads: [],
    draws: [],
    meshDraws: [],
    meshScan: {},
    atlasReadback: null,
    iconPixels: null,
    linePixels: null,
    canvasScan: null,
    histogram: "",
    probe: null,
    uploadsDump: [],
    matrices: [],
    projected: [],
    glErrors: [],
    callErrors: [],
  };
  const realWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    ev.consoleWarns.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack ?? ""}` : String(a))).join(" "));
    realWarn(...args);
  };

  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");
    const map = new maplibregl.Map({
      container,
      style: {
        version: 8,
        projection: { type: "globe" },
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#000000" } }],
      },
      center: MAP_CENTER,
      zoom: 1.5,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    await new Promise((r) => requestAnimationFrame(r));

    const probe = document.createElement("canvas");
    const gl0 = probe.getContext("webgl2");
    ev.webgl = gl0 ? (gl0.getParameter(gl0.VERSION) as string) : "NO WEBGL2";

    map.addImage(ICON, testRaster(), { pixelRatio: 2 });

    const layer = createAir3dLayer({
      exag: () => 20,
      zoom: () => map.getZoom(),
    });

    let audit: { proxy: WebGL2RenderingContext; st: AuditState } | null = null;
    const auditRef: { st: AuditState | null } = { st: null };
    // The layer stores its context at onAdd (internal helpers use the stored
    // one, render() the argument), so the proxy must be installed at onAdd —
    // otherwise internal compile/upload/uniform calls bypass the audit.
    const origAdd = layer.onAdd;
    type AddArgs = Parameters<typeof origAdd>;
    layer.onAdd = function (m: AddArgs[0], context: WebGL2RenderingContext): void {
      if (!audit) audit = makeAudit(context, ev);
      auditRef.st = audit.st;
      origAdd.call(layer, m, audit.proxy as WebGL2RenderingContext);
    };
    const origRender = layer.render;
    type RenderArgs = Parameters<typeof origRender>;
    layer.render = function (gl: WebGL2RenderingContext, options: unknown): void {
      if (!audit) audit = makeAudit(gl, ev);
      const st = audit.st;
      auditRef.st = st;
      st.frame++;
      st.ev.frames = st.frame;
      const opts = options as { shaderData?: { variantName?: string }; defaultProjectionData?: Record<string, unknown> };
      const variant = opts?.shaderData?.variantName ?? "?";
      st.ev.variants.push(variant);
      if (variant !== "?" && !st.ev.projectionData && opts?.defaultProjectionData) {
        const pd = opts.defaultProjectionData;
        st.ev.projectionData = {
          variant,
          tileMercatorCoords: Array.from((pd.tileMercatorCoords ?? []) as ArrayLike<number>).slice(0, 4),
          transition: (pd.projectionTransition as number) ?? -1,
        };
      }
      origRender.call(layer, audit.proxy as WebGL2RenderingContext, options as RenderArgs[1]);
      const err = gl.getError();
      if (err) {
        st.ev.glErrors.push(err);
        if (st.ev.rawCalls.length < 400) st.ev.rawCalls.push(`${st.frame}|>>> ERROR ${err} after frame`);
      }
      readAtlas(st);
      // Perf wave: the pick mirror is on-demand (syncProjected); this harness
      // reads getProjected every frame, so pull it each frame here.
      if (st.frame >= 1) layer.syncProjected();
      if (st.frame >= 1) sampleDefaultFramebuffer(st, layer, map);
      if (st.frame >= 1) scanCanvas(st);
      if (st.meshPhase !== "none") scanMesh(st);
      if (st.frame === 2) probeDraw(st);
    };

    layer.setCraft(AIR);
    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface);
    await pumpFrames(map, () => ev.frames >= 6, 25000);

    for (const [id, p] of layer.getProjected()) ev.projected.push({ id, x: p.x, y: p.y });

    // Wave 25 mesh phases (synthetic B738s): altitude placement first — the
    // same pipeline that replaced the atlas silhouettes — then the surface
    // placement. Instanced draws + orange mesh pixels must land in BOTH.
    map.addImage(MESH_ICON, testRaster(), { pixelRatio: 2 });
    const st = auditRef.st!;
    st.meshPhase = "alt";
    layer.setMeshes(true);
    layer.setCraft(MESH_CRAFT);
    await pumpFrames(map, () => ev.frames >= 12, 25000);
    layer.setPlacement("surface");
    st.meshPhase = "surf";
    await pumpFrames(map, () => ev.frames >= 18, 25000);
    st.meshPhase = "none";

    for (const [k, r] of auditRef.st?.attribsByKind ?? new Map<string, { enabled: Set<number>; sizes: Record<number, number> }>()) {
      ev.attribs.push({ kind: k, enabled: [...r.enabled].sort(), sizes: r.sizes });
    }
    ev.ok = true;
    try {
      map.remove();
    } catch {
      /* already gone */
    }
  } catch (e) {
    ev.errors.push(`${(e as Error)?.message ?? e}\n${(e as Error)?.stack ?? ""}`);
  }
  console.warn = realWarn;
  return ev;
}
