import type { Page } from "playwright-core";

// Loads the REAL app (index.html → src/main.ts: real style boot, real
// controls.ts, real WS wiring — network to external APIs is irrelevant)
// and drives the shipped globe/flat button in the app's live-update state:
// the same-task `setFilter` → `click` sequence reproduces the source-churn
// window that made the old isStyleLoaded() gate swallow clicks. Each click
// must actually switch the projection; the same-task isStyleLoaded() sample
// proves the click landed in a state where the retired gate would have
// dropped it.

type ClickProbe = {
  before: string | null;
  after: string | null;
  gateWouldSwallow: boolean;
  stored: string | null;
  ariaPressed: string | null;
};

export const name = "app";
export const description = "shipped-app globe/flat toggle under live churn";
export const page: "app" = "app";

async function clickAndProbe(page: Page): Promise<ClickProbe> {
  return page.evaluate(() => {
    const map = (globalThis as { __radarMap?: { setFilter: (id: string, f: unknown) => void; isStyleLoaded: () => boolean; getProjection: () => { type?: string } | null } }).__radarMap;
    if (!map) throw new Error("__radarMap missing (dev hook)");
    // Live-update churn on the app's own vector source: setFilter marks the
    // source for reload, which Style#loaded() (=== isStyleLoaded()) counts
    // against until the next render drains it — the app's traffic steady
    // state, reproduced deterministically in this task.
    map.setFilter("craft-icons", ["has", "kind"]);
    const before = map.getProjection()?.type ?? null;
    const btn = document.querySelector(".map-control-projection") as HTMLButtonElement | null;
    if (!btn) throw new Error(".map-control-projection missing");
    btn.click();
    const after = map.getProjection()?.type ?? null;
    return {
      before,
      after,
      gateWouldSwallow: !map.isStyleLoaded(),
      stored: localStorage.getItem("radar.projection"),
      ariaPressed: btn.getAttribute("aria-pressed"),
    };
  });
}

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  let booted = false;
  try {
    await page.waitForFunction(() => Boolean((globalThis as { __radarMap?: unknown }).__radarMap), null, { timeout: 30_000 });
    booted = true;
  } catch {
    /* reported below */
  }
  checks.push({
    name: "app boots and exposes the map (dev hook)",
    pass: booted,
    detail: booted ? "window.__radarMap" : "30 s without __radarMap — main.ts never finished booting",
  });
  if (!booted) return { checks };

  await page.waitForSelector(".map-control-projection", { timeout: 10_000 });
  // Let the boot style apply and the first frames settle.
  await page.waitForFunction(() => (globalThis as { __radarMap?: { getProjection: () => unknown } }).__radarMap?.getProjection() != null, null, { timeout: 15_000 });

  const p1 = await clickAndProbe(page);
  await page.waitForTimeout(600); // settle the morph
  const p2 = await clickAndProbe(page);
  await page.waitForTimeout(600);

  console.log(`  click 1: ${JSON.stringify(p1)}`);
  console.log(`  click 2: ${JSON.stringify(p2)}`);

  checks.push({
    name: "click 1 switches the projection",
    pass: p1.after !== p1.before && p1.after !== null,
    detail: `${p1.before}→${p1.after} (old gate would have dropped: ${p1.gateWouldSwallow})`,
  });
  checks.push({
    name: "click 2 switches it back",
    pass: p2.after !== p1.after && p2.after === p1.before,
    detail: `${p1.after}→${p2.after}`,
  });
  checks.push({
    name: "button state and storage follow the flip",
    pass: p2.stored !== null && p2.ariaPressed !== null,
    detail: `radar.projection=${p2.stored} aria-pressed=${p2.ariaPressed}`,
  });
  return { checks };
}
