import maplibregl from "maplibre-gl";

// In-page projection-toggle experiment (report-only, not an assertion gate):
// builds a scratch map with the app's exact pattern (inline style,
// setProjection after load) and drives the globe/flat toggle the way
// controls.ts does — including a mid-morph re-toggle that samples the very
// guard controls.ts uses (`if (!map.isStyleLoaded()) return;`) at several
// points inside the animation: a false there means the user's second click
// was silently dropped (the "does not consistently work" report).

export type ToggleStep = {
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

export type ToggleReport = {
  ok: boolean;
  errors: string[];
  initialProj: string | null;
  steps: ToggleStep[];
  churn: { isStyleLoadedDuringChurn: boolean; setProjectionThrew: string | null; projAfter: string | null } | null;
  applying: { isStyleLoaded: boolean; setProjectionThrew: string | null } | null;
  urlStyle: { mode: string; projAfterSettle: string | null }[];
};

const projType = (map: maplibregl.Map): string | null => {
  const t = map.getProjection()?.type;
  return typeof t === "string" ? t : null;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function run(): Promise<ToggleReport> {
  const rep: ToggleReport = { ok: false, errors: [], initialProj: null, steps: [], churn: null, applying: null, urlStyle: [] };
  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");
    const map = new maplibregl.Map({
      container,
      style: {
        version: 8,
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#000000" } }],
      },
      center: [0, 0],
      zoom: 2,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    rep.initialProj = projType(map);

    const events: string[] = [];
    let transitions = 0;
    map.on("projectiontransition", () => {
      transitions++;
      events.push(`projectiontransition(${map.getProjection()?.type ?? "?"})`);
    });
    map.on("style.load", () => events.push("style.load"));
    map.on("styledata", () => events.push("styledata"));

    const toggle = async (want: "globe" | "mercator", label: string, interruptAfterMs?: number): Promise<void> => {
      transitions = 0;
      const before = events.length;
      const centerBefore = map.getCenter();
      const zoomBefore = map.getZoom();
      let threw: string | null = null;
      const t0 = performance.now();
      try {
        map.setProjection({ type: want });
      } catch (e) {
        threw = `${(e as Error)?.message ?? e}`;
      }
      let interruptThrew: string | null = null;
      const guardSamples: { at: number; loaded: boolean }[] = [];
      if (interruptAfterMs !== undefined) {
        // Sample the controls.ts guard while the morph runs, then land the
        // interrupting click the user would have made at that moment.
        let elapsed = 0;
        for (const at of interruptAfterMs > 0 ? [0, 30, 80, 150, 250, 400] : [0]) {
          await sleep(at - elapsed);
          elapsed = at;
          guardSamples.push({ at, loaded: Boolean(map.isStyleLoaded()) });
        }
        try {
          map.setProjection({ type: want === "globe" ? "mercator" : "globe" });
        } catch (e) {
          interruptThrew = `${(e as Error)?.message ?? e}`;
        }
        want = want === "globe" ? "mercator" : "globe"; // the interrupting call is the live wish
      }
      await sleep(900); // morph + settle
      const centerAfter = map.getCenter();
      rep.steps.push({
        label: interruptThrew !== null ? `${label} + interrupt` : label,
        want,
        threw: threw ?? interruptThrew,
        transitions,
        projAfter: projType(map),
        isStyleLoaded: Boolean(map.isStyleLoaded()),
        guardSamples,
        centerBefore: [centerBefore.lng, centerBefore.lat],
        centerAfter: [centerAfter.lng, centerAfter.lat],
        zoomBefore: Math.round(zoomBefore * 1000) / 1000,
        zoomAfter: Math.round(map.getZoom() * 1000) / 1000,
        settleMs: Math.round(performance.now() - t0),
        events: events.slice(before),
      });
    };

    await toggle("globe", "setProjection globe (1st)");
    await toggle("mercator", "setProjection mercator (2nd)");
    await toggle("globe", "setProjection globe (3rd)");
    await toggle("mercator", "mid-morph guard sampling + interrupt", 400);
    await toggle("globe", "back to globe (control)");

    // --- the controls.ts gate, A/B'd on this map --------------------------------
    // (a) CHURN: a geojson setData marks the source for reload (Style#
    //     _updatedSources), which Style#loaded() — what map.isStyleLoaded()
    //     returns — counts as not-loaded until the next render drains it.
    //     If isStyleLoaded() reads false here, the shipped isStyleLoaded()
    //     gate would swallow a click — so also verify setProjection works
    //     in the very same state (it does: its precondition is only the
    //     raw applied flag). This is the app's live-traffic steady state.
    map.addSource("churn", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "churn-l", type: "circle", source: "churn", paint: { "circle-radius": 3 } });
    await sleep(300);
    map.setFilter("churn-l", ["has", "kind"]); // same call path the app's live updates take
    const churnGate = Boolean(map.isStyleLoaded());
    let churnThrew: string | null = null;
    try {
      map.setProjection({ type: "mercator" });
    } catch (e) {
      churnThrew = `${(e as Error)?.message ?? e}`;
    }
    rep.churn = { isStyleLoadedDuringChurn: churnGate, setProjectionThrew: churnThrew, projAfter: projType(map) };
    await sleep(500);

    // (b) STYLE-APPLYING: a map whose style fetch is still in flight —
    //     setProjection throws "Style is not done loading." (the one legal
    //     throw; _checkLoaded on the raw applied flag). This is the state
    //     the try/catch gate (not isStyleLoaded) is precisely for.
    try {
      const applyingContainer = document.createElement("div");
      applyingContainer.style.cssText = "position:fixed;width:8px;height:8px;opacity:0";
      document.body.appendChild(applyingContainer);
      const applyingMap = new maplibregl.Map({
        container: applyingContainer,
        style: `${location.origin}/__verify_slow_style.json`,
        center: [0, 0],
        zoom: 1,
        attributionControl: false,
      });
      await sleep(150); // style fetch is deliberately delayed 2.5 s at the proxy
      let applyingThrew: string | null = null;
      try {
        applyingMap.setProjection({ type: "globe" });
      } catch (e) {
        applyingThrew = `${(e as Error)?.message ?? e}`;
      }
      rep.applying = { isStyleLoaded: Boolean(applyingMap.isStyleLoaded()), setProjectionThrew: applyingThrew };
      applyingMap.remove();
      applyingContainer.remove();
    } catch (e) {
      rep.applying = { isStyleLoaded: false, setProjectionThrew: `probe failed: ${(e as Error)?.message ?? e}` };
    }

    // (c) STYLE-URL RESURRECTION PROBE: a URL style declaring globe boots
    //     with globe; when is the stored wish (mercator) applying durable —
    //     at the style.load event, or only one task later? Three maps, three
    //     apply timings; projAfterSettle tells which apply survived
    //     Style#load's async continuation (which can clobber stylesheet
    //     state after the event).
    rep.urlStyle = [];
    for (const mode of ["none", "at-event", "event+task"] as const) {
      const c = document.createElement("div");
      c.style.cssText = "position:fixed;width:8px;height:8px;opacity:0";
      document.body.appendChild(c);
      const m = new maplibregl.Map({
        container: c,
        style: `${location.origin}/__verify_globe_style.json`,
        center: [0, 0],
        zoom: 1,
        attributionControl: false,
      });
      const applyMercator = () => {
        try {
          m.setProjection({ type: "mercator" });
          return "applied";
        } catch (e) {
          return `threw:${(e as Error)?.message ?? e}`;
        }
      };
      const record = new Promise<void>((r) =>
        m.on("style.load", () => {
          if (mode === "none") return r();
          const at = applyMercator();
          if (mode === "at-event") {
            queueMicrotask(() => {
              void at;
              r();
            });
            return;
          }
          setTimeout(() => {
            void at;
            r();
          }, 0);
        }),
      );
      await record;
      await sleep(600);
      const t = m.getProjection()?.type;
      rep.urlStyle.push({ mode, projAfterSettle: typeof t === "string" ? t : null });
      m.remove();
      c.remove();
    }

    rep.ok = true;
    try {
      map.remove();
    } catch {
      /* gone */
    }
  } catch (e) {
    rep.errors.push(`${(e as Error)?.message ?? e}\n${(e as Error)?.stack ?? ""}`);
  }
  return rep;
}
