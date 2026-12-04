import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";

// `walls` gate case: translucent section/hot-zone walls must never erase the
// pixels of craft or trails behind the near wall face (tilted globe, both
// air-3d modes). The in-page module finds a camera where the section box's
// near wall provably covers both craft (projection membership, not
// eyeballing), then counts channel-dominance pixel clouds at end-of-render.
// RED before the fix: fill-extrusion's depth-only prepass ran at the walls'
// old style-order position BELOW the craft layers (LEQUAL ReadWrite) — the
// lifted craft and trail were depth-cut (red/green/trail clouds vanish to
// ~0 px). GREEN after: walls paint at the style top — clouds present through
// the tint, bands still visible.

type PhaseCounts = {
  redPx: number;
  greenPx: number;
  trailPx: number;
  trailInBandPx: number;
  cyanPx: number;
  magentaPx: number;
  frames: number;
};

type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  camera: { centerLat: number; zoom: number; pitch: number } | null;
  quad: { x: number; y: number }[] | null;
  craftInQuad: { red: boolean; green: boolean };
  trailVertsInBand: number;
  quadAreaPx: number;
  sweep: string[];
  phaseA: PhaseCounts | null;
  phaseB: PhaseCounts | null;
  pngA?: string;
  pngB?: string;
};

export const name = "walls";
export const description = "section/hot-zone walls never occlude craft or trails (globe, pitch 45°)";

const fmt = (p: PhaseCounts | null): string =>
  p
    ? `red=${p.redPx} green=${p.greenPx} trail=${p.trailPx} trailInBand=${p.trailInBandPx} cyan=${p.cyanPx} magenta=${p.magentaPx} frames=${p.frames}`
    : "(none)";

async function savePng(data: string | undefined, label: string): Promise<void> {
  if (!data) return;
  const { tmpdir } = await import("node:os");
  const { writeFile } = await import("node:fs/promises");
  const file = `${tmpdir()}/radar-verify-walls-${label}.png`;
  await writeFile(file, Buffer.from(data.split(",")[1] ?? "", "base64"));
  console.log(`  canvas frame (${label}) saved → ${file}`);
}

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/walls.page.ts", null);
  await savePng(ev.pngA, "air3d-on");
  await savePng(ev.pngB, "air3d-off");
  delete ev.pngA;
  delete ev.pngB;

  console.log(`  camera: ${JSON.stringify(ev.camera)}  quadArea=${Math.round(ev.quadAreaPx)}px²`);
  console.log(`  sweep: ${ev.sweep.join(" | ")}`);
  console.log(`  craftInBand: ${JSON.stringify(ev.craftInQuad)} trailVertsInBand=${ev.trailVertsInBand}`);
  console.log(`  phaseA (air-3d ON): ${fmt(ev.phaseA)}`);
  console.log(`  phaseB (air-3d OFF): ${fmt(ev.phaseB)}`);
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);

  const a = ev.phaseA;
  const b = ev.phaseB;
  const checks = [
    {
      name: "case executed in-page",
      pass: ev.ok && ev.errors.length === 0,
      detail: ev.errors.join(" | ") || "ok",
    },
    {
      name: "occluding camera found (wall band provably covers craft + trail)",
      pass: ev.camera != null && ev.craftInQuad.red && ev.craftInQuad.green && ev.trailVertsInBand >= 2,
      detail: `camera=${JSON.stringify(ev.camera)} craftInBand=${JSON.stringify(ev.craftInQuad)} trailVertsInBand=${ev.trailVertsInBand} quadArea=${Math.round(ev.quadAreaPx)}`,
    },
    {
      name: "3D ON: both craft icon clouds visible behind the near wall",
      pass: (a?.redPx ?? 0) >= 25 && (a?.greenPx ?? 0) >= 25,
      detail: `A: ${fmt(a)} (thresholds red/green ≥25 px)`,
    },
    {
      name: "3D ON: trail pixels present behind the near wall",
      pass: (a?.trailInBandPx ?? 0) >= 5,
      detail: `A trailInBand=${a?.trailInBandPx ?? 0} trail=${a?.trailPx ?? 0} (≥5)`,
    },
    {
      name: "3D ON: wall bands still visibly render",
      pass: (a?.cyanPx ?? 0) >= 30 && (a?.magentaPx ?? 0) >= 20,
      detail: `A cyan=${a?.cyanPx ?? 0} (≥30) magenta=${a?.magentaPx ?? 0} (≥20)`,
    },
    {
      name: "2D: craft icons + trail visible with walls on",
      pass: (b?.redPx ?? 0) >= 25 && (b?.greenPx ?? 0) >= 25 && (b?.trailPx ?? 0) >= 10,
      detail: `B: ${fmt(b)}`,
    },
    {
      name: "2D: wall bands still visibly render",
      pass: (b?.cyanPx ?? 0) >= 30 && (b?.magentaPx ?? 0) >= 20,
      detail: `B cyan=${b?.cyanPx ?? 0} magenta=${b?.magentaPx ?? 0}`,
    },
    {
      name: "no render failure or page errors",
      pass: !ev.consoleWarns.some((w) => w.includes("render failed")) && ev.errors.length === 0,
      detail: ev.consoleWarns.join(" | ") || "clean",
    },
  ];
  return { checks };
}
