import { existsSync } from "node:fs";
import type { Page } from "playwright-core";
import {
  ensureApi,
  pageDarknessOf,
  probeSatProductDate,
  runPageModule,
  SAT_HARNESS_PRODUCTS,
  type SatHarnessProduct,
} from "../lib/session";
import type { Evidence, PatchCondition, PatchResult } from "../pages/patchwork.page";

// Wave 27-B patchwork case: proves the masked-stitch composite works against
// LIVE data through the local backend (:2001 — the browser never touches
// WAN). Three legs:
//
//  1. Node-leg tiles: three mixed ocean/land boxes (one z2 + two z4) fetched
//     from BOTH patch views — every tile 200 and > 2048 B (placeholder class).
//  2. Sidecar law: GET /tiles/patchmap/<view>/<z>/<x>/<y>.json per tile —
//     every 200 sidecar passes the legality table (v:1, ≥1 region, cell→region
//     mapping, region times inside their claimed UTC day ±2 h swath-straddle
//     margin, tb pairing law, no empty cells while stale=false). A 200 sidecar
//     must exist for at least ONE patch-latest tile (the composite really
//     won); patch-best sidecars are optional by design (a whole-mosaic mirror
//     has no stitch and correctly 404s).
//  3. Page-leg: globe MapLibre render over the patch source, opaqueFrac ≥
//     0.95 per z4 box, zero uncaught pageerrors.
//
// ENV-GATED like the satellite case: Node-side CMR + direct GIBS reachability
// probes first; everything SKIPs (passing, loudly) when NASA is unreachable.
// NEVER bake a date or coordinate expectation: "what should be true" is
// derived from live probes at assertion time (the m18 lesson — a cached
// expectation goes RED the moment NASA publishes mid-case). The window days
// (today/yesterday) are strict-probed per product and certified through the
// sanctioned GET /tiles/confirm route exactly like the client's probe — that
// is also what lets a planner starved by this process's placeholder refusals
// (the usable law) stitch again.

const DAY_MS = 86_400_000;
const DAY_STRADDLE_TOL_MS = 2 * 3_600_000; // granules may cross UTC midnight
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SENSORS = new Set<string>(["gibs", "gibs-aqua", "gibs-noaa20"]);

// Mixed ocean/land boxes across the longitudes (the freshest GIBS coverage
// moves with the UTC day — several candidates make one live-real at probe
// time; ocean-heavy so the composite is what answers, land-heavy corners at
// the tile edges keep coastal-mix honesty).
type Cand = { coord: string; zoom: number; why: string };
const CANDIDATES: Cand[] = [
  { coord: "2/2/1", zoom: 2, why: "Africa + Indian Ocean" },
  { coord: "2/3/3", zoom: 2, why: "Australia + Coral Sea" },
  { coord: "2/1/1", zoom: 2, why: "S America + S Atlantic" },
  { coord: "4/10/6", zoom: 4, why: "Arabian Sea + Pakistan coast" },
  { coord: "4/10/7", zoom: 4, why: "India tip + open Indian Ocean" },
  { coord: "4/12/8", zoom: 4, why: "Borneo + Java Sea" },
  { coord: "4/13/9", zoom: 4, why: "E Australia + Coral Sea" },
  { coord: "4/2/7", zoom: 4, why: "Peru coast + SE Pacific" },
];

type Check = { name: string; pass: boolean; detail: string };

// A coord already stored under a patch key is frozen (static source, served
// from disk forever) — a pre-wave-27 mirror would hide the stitch. Fresh
// coords only when selecting; read-only check, never an expectation.
const patchTileCached = (view: string, coord: string): boolean =>
  existsSync(`data/tiles/${view}/static/${coord}.jpg`);

async function reachable(url: string, ms: number): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    // Any HTTP answer proves reachability (a 404/placeholder is data, not a
    // network failure).
    return `${res.status}`;
  } catch (e) {
    return null;
  }
}

// Tile center → lon/lat (inverse web-mercator), for the page-leg centers.
function tileCenter(coord: string): [number, number] {
  const [z, x, y] = coord.split("/").map(Number);
  const n = 2 ** z;
  const lon = ((x + 0.5) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  return [Number(lon.toFixed(4)), Number(lat.toFixed(4))];
}

type SidecarDoc = {
  v?: unknown;
  view?: unknown;
  tile?: unknown;
  stale?: unknown;
  tb?: unknown;
  cells?: { source?: unknown; date?: unknown; granuleId?: unknown; startMs?: unknown }[];
  polys?: unknown[];
  cellOf?: unknown;
};

// Legality of one 200 sidecar (the ruling's contract), violations as strings.
function validateSidecar(view: string, coord: string, tileBytes: number, doc: SidecarDoc): string[] {
  const bad: string[] = [];
  if (doc.v !== 1) bad.push(`v=${String(doc.v)} (expected 1)`);
  if (doc.view !== view) bad.push(`view=${String(doc.view)}`);
  const want = coord.split("/").map(Number);
  if (JSON.stringify(doc.tile) !== JSON.stringify(want)) bad.push(`tile=${JSON.stringify(doc.tile)}`);
  if (typeof doc.stale !== "boolean") bad.push(`stale=${String(doc.stale)} not boolean`);
  if (typeof doc.tb !== "number" || !Number.isSafeInteger(doc.tb)) bad.push(`tb=${String(doc.tb)} not a safe integer (pairing law)`);
  else if (doc.tb !== tileBytes) bad.push(`tb=${doc.tb} != served tile size ${tileBytes} (pairing law)`);
  const cells = doc.cells;
  if (!Array.isArray(cells) || cells.length < 1) {
    bad.push(`cells missing/empty — a stitch always records ≥1 region`);
    return bad;
  }
  if (!Array.isArray(doc.polys) || doc.polys.length !== cells.length)
    bad.push(`polys length ${Array.isArray(doc.polys) ? doc.polys.length : String(doc.polys)} != cells ${cells.length}`);
  else for (const [i, p] of doc.polys.entries()) if (!Array.isArray(p) || p.length < 6 || p.length % 2 !== 0) bad.push(`poly ${i} malformed`);
  for (const [i, c] of cells.entries()) {
    if (typeof c?.source !== "string" || !SENSORS.has(c.source)) bad.push(`region ${i} source=${String(c?.source)}`);
    if (typeof c?.date !== "string" || !DATE_RE.test(c.date)) {
      bad.push(`region ${i} date=${String(c?.date)}`);
      continue;
    }
    const dayStart = Date.parse(`${c.date}T00:00:00Z`);
    if (!Number.isFinite(dayStart)) bad.push(`region ${i} unparseable date ${c.date}`);
    else if (typeof c?.startMs !== "number" || c.startMs < dayStart - DAY_STRADDLE_TOL_MS || c.startMs > dayStart + DAY_MS + DAY_STRADDLE_TOL_MS)
      bad.push(`region ${i} startMs=${String(c?.startMs)} outside ${c.date} ±2h (straddle margin)`);
  }
  const cellOf = doc.cellOf;
  if (!Array.isArray(cellOf) || cellOf.length !== 256) bad.push(`cellOf length ${Array.isArray(cellOf) ? cellOf.length : String(cellOf)} != 256`);
  else {
    let empties = 0;
    for (const [i, v] of cellOf.entries())
      if (v === -1) empties++;
      else if (!Number.isInteger(v) || v < 0 || v >= cells.length) {
        bad.push(`cellOf[${i}]=${String(v)} maps to no region`);
        break;
      }
    if (doc.stale === false && empties > 0) bad.push(`stale=false but ${empties} empty cells`);
  }
  return bad;
}

export const name = "patchwork";
export const description =
  "patch-latest/patch-best live: stitched tiles through :2001, patchmap sidecar law, globe render (env-gated)";

export async function run(page: Page): Promise<{ checks: Check[] }> {
  const checks: Check[] = [];
  const darkness = pageDarknessOf(page);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const prev = new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10);

  // ---- env gate (SKIP-all when unreachable) --------------------------------
  let api = "";
  try {
    await ensureApi(); // reuses the running backend; never restarts it
  } catch {
    // fall through to the direct probe below
  }
  for (const base of ["http://127.0.0.1:2001", "http://[::1]:2001"]) {
    if (await reachable(`${base}/health`, 3000)) {
      api = base;
      break;
    }
  }
  const cmr = await reachable(
    "https://cmr.earthdata.nasa.gov/search/granules.umm_json?short_name=MYD09&version=6.1NRT&page_size=1",
    15000,
  );
  const gibs = await reachable(
    `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Aqua_CorrectedReflectance_TrueColor/default/${today}/GoogleMapsCompatible_Level9/0/0/0.jpg`,
    15000,
  );
  console.log(`  gate: api=${api || "DOWN"} cmr=${cmr ?? "unreachable"} gibs=${gibs ?? "unreachable"}`);
  if (!api || !cmr || !gibs) {
    const why = !api ? "backend :2001 not answering /health" : !cmr ? "CMR unreachable from Node" : "GIBS unreachable from Node";
    return {
      checks: [{ name: "patchwork (env gate)", pass: true, detail: `SKIPPED — ${why}; stitch/coverage cannot be verified offline` }],
    };
  }

  // ---- window certification (live probes, never baked) ----------------------
  // Strict 5-tile probe per (product, window day); a strict-real pair is
  // certified via the sanctioned confirm route (refuses today server-side,
  // client symmetry: never ping for today). This doubles as repair for a
  // planner starved by this process's placeholder refusals (usable law).
  const verdicts: string[] = [];
  const windowReal: { product: SatHarnessProduct; date: string }[] = [];
  for (const date of [today, prev]) {
    for (const product of SAT_HARNESS_PRODUCTS) {
      const state = await probeSatProductDate(api, product, date, darkness);
      let confirmed = "";
      if (state === "real" && date !== today) {
        const c = await fetch(`${api}/tiles/confirm/${product}/${date}`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
        confirmed = c ? ` confirm:${(await c.json().catch(() => ({})))?.confirmed ?? "?"}` : " confirm:throw";
        if (confirmed.includes("true")) windowReal.push({ product, date });
      }
      verdicts.push(`${product}/${date}=${state}${confirmed}`);
    }
  }
  console.log(`  window probes: ${verdicts.join("  ")}`);
  console.log(`  confirm-certified window pairs: ${windowReal.map((p) => `${p.product}/${p.date}`).join(", ") || "none"}`);

  // ---- live candidate selection ---------------------------------------------
  // A candidate is window-real when any window pair answers > 2048 B and not
  // placeholder-dark AT THAT COORD (per-tile publication — a strict-real day
  // can still carry dark stragglers, the 2026-12-07 lesson).
  type Scored = Cand & { fresh: boolean; real: string[] };
  const scored: Scored[] = [];
  for (const c of CANDIDATES) {
    const fresh = !patchTileCached("patch-latest", c.coord) && !patchTileCached("patch-best", c.coord);
    const real: string[] = [];
    for (const { product, date } of windowReal.length ? windowReal : SAT_HARNESS_PRODUCTS.flatMap((p) => [{ product: p, date: today }, { product: p, date: prev }])) {
      try {
        const res = await fetch(`${api}/tiles/${product}/${date}/${c.coord}.jpg`, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if (buf.byteLength <= 2048) continue;
        const dd = await darkness(buf);
        if (dd && dd.blackFrac >= 0.9 && dd.distinct <= 256) continue; // placeholder-dark
        real.push(`${product}/${date}`);
      } catch {
        /* network at this coord — not real for our purposes */
      }
    }
    scored.push({ ...c, fresh, real });
    console.log(`  cand ${c.coord} (${c.why}): fresh=${fresh} window-real=[${real.join(",")}]`);
  }
  const rank = (s: Scored) => (s.fresh ? 100 : 0) + Math.min(s.real.length, 9);
  const pickFor = (zoom: number, taken: Set<string>): Scored | undefined =>
    scored.filter((s) => s.zoom === zoom && !taken.has(s.coord)).sort((a, b) => rank(b) - rank(a))[0] ??
    scored.filter((s) => !taken.has(s.coord)).sort((a, b) => rank(b) - rank(a))[0];
  const taken = new Set<string>();
  const z2 = pickFor(2, taken);
  if (z2) taken.add(z2.coord);
  const z4a = pickFor(4, taken);
  if (z4a) taken.add(z4a.coord);
  const z4b = pickFor(4, taken);
  const chosen = [z2, z4a, z4b].filter((c): c is Scored => !!c);
  if (chosen.length < 3) {
    return { checks: [{ name: "candidate selection", pass: false, detail: `only ${chosen.length} of 3 coords selected from ${CANDIDATES.length} candidates` }] };
  }
  console.log(`  SELECTED: ${chosen.map((c) => `${c.coord}(${c.fresh ? "fresh" : "cached"},${c.real.length} real)`).join("  ")}`);

  // ---- Node-leg tiles + sidecars, both views --------------------------------
  const sidecarSeen = { "patch-latest": 0, "patch-best": 0 };
  const sidecarGone = { "patch-latest": 0, "patch-best": 0 };
  const legDetail: Record<string, string[]> = { "patch-latest": [], "patch-best": [] };
  const tileSizes: Record<string, number[]> = { "patch-latest": [], "patch-best": [] };
  for (const view of ["patch-latest", "patch-best"] as const) {
    for (const c of chosen) {
      let tileStatus = 0;
      let tileBytes = 0;
      let scStatus = 0;
      let violations: string[] = [];
      try {
        const t = await fetch(`${api}/tiles/${view}/${c.coord}.jpg`, { signal: AbortSignal.timeout(120000) });
        tileStatus = t.status;
        tileBytes = t.ok ? (await t.arrayBuffer()).byteLength : 0;
        const s = await fetch(`${api}/tiles/patchmap/${view}/${c.coord}.json`, { signal: AbortSignal.timeout(15000) });
        scStatus = s.status;
        if (s.status === 200) {
          const doc = (await s.json().catch(() => null)) as SidecarDoc | null;
          violations = doc ? validateSidecar(view, c.coord, tileBytes, doc) : ["sidecar body unparseable"];
        }
      } catch (e) {
        violations = [`leg threw ${(e as Error)?.message ?? e}`];
      }
      tileSizes[view].push(tileBytes);
      checks.push({
        name: `${view} ${c.coord} answers 200 > 2048 B`,
        pass: tileStatus === 200 && tileBytes > 2048,
        detail: `HTTP ${tileStatus}, ${tileBytes} B (${c.why})`,
      });
      if (scStatus === 200) sidecarSeen[view]++;
      if (scStatus === 404) sidecarGone[view]++;
      const line = `${c.coord}: tile ${tileBytes} B, sidecar ${scStatus}${violations.length ? ` ILLEGAL[${violations.join("; ")}]` : ""}`;
      legDetail[view].push(line);
      checks.push({
        name: `${view} ${c.coord} sidecar legal (200) or absent (404)`,
        pass: scStatus === 404 || violations.length === 0,
        detail: scStatus === 404 ? "mirror/no-stitch — 404 is the legal answer (read-time pairing law)" : violations.length ? violations.join("; ") : "v1, cells/polys/cellOf/tb legal",
      });
    }
    console.log(`  ${view}: ${legDetail[view].join("  |  ")}`);
  }

  // NON-VACUITY: at least one patch-latest tile must carry a real 200 sidecar
  // — the composite genuinely won somewhere. If it never does, that is a
  // finding, reported with the live evidence, not papered over.
  checks.push({
    name: "patch-latest composite won (≥1 real 200 sidecar)",
    pass: sidecarSeen["patch-latest"] >= 1,
    detail:
      sidecarSeen["patch-latest"] >= 1
        ? `${sidecarSeen["patch-latest"]}/3 sidecars; tile sizes ${tileSizes["patch-latest"].join(",")} B; ${legDetail["patch-latest"].join(" | ")}`
        : `0/3 sidecars — window probes said ${verdicts.join(", ")}; candidate realness ${scored.map((s) => `${s.coord}:${s.real.length}`).join(", ")}; if the pairs were placeholder-refused in this process the planner mirrors by the usable law until a confirm (this one: ${windowReal.length ? windowReal.map((p) => `${p.product}/${p.date}`).join(",") : "NONE strict-real"})`,
  });
  checks.push({
    name: "patch-best sidecars legal-or-mirror-404",
    pass: sidecarSeen["patch-best"] + sidecarGone["patch-best"] === 3,
    detail: `${sidecarSeen["patch-best"]} stitched sidecars, ${sidecarGone["patch-best"]} mirror 404s (whole-mosaic mirror has no stitch — expected; controller-verified z4/6/3→esri)`,
  });

  // ---- page leg: globe render over the patch source --------------------------
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e?.message ?? e)));
  const conditions: PatchCondition[] = [z4a, z4b]
    .filter((c): c is Scored => !!c)
    .map((c) => ({ name: `platest ${c.coord}`, choice: "patch-latest", center: tileCenter(c.coord), zoom: c.zoom }));
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/patchwork.page.ts", { conditions });
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);
  for (const e of ev.errors) console.log(`  page error: ${String(e).split("\n")[0]}`);
  const byName = new Map<string, PatchResult>(ev.results.map((r) => [r.name, r]));
  for (const cond of conditions) {
    const r = byName.get(cond.name);
    checks.push({
      name: `globe render ${cond.name} coverage ≥ 0.95`,
      pass: !!r && r.opaqueFrac >= 0.95,
      detail: r ? `opaque ${r.opaqueFrac.toFixed(3)}, bright ${r.brightFrac.toFixed(3)}, luma ${r.meanLuma.toFixed(0)}` : "no result",
    });
  }
  checks.push({
    name: "zero uncaught pageerrors",
    pass: pageErrors.length === 0,
    detail: pageErrors.length ? pageErrors.slice(0, 3).join(" | ") : "clean",
  });
  return { checks };
}
