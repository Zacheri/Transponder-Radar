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

export async function openScratchPage(browser: Browser): Promise<{ page: Page; logs: PageLog[] }> {
  const context = await browser.newContext({ viewport: { width: 800, height: 800 }, deviceScaleFactor: 1 });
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
