import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";
import type { Evidence } from "../pages/sizeorder.page";

// Bug wave 2026-12-03: the attitude-orientation wave (98ff967) baked icon
// corner offsets as CONSTANT world meters derived from `worldMetersPerPx`,
// which is NOT the globe camera's px/m (the sphere is scaled
// worldSize/(2π·cos centerLat) and latitude-corrected) — icons landed too
// large, "random sizes" across the map, and world-space quads with depth
// WRITE intersect like sheets of paper. This case pins: sizes track the 2D
// craft-icons curve at retina dpr, the layer's own projection mirror is the
// scale the render follows (and `worldMetersPerPx` is not), center and
// offset craft agree on size, overlaps render as clean painter order, and
// far-side craft stay behind the globe.

export const name = "sizeorder";
export const description = "3D icon sizes follow the 2D curve across zooms; clean overlap order; far-side occlusion";
export const dpr = 1; // retina sizing verified via CSS-px math; buffer capture is reliable at dpr 1

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/sizeorder.page.ts", null);
  if (ev.canvasPng) {
    const { tmpdir } = await import("node:os");
    const file = `${tmpdir()}/radar-verify-sizeorder.png`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, Buffer.from(ev.canvasPng.split(",")[1] ?? "", "base64"));
    console.log(`  canvas frame saved → ${file}`);
    delete ev.canvasPng;
  }
  console.log(`  dpr ${ev.dpr}; sizes ${JSON.stringify(ev.sizes)}`);
  console.log(`  positions ${JSON.stringify(ev.positions)}`);
  console.log(`  aspect ${JSON.stringify(ev.aspect)}`);
  console.log(`  overlap ${JSON.stringify(ev.overlap)}`);
  console.log(`  far-side ${JSON.stringify(ev.farSide)}`);
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);

  const checks: { name: string; pass: boolean; detail: string }[] = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
    {
      name: "layer never self-disabled",
      pass: !ev.consoleWarns.some((w) => w.includes("render failed")),
      detail: ev.consoleWarns.join(" | ") || "no render-failed warn",
    },
  ];

  // 1. SIZE: drawn cloud edge within ±12% of the 2D-intended CSS px, per zoom.
  for (const s of ev.sizes) {
    checks.push({
      name: `icon size matches the 2D curve at z${s.zoom}`,
      pass: s.px >= s.want * 0.88 && s.px <= s.want * 1.12,
      detail: `dpr${ev.dpr}: drawn ${s.px.toFixed(1)} px vs 2D ${s.want.toFixed(1)} px (${((s.px / s.want) * 100).toFixed(0)}%)`,
    });
  }
  // 2. MIRROR: the pre-fix bake scale (worldMetersPerPx — the nominal
  // 256·2^z span) is NOT the globe camera's real scale: it OVERESTATES
  // meters-per-px (so icons baked from it drew that multiple too large), and
  // the error GROWS with zoom — exactly the "random sizes, most too large,
  // different than 2D" report. The projection mirror (independent of the fix)
  // measures the true scale.
  for (const s of ev.sizes) {
    const over = s.nominalOverestimate;
    checks.push({
      name: `nominal span overstates the camera scale at z${s.zoom} (the bug)`,
      pass: over > 1.5 && over < 6,
      detail: `nominal ${s.nominalMetersPerPx.toExponential(3)} vs camera ${s.cameraMetersPerPx.toExponential(3)} m/px → ${over.toFixed(2)}× too large (camera ${s.mirrorPxPerMeter.toExponential(3)} px/m)`,
    });
  }
  // 3. POSITION: center vs offset craft draw the same size (the "random sizes
  // across the map" symptom — the pre-fix constant-meter bake scaled icons by
  // the camera-invariant nominal span, so a craft away from center drifted).
  // The ticket's bar is constant screen size within ±40%.
  if (ev.positions) {
    const p = ev.positions;
    checks.push({
      name: "center and offset craft draw the same size (no position spread)",
      pass: Math.abs(p.centerPx / p.offsetPx - 1) <= 0.4,
      detail: `center ${p.centerPx.toFixed(1)} px vs offset ${p.offsetPx.toFixed(1)} px (${(p.centerPx / p.offsetPx).toFixed(2)}×)`,
    });
  } else {
    checks.push({ name: "center and offset craft draw the same size", pass: false, detail: "no measurement" });
  }
  // 4. ASPECT: cloud aspect matches the registered art (±30%).
  checks.push({
    name: "cloud aspect matches the registered art (1:6 bar, ±30%)",
    pass: !!ev.aspect && ev.aspect.n > 20 && Math.abs(ev.aspect.h / ev.aspect.w - 6) <= 1.8,
    detail: ev.aspect ? `${ev.aspect.w}×${ev.aspect.h} (${ev.aspect.n} px), h/w ${(ev.aspect.h / ev.aspect.w).toFixed(2)} vs art 6.0` : "no arrow cloud",
  });
  // 5. ORDER: intersecting tilted quads resolve as clean painter order.
  checks.push({
    name: "overlapping icons render clean painter order (no interleaving)",
    pass:
      !!ev.overlap &&
      ev.overlap.redPx > 100 &&
      ev.overlap.bluePx > 100 &&
      ev.overlap.pepper === 0 &&
      ev.overlap.rowTransitions <= 2,
    detail: ev.overlap
      ? `red ${ev.overlap.redPx}, blue ${ev.overlap.bluePx}, boundary ${ev.overlap.boundaryAdj}, pepper ${ev.overlap.pepper}, row transitions ${ev.overlap.rowTransitions}, blue-over-red ${ev.overlap.blueOverRed}`
      : "no overlap measurement",
  });
  // 6. OCCLUSION: far-side craft stays behind the sphere.
  checks.push({
    name: "far-side craft does not punch through the globe",
    pass: ev.farSide.farPurplePx >= 0 && ev.farSide.farPurplePx <= 25,
    detail: `${ev.farSide.farPurplePx} purple px on canvas`,
  });
  return { checks };
}
