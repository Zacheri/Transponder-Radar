import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";

// air3d 3D-altitude-view case: the hard gate is "icon quads actually put
// pixels on the canvas" — the browser-only bug (leader lines drew, icon
// quads never did) is invisible to every Node/fakeGl unit test. All the
// numbers printed here come from the in-page GL audit (scripts/browser-verify
// /pages/air3d.page.ts).

type Evidence = {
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
  uploadsDump: string[];
  matrices: string[];
  canvasPng?: string;
  projected: { id: string; x: number; y: number }[];
  glErrors: number[];
  callErrors: string[];
};

export const name = "air3d";
export const description = "globe 3D altitude view renders icon quads (WebGL audit + canvas readback)";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/air3d.page.ts", null);
  if (ev.canvasPng) {
    const { tmpdir } = await import("node:os");
    const file = `${tmpdir()}/radar-verify-air3d.png`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, Buffer.from(ev.canvasPng.split(",")[1] ?? "", "base64"));
    console.log(`  canvas frame saved → ${file}`);
    delete ev.canvasPng;
  }

  console.log(`  webgl: ${ev.webgl || "(none)"}  frames: ${ev.frames}  variants: ${JSON.stringify([...new Set(ev.variants)])}`);
  if (ev.projectionData) console.log(`  projectionData: ${JSON.stringify(ev.projectionData)}`);
  if (ev.atlasReadback) console.log(`  atlas readback: ${JSON.stringify(ev.atlasReadback)}`);
  console.log(`  texImage allocs: ${JSON.stringify(ev.texImage)}`);
  console.log(`  bufferData: ${JSON.stringify(ev.bufferData)}`);
  for (const s of ev.shaders) if (!s.ok || s.log) console.log(`  shader ${s.kind}: ok=${s.ok} ${s.log}`);
  for (const u of ev.texUploads.slice(0, 6)) console.log(`  texSubImage2D: ${JSON.stringify(u)}`);
  console.log(`  draws: ${JSON.stringify(ev.draws.slice(0, 24))}`);
  console.log(`  meshDraws: ${JSON.stringify(ev.meshDraws.slice(0, 12))}  meshScan: ${JSON.stringify(ev.meshScan)}`);
  for (const s of ev.shaders.filter((x) => !x.ok)) console.log(`  SHADER FAIL ${s.kind}: ${s.log}`);
  for (const a of ev.attribs) console.log(`  attribs ${a.kind}: enabled=${JSON.stringify(a.enabled)} sizes=${JSON.stringify(a.sizes)}`);
  const uni = ev.uniforms.filter((u) => ["u_atlas", "(null-loc)"].includes(u.name));
  console.log(`  uniforms: ${JSON.stringify(uni.slice(0, 16))}`);
  if (ev.iconPixels) console.log(`  icon box pixels: ${JSON.stringify(ev.iconPixels)}`);
  if (ev.linePixels) console.log(`  line box pixels: ${JSON.stringify(ev.linePixels)}`);
  if (ev.canvasScan) console.log(`  canvas scan: ${JSON.stringify(ev.canvasScan)}`);
  if (ev.histogram) console.log(`  red histogram (color:count@x,y screen): ${ev.histogram}`);
  if (ev.probe) console.log(`  probe draw (green px): ${JSON.stringify(ev.probe)}`);
  for (const l of ev.uploadsDump) console.log(`  upload dump: ${l}`);
  for (const l of ev.matrices) console.log(`  matrix frame2: ${l}`);
  console.log(`  projected: ${JSON.stringify(ev.projected)}`);
  if (ev.glErrors.length) console.log(`  glErrors: ${JSON.stringify(ev.glErrors)}`);
  for (const e of ev.callErrors) console.log(`  CALL ERROR: ${e}`);
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);
  if (ev.quadVertexSource) console.log(`  quad vertex shader:\n${ev.quadVertexSource}`);
  console.log("  raw GL call log (frame|op(args), frames 1-2 trace):");
  for (const l of ev.rawCalls.slice(0, 60)) console.log(`    ${l}`);

  const triDraw = ev.draws.filter((d) => d.mode === 4 && d.count >= 6).length;
  const uploadAlpha = ev.texUploads.reduce((n, u) => n + u.alphaNonZero, 0);
  const checks = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
    { name: "WebGL2 context live", pass: ev.webgl.includes("WebGL 2.0"), detail: ev.webgl },
    {
      name: "layer never self-disabled",
      pass: !ev.consoleWarns.some((w) => w.includes("render failed")),
      detail: ev.consoleWarns.join(" | ") || "no render-failed warn",
    },
    {
      name: "quad TRIANGLES draws issued",
      pass: triDraw > 0,
      detail: `${triDraw} draws (mode=TRIANGLES count>=6); all: ${ev.draws.length}`,
    },
    {
      name: "icon raster uploaded with non-zero alpha",
      pass: uploadAlpha > 0,
      detail: `texSubImage2D alpha>0 pixels total=${uploadAlpha}`,
    },
    {
      name: "atlas texture holds alpha (readback)",
      pass: (ev.atlasReadback?.alphaNonZero ?? 0) > 0,
      detail: JSON.stringify(ev.atlasReadback),
    },
    {
      name: "icon pixels visible on canvas",
      pass: (ev.canvasScan?.iconRed ?? 0) >= 4,
      detail: `${ev.canvasScan?.iconRed ?? 0} icon-red px (>=230,0,0) canvas-wide over ${ev.canvasScan?.samples ?? 0} frames (box: ${JSON.stringify(ev.iconPixels)})`,
    },
    {
      name: "leader-line pixels visible (control)",
      pass: (ev.linePixels?.red ?? 0) >= 1,
      detail: `${ev.linePixels?.red ?? 0} line px (r>=60) in ground→apex sweep over ${ev.linePixels?.samples ?? 0} frames (maxR=${ev.linePixels?.maxR ?? 0}, canvas-wide ${ev.canvasScan?.lineRed ?? 0})`,
    },
    {
      name: "no residual GL errors",
      pass: ev.glErrors.length === 0,
      detail: ev.glErrors.length ? `${ev.glErrors.length}× error ${ev.glErrors[0]} (see CALL ERROR lines)` : "clean",
    },
    {
      name: "instanced mesh draws issued (drawArraysInstanced, instances>0)",
      pass: ev.meshDraws.some((d) => d.mode === 4 && d.instances > 0 && d.count >= 6),
      detail: `${ev.meshDraws.filter((d) => d.instances > 0).length} instanced draws; all: ${JSON.stringify(ev.meshDraws.slice(0, 6))}`,
    },
    {
      name: "mesh program compiled + linked clean",
      pass:
        ev.shaders.some((s) => s.kind === "mesh/link" && s.ok) &&
        ev.shaders.filter((s) => s.kind.startsWith("mesh/compile")).length >= 2 &&
        !ev.shaders.some((s) => s.kind.startsWith("mesh/") && !s.ok),
      detail: JSON.stringify(ev.shaders.filter((s) => s.kind.startsWith("mesh/"))),
    },
    {
      name: "mesh pixels visible — altitude placement",
      pass: (ev.meshScan.alt?.orange ?? 0) >= 4,
      detail: `${ev.meshScan.alt?.orange ?? 0} orange px (r>=210,g<=180,b<=80) over ${ev.meshScan.alt?.samples ?? 0} frames`,
    },
    {
      name: "mesh pixels visible — surface placement",
      pass: (ev.meshScan.surf?.orange ?? 0) >= 4,
      detail: `${ev.meshScan.surf?.orange ?? 0} orange px over ${ev.meshScan.surf?.samples ?? 0} frames`,
    },
    {
      name: "hit-test projected cache populated",
      pass: ev.projected.length >= 2,
      detail: JSON.stringify(ev.projected),
    },
  ];
  return { checks };
}
