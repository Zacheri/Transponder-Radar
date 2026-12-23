import { spawn, type ChildProcess } from "node:child_process";
import { chromium, type Browser, type Page } from "playwright-core";

// Shared browser-session plumbing for the verify harness. One Chromium
// (system Chrome over SwiftShader — WebGL2 verified working headless here)
// is launched; every case gets a fresh scratch page served from the dev
// server origin, so `await import("/src/…")` resolves through Vite's live
// TS transform against the app's real module graph. Cases are therefore
// repo TS files the browser executes, not injected strings.

export const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// The dev server can come up IPv4-only, IPv6-only or both (vite binds to
// ::1 when `localhost` resolves IPv6-first), so probe the loopback spellings
// and use whichever answers.
const CANDIDATE_ORIGINS = ["http://127.0.0.1:1738", "http://[::1]:1738"];
export let DEV_ORIGIN = CANDIDATE_ORIGINS[0];

async function originUp(origin: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin}/`, { signal: AbortSignal.timeout(1500) });
    return res.status < 500;
  } catch {
    return false;
  }
}

/** Use the dev server already on :1738 (the user's own `npm run dev`
 * included — same-origin, same technique); otherwise spawn vite and stop
 * it again on teardown. */
export async function ensureDevServer(): Promise<{ spawned: ChildProcess | null }> {
  const origins = process.env.RADAR_VERIFY_ORIGIN ? [process.env.RADAR_VERIFY_ORIGIN] : CANDIDATE_ORIGINS;
  for (const origin of origins) {
    if (await originUp(origin)) {
      DEV_ORIGIN = origin;
      return { spawned: null };
    }
  }
  const child = spawn("npm", ["run", "dev:web"], { cwd: process.cwd(), stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    for (const origin of origins) {
      if (await originUp(origin)) {
        DEV_ORIGIN = origin;
        return { spawned: child };
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill("SIGKILL");
  throw new Error(`vite did not come up on ${origins.join(" or ")}`);
}

async function healthUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** The tile cache/API backend on :2001 (vite proxies /tiles and /health to
 * it) — satellite cases exercise the REAL tile route, so the backend has to
 * be up, not just vite. Reuses a running server, else spawns one for the
 * run. */
export async function ensureApi(): Promise<{ spawned: ChildProcess | null }> {
  const health = `${DEV_ORIGIN}/health`;
  if (await healthUp(health)) return { spawned: null };
  const child = spawn("npm", ["run", "dev:server"], { cwd: process.cwd(), stdio: "ignore" });
  for (let i = 0; i < 40; i++) {
    if (await healthUp(health)) return { spawned: child };
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill("SIGKILL");
  throw new Error("radar server never answered GET /health");
}

const sameBytes = (a: ArrayBuffer, b: ArrayBuffer): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  const ua = new Uint8Array(a);
  const ub = new Uint8Array(b);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
};

// Multi-product GIBS (wave 21, 2026-12-07): the harness mirrors the shipped
// resolver — per date, try gibs-aqua → gibs-noaa20 → gibs; Terra ingest gaps
// leave 404s while Aqua/NOAA20 publish the SAME day.
export const SAT_HARNESS_PRODUCTS = ["gibs-aqua", "gibs-noaa20", "gibs"] as const;
export type SatHarnessProduct = (typeof SAT_HARNESS_PRODUCTS)[number];

/**
 * One (product, date) verdict through the server's /tiles route, mirroring
 * the shipped probeSatelliteDate rule exactly: missing/black composites are
 * 200s whose tiles are byte-identical blobs (or dithered-black z0 tiles whose
 * bytes differ — hence darknessOf), and progressive PER-ZOOM publication means
 * the set reaches z4 (2026-12-04: real z0–z2 over placeholder z4; 2026-12-05:
 * real z0–z2 with every z3+ tile 502-ing) so a half-published day cannot
 * masquerade as real. Same-day straggler placeholders (measured 2026-12-07:
 * Aqua today 4/6/4 real, 4/3/6 the identical all-black blob) veto via the
 * same rules — never relax them here.
 * `viewTile` opts into the shipped wave-22 viewport softening: a dark strict
 * sample vetoes only when the viewport tile (a z5 spec like "5/7/12",
 * basemap.ts viewTileSpec) is dark or unfetchable too. Without it the walk
 * is STRICT — which diverges from the app whenever a day is dark where the
 * user is not (m18: 2026-12-22 4/6/4 placeholder-dark over the Pacific while
 * the east coast served real — the app healed to that day, the strict
 * harness expected the older one). Callers that compare against app boots
 * MUST pass the same viewport tile the app probed.
 */
export async function probeSatProductDate(
  base: string,
  product: SatHarnessProduct,
  date: string,
  darknessOf?: (buf: ArrayBuffer) => Promise<{ blackFrac: number; distinct: number } | null>,
  extraTiles?: string[],
  viewTile?: string,
): Promise<"real" | "uniform" | "missing"> {
  const get = async (t: string): Promise<ArrayBuffer | null> => {
    try {
      const res = await fetch(`${base}/tiles/${product}/${date}/${t}.jpg`, { signal: AbortSignal.timeout(15000) });
      return res.ok ? await res.arrayBuffer() : null;
    } catch {
      return null;
    }
  };
  const tiles = await Promise.all(
    [...["0/0/0", "1/0/0", "2/0/1", "4/6/4", "4/3/6"], ...(extraTiles ?? [])].map(get),
  );
  if (tiles.some((t) => !t)) return "missing";
  const got = tiles as ArrayBuffer[];
  if (got.every((t) => sameBytes(t, got[0]))) return "uniform";
  let strictDark = false;
  for (const t of got) {
    const dd = (await darknessOf?.(t)) ?? null;
    if (dd !== null && dd.blackFrac >= 0.9 && dd.distinct <= 256) {
      strictDark = true;
      break;
    }
  }
  if (!strictDark) return "real";
  if (!viewTile) return "uniform";
  // Viewport softening, mirroring probeSatelliteDate (wave 22): dark strict
  // samples veto only when the region the user actually sees is dark too.
  const view = await get(viewTile);
  if (!view) return "uniform"; // cannot see that region (the app's network
  // split collapses here — both verdicts keep walking the day)
  const vd = (await darknessOf?.(view)) ?? null;
  if (vd !== null && vd.blackFrac >= 0.9 && vd.distinct <= 256) return "uniform";
  return "real";
}

/**
 * Newest (product, date) whose GIBS tiles are REAL, walking from TODAY back
 * up to `maxBack` days (Aqua/NOAA20 publish same-day — NRT), trying the
 * publication priority per date. `tried` is the full verdict table up to the
 * win (or the whole window).
 */
export async function pickRealGibsDate(
  base: string,
  maxBack = 7,
  now = new Date(),
  darknessOf?: (buf: ArrayBuffer) => Promise<{ blackFrac: number; distinct: number } | null>,
  extraTiles?: string[],
  viewTile?: string,
): Promise<{ product: SatHarnessProduct | null; date: string | null; tried: { product: SatHarnessProduct; date: string; state: string }[] }> {
  const tried: { product: SatHarnessProduct; date: string; state: string }[] = [];
  for (let back = 0; back <= maxBack; back++) {
    const d = new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);
    for (const product of SAT_HARNESS_PRODUCTS) {
      const state = await probeSatProductDate(base, product, d, darknessOf, extraTiles, viewTile);
      tried.push({ product, date: d, state });
      if (state === "real") return { product, date: d, tried };
    }
  }
  return { product: null, date: null, tried };
}

/**
 * Tile darkness decode run IN the page (createImageBitmap + canvas) —
 * feeds pickRealGibsDate so the Node-side walk applies the same
 * placeholder-darkness rule the shipped probeSatelliteDate does.
 */
export function pageDarknessOf(
  page: Page,
): (buf: ArrayBuffer) => Promise<{ blackFrac: number; distinct: number } | null> {
  return async (buf) => {
    try {
      return await page.evaluate(async (bytes: Uint8Array) => {
        const bmp = await createImageBitmap(new Blob([bytes.slice().buffer as ArrayBuffer], { type: "image/jpeg" }));
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return null;
        ctx.drawImage(bmp, 0, 0);
        const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
        let black = 0;
        const colors = new Set<number>();
        for (let i = 0; i < d.length; i += 4) {
          if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 8) black++;
          if (colors.size <= 259) colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
        }
        return { blackFrac: black / (d.length / 4), distinct: colors.size };
      }, new Uint8Array(buf));
    } catch {
      return null;
    }
  };
}

const SCRATCH_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>radar browser-verify</title>
  <style>html,body{margin:0;background:#222}#scratch{width:800px;height:800px}</style>
  </head>
  <body><div id="scratch"></div></body>
</html>
`;

export type PageLog = { level: string; text: string };

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    executablePath: CHROME_PATH,
    args: ["--enable-unsafe-swiftshader", "--no-first-run", "--disable-extensions"],
  });
}

export async function openScratchPage(
  browser: Browser,
  opts: { deviceScaleFactor?: number } = {},
): Promise<{ page: Page; logs: PageLog[] }> {
  const context = await browser.newContext({
    viewport: { width: 800, height: 800 },
    deviceScaleFactor: opts.deviceScaleFactor ?? 1,
  });
  const page = await context.newPage();
  const logs: PageLog[] = [];
  page.on("console", (m) => logs.push({ level: m.type(), text: m.text() }));
  page.on("pageerror", (e) => logs.push({ level: "pageerror", text: String(e?.stack ?? e) }));
  await page.route("**/__verify_scratch.html", (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: SCRATCH_HTML }),
  );
  await page.goto(`${DEV_ORIGIN}/__verify_scratch.html`, { waitUntil: "domcontentloaded" });
  return { page, logs };
}

/** Full app page (index.html → src/main.ts): the real bundle, real style,
 *  real WS — for cases that must exercise the shipped wiring. */
export async function openAppPage(browser: Browser): Promise<{ page: Page; logs: PageLog[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const logs: PageLog[] = [];
  page.on("console", (m) => logs.push({ level: m.type(), text: m.text() }));
  page.on("pageerror", (e) => logs.push({ level: "pageerror", text: String(e?.stack ?? e) }));
  await page.goto(`${DEV_ORIGIN}/`, { waitUntil: "domcontentloaded" });
  return { page, logs };
}

/** Load an in-page case module through Vite and await its run(). */
export async function runPageModule<T>(page: Page, moduleUrl: string, arg: unknown): Promise<T> {
  return page.evaluate(
    async ([url, a]: [string, unknown]) => {
      const mod = (await import(/* @vite-ignore */ url)) as { run: (a: unknown) => Promise<T> };
      return mod.run(a);
    },
    [moduleUrl, arg] as [string, unknown],
  );
}

/** Save the scratch canvas as a PNG artifact (debugging visual cases). */
export async function saveCanvasPng(page: Page, file: string): Promise<void> {
  const dataUrl = await page.evaluate(() => {
    const c = document.querySelector("#scratch canvas") as HTMLCanvasElement | null;
    return c ? c.toDataURL("image/png") : null;
  });
  if (!dataUrl) return;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(file, Buffer.from(dataUrl.split(",")[1] ?? "", "base64"));
  console.log(`  canvas saved → ${file}`);
}
