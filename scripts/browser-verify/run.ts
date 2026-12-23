import type { Browser } from "playwright-core";
import { ensureDevServer, launchBrowser, openAppPage, openScratchPage } from "./lib/session";
import * as air3d from "./cases/air3d";
import * as airframesRepro from "./cases/airframes-repro";
import * as app from "./cases/app";
import * as artifacts from "./cases/artifacts";
import * as orient from "./cases/orient";
import * as patchwork from "./cases/patchwork";
import * as projection from "./cases/projection";
import * as satellite from "./cases/satellite";
import * as satelliteapp from "./cases/satelliteapp";
import * as sizeorder from "./cases/sizeorder";
import * as textureProbe from "./cases/texture-probe";
import * as walls from "./cases/walls";

// Real-browser verification harness. `npm run verify:browser [case...]`
// (default: the gate cases) drives headless Chrome with WebGL2 (SwiftShader)
// against the dev server on :1738 (the user's own `npm run dev` counts),
// loads a scratch page same-origin, and executes repo TS case modules
// through Vite's transform so they import the app's real modules. Cases are
// therefore repo TS files the browser executes, not injected strings. Each
// case returns named checks; exit code 1 if any fails. Advisory cases
// (toggle/style probes, texture plumbing) report but never fail the run;
// ask for them by name.

type VerifyCase = {
  name: string;
  description: string;
  advisory?: boolean;
  // scratch: blank page at the dev origin; app: the real index.html app.
  page?: "scratch" | "app";
  /** Scratch-page devicePixelRatio (default 1). Retina sizing behavior is
   * only observable at dpr 2, and size-related cases must pin it there. */
  dpr?: number;
  /** Per-case wall clock (default 90 s). Multi-map boot cases need more. */
  timeoutMs?: number;
  run(page: import("playwright-core").Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }>;
};

const CASES: VerifyCase[] = [
  air3d as VerifyCase,
  airframesRepro as VerifyCase,
  { ...artifacts, timeoutMs: 300_000 } as VerifyCase,
  // Wave 25b: the app case grew a storage-seeded reload + label-drawing poll;
  // the 90 s default went tight on a cold feed.
  { ...app, timeoutMs: 180_000 } as VerifyCase,
  orient as VerifyCase,
  // Wave 27-B: env-gated like satellite (Node-side CMR+GIBS gate SKIPs when
  // NASA is unreachable); the live probes + page render need more than 90 s.
  { ...patchwork, timeoutMs: 240_000 } as VerifyCase,
  sizeorder as VerifyCase,
  satellite as VerifyCase,
  { ...satelliteapp, page: "app" } as VerifyCase,
  textureProbe as VerifyCase,
  walls as VerifyCase,
  { ...projection, advisory: true } as VerifyCase,
];

async function runCase(browser: Browser, c: VerifyCase): Promise<boolean> {
  console.log(`\n=== case: ${c.name} — ${c.description}${c.advisory ? " (advisory)" : ""}`);
  const { page, logs } =
    c.page === "app" ? await openAppPage(browser) : await openScratchPage(browser, { deviceScaleFactor: c.dpr ?? 1 });
  let pass = true;
  try {
    const { checks } = await Promise.race([
      c.run(page),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`case timed out after ${(c.timeoutMs ?? 90_000) / 1000} s`)), c.timeoutMs ?? 90_000),
      ),
    ]);
    for (const check of checks) {
      console.log(`  ${check.pass ? "PASS" : "FAIL"}  ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
      if (!check.pass) pass = false;
    }
    const noisy = logs.filter((l) => l.level === "error" || l.level === "pageerror" || l.level === "warning");
    if (noisy.length) {
      console.log("  page console (warnings/errors):");
      for (const l of noisy.slice(0, 20)) console.log(`    [${l.level}] ${l.text.slice(0, 400)}`);
    }
  } catch (e) {
    console.log(`  FAIL  case crashed — ${(e as Error)?.stack ?? e}`);
    for (const l of logs.slice(-15)) console.log(`    [${l.level}] ${l.text.slice(0, 400)}`);
    pass = false;
  } finally {
    await page.context().close();
  }
  return pass;
}

async function main(): Promise<void> {
  const wanted = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const selected = wanted.length ? CASES.filter((c) => wanted.includes(c.name)) : CASES.filter((c) => !c.advisory);
  if (selected.length === 0) {
    console.error(`unknown case(s): ${wanted.join(", ")} — available: ${CASES.map((c) => c.name).join(", ")}`);
    process.exit(2);
  }
  const { spawned } = await ensureDevServer();
  let browser: Browser | null = null;
  let failed = false;
  try {
    browser = await launchBrowser();
    for (const c of selected) {
      const pass = await runCase(browser, c);
      if (pass) console.log(`  → ${c.name}: ${c.advisory ? "reported" : "GREEN"}`);
      else {
        if (!c.advisory) failed = true;
        console.log(`  → ${c.name}: ${c.advisory ? "reported with findings" : "RED"}`);
      }
    }
  } finally {
    if (browser) await browser.close();
    spawned?.kill("SIGTERM");
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
