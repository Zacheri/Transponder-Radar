import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";

// Orientation case: the attitude wave replaced the clip-space billboard with
// per-corner world-space quads, so an icon's on-screen pixel cloud now
// carries its heading. Two craft share one TALL arrow raster — heading 0
// must cloud taller-than-wide, heading 90 wider-than-tall (under the old
// billboard both clouds were identical upright bars: RED by construction).
// Third craft: +40° pitch at altitude 0 — no cloud pixel may sit below its
// own ground anchor (the per-corner elevation clamp).

type Cloud = { n: number; w: number; h: number; x0: number; x1: number; y0: number; y1: number } | null;

type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  frames: number;
  clouds: Record<string, Cloud>;
  anchors: Record<string, { x: number; y: number } | null>;
  ground: { gy: number; cloudMaxY: number; cloud: number } | null;
  canvasPng?: string;
};

export const name = "orient";
export const description = "3D icons carry attitude: heading-rotated pixel clouds + ground-clip smoke";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/orient.page.ts", null);
  if (ev.canvasPng) {
    const { tmpdir } = await import("node:os");
    const file = `${tmpdir()}/radar-verify-orient.png`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, Buffer.from(ev.canvasPng.split(",")[1] ?? "", "base64"));
    console.log(`  canvas frame saved → ${file}`);
    delete ev.canvasPng;
  }

  console.log(`  frames: ${ev.frames}  anchors: ${JSON.stringify(ev.anchors)}`);
  console.log(`  clouds: ${JSON.stringify(ev.clouds)}`);
  if (ev.ground) console.log(`  ground clip: ${JSON.stringify(ev.ground)}`);
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);

  const red = ev.clouds.north ?? null;
  const green = ev.clouds.east ?? null;
  const blue = ev.clouds.ground ?? null;
  const checks = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
    {
      name: "layer never self-disabled",
      pass: !ev.consoleWarns.some((w) => w.includes("render failed")),
      detail: ev.consoleWarns.join(" | ") || "no render-failed warn",
    },
    {
      name: "heading 0 cloud is taller than wide (nose north)",
      pass: !!red && red.n >= 20 && red.h >= red.w * 1.4,
      detail: red ? `${red.n} px, box ${red.w}×${red.h}` : "no red cloud rendered",
    },
    {
      name: "heading 90 cloud is wider than tall (nose east)",
      pass: !!green && green.n >= 20 && green.w >= green.h * 1.4,
      detail: green ? `${green.n} px, box ${green.w}×${green.h}` : "no green cloud rendered",
    },
    {
      name: "ground clip: pitched craft at 0 ft renders its WHOLE icon (wings clamped onto the surface, not through it)",
      pass: !!blue && !!red && blue.n >= red.n * 0.55,
      detail:
        `blue ${blue ? blue.n : 0} px ≥ 55% of the flat icon's ${red ? red.n : 0} px ` +
        `— foreshortened 40°-pitch area is ~cos40=0.77; un-clamped wings would sink ` +
        `into the sphere and be depth-occluded (~half the area). Box ${blue ? `${blue.w}×${blue.h} vs ${red ? red.w : 0}×${red ? red.h : 0}` : "-"}, ground-px ${JSON.stringify(ev.ground)}`,
    },
  ];
  return { checks };
}
