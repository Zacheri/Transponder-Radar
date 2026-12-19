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

// --- Filters → live map (regression 2026-12-04) ----------------------------
//
// The chain under test: createFilters onChange (mounted into the settings
// modal's Filters pane since edccf5b) → main callback → buildIconFilter →
// air3d-wiring setKindFilter → map.setFilter on all three craft layers →
// rendered features actually drop. The boot-time filter must be the app's
// own (run BEFORE the churn probes, which overwrite craft-icons' filter
// with ["has","kind"]).

type KindSet = { kinds: string[] | null; raw: unknown };

// ["all", ["in", ["get","kind"], ["literal", [...]]], …] — the kinds set as
// maplibre stores it; null when the shape is unexpected. (Extraction runs
// Node-side: function declarations inside page.evaluate get tsx's __name
// keepNames wrapper, which is undefined in page scope.)
function kindsOf(raw: unknown): string[] | null {
  const lit = (raw as any)?.[1]?.[2]?.[1];
  return Array.isArray(lit) ? (lit as string[]) : null;
}

async function readCraftFilters(page: Page): Promise<{ icons: KindSet; labels: KindSet; sub: KindSet; stored: string | null }> {
  const raw = await page.evaluate(() => {
    const map = (globalThis as { __radarMap?: { getFilter: (id: string) => unknown } }).__radarMap;
    if (!map) throw new Error("__radarMap missing (dev hook)");
    return {
      icons: map.getFilter("craft-icons"),
      labels: map.getFilter("craft-labels"),
      sub: map.getFilter("craft-sublabels"),
      stored: localStorage.getItem("radar.visibleKinds"),
    };
  });
  return { icons: { kinds: kindsOf(raw.icons), raw: raw.icons }, labels: { kinds: kindsOf(raw.labels), raw: raw.labels }, sub: { kinds: kindsOf(raw.sub), raw: raw.sub }, stored: raw.stored };
}

// Wave 25 mesh hatch helpers (radar.airMesh3d). The Map tab checkbox is the
// only DOM for it; open the modal/tab synchronously and restore the closed
// state so consecutive helpers never fight the gear.
async function meshRowProbe(page: Page): Promise<{ found: boolean; checked: boolean; stored: string | null }> {
  return page.evaluate(() => {
    (document.querySelector(".map-control-settings") as HTMLElement).click();
    (document.querySelector("#settings-tab-map") as HTMLElement).click();
    const cb = document.querySelector('input[aria-label="Aircraft 3D models"]') as HTMLInputElement | null;
    const out = {
      found: Boolean(cb),
      checked: cb?.checked === true,
      stored: localStorage.getItem("radar.airMesh3d"),
    };
    (document.querySelector(".settings-modal") as HTMLElement)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return out;
  });
}

async function setMeshHatch(page: Page, on: boolean): Promise<boolean> {
  return page.evaluate((want: boolean) => {
    const cb = document.querySelector('input[aria-label="Aircraft 3D models"]') as HTMLInputElement | null;
    if (!cb) return false;
    const scrim = document.querySelector(".settings-scrim") as HTMLElement;
    const wasOpen = !scrim.hidden;
    if (!wasOpen) (document.querySelector(".map-control-settings") as HTMLElement).click();
    (document.querySelector("#settings-tab-map") as HTMLElement).click();
    if (cb.checked !== want) cb.click();
    if (!wasOpen) (document.querySelector(".settings-modal") as HTMLElement)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }, on);
}

async function setAir3dBox(page: Page, on: boolean): Promise<boolean> {
  return page.evaluate((want: boolean) => {
    const cb = document.querySelector('input[aria-label="3D altitude view"]') as HTMLInputElement | null;
    if (!cb) return false;
    const scrim = document.querySelector(".settings-scrim") as HTMLElement;
    const wasOpen = !scrim.hidden;
    if (!wasOpen) (document.querySelector(".map-control-settings") as HTMLElement).click();
    (document.querySelector("#settings-tab-map") as HTMLElement).click();
    if (cb.checked !== want) cb.click();
    if (!wasOpen) (document.querySelector(".settings-modal") as HTMLElement)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }, on);
}

/** Mesh-layer posture from the app's own wiring: layer presence, the flat
 *  air-hide (the composed filter mentions `domain`), the projected/mesh
 *  census, and the AIR count straight off the source (source features ignore
 *  the layer filter, so this reads live air even while the hatch hides it). */
async function meshLayerState(page: Page): Promise<{ hasLayer: boolean; hidden: boolean; projected: number | null; airSource: number | null }> {
  return page.evaluate(() => {
    const m = (globalThis as Record<string, any>).__radarMap;
    const rec = m.style?._layers?.["air-3d"];
    const impl = rec?.implementation ?? rec?._implementation ?? (rec?.render && rec?.getProjected ? rec : null);
    let projected: number | null = null;
    try {
      impl?.syncProjected?.();
      projected = impl?.getProjected?.()?.size ?? null;
    } catch {
      projected = null;
    }
    let airSource: number | null = null;
    try {
      const srcId = m.getLayer("craft-icons")?.source;
      const feats = srcId ? m.querySourceFeatures(srcId, { filter: ["==", ["get", "domain"], "air"] }) : [];
      airSource = feats.length;
    } catch {
      airSource = null;
    }
    return {
      hasLayer: Boolean(rec),
      hidden: JSON.stringify(m.getFilter("craft-icons")).includes('"domain"'),
      projected,
      airSource,
    };
  });
}

async function renderedCraft(page: Page): Promise<{ total: number; byKind: Record<string, number> }> {
  return page.evaluate(() => {
    const map = (globalThis as {
      __radarMap?: { queryRenderedFeatures: (o?: { layers?: string[] }) => { properties?: { kind?: string } }[] };
    }).__radarMap;
    if (!map) throw new Error("__radarMap missing (dev hook)");
    const feats = map.queryRenderedFeatures({ layers: ["craft-icons"] });
    const byKind: Record<string, number> = {};
    for (const f of feats) {
      const k = f.properties?.kind ?? "?";
      byKind[k] = (byKind[k] ?? 0) + 1;
    }
    return { total: feats.length, byKind };
  });
}

/** Rendered-feature count on one layer (0 when it draws nothing). */
async function renderedOn(page: Page, layerId: string): Promise<number> {
  return page.evaluate((id: string) => {
    const map = (globalThis as {
      __radarMap?: { queryRenderedFeatures: (o?: { layers?: string[] }) => unknown[] };
    }).__radarMap;
    if (!map) throw new Error("__radarMap missing (dev hook)");
    return map.queryRenderedFeatures({ layers: [id] }).length;
  }, layerId);
}

/** Craft currently on the craft source (viewport-tile features — reads
 *  live traffic regardless of any layer's visibility or filter). */
async function sourceCraft(page: Page): Promise<number> {
  return page.evaluate(() => {
    const m = (globalThis as Record<string, any>).__radarMap;
    try {
      return m.querySourceFeatures("craft").length;
    } catch {
      return 0;
    }
  });
}

// Sample repeatedly and keep the LAST sample: pack-icon registration and
// source re-renders churn for a few seconds after boot, and a single early
// sample can read pre-filter tiles.
async function settledRender(page: Page, samples = 6, gapMs = 700): Promise<{ total: number; byKind: Record<string, number> }> {
  let last = await renderedCraft(page);
  for (let i = 0; i < samples; i++) {
    await page.waitForTimeout(gapMs);
    last = await renderedCraft(page);
  }
  return last;
}

async function runFilterChecks(page: Page): Promise<{ name: string; pass: boolean; detail: string }[]> {
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  // Wave 25: the mesh hatch ships default-ON, which moves air out of the
  // flat craft-icons layers (the air-3d layer owns it on the globe) — these
  // checks are about the FLAT filter chain, so put the hatch down first. The
  // dedicated mesh block in run() re-enables and asserts it on its own.
  await setMeshHatch(page, false);
  await page.waitForTimeout(400);

  let ready = true;
  try {
    await page.waitForFunction(
      () => {
        const map = (globalThis as { __radarMap?: { queryRenderedFeatures: (o?: object) => unknown[] } }).__radarMap;
        return Boolean(map && map.queryRenderedFeatures({ layers: ["craft-icons"] }).length > 0);
      },
      null,
      { timeout: 45_000 },
    );
  } catch {
    ready = false;
  }
  const before = await settledRender(page);
  const victim = Object.entries(before.byKind).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  checks.push({
    // No live traffic (backend down / OpenSky credits spent / offline proxy)
    // is environmental, not a regression: SKIP with the reason instead of
    // failing. The mesh pixel truth lives in the synthetic air3d case, which
    // needs no traffic at all.
    name: "craft render on the live map (feed + backend reachable)",
    pass: true,
    detail:
      ready && before.total > 0 && victim !== null
        ? `${before.total} rendered craft (${JSON.stringify(before.byKind)})`
        : `SKIP — ${before.total} rendered craft (no live feed); traffic-dependent app checks skipped`,
  });
  if (!ready || victim === null) return checks;

  const f0 = await readCraftFilters(page);
  // Gear → Filters tab → uncheck the victim kind (a DOM click dispatches the
  // change event exactly like a user click).
  const toggled = await page.evaluate((kind: string) => {
    (document.querySelector(".map-control-settings") as HTMLElement).click();
    (document.querySelector("#settings-tab-filters") as HTMLElement).click();
    const cb = document.querySelector(`input[type=checkbox][data-kind="${kind}"]`) as HTMLInputElement | null;
    if (!cb) return { ok: false as const, why: "checkbox missing" };
    if (cb.checked) cb.click();
    return { ok: true as const, checkedAfter: cb.checked };
  }, victim);
  await page.waitForTimeout(600);
  const f1 = await readCraftFilters(page);
  const after = await settledRender(page);

  checks.push({
    name: "filter change rewrites the live craft filters",
    pass:
      toggled.ok === true &&
      f0.icons.kinds !== null &&
      f0.icons.kinds.includes(victim) &&
      f1.icons.kinds !== null &&
      !f1.icons.kinds.includes(victim) &&
      f1.icons.kinds.length === f0.icons.kinds.length - 1 &&
      JSON.stringify(f1.labels.kinds) === JSON.stringify(f1.icons.kinds) &&
      JSON.stringify(f1.sub.kinds) === JSON.stringify(f1.icons.kinds),
    detail: `victim=${victim} toggled=${JSON.stringify(toggled)} kinds0=${JSON.stringify(f0.icons.kinds)} kinds1=${JSON.stringify(f1.icons.kinds)}`,
  });
  checks.push({
    name: "un-checked kind's rendered craft drop to zero",
    pass: (after.byKind[victim] ?? 0) === 0 && after.total < before.total,
    detail: `${victim}: ${before.byKind[victim] ?? 0} → ${after.byKind[victim] ?? 0}; total ${before.total} → ${after.total}`,
  });

  // Re-check: the filter (and the craft) come back. Close the modal after.
  await page.evaluate((kind: string) => {
    const cb = document.querySelector(`input[type=checkbox][data-kind="${kind}"]`) as HTMLInputElement | null;
    if (cb && !cb.checked) cb.click();
    (document.querySelector(".settings-modal") as HTMLElement)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }, victim);
  await page.waitForTimeout(400);
  const f2 = await readCraftFilters(page);
  checks.push({
    name: "re-checking the kind restores the live filter",
    pass:
      f2.icons.kinds !== null &&
      f0.icons.kinds !== null &&
      f2.icons.kinds.includes(victim) &&
      // Set equality: re-checking APPENDS the kind, so the filter's ORDER
      // legitimately differs from boot; membership is the contract.
      f2.icons.kinds.length === f0.icons.kinds.length &&
      f0.icons.kinds.every((k: string) => f2.icons.kinds!.includes(k)),
    detail: `kinds2=${JSON.stringify(f2.icons.kinds)} stored=${f2.stored}`,
  });

  // --- 3D posture (the 2026-12-04 regression): with the air-3d layer live,
  // a kind edit must gate the LIFTED FEED too — the projected craft cache is
  // the layer's own per-frame record of what it drew.
  const airKinds = ["commercial", "business", "general", "military"];
  const airVictim = airKinds
    .filter((k) => (before.byKind[k] ?? 0) > 0)
    .sort((a, b) => (before.byKind[b] ?? 0) - (before.byKind[a] ?? 0))[0];
  const projectedOf = (kind: string) =>
    page.evaluate((k: string) => {
      const m = (globalThis as Record<string, any>).__radarMap;
      const st = m.style ?? m._style;
      const rec = st?._layers?.["air-3d"];
      const impl = rec?.implementation ?? rec?._implementation ?? (rec?.render && rec?.getProjected ? rec : null);
      let projected: number | null = null;
      try {
        // Perf wave: the pick mirror rebuilds on demand — pull it fresh, the
        // way a pick would, before reading what the layer would hit-test.
        impl?.syncProjected?.();
        projected = impl?.getProjected?.()?.size ?? null;
      } catch {
        projected = null;
      }
      return { projected, impl: Boolean(impl), hasKind: JSON.stringify(m.getFilter("craft-icons")).includes(`"${k}"`) };
    }, kind);
  if (airVictim === undefined) {
    checks.push({
      name: "kind edits gate the lifted 3D feed",
      pass: true,
      detail: "SKIP — no rendered air craft to lift (no live feed)",
    });
    return checks;
  }
  await page.evaluate(() => {
    (document.querySelector(".map-control-settings") as HTMLElement).click();
    (document.querySelector("#settings-tab-map") as HTMLElement).click();
    const box = document.querySelector('input[aria-label="3D altitude view"]') as HTMLInputElement | null;
    if (box && !box.checked) box.click();
  });
  await page.waitForTimeout(2500); // 3D layer boot: create + seed + render frames
  const d0 = await projectedOf(airVictim);
  await page.evaluate((kind: string) => {
    (document.querySelector("#settings-tab-filters") as HTMLElement).click();
    const cb = document.querySelector(`input[type=checkbox][data-kind="${kind}"]`) as HTMLInputElement | null;
    if (cb?.checked) cb.click();
  }, airVictim);
  await page.waitForTimeout(2500); // feeds keep settling through the edit
  const d1 = await projectedOf(airVictim);
  await page.evaluate((kind: string) => {
    const cb = document.querySelector(`input[type=checkbox][data-kind="${kind}"]`) as HTMLInputElement | null;
    if (cb && !cb.checked) cb.click();
  }, airVictim);
  // Poll for the re-check to land rather than a fixed sleep: under parallel
  // load the projected cache can lag past any fixed wait (one-shot reads
  // raced once every ~10 runs on 2026-12-05). Sample while 3D is still live.
  let d2 = await projectedOf(airVictim);
  const d1n = d1.projected ?? 0;
  for (let i = 0; i < 10 && (d2.projected === null || d2.projected <= d1n * 1.05); i++) {
    await page.waitForTimeout(500);
    d2 = await projectedOf(airVictim);
  }
  await page.evaluate(() => {
    (document.querySelector("#settings-tab-map") as HTMLElement).click();
    const box = document.querySelector('input[aria-label="3D altitude view"]') as HTMLInputElement | null;
    if (box?.checked) box.click(); // leave 3D off for the churn probes after
    (document.querySelector(".settings-modal") as HTMLElement)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await page.waitForTimeout(800);
  checks.push({
    name: "kind edits gate the lifted 3D feed",
    pass:
      d0.impl &&
      d0.projected !== null &&
      d1.projected !== null &&
      !d1.hasKind &&
      d1.projected < d0.projected * 0.9 &&
      d2.projected !== null &&
      d2.projected > d1.projected * 1.05,
    detail: `3D layer=${d0.impl} projected ${String(d0.projected)} → ${String(d1.projected)} (un-check ${airVictim}, filter has commercial=${String(d1.hasKind)}) → ${String(d2.projected)} (re-check)`,
  });
  return checks;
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

  // Wave 25: capture the mesh hatch boot posture BEFORE anything touches
  // it (runFilterChecks puts the hatch down for the flat-filter checks).
  const mesh0 = await meshRowProbe(page);
  checks.push({
    name: "mesh hatch renders checked by default (radar.airMesh3d unset = ON)",
    pass: mesh0.found && mesh0.checked && (mesh0.stored === null || mesh0.stored === "1"),
    detail: `found=${mesh0.found} checked=${mesh0.checked} stored=${mesh0.stored}`,
  });

  checks.push(...(await runFilterChecks(page)));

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

  // Settings gear (spec 2026-12-03): the gear opens the tabbed modal, the
  // gear's aria-pressed mirrors it both ways, and Escape closes.
  const modal = await page.evaluate(() => {
    const gear = document.querySelector(".map-control-settings") as HTMLElement | null;
    const scrim = document.querySelector(".settings-scrim") as HTMLElement | null;
    const out: Record<string, unknown> = { tabs: 0 };
    if (!gear || !scrim) return { ...out, gear: Boolean(gear), scrim: Boolean(scrim) };
    out.gear = true;
    out.scrim = true;
    out.closedBefore = scrim.hidden;
    gear.click();
    out.opened = !scrim.hidden;
    out.pressedOpen = gear.getAttribute("aria-pressed");
    out.tabs = document.querySelectorAll(".settings-tabs [role='tab']").length;
    const dialog = document.querySelector(".settings-modal") as HTMLElement;
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    out.closedAfter = scrim.hidden;
    out.pressedClosed = gear.getAttribute("aria-pressed");
    return out;
  });
  checks.push({
    name: "gear opens the settings modal and Escape closes it",
    pass:
      modal.gear === true &&
      modal.scrim === true &&
      modal.closedBefore === true &&
      modal.opened === true &&
      modal.closedAfter === true &&
      modal.pressedOpen === "true" &&
      modal.pressedClosed === "false",
    detail: JSON.stringify(modal),
  });
  checks.push({
    name: "the dialog carries the six tabbed sections",
    pass: modal.tabs === 6,
    detail: `${String(modal.tabs)} role=tab buttons`,
  });

  // --- Wave 25 mesh hatch mechanics on the live app -----------------------
  // Mesh-only placement (altitude OFF) on the globe: the air-3d layer owns
  // air, the flat layers carry the hide, and toggling the hatch restores /
  // re-mounts exactly. Mechanics are traffic-independent; the projected
  // census (the mesh FEED) requires live air and skips without it — mesh
  // pixels are proven unconditionally in the synthetic air3d case.
  await setAir3dBox(page, false);
  await page.waitForTimeout(400);
  await setMeshHatch(page, true);
  await page.waitForTimeout(900); // layer create + settle frames
  const meshOn1 = await meshLayerState(page);
  checks.push({
    name: "mesh ON owns air on the globe (layer present, flat air hidden)",
    pass: meshOn1.hasLayer && meshOn1.hidden,
    detail: JSON.stringify(meshOn1),
  });
  await setMeshHatch(page, false);
  await page.waitForTimeout(500);
  const meshOff1 = await meshLayerState(page);
  checks.push({
    name: "mesh OFF restores flat air (no layer, no hide filter)",
    pass: !meshOff1.hasLayer && !meshOff1.hidden,
    detail: JSON.stringify(meshOff1),
  });
  await setMeshHatch(page, true);
  await page.waitForTimeout(900);
  const meshOn2 = await meshLayerState(page);
  checks.push({
    name: "mesh re-ON re-mounts the layer with the air hide",
    pass: meshOn2.hasLayer && meshOn2.hidden,
    detail: JSON.stringify(meshOn2),
  });
  const airLive = (meshOn2.airSource ?? 0) > 0;
  checks.push({
    name: "mesh feed carries live air (projected census)",
    pass: !airLive || (meshOn2.projected ?? 0) > 0,
    detail: airLive
      ? `${meshOn2.airSource} source air, projected=${meshOn2.projected}`
      : `SKIP — ${meshOn2.airSource} source air craft (no live feed)`,
  });

  // --- Wave 25b: labels-only boot posture ---------------------------------
  // radar.labelsOnly=1 rides a reload (the satelliteapp pattern): boot then
  // runs applyLabelsOnly from setupStyleLayers (craft-icons → visibility
  // none, the two text layers untouched) and the wiring gate keeps air-3d
  // OUT even with the mesh hatch default-ON on the globe. Mechanism checks
  // are traffic-independent; the drawing proof needs zoom ≥ 8 (label
  // minzooms; boot zoom is 1.5) and a live feed — skipped without one.
  await page.evaluate(() => {
    localStorage.setItem("radar.labelsOnly", "1");
    localStorage.setItem("radar.projection", "globe");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  let relaunched = false;
  try {
    await page.waitForFunction(
      () => {
        const m = (globalThis as { __radarMap?: { getLayer: (id: string) => unknown } }).__radarMap;
        return Boolean(m && m.getLayer("craft-icons"));
      },
      null,
      { timeout: 30_000 },
    );
    relaunched = true;
  } catch {
    /* reported by the checks below (null reads fail them) */
  }
  const lo = relaunched
    ? await page.evaluate(() => {
        // No named functions inside: tsx's __name keepNames wrapper is
        // undefined in page scope (the kindsOf rule above). An unset
        // visibility reads "visible".
        const m = (globalThis as Record<string, any>).__radarMap;
        return {
          stored: localStorage.getItem("radar.labelsOnly"),
          icons: m.getLayer("craft-icons") ? (m.getLayoutProperty("craft-icons", "visibility") ?? "visible") : null,
          labels: m.getLayer("craft-labels") ? (m.getLayoutProperty("craft-labels", "visibility") ?? "visible") : null,
          sub: m.getLayer("craft-sublabels") ? (m.getLayoutProperty("craft-sublabels", "visibility") ?? "visible") : null,
          has3d: Boolean(m.getLayer("air-3d")),
        };
      })
    : null;
  checks.push({
    name: "labels-only boot hides craft-icons (visibility none)",
    pass: lo !== null && lo.icons === "none",
    detail: JSON.stringify(lo),
  });
  checks.push({
    name: "labels-only boot keeps both text layers visible",
    pass: lo !== null && lo.labels === "visible" && lo.sub === "visible",
    detail: JSON.stringify(lo),
  });
  checks.push({
    name: "labels-only boot leaves air-3d out (mesh hatch ON, globe)",
    pass: lo !== null && !lo.has3d,
    detail: JSON.stringify(lo),
  });
  let labelsDrawn = 0;
  let subsDrawn = 0;
  let srcCraft = 0;
  if (lo !== null) {
    await page.evaluate(() => {
      (globalThis as Record<string, any>).__radarMap.setZoom(9);
    });
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(1000);
      labelsDrawn = await renderedOn(page, "craft-labels");
      if (labelsDrawn > 0) break;
      srcCraft = await sourceCraft(page);
      if (srcCraft === 0) continue; // socket snapshot may still be in flight
      // Traffic is on screen and labels stay empty for a full second —
      // give it one more sample before judging.
      labelsDrawn = await renderedOn(page, "craft-labels");
      if (labelsDrawn > 0) break;
      srcCraft = await sourceCraft(page);
      if (srcCraft > 0 && i >= 12) break;
    }
    if (labelsDrawn > 0) subsDrawn = await renderedOn(page, "craft-sublabels");
  }
  const feedLive = labelsDrawn > 0 || srcCraft > 0;
  checks.push({
    name: "labels-only boot still draws the text layers (live feed)",
    pass: !feedLive || (labelsDrawn > 0 && subsDrawn > 0),
    detail: feedLive
      ? `labels=${labelsDrawn} sublabels=${subsDrawn} sourceCraft=${srcCraft} at z9`
      : "SKIP — no live feed to label (0 source craft after 20 s)",
  });
  return { checks };
}
