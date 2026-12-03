import maplibregl from "maplibre-gl";
import { layoutAtlas, resolveImageLike } from "../../../src/map/air3d.js";

// One-shot diagnostic (kept as a probe): what do map.getImage() shapes,
// layoutAtlas output and texImage2D/texSubImage2D overloads actually do in
// the real browser?
export async function run(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const gl = canvas.getContext("webgl2")!;
  out.version = gl.getParameter(gl.VERSION);

  const data = new ImageData(96, 96);
  for (let i = 3; i < data.data.length; i += 4) data.data[i] = 255;
  for (let i = 0; i < data.data.length; i += 4) {
    data.data[i] = 255;
    data.data[i + 1] = 255;
    data.data[i + 2] = 255;
  }

  // Raw texSubImage2D with the ImageData object (air3d uploadAtlas spelling)
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  try {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 128, 128, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    out.allocErr = gl.getError();
  } catch (e) {
    out.allocThrew = String(e);
  }
  try {
    // Deliberate: the app's current (suspect) call — ImageData, not a view.
    (gl.texSubImage2D as (t: number, l: number, x: number, y: number, w: number, h: number, f: number, ty: number, s: unknown) => void)(
      gl.TEXTURE_2D, 0, 0, 0, 96, 96, gl.RGBA, gl.UNSIGNED_BYTE, data,
    );
    out.dataArgErr = gl.getError();
  } catch (e) {
    out.dataArgThrew = String(e);
  }
  try {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 96, 96, gl.RGBA, gl.UNSIGNED_BYTE, data.data);
    out.viewArgErr = gl.getError();
  } catch (e) {
    out.viewArgThrew = String(e);
  }
  // read back center alpha via temp FBO
  try {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const px = new Uint8Array(4);
    gl.readPixels(48, 48, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    out.centerPixelAfterViewUpload = Array.from(px);
  } catch (e) {
    out.readbackThrew = String(e);
  }

  // Float64Array uniform binding (air3d f32() pin): maplibre 5.24.1 hands
  // fallbackMatrix as Float64Array; the spec only admits Float32List. Record
  // what Chrome does (throw vs silent bind) and, if it binds, whether the
  // values arrive — getUniform reads the live program uniform back.
  try {
    const vs = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vs, "#version 300 es\nuniform mat4 u_m;\nuniform vec4 u_v;\nvoid main(){gl_Position=u_m*vec4(0,0,0,1)+u_v;}");
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
    gl.shaderSource(fs, "#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main(){o=vec4(0.0);}\n");
    gl.compileShader(fs);
    const p = gl.createProgram()!;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.useProgram(p);
    const locM = gl.getUniformLocation(p, "u_m")!;
    const locV = gl.getUniformLocation(p, "u_v")!;
    const f64m = new Float64Array(16).fill(7);
    let matrix = "ok";
    try {
      gl.uniformMatrix4fv(locM, false, f64m as never);
    } catch {
      matrix = "threw";
    }
    let vec = "ok";
    try {
      gl.uniform4fv(locV, Float64Array.from([1, 2, 3, 4]) as never);
    } catch {
      vec = "threw";
    }
    let matrixValue: number | null = null;
    let vecValue: number[] | null = null;
    try {
      const m = gl.getUniform(p, locM) as unknown;
      matrixValue = ArrayBuffer.isView(m) ? Number((m as Float32Array)[0]) : Number(m);
      const v = gl.getUniform(p, locV) as unknown;
      vecValue = ArrayBuffer.isView(v) ? Array.from(v as Float32Array) : [Number(v)];
    } catch {
      /* readback unavailable */
    }
    out.float64Uniform = { matrix, vec, matrixValue, vecValue };
  } catch (e) {
    out.float64Uniform = { matrix: `probe failed: ${e}` };
  }

  // Now the full app path: map + addImage + resolveImageLike + layoutAtlas
  const container = document.createElement("div");
  container.style.width = container.style.height = "300px";
  document.body.appendChild(container);
  const map = new maplibregl.Map({
    container,
    style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#000000" } }] },
    center: [0, 0],
    zoom: 1,
    attributionControl: false,
    interactive: false,
  });
  await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
  map.addImage("probe:icon", data, { pixelRatio: 2 });
  const entry = map.getImage("probe:icon") as Record<string, unknown> | undefined;
  out.mapEntryKeys = entry ? Object.keys(entry) : null;
  const resolved = resolveImageLike(map.getImage("probe:icon"));
  out.resolvedKeys = resolved ? Object.keys(resolved) : null;
  out.dataCtor = (resolved?.data as { constructor?: { name: string } })?.constructor?.name ?? String(resolved?.data);
  out.dataLen = (resolved?.data as { length?: number })?.length;
  out.dataIsView = ArrayBuffer.isView(resolved?.data);
  const lay = layoutAtlas(["probe:icon"], (n) => map.getImage(n));
  out.atlas = { size: lay.size, images: lay.images.map((i) => ({ x: i.x, y: i.y, w: i.width, h: i.height, hasData: !!i.source.data })) };
  try {
    map.remove();
  } catch {
    /* gone */
  }
  return out;
}
