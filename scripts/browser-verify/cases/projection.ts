import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";

// Projection-toggle experiment (the user report: the globe/flat button "does
// not consistently work"). Report-only: prints every toggle's outcome; the
// only hard checks are that setProjection never throws and that the settled
// getProjection() matches the wish — evidence for the controls.ts gate, not
// a replacement for it.

type ToggleStep = {
  label: string;
  want: string;
  threw: string | null;
  transitions: number;
  projAfter: string | null;
  isStyleLoaded: boolean;
  guardSamples: { at: number; loaded: boolean }[];
  centerBefore: [number, number];
  centerAfter: [number, number];
  zoomBefore: number;
  zoomAfter: number;
  settleMs: number;
  events: string[];
};

type ToggleReport = {
  ok: boolean;
  errors: string[];
  initialProj: string | null;
  steps: ToggleStep[];
  churn: { isStyleLoadedDuringChurn: boolean; setProjectionThrew: string | null; projAfter: string | null } | null;
  applying: { isStyleLoaded: boolean; setProjectionThrew: string | null } | null;
  urlStyle: { mode: string; projAfterSettle: string | null }[];
};

export const name = "projection";
export const description = "globe/flat setProjection toggle experiment (report-only)";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  // Style fetch delayed 2.5 s: while it is in flight the map is in the one
  // state where setProjection legally throws (Style#_checkLoaded).
  await page.route("**/__verify_slow_style.json", async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: 8,
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#000000" } }],
      }),
    });
  });
  // Globe-declaring URL style, 250 ms delayed: three maps exercise when an
  // applyStoredProjection-style "set the wish" call actually sticks.
  await page.route("**/__verify_globe_style.json", async (route) => {
    await new Promise((r) => setTimeout(r, 250));
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: 8,
        projection: { type: "globe" },
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#001122" } }],
      }),
    });
  });
  const rep = await runPageModule<ToggleReport>(page, "/scripts/browser-verify/pages/projection.page.ts", null);
  console.log(`  initial projection: ${rep.initialProj ?? "(none)"}`);
  for (const e of rep.errors) console.log(`  case error: ${e}`);
  for (const s of rep.steps) {
    console.log(
      `  ${s.label}: want=${s.want} got=${s.projAfter ?? "(none)"} threw=${s.threw ?? "no"} ` +
        `transitions=${s.transitions} styleLoaded=${s.isStyleLoaded} ` +
        `center ${JSON.stringify(s.centerBefore)}→${JSON.stringify(s.centerAfter)} zoom ${s.zoomBefore}→${s.zoomAfter} (${s.settleMs}ms)`,
    );
    if (s.events.length) console.log(`    events: ${s.events.join(", ")}`);
    if (s.guardSamples.length) {
      console.log(`    guard (isStyleLoaded during morph): ${s.guardSamples.map((g) => `${g.at}ms:${g.loaded}`).join(" ")}`);
    }
  }
  const allSettled = rep.steps.length > 0 && rep.steps.every((s) => s.projAfter === s.want && s.threw === null);
  if (rep.churn) {
    console.log(
      `  churn (live-update state): isStyleLoaded()=${rep.churn.isStyleLoadedDuringChurn} ` +
        `setProjection threw=${rep.churn.setProjectionThrew ?? "no"} projAfter=${rep.churn.projAfter ?? "?"}`,
    );
  }
  if (rep.applying) {
    console.log(
      `  style-applying: isStyleLoaded()=${rep.applying.isStyleLoaded} setProjection threw=${rep.applying.setProjectionThrew ?? "no"}`,
    );
  }
  if (rep.urlStyle.length) {
    console.log(`  url-style apply timing (style declares globe, wish mercator):`);
    for (const u of rep.urlStyle) console.log(`    ${u.mode.padEnd(10)} → settled ${u.projAfterSettle ?? "(none)"}`);
  }
  return {
    checks: [
      { name: "case executed in-page", pass: rep.ok, detail: rep.errors.join(" | ") || "ok" },
      {
        name: "every toggle settled as wished, no throw",
        pass: rep.ok && allSettled,
        detail: rep.steps.map((s) => `${s.want}→${s.projAfter ?? "?"}${s.threw ? ` THREW ${s.threw}` : ""}`).join(", "),
      },
      {
        name: "churn: aggregate gate would drop the click, setProjection works anyway",
        pass: !!rep.churn && rep.churn.isStyleLoadedDuringChurn === false && rep.churn.setProjectionThrew === null,
        detail: rep.churn
          ? `isStyleLoadedDuringChurn=${rep.churn.isStyleLoadedDuringChurn} threw=${rep.churn.setProjectionThrew ?? "no"}`
          : "not probed",
      },
      {
        name: "style-applying: the one state setProjection legally throws",
        pass: !!rep.applying && rep.applying.setProjectionThrew !== null && rep.applying.isStyleLoaded === false,
        detail: rep.applying ? `threw=${rep.applying.setProjectionThrew}` : "not probed",
      },
      {
        name: "url-style: a style.load-time apply of the wish sticks (no task hop needed)",
        pass:
          rep.urlStyle.some((u) => u.mode === "none" && u.projAfterSettle === "globe") &&
          rep.urlStyle.some((u) => u.mode === "at-event" && u.projAfterSettle === "mercator"),
        detail: rep.urlStyle.map((u) => `${u.mode}→${u.projAfterSettle}`).join(" "),
      },
    ],
  };
}
