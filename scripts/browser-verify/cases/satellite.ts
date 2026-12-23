import type { Page } from "playwright-core";
import {
  runPageModule,
  pickRealGibsDate,
  probeSatProductDate,
  pageDarknessOf,
  SAT_HARNESS_PRODUCTS,
  DEV_ORIGIN,
} from "../lib/session";
import type { Evidence, CondResult } from "../pages/satellite.page";

// Bug wave 2026-12-03 ("satellite feed still seems borked"): proves the
// client side — the app's own gibsStyle()/satelliteStyle() rendered on globe
// through the real /tiles route — and separates the three failure shapes with
// real numbers: raster gaps on globe (opaqueFrac), the black upstream
// composite (brightFrac), and the blend stack. Wave 21 (2026-12-07) makes the
// sweep PER-PRODUCT: NASA ingest gaps hit products independently (measured:
// Terra 404 for 12-05..07 while Aqua/NOAA20 served the SAME days), so every
// (product, date) in the 7-day window is probed, the table is printed, the
// gate is at least one REAL pair, and the render runs on the winning product.

export const name = "satellite";
export const description =
  "gibs satellite raster renders on globe at z1–z4 (+pitch, +blend): per-product sweep, real tiles";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  // Centre-view ([-98,40]) z3/z4 tiles: this case renders down to z4, and
  // GIBS publication is progressive per zoom — the pick must prove those
  // tiles too (pure-black placeholders measured live 2026-12-04; a same-day
  // Aqua straggler 4/3/6 placeholder measured 2026-12-07).
  const darkness = pageDarknessOf(page);
  const extra = ["3/1/2", "3/1/3", "4/3/5", "4/2/6"];
  const picked = await pickRealGibsDate(DEV_ORIGIN, 7, new Date(), darkness, extra);
  // Complete the sweep table: pairs older than the win (the pick walk stopped
  // at the first real) so the print shows WHY the win landed where it did.
  const table: { product: string; date: string; state: string }[] = [...picked.tried];
  if (picked.date) {
    const winDay = Date.parse(`${picked.date}T00:00:00Z`);
    const done = new Set(table.map((r) => `${r.product}/${r.date}`));
    for (let back = 0; back <= 7; back++) {
      const d = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
      if (Date.parse(`${d}T00:00:00Z`) >= winDay) continue;
      for (const product of SAT_HARNESS_PRODUCTS) {
        if (done.has(`${product}/${d}`)) continue;
        table.push({ product, date: d, state: await probeSatProductDate(DEV_ORIGIN, product, d, darkness, extra) });
      }
    }
  }
  const rows = new Map(table.map((r) => [`${r.date} ${r.product}`, r.state]));
  const dates = [...new Set(table.map((r) => r.date))].sort().reverse();
  console.log(`  sweep: ${dates.length} UTC days × ${SAT_HARNESS_PRODUCTS.length} products (priority aqua→noaa20→terra)`);
  console.log(`  date       ${SAT_HARNESS_PRODUCTS.map((p) => p.padEnd(12)).join("")}`);
  for (const d of dates)
    console.log(`  ${d}  ${SAT_HARNESS_PRODUCTS.map((p) => String(rows.get(`${d} ${p}`) ?? "—").padEnd(12)).join("")}`);
  console.log(`  WIN: ${picked.product ?? "none"} ${picked.date ?? "—"}`);
  if (!picked.date) {
    return {
      checks: [
        {
          name: "at least one (product, date) has real tiles through /tiles/<product>",
          pass: false,
          detail: `no real-tile pair in the last 7 days on any product (see table) — upstream data problem, not a client bug`,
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
    { date: picked.date, product: picked.product, conditions },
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
    // Wave-22 rework (9b21182, pinned in test/basemap.test.ts): the satellite
    // raster keeps FULL brightness — the old alpha-over-carto-base contract
    // this check used to pin is dead. <100 now stacks the transparent roads
    // (esri-roads, wave 27) + labels (carto-labels) references at (100−blend)
    // under/over the imagery, and there is no carto base source at all.
    const stacked = (x: unknown) => Number(x) === 0.4;
    checks.push({
      name: "blend 60 keeps satellite at full brightness with roads+labels overlays at 0.4",
      pass:
        !!r &&
        (r.rasterOpacity === undefined || Number(r.rasterOpacity) === 1) &&
        !r.cartoSource &&
        (r.sources ?? []).includes("esri-roads") &&
        (r.sources ?? []).includes("carto-labels") &&
        stacked(r.roadsOpacity) &&
        stacked(r.labelsOpacity) &&
        r.center.opaqueFrac >= 0.95 &&
        r.center.brightFrac >= 0.7,
      detail: r
        ? `raster-opacity ${String(r.rasterOpacity)}, carto base ${String(r.cartoSource)}, roads ${String(r.roadsOpacity)}, labels ${String(r.labelsOpacity)}, sources [${(r.sources ?? []).join(",")}], center op ${r.center.opaqueFrac.toFixed(3)} br ${r.center.brightFrac.toFixed(3)}`
        : "no result",
    });
  }
  return { checks };
}
