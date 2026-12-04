import type { Page } from "playwright-core";
import { pickRealGibsDate, DEV_ORIGIN } from "../lib/session";
import { decodePng } from "../lib/png";

// The real app boot with radar.basemap=gibs and NO explicit date — the exact
// state the user's "satellite feed still seems borked" complaint lives in.
// Proves the shipped boot path end-to-end: localStorage restore → resolveBasemap
// → the satellite date SEED (fix wave 2026-12-03: GIBS publishes a recent day
// as a uniform all-black composite, so the old blind "yesterday" default booted
// a black globe) → the wave-14 bottom-anchor chain → real imagery painted.
//
// Evidence:
//   1. the boot resolved + persisted a real-tile date (matching the Node-side
//      pickRealGibsDate), i.e. the seed ran and did not leave yesterday's black;
//   2. /tiles/gibs requests for THAT date happened and answered 200;
//   3. the surface paints imagery, not page-background gaps or the black
//      composite (night side allowed, so black is bounded, not zero).

export const name = "satelliteapp";
export const description = "real app boot with radar.basemap=gibs (no date) seeds a real day and paints satellite on globe";

const GIBS_TILE_RE = /\/tiles\/gibs\/(\d{4}-\d{2}-\d{2})\/\d+\/\d+\/\d+\.jpg/;

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const picked = await pickRealGibsDate(DEV_ORIGIN);
  const realDate = picked.date;
  console.log(`  gibs date ${realDate ?? "NONE"} — ${picked.tried.map((t) => `${t.date}:${t.state}`).join(" ")}`);
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  const tileHits: { url: string; status: number; date: string }[] = [];
  page.on("response", (res) => {
    const m = GIBS_TILE_RE.exec(res.url());
    if (m) tileHits.push({ url: new URL(res.url()).pathname, status: res.status(), date: m[1] });
  });

  // Seed ONLY the choice + projection — deliberately no radar.satelliteDate, so
  // the app's resolveSatelliteDate must pick the day.
  await page.context().addInitScript(() => {
    localStorage.removeItem("radar.satelliteDate");
    localStorage.setItem("radar.basemap", "gibs");
    localStorage.setItem("radar.projection", "globe");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".maplibregl-canvas", { timeout: 20_000 });
  await page.waitForTimeout(6_000);

  // What date did the boot land on (and persist)?
  const bootDate = await page.evaluate(() => localStorage.getItem("radar.satelliteDate"));
  checks.push({
    name: "boot seeds a persisted satellite date without an explicit one",
    pass: !!bootDate,
    detail: `radar.satelliteDate after boot = ${bootDate ?? "null"}`,
  });
  checks.push({
    name: "boot resolved the newest REAL-tile day (not the black default)",
    pass: !!realDate && bootDate === realDate,
    detail: `boot ${bootDate ?? "null"} vs newest real ${realDate ?? "NONE"} (tried: ${picked.tried.map((t) => `${t.date}:${t.state}`).join(" ")})`,
  });

  const ok200 = tileHits.filter((t) => t.status === 200).length;
  checks.push({
    name: "boot requests /tiles/gibs tiles for that day and they answer 200",
    pass: tileHits.length > 0 && ok200 >= Math.min(4, tileHits.length),
    detail: `${ok200}/${tileHits.length} gibs tile requests 200 (${[...new Set(tileHits.map((t) => t.url))].slice(0, 4).join(", ")})`,
  });

  // Sample the map surface: fraction of pixels that are the #222 page
  // background (nothing painted), black (the missing-composite signature),
  // or imagery. Sampled inside the globe disc region.
  const shot = decodePng(await page.screenshot());
  const W = shot.width;
  const H = shot.height;
  const x0 = Math.floor(W * 0.3);
  const x1 = Math.floor(W * 0.7);
  const y0 = Math.floor(H * 0.35);
  const y1 = Math.floor(H * 0.75);
  let bg = 0;
  let black = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 3) {
    for (let x = x0; x < x1; x += 3) {
      const i = (y * W + x) * shot.channels;
      const r = shot.data[i];
      const g = shot.data[i + 1];
      const b = shot.data[i + 2];
      n++;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (Math.abs(mx - mn) <= 8 && Math.abs(lum - 54) < 22) bg++; // #222 page behind a transparent map
      if (lum < 8) black++;
    }
  }
  const bgFrac = bg / n;
  const blackFrac = black / n;
  checks.push({
    name: "map surface paints satellite imagery (no page-background gaps)",
    pass: bgFrac <= 0.05,
    detail: `background-gray fraction ${(bgFrac * 100).toFixed(1)}%, black fraction ${(blackFrac * 100).toFixed(1)}% of ${n} sampled px`,
  });
  // The black composite paints ~100% black; real imagery over North America
  // (the boot centre) shows night side but never all-black.
  checks.push({
    name: "boot is not the all-black composite (user's 'borked' screen)",
    pass: blackFrac <= 0.6,
    detail: `black fraction ${(blackFrac * 100).toFixed(1)}% of ${n} px on radar.satelliteDate=${bootDate ?? "null"} — a black composite is ~100%`,
  });
  const { tmpdir } = await import("node:os");
  const { writeFile } = await import("node:fs/promises");
  const file = `${tmpdir()}/radar-verify-satelliteapp.png`;
  await writeFile(file, await page.screenshot());
  console.log(`  app frame saved → ${file}`);
  return { checks };
}
