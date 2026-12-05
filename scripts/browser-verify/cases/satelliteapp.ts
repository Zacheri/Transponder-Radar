import type { Page } from "playwright-core";
import { pickRealGibsDate, pageDarknessOf, DEV_ORIGIN } from "../lib/session";
import { decodePng } from "../lib/png";

// The real app boot with radar.basemap=gibs and NO explicit date — the exact
// state the user's "satellite feed still seems borked" complaint lives in.
// Proves the shipped boot path end-to-end: localStorage restore → resolveBasemap
// → the satellite date SEED (fix wave 2026-12-03: GIBS publishes a recent day
// as a uniform all-black composite, so the old blind "yesterday" default booted
// a black globe) → the wave-14 bottom-anchor chain → real imagery painted.
//
// Fix wave 2026-12-04 adds two more boots (init scripts stack: the LAST one
// setting a key wins each reload):
//   (b) stale-page: radar.satelliteDate = a date whose tiles are missing/
//       uniform, provenance marker absent (an old build's stored default) →
//       the boot heal probes the effective date, re-resolves to the newest
//       real day, seed-marker records it, and the surface paints imagery.
//   (c) explicit pick of that same bad day (marker = "" sentinel) →
//       fix wave 2026-12-05 matrix: MISSING → heals anyway (a 404 field is
//       not renderable), the wish moves to radar.satelliteDateWanted and the
//       label names both days; UNIFORM → kept (it renders), the label says
//       no-imagery and a "Use <newest real day>" button offers one-click out.
//
// Evidence:
//   1. the boot resolved + persisted a real-tile date (matching the Node-side
//      pickRealGibsDate), i.e. the seed ran and did not leave yesterday's black;
//   2. /tiles/gibs requests for THAT date happened and answered 200;
//   3. the surface paints imagery, not page-background gaps or the black
//      composite (night side allowed, so black is bounded, not zero).

export const name = "satelliteapp";
export const description =
  "real app boot with radar.basemap=gibs: seed, stale-date heal, and the explicit-pick matrix (missing heals + wish, uniform keeps + one-click switch)";

const GIBS_TILE_RE = /\/tiles\/gibs\/(\d{4}-\d{2}-\d{2})\/\d+\/\d+\/\d+\.jpg/;

// Fraction of the globe-disc sample that is page background (#222, nothing
// painted) or black (the missing-composite signature).
async function sampleSurface(page: Page): Promise<{ bgFrac: number; blackFrac: number; n: number }> {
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
  return { bgFrac: bg / n, blackFrac: black / n, n };
}

const BOOT_WAIT_MS = 6_000;

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const picked = await pickRealGibsDate(DEV_ORIGIN, 7, new Date(), pageDarknessOf(page));
  const realDate = picked.date;
  console.log(`  gibs date ${realDate ?? "NONE"} — ${picked.tried.map((t) => `${t.date}:${t.state}`).join(" ")}`);
  const checks: { name: string; pass: boolean; detail: string }[] = [];
  // Newest day the Node-side walk saw as missing/uniform — the stale/stuck
  // date for boots 2 and 3 (fallback: today, whose composite never exists
  // earlier in the UTC day).
  const badDate = picked.tried.find((t) => t.state !== "real")?.date ?? new Date().toISOString().slice(0, 10);

  const tileHits: { url: string; status: number; date: string }[] = [];
  page.on("response", (res) => {
    const m = GIBS_TILE_RE.exec(res.url());
    if (m) tileHits.push({ url: new URL(res.url()).pathname, status: res.status(), date: m[1] });
  });

  // --- boot 1: choice + projection only, NO radar.satelliteDate, so the
  // app's resolveSatelliteDate must pick the day.
  await page.context().addInitScript(() => {
    localStorage.removeItem("radar.satelliteDate");
    localStorage.removeItem("radar.satelliteDateSeeded");
    localStorage.setItem("radar.basemap", "gibs");
    localStorage.setItem("radar.projection", "globe");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".maplibregl-canvas", { timeout: 20_000 });
  await page.waitForTimeout(BOOT_WAIT_MS);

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

  const s1 = await sampleSurface(page);
  checks.push({
    name: "map surface paints satellite imagery (no page-background gaps)",
    pass: s1.bgFrac <= 0.05,
    detail: `background-gray fraction ${(s1.bgFrac * 100).toFixed(1)}%, black fraction ${(s1.blackFrac * 100).toFixed(1)}% of ${s1.n} sampled px`,
  });
  // The black composite paints ~100% black; real imagery over North America
  // (the boot centre) shows night side but never all-black.
  checks.push({
    name: "boot is not the all-black composite (user's 'borked' screen)",
    pass: s1.blackFrac <= 0.6,
    detail: `black fraction ${(s1.blackFrac * 100).toFixed(1)}% of ${s1.n} px on radar.satelliteDate=${bootDate ?? "null"} — a black composite is ~100%`,
  });
  // A real-date boot carries no hint on the settings date row.
  const label1 = await readDateLabel(page);
  checks.push({
    name: "a real-date boot leaves the date row unhinted",
    pass: label1 === "Satellite date",
    detail: `date label = ${JSON.stringify(label1)}`,
  });
  const { tmpdir } = await import("node:os");
  const { writeFile } = await import("node:fs/promises");
  const file = `${tmpdir()}/radar-verify-satelliteapp.png`;
  await writeFile(file, await page.screenshot());
  console.log(`  app frame saved → ${file}`);

  // --- boot 2 (stale-page trap): the user's stuck state — a stored date the
  // CURRENT build would never pick (missing/uniform tiles), provenance
  // marker absent. The heal must re-resolve and seed-marker the new day.
  await page.context().addInitScript((d: string) => {
    localStorage.setItem("radar.satelliteDate", d);
    localStorage.removeItem("radar.satelliteDateSeeded");
    localStorage.setItem("radar.basemap", "gibs");
    localStorage.setItem("radar.projection", "globe");
  }, badDate);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".maplibregl-canvas", { timeout: 20_000 });
  await page.waitForTimeout(BOOT_WAIT_MS);

  const healed = await page.evaluate(() => ({
    date: localStorage.getItem("radar.satelliteDate"),
    marker: localStorage.getItem("radar.satelliteDateSeeded"),
  }));
  checks.push({
    name: "stale stored date heals to the newest real day with a seed marker",
    pass: !!realDate && healed.date === realDate && healed.marker === realDate,
    detail: `stored ${badDate} (bad) → date ${healed.date ?? "null"} marker ${healed.marker ?? "null"} (expect ${realDate ?? "NONE"})`,
  });
  checks.push({
    name: "the boot probed the stale date before swapping",
    pass: tileHits.some((t) => t.date === badDate),
    detail: `gibs requests for ${badDate}: ${tileHits.filter((t) => t.date === badDate).length}`,
  });
  const s2 = await sampleSurface(page);
  checks.push({
    name: "the healed boot paints non-uniform imagery (not the black composite)",
    pass: s2.bgFrac <= 0.05 && s2.blackFrac <= 0.6,
    detail: `bg ${(s2.bgFrac * 100).toFixed(1)}%, black ${(s2.blackFrac * 100).toFixed(1)}% of ${s2.n} px`,
  });

  // --- boot 3 (explicit bad pick, fix wave 2026-12-05): the SAME bad date
  // with the cleared-marker sentinel. A MISSING day (404/502 everywhere)
  // renders nothing, so it heals: storage moves to the newest real day, the
  // seed marker records it, the wish lands in radar.satelliteDateWanted, and
  // the date row names both days. A UNIFORM day does render, so it stays with
  // the no-imagery label plus the one-click "Use <real>" button.
  const badState = picked.tried.find((t) => t.date === badDate)?.state;
  await page.context().addInitScript((d: string) => {
    localStorage.setItem("radar.satelliteDate", d);
    localStorage.setItem("radar.satelliteDateSeeded", "");
    localStorage.setItem("radar.basemap", "gibs");
    localStorage.setItem("radar.projection", "globe");
    localStorage.removeItem("radar.satelliteDateWanted");
  }, badDate);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".maplibregl-canvas", { timeout: 20_000 });
  await page.waitForTimeout(BOOT_WAIT_MS);

  const explicit = await page.evaluate(() => ({
    date: localStorage.getItem("radar.satelliteDate"),
    marker: localStorage.getItem("radar.satelliteDateSeeded"),
    wanted: localStorage.getItem("radar.satelliteDateWanted"),
  }));
  if (badState === "uniform") {
    checks.push({
      name: "an explicit UNIFORM pick is kept with a one-click switch offered",
      pass: explicit.date === badDate && explicit.marker === "",
      detail: `date ${explicit.date ?? "null"} marker ${JSON.stringify(explicit.marker ?? null)} (expect ${badDate} / "")`,
    });
    const label3 = await readDateLabel(page);
    checks.push({
      name: "the uniform pick labels the date row no-imagery",
      pass: label3 === "Satellite date (no imagery for this date)",
      detail: `date label = ${JSON.stringify(label3)}`,
    });
    const useText = await readUseButton(page);
    checks.push({
      name: "the placeholder hint offers the newest real day at one click",
      pass: useText === `Use ${realDate}`,
      detail: `Use button = ${JSON.stringify(useText)} (expect "Use ${realDate ?? "NONE"}")`,
    });
  } else {
    // missing (the standing live state 2026-12-05: recent days 404): the heal
    // must swap, remember the wish, and label honestly.
    checks.push({
      name: "an explicit MISSING pick heals to the newest real day, wish remembered",
      pass: !!realDate && explicit.date === realDate && explicit.marker === realDate && explicit.wanted === badDate,
      detail: `stored ${badDate} (missing) → date ${explicit.date ?? "null"} marker ${explicit.marker ?? "null"} wanted ${explicit.wanted ?? "null"} (expect ${realDate ?? "NONE"} / ${realDate ?? "NONE"} / ${badDate})`,
    });
    const label3 = await readDateLabel(page);
    checks.push({
      name: "the switched boot names the lost wish and the shown day",
      pass: label3 === `Satellite date (${badDate} has no imagery — showing ${realDate})`,
      detail: `date label = ${JSON.stringify(label3)}`,
    });
    const s3 = await sampleSurface(page);
    checks.push({
      name: "the switched boot paints real imagery, not a 404 field",
      pass: s3.bgFrac <= 0.05 && s3.blackFrac <= 0.6,
      detail: `bg ${(s3.bgFrac * 100).toFixed(1)}%, black ${(s3.blackFrac * 100).toFixed(1)}% of ${s3.n} px`,
    });
  }
  return { checks };
}

// Gear → Map tab → the placeholder hint's one-click button text (null when absent).
async function readUseButton(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    (document.querySelector(".map-control-settings") as HTMLElement | null)?.click();
    (document.querySelector("#settings-tab-map") as HTMLElement | null)?.click();
    const btn = [...document.querySelectorAll<HTMLButtonElement>(".settings-date-btn")].find(
      (b) => !b.hidden && (b.textContent ?? "").startsWith("Use "),
    );
    return btn?.textContent ?? null;
  });
}

// Gear → Map tab → the satellite-date row's label text (null when missing).
async function readDateLabel(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    (document.querySelector(".map-control-settings") as HTMLElement | null)?.click();
    (document.querySelector("#settings-tab-map") as HTMLElement | null)?.click();
    const label = [...document.querySelectorAll(".settings-row label")].find((l) =>
      (l.textContent ?? "").startsWith("Satellite date"),
    );
    return label?.textContent ?? null;
  });
}
