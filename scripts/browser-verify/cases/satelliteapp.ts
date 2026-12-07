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
//   (d) the RUNTIME trap (fix wave 2026-12-05 watchdog): boot healthy, then
//       pin storage + the live source to a missing day IN PLACE (no reload —
//       what the pre-heal build left behind) and poke: the tile-error
//       watchdog must re-heal the source by itself within seconds.
//       Fix wave 2026-12-07 extends this episode: the swap must be ONE clean
//       date change (the old date goes silent for 10 s, no ?rev= churn — the
//       mid-error re-serves crashed Firefox's raster renderer), the served
//       day must answer 200 at the probe's z4 samples, and no uncaught
//       draw_raster/image_request-class exception may escape the case.
//
// Evidence:
//   1. the boot resolved + persisted a real-tile date (matching the Node-side
//      pickRealGibsDate), i.e. the seed ran and did not leave yesterday's black;
//   2. /tiles/gibs requests for THAT date happened and answered 200;
//   3. the surface paints imagery, not page-background gaps or the black
//      composite (night side allowed, so black is bounded, not zero).

export const name = "satelliteapp";
export const description =
  "real app boot with radar.basemap=gibs: seed, stale-date heal, the explicit-pick matrix, and the runtime tile-error watchdog";

// Four boots with waits + a live watchdog episode (fresh 45 s-budget heal)
// + a 2 s grace + 10 s post-settle oscillation window: give it room.
export const timeoutMs = 280_000;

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
  // Boot 4 needs a date whose tiles ERROR (missing → server 502): a uniform
  // day answers 200-black and produces no tile errors for the watchdog.
  const deadDate = picked.tried.find((t) => t.state === "missing")?.date ?? badDate;

  const tileHits: { url: string; status: number; date: string; t: number }[] = [];
  page.on("response", (res) => {
    const m = GIBS_TILE_RE.exec(res.url());
    if (m) tileHits.push({ url: new URL(res.url()).pathname, status: res.status(), date: m[1], t: Date.now() });
  });
  // (c) The Firefox crash class (2026-12-05 user console): maplibre's raster
  // draw path throws every frame on a tile with no texture. Signatures seen
  // live: Firefox draw_raster.ts "P2.texture is undefined" + image_request.ts
  // "abortController is undefined"; Chrome (vite bundle) "reading 'bind'
  // at Object.raster" — the same `tile.texture.bind` line (bundle-verified).
  // The class is JS-level (deterministic cross-browser), so Chrome evidence
  // is the accepted proxy. No uncaught exception may escape the case.
  const T0 = Date.now();
  const pageErrors: { text: string; t: number }[] = [];
  page.on("pageerror", (e) => pageErrors.push({ text: String((e as { stack?: string })?.stack ?? e), t: Date.now() }));
  // The app's [radar] telemetry lines (boot provenance, self-heal) — a
  // permanent, asserted surface since the stale-page saga wave.
  const radarLines: string[] = [];
  page.on("console", (msg) => {
    if (msg.text().includes("[radar]")) radarLines.push(msg.text());
  });

  // --- boot 1: choice + projection only, NO radar.satelliteDate, so the
  // app's resolveSatelliteDate must pick the day.
  let linesMark = radarLines.length;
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
  // Boot telemetry (fix wave 2026-12-05): exactly one honest console line
  // naming the day and why it was picked. Fresh boot = nothing stored, the
  // resolver seeded this boot.
  const lines1 = radarLines.slice(linesMark);
  checks.push({
    name: "the boot prints one basemap telemetry line with date and provenance",
    pass: lines1.some((l) => new RegExp(`\\[radar\\] basemap=gibs date=${realDate} provenance=fresh`).test(l)),
    detail: `[radar] lines this boot: ${JSON.stringify(lines1)}`,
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

  // --- boot 4 (runtime tile-error watchdog, fix wave 2026-12-05): the saga
  // state the boot heal cannot reach — a page already open when GIBS
  // re-publishes its served day into a 404 field. Simulated IN PLACE without
  // a reload: storage AND the live source re-pinned to a missing day (exactly
  // what the user's pre-heal build left behind), then poked like a browsing
  // user. The app must notice the tile-error burst, re-run the heal and swap
  // the source's tiles — no reload, self-healed. This is the acceptance
  // proof; the runtime localStorage+dead-template pin is the honest simulation
  // (no test-only seams in the app).
  if (!realDate) {
    checks.push({ name: "watchdog boot needs a real day", pass: false, detail: "no real GIBS day this run" });
    return { checks };
  }
  linesMark = radarLines.length;
  await page.context().addInitScript((d: string) => {
    localStorage.setItem("radar.satelliteDate", d);
    localStorage.setItem("radar.satelliteDateSeeded", d);
    localStorage.setItem("radar.basemap", "gibs");
    localStorage.setItem("radar.projection", "globe");
    localStorage.removeItem("radar.satelliteDateWanted");
  }, realDate);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".maplibregl-canvas", { timeout: 20_000 });
  await page.waitForTimeout(BOOT_WAIT_MS);

  const lines4 = radarLines.slice(linesMark);
  checks.push({
    name: "a healthy boot labels its day seeded in telemetry",
    pass: lines4.some((l) => new RegExp(`\\[radar\\] basemap=gibs date=${realDate} provenance=seeded`).test(l)),
    detail: `[radar] lines this boot: ${JSON.stringify(lines4)}`,
  });

  const hitsMark = tileHits.length;
  const watchMark = radarLines.length;
  await page.evaluate(async (bad: string) => {
    const m = (
      globalThis as {
        __radarMap?: {
          getSource(id: string): unknown;
          panBy(offset: [number, number], opts?: { duration?: number }): unknown;
          getZoom(): number;
          zoomTo(z: number, opts?: { duration?: number }): unknown;
        };
        __radarTxObs?: string[];
      }
    ).__radarMap;
    if (!m) throw new Error("__radarMap missing (dev build expected)");
    // Oscillation observer (fix wave 2026-12-07): record every DISTINCT
    // source tile template from the pin onward — the regression expects
    // exactly dead → real, no flip-flop and no ?rev= churn. (Anonymous
    // interval callback: a named helper arrow would carry esbuild's __name.)
    const g = globalThis as { __radarTxObs?: string[] };
    g.__radarTxObs = [];
    window.setInterval(() => {
      const s = m.getSource("satellite") as { serialize?(): { tiles?: string[] } } | undefined;
      const t = String(s?.serialize?.()?.tiles?.[0] ?? "");
      if (t && (g.__radarTxObs as string[]).indexOf(t) === -1) (g.__radarTxObs as string[]).push(t);
    }, 250);
    localStorage.setItem("radar.satelliteDate", bad);
    (m.getSource("satellite") as { setTiles(tiles: string[]): unknown }).setTiles([`/tiles/gibs/${bad}/{z}/{x}/{y}.jpg`]);
    // Pan/zoom so the requests are enough to trip the watchdog: the view
    // reload alone can sit below the 8-error threshold. (Inline promises:
    // a named helper arrow would carry esbuild's __name into page.evaluate.)
    await new Promise((r) => setTimeout(r, 600));
    m.panBy([500, 0], { duration: 0 });
    await new Promise((r) => setTimeout(r, 600));
    m.zoomTo(m.getZoom() + 1.2, { duration: 0 });
    await new Promise((r) => setTimeout(r, 600));
    m.panBy([-400, 0], { duration: 0 });
  }, deadDate);

  const healedTo = await page
    .waitForFunction(
      (d: string) => {
        const m = (
          globalThis as {
            __radarMap?: { getSource(id: string): { serialize?(): { tiles?: string[] } } | undefined };
          }
        ).__radarMap;
        const t = m?.getSource("satellite")?.serialize?.()?.tiles?.[0] ?? "";
        return t.includes(d);
      },
      realDate,
      { timeout: 60_000, polling: 500 },
    )
    .then(() => true)
    .catch(() => false);

  const after = tileHits.slice(hitsMark);
  const deadFails = after.filter((t) => t.date === deadDate && t.status !== 200);
  const okAfter = after.filter((t) => t.date === realDate && t.status === 200).length;
  const watchLines = radarLines.slice(watchMark);
  const healLine = watchLines.find((l) => l.includes("satellite self-heal"));

  checks.push({
    name: "the pinned dead day floods the app with tile errors (watchdog fuel)",
    pass: deadFails.length >= 8,
    detail: `${deadFails.length} non-200 tile responses for ${deadDate} after pinning`,
  });
  checks.push({
    name: "the watchdog swaps the source back to the real day within ~60 s — no reload",
    pass: healedTo,
    detail: `source ${healedTo ? `back on ${realDate}` : `NOT back on ${realDate}`}; heal line ${JSON.stringify(healLine ?? null)}; [radar] ${JSON.stringify(watchLines.slice(0, 3))}`,
  });
  checks.push({
    name: "the self-heal logs one telemetry line naming both days",
    pass: !!healLine && healLine.includes(`${deadDate} → ${realDate} (tile-error watchdog)`),
    detail: `line = ${JSON.stringify(healLine ?? null)}`,
  });
  const healedStore = await page.evaluate(() => localStorage.getItem("radar.satelliteDate"));
  checks.push({
    name: "the self-healed day is persisted",
    pass: healedStore === realDate,
    detail: `radar.satelliteDate = ${healedStore ?? "null"} (expect ${realDate})`,
  });
  checks.push({
    name: "fresh 200 tile responses arrive after the swap",
    pass: okAfter > 0,
    detail: `${okAfter} 200 responses for ${realDate} after pinning`,
  });

  // Oscillation regression (fix wave 2026-12-07): the watchdog episode must
  // be ONE clean swap. On 2026-12-05 the same-date retry re-served tiles
  // under ?rev=N mid-error while the page flip-flopped dates every re-fire —
  // each churn crashed Firefox's raster renderer. After the swap settles the
  // OLD date must stay silent (zero tile requests for 10 s) and the template
  // observer must have seen exactly one date change with no rev templates.
  // A DATE SWAP is the only thing that may re-serve tiles. (The 2 s grace
  // lets old-template responses already in flight at swap time land before
  // the silence window opens — a real flip-flop is a watchdog re-fire, which
  // needs a fresh error burst and shows up well inside the 10 s.)
  await page.waitForTimeout(2_000);
  const silenceMark = tileHits.length;
  await page.waitForTimeout(10_000);
  const deadAfterSettle = tileHits.slice(silenceMark).filter((t) => t.date === deadDate).length;
  const txObs = await page.evaluate(() => (globalThis as { __radarTxObs?: string[] }).__radarTxObs ?? []);
  const tplDates = [
    ...new Set(txObs.map((t: string) => /\/tiles\/gibs\/(\d{4}-\d{2}-\d{2})\//.exec(t)?.[1] ?? t)),
  ];
  const revChurn = txObs.some((t) => t.includes("?"));
  checks.push({
    name: "after the swap the old date goes silent — zero requests to it for 10 s",
    pass: healedTo && deadAfterSettle === 0,
    detail: `${deadAfterSettle} requests for ${deadDate} in the 10 s after settle${healedTo ? "" : " (heal never settled)"}`,
  });
  checks.push({
    name: "exactly one source-rebuild date change, no rev churn (no flip-flop)",
    pass: healedTo && tplDates.length === 2 && tplDates[0] === deadDate && tplDates[1] === realDate && !revChurn,
    detail: `templates seen: ${JSON.stringify(txObs)}`,
  });

  // Probe depth (fix wave 2026-12-07): the SERVED date must be real at the
  // probe's own z4 samples — the deep-zoom layer the user's view lives on.
  // (The 12-04 trap was coarse-real/deep-502: a z0–z2 probe cannot see it.)
  const z4 = await page.evaluate(async (d: string) => {
    const out: Record<string, number> = {};
    for (const t of ["4/6/4", "4/3/6"]) out[t] = (await fetch(`/tiles/gibs/${d}/${t}.jpg`)).status;
    return out;
  }, realDate);
  checks.push({
    name: "the served date answers 200 at the probe's z4 samples (deep-zoom truth)",
    pass: Object.values(z4).every((s) => s === 200),
    detail: `z4 sample statuses ${JSON.stringify(z4)} for ${realDate}`,
  });

  if (healedTo) {
    // Sample the STANDARD boot vantage (the pokes ended on a zoomed,
    // panned view whose black fraction is the night side, not a failure).
    await page.evaluate(() => {
      const m = (
        globalThis as { __radarMap?: { jumpTo(o: { center: [number, number]; zoom: number }): unknown } }
      ).__radarMap;
      m?.jumpTo({ center: [-98, 40], zoom: 1.5 });
    });
    await page.waitForTimeout(3000);
  }
  const s4 = await sampleSurface(page);
  checks.push({
    name: "the self-healed page paints imagery again (night side allowed, black bounded)",
    pass: s4.bgFrac <= 0.05 && s4.blackFrac <= 0.6,
    detail: `bg ${(s4.bgFrac * 100).toFixed(1)}%, black ${(s4.blackFrac * 100).toFixed(1)}% of ${s4.n} px`,
  });

  // Crash-class pin (c): NOTHING raster-class uncaught may escape the whole
  // case — maplibre's texture-less-raster-tile draw throw (Firefox
  // draw_raster/image_request, Chrome Object.raster/reading 'bind').
  const rasterClass = pageErrors.filter((e) =>
    /draw_raster|image_request|texture is undefined|abortController|Object\.raster|reading 'bind'/i.test(e.text),
  );
  const errTimes = pageErrors
    .slice(0, 6)
    .map((e) => {
      // Nearest gibs tile event (before or after) pins the error to a phase.
      let best = tileHits[0];
      for (const h of tileHits) if (Math.abs(h.t - e.t) < Math.abs(best.t - e.t)) best = h;
      return `+${((e.t - T0) / 1000).toFixed(1)}s near ${best ? `${best.date}:${best.status}` : "?"}`;
    })
    .join(" ");
  checks.push({
    name: "no uncaught raster-renderer errors through the case (draw_raster/image_request crash class)",
    pass: rasterClass.length === 0,
    detail: rasterClass.length
      ? `${rasterClass.length}/${pageErrors.length} raster-class pageerrors at ${errTimes}; first: ${rasterClass[0].text.slice(0, 300)}`
      : pageErrors.length
        ? `no raster-class errors; ${pageErrors.length} other pageerror(s): ${pageErrors[0].text.slice(0, 200)}`
        : "zero pageerror events across all four boots",
  });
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
