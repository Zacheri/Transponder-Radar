import type { Page } from "playwright-core";
import { runPageModule, pickRealGibsDate, pageDarknessOf, DEV_ORIGIN } from "../lib/session";
import type { Evidence, CondResult } from "../pages/satellite.page";

// Bug wave 2026-12-03 ("satellite feed still seems borked"): proves the
// client side — the app's own gibsStyle()/satelliteStyle() rendered on globe
// through the real /tiles/gibs route — and separates the three failure
// shapes with real numbers: raster gaps on globe (opaqueFrac), the black
// upstream composite (brightFrac), and the blend stack. Tile dates are
// picked Node-side from days with verified non-uniform tiles, so an upstream
// black day reports itself instead of failing the case.

export const name = "satellite";
export const description = "gibs satellite raster renders on globe at z1–z4 (+pitch, +blend), real tiles";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  // Centre-view ([-98,40]) z3/z4 tiles: this case renders down to z4, and
  // GIBS publication is progressive per zoom — the pick must prove those
  // tiles too (pure-black placeholders measured live 2026-12-04).
  const picked = await pickRealGibsDate(DEV_ORIGIN, 7, new Date(), pageDarknessOf(page), [
    "3/1/2",
    "3/1/3",
    "4/3/5",
    "4/2/6",
  ]);
  console.log(`  gibs date ${picked.date ?? "NONE"} — ${picked.tried.map((t) => `${t.date}:${t.state}`).join(" ")}`);
  if (!picked.date) {
    return {
      checks: [
        {
          name: "a GIBS date with real tiles is reachable through /tiles/gibs",
          pass: false,
          detail: `no real-tile date in the last 7 days — ${picked.tried.map((t) => `${t.date}(${t.state})`).join(", ")} (upstream data problem, not a client bug)`,
        },
      ],
    };
  }

  const conditions = [
    { name: "z1-p0", zoom: 1, pitch: 0, blend: 100 },
    { name: "z2-p0", zoom: 2, pitch: 0, blend: 100 },
    { name: "z3-p0", zoom: 3, pitch: 0, blend: 100 },
    { name: "z4-p0", zoom: 4, pitch: 0, blend: 100 },
    { name: "z2-p45", zoom: 2, pitch: 45, blend: 100 },
    { name: "z2-blend60", zoom: 2, pitch: 0, blend: 60 },
  ];
  const ev = await runPageModule<Evidence>(
    page,
    "/scripts/browser-verify/pages/satellite.page.ts",
    { date: picked.date, conditions },
  );
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);
  for (const r of ev.results) {
    console.log(
      `  ${r.name}: center{op ${r.center.opaqueFrac.toFixed(3)} br ${r.center.brightFrac.toFixed(3)} luma ${r.center.meanLuma.toFixed(0)}} upper{op ${r.upper.opaqueFrac.toFixed(3)} br ${r.upper.brightFrac.toFixed(3)}} op=${String(r.rasterOpacity)} carto=${r.cartoSource}`,
    );
  }
  const png = ev.results.find((r) => r.png)?.png;
  if (png) {
    const { tmpdir } = await import("node:os");
    const file = `${tmpdir()}/radar-verify-satellite.png`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, Buffer.from(png.split(",")[1] ?? "", "base64"));
    console.log(`  canvas frame saved → ${file}`);
  }

  const byName = (n: string): CondResult | undefined => ev.results.find((r) => r.name === n);
  const checks: { name: string; pass: boolean; detail: string }[] = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
  ];
  // Coverage (opaqueFrac) proves the raster mosaic has no gaps; brightness
  // (brightFrac, non-black of the covered px) proves it is real imagery, not
  // the uniform all-black composite. Real daytime true-color lands ~0.82–0.92
  // (deep ocean is legitimately dark); the black composite is ~0, so 0.7 is a
  // wide honest margin that still catches the bug.
  for (const c of [
    { name: "z1-p0", br: 0.7 },
    { name: "z2-p0", br: 0.7 },
    { name: "z3-p0", br: 0.7 },
    { name: "z4-p0", br: 0.7 },
  ]) {
    const r = byName(c.name);
    checks.push({
      name: `globe raster fills the daytime center at ${c.name} (coverage ≥ 0.95, non-black ≥ ${c.br})`,
      pass: !!r && r.center.opaqueFrac >= 0.95 && r.center.brightFrac >= c.br,
      detail: r
        ? `opaque ${r.center.opaqueFrac.toFixed(3)}, bright ${r.center.brightFrac.toFixed(3)}, mean luma ${r.center.meanLuma.toFixed(0)} — if opaque is low the raster mosaic has gaps; if bright is ~0 the composite is black`
        : "no result",
    });
  }
  {
    const r = byName("z2-p45");
    checks.push({
      name: "globe raster fills under 45° pitch (center coverage ≥ 0.9)",
      pass: !!r && r.center.opaqueFrac >= 0.9 && r.center.brightFrac >= 0.7,
      detail: r ? `center op ${r.center.opaqueFrac.toFixed(3)} br ${r.center.brightFrac.toFixed(3)}; upper band op ${r.upper.opaqueFrac.toFixed(3)} br ${r.upper.brightFrac.toFixed(3)}` : "no result",
    });
  }
  {
    const r = byName("z2-blend60");
    checks.push({
      name: "blend 60 stacks satellite at 0.6 opacity over the carto base",
      pass:
        !!r &&
        Number(r.rasterOpacity) === 0.6 &&
        r.cartoSource &&
        r.center.opaqueFrac >= 0.95 &&
        r.center.brightFrac >= 0.7,
      detail: r
        ? `raster-opacity ${String(r.rasterOpacity)}, carto source ${r.cartoSource}, center op ${r.center.opaqueFrac.toFixed(3)} br ${r.center.brightFrac.toFixed(3)}`
        : "no result",
    });
  }
  return { checks };
}
