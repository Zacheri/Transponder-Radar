import { afterEach, describe, expect, it, vi } from "vitest";
import { createQuickSettings } from "../src/ui/quicksettings.js";
import { PATCH_STALE_NOTE } from "../src/ui/settings.js";
import type { QuickSettingsOpts } from "../src/ui/quicksettings.js";
import { todayIso } from "../src/data/basemap-cfg.js";
import type { BasemapChoice, SatelliteDateHint } from "../src/data/basemap-cfg.js";

// Node-env Vitest without jsdom: the same minimal DOM shim as
// test/settings-modal.test.ts (document.createElement/activeElement,
// classList, value/type/checked, child ops, listeners), plus what the quick
// menu itself touches: document.addEventListener + a click target for the
// outside-close test, Node.contains for containment, window.matchMedia for
// the hover-vs-touch posture, and window.setTimeout for the leave grace.

type Listener = (e?: unknown) => void;

class FakeEl {
  value = "";
  min = "";
  max = "";
  step = "";
  type = "";
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  private readonly classes = new Set<string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private _textContent = "";
  private readonly listeners = new Map<string, Listener[]>();
  // className and classList share one set, like the real DOM.
  get className(): string {
    return [...this.classes].join(" ");
  }
  set className(v: string) {
    this.classes.clear();
    for (const c of v.split(" ")) if (c) this.classes.add(c);
  }
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this._textContent;
  }
  set textContent(v: string) {
    this._textContent = v;
    this.children = [];
  }
  readonly classList = {
    add: (c: string) => {
      this.classes.add(c);
    },
    remove: (c: string) => {
      this.classes.delete(c);
    },
    toggle: (c: string, force?: boolean) => {
      const on = force ?? !this.classes.has(c);
      if (on) this.classes.add(c);
      else this.classes.delete(c);
    },
    contains: (c: string) => this.classes.has(c),
  };
  appendChild(c: FakeEl): FakeEl {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  append(...cs: FakeEl[]): void {
    for (const c of cs) this.appendChild(c);
  }
  contains(c: FakeEl): boolean {
    if (c === this) return true;
    return this.children.some((child) => child.contains(c));
  }
  id = "";
  setAttribute(k: string, v: string): void {
    (this as Record<string, unknown>)[`attr:${k}`] = v;
  }
  focus(): void {
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = this;
  }
  addEventListener(t: string, fn: Listener): void {
    const l = this.listeners.get(t) ?? [];
    l.push(fn);
    this.listeners.set(t, l);
  }
  removeEventListener(t: string, fn: Listener): void {
    this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn));
  }
  fire(t: string, e?: unknown): void {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e);
  }
}

const docListeners = new Map<string, Listener[]>();
Object.assign(globalThis as object, {
  document: {
    createElement: (tag: string) => new FakeEl(tag),
    activeElement: null,
    addEventListener: (t: string, fn: Listener) => {
      const l = docListeners.get(t) ?? [];
      l.push(fn);
      docListeners.set(t, l);
    },
    removeEventListener: (t: string, fn: Listener) => {
      docListeners.set(t, (docListeners.get(t) ?? []).filter((f) => f !== fn));
    },
  },
  window: {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: ReturnType<typeof setTimeout>) => clearTimeout(h),
    matchMedia: (q: string) => ({
      matches: matchState.query === q ? matchState.matches : false,
    }),
  },
});

// (hover: none) posture is per-test: touch mode flips matches to true BEFORE
// setup() builds the component (the posture is read once at creation).
const matchState = { query: "(hover: none)", matches: false };

function find(root: FakeEl, pred: (el: FakeEl) => boolean): FakeEl | undefined {
  if (pred(root)) return root;
  for (const c of root.children) {
    const hit = find(c, pred);
    if (hit) return hit;
  }
  return undefined;
}

function must(el: FakeEl | undefined, what: string): FakeEl {
  if (!el) throw new Error(`missing ${what}`);
  return el;
}

function byClass(root: FakeEl, cls: string): FakeEl | undefined {
  return find(root, (el) => el.className.split(" ").includes(cls));
}

const attr = (el: FakeEl, k: string): string | undefined =>
  (el as unknown as Record<string, unknown>)[`attr:${k}`] as string | undefined;

function setup(
  mapDisplay: {
    basemap?: BasemapChoice;
    date?: string;
    blend?: number;
    cartoAvailable?: boolean;
    hint?: SatelliteDateHint;
  } = {},
  air3d: { on?: boolean; exag?: "auto" | number; globe?: boolean; mesh?: boolean } = {},
  motionOn = true,
  wave25b: { labelsOnly?: boolean; sizeMode?: "screen" | "world" } = {},
  wave27: { lod?: number; stream?: boolean; deep?: boolean } = {},
) {
  const root = new FakeEl("div");
  const opts: QuickSettingsOpts = {
    basemapInitial: mapDisplay.basemap ?? "carto",
    satelliteDateInitial: mapDisplay.date ?? "2026-11-28",
    ...(mapDisplay.hint === undefined ? {} : { satelliteDateHint: mapDisplay.hint }),
    blendInitial: mapDisplay.blend ?? 100,
    motionOn,
    iconScaleInitial: 100,
    onIconScale: vi.fn(),
    labelsOnlyOn: wave25b.labelsOnly ?? false,
    onLabelsOnly: vi.fn(),
    iconSizeMode: wave25b.sizeMode ?? "screen",
    onIconSizeMode: vi.fn(),
    mapLodInitial: wave27.lod ?? 0,
    onMapLod: vi.fn(),
    lodStreamOn: wave27.stream ?? true,
    onLodStream: vi.fn(),
    lodDeepOn: wave27.deep ?? false,
    onLodDeep: vi.fn(),
    air3dOn: air3d.on ?? true,
    air3dExag: air3d.exag ?? "auto",
    airMesh3dOn: air3d.mesh ?? true,
    globeInitial: air3d.globe ?? true,
    ...(mapDisplay.cartoAvailable === undefined ? {} : { cartoAvailable: mapDisplay.cartoAvailable }),
    updateImagery: vi.fn().mockResolvedValue(undefined),
    onBasemapChange: vi.fn(),
    onSatelliteDate: vi.fn(),
    satelliteProductInitial: "gibs-aqua" as const,
    onSatelliteProduct: vi.fn(),
    onBlend: vi.fn(),
    onMotion: vi.fn(),
    onAir3d: vi.fn(),
    onAir3dExag: vi.fn(),
    onAirMesh3d: vi.fn(),
  };
  const ui = createQuickSettings(root as unknown as HTMLElement, opts);
  const wrap = must(byClass(root, "quick-settings"), "quick-settings wrap");
  const btn = must(byClass(wrap, "quick-settings-btn"), "quick-settings button");
  const panel = must(byClass(wrap, "quick-settings-panel"), "quick-settings panel");
  const byAria = (label: string, tag?: string) =>
    must(
      find(panel, (el) => attr(el, "aria-label") === label && (tag === undefined || el.tag === tag)),
      `${label} control`,
    );
  const dayBtn = (label: string) =>
    must(
      find(panel, (el) => el.tag === "button" && attr(el, "aria-label") === label),
      `${label} button`,
    );
  const fireDoc = (type: string, e?: unknown): void => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(e);
  };
  return {
    ui,
    opts,
    root,
    wrap,
    btn,
    panel,
    fireDoc,
    isOpen: () => ui.isOpen(),
    basemapSel: () => byAria("Basemap", "select"),
    productSel: () => byAria("Satellite product", "select"),
    satDate: () => byAria("Satellite date", "input"),
    dateLabel: () =>
      must(
        find(
          panel,
          (el) =>
            el.tag === "label" && typeof el.textContent === "string" && el.textContent.startsWith("Satellite date"),
        ),
        "satellite-date label",
      ),
    dateRow: () =>
      must(
        find(panel, (el) => el.tag === "div" && el.className.split(" ").includes("settings-date-row")),
        "satellite-date row",
      ),
    updateBtn: () =>
      must(
        find(panel, (el) => el.tag === "button" && el.textContent === "Update imagery"),
        "update-imagery button",
      ),
    dayBtn,
    blendSlider: () => byAria("Satellite blend", "input"),
    air3dCb: () => byAria("3D altitude view", "input"),
    exagAuto: () => byAria("Auto exaggeration", "input"),
    exagSlider: () => byAria("Altitude exaggeration", "input"),
    air3dHint: () => must(byClass(panel, "settings-air3d-hint"), "3D hint"),
    airMesh3dCb: () => byAria("Aircraft 3D models", "input"),
    airMesh3dHint: () => must(byClass(panel, "settings-airmesh-hint"), "mesh hint"),
    motion: () => byAria("Smooth motion", "input"),
    labelsCb: () => byAria("Labels only", "input"),
    worldCb: () => byAria("World-locked icons", "input"),
    iconScaleSlider: () => byAria("Icon size", "input"),
    lodSlider: () => byAria("Map detail", "input"),
    lodStreamCb: () => byAria("Stream at this detail", "input"),
    lodDeepCb: () => byAria("Pre-warm deeper zooms", "input"),
    lodDeepRow: () =>
      must(
        find(
          panel,
          (el) => el.tag === "div" && el.className.split(" ").includes("settings-lod-deep-row"),
        ),
        "deep-warm row",
      ),
  };
}

afterEach(() => {
  docListeners.clear();
  matchState.matches = false;
  (globalThis.document as unknown as { activeElement: unknown }).activeElement = null;
});

// Open/close posture: hover opens (hover-capable pointers), the click toggles
// everywhere, and Escape / outside clicks / the leave grace close.
describe("quick settings open/close", () => {
  it("boots closed: the button carries the label and aria-expanded", () => {
    const { ui, btn, panel } = setup();
    expect(attr(btn, "aria-label")).toBe("Quick settings");
    expect(attr(btn, "aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    expect(ui.isOpen()).toBe(false);
  });

  it("pointer hover over the control opens", () => {
    const { btn, ui, panel } = setup();
    btn.fire("mouseenter");
    expect(ui.isOpen()).toBe(true);
    expect(panel.hidden).toBe(false);
    expect(attr(btn, "aria-expanded")).toBe("true");
  });

  it("click toggles both ways (keyboard/mouse users)", () => {
    const { btn, ui } = setup();
    btn.fire("click");
    expect(ui.isOpen()).toBe(true);
    btn.fire("click");
    expect(ui.isOpen()).toBe(false);
  });

  it("a click that bubbles from the control itself does not snap shut", () => {
    // In a browser the control's own click also reaches the document
    // listener: containment, not click-swallowing, keeps it correct.
    const { btn, ui, fireDoc } = setup();
    btn.fire("mouseenter");
    fireDoc("click", { target: btn });
    expect(ui.isOpen()).toBe(true);
  });

  it("a click outside the control+panel closes; a click inside does not", () => {
    const { btn, panel, ui, fireDoc } = setup();
    btn.fire("mouseenter");
    expect(ui.isOpen()).toBe(true);
    fireDoc("click", { target: panel }); // bubbles from inside: stays open
    expect(ui.isOpen()).toBe(true);
    fireDoc("click", { target: new FakeEl("div") }); // proven outside
    expect(ui.isOpen()).toBe(false);
  });

  it("Escape closes and returns focus to the control", () => {
    const doc = globalThis.document as unknown as { activeElement: unknown };
    const { btn, panel, ui } = setup();
    btn.fire("click");
    doc.activeElement = panel; // focus somewhere inside
    panel.fire("keydown", { key: "Escape" });
    expect(ui.isOpen()).toBe(false);
    expect(doc.activeElement).toBe(btn);
  });

  it("leaving closes after the grace, and re-entry cancels it", async () => {
    vi.useFakeTimers();
    try {
      const { btn, panel, ui } = setup();
      btn.fire("mouseenter");
      btn.fire("mouseleave"); // crossing the gap
      vi.advanceTimersByTime(150);
      panel.fire("mouseenter"); // reached the panel in time
      vi.advanceTimersByTime(1000);
      expect(ui.isOpen()).toBe(true);
      panel.fire("mouseleave");
      vi.advanceTimersByTime(299);
      expect(ui.isOpen()).toBe(true); // still grace
      vi.advanceTimersByTime(1);
      expect(ui.isOpen()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close() is idempotent and re-hover reopens", () => {
    const { btn, ui } = setup();
    btn.fire("mouseenter");
    ui.close();
    ui.close();
    expect(ui.isOpen()).toBe(false);
    btn.fire("mouseenter");
    expect(ui.isOpen()).toBe(true);
  });
});

// Touch / coarse pointer: hover never happens — the listener is never armed
// and the click toggle carries the surface.
describe("quick settings touch mode", () => {
  it("does not open on hover, still toggles on click", () => {
    matchState.matches = true; // matchMedia("(hover: none)") → matches
    const { btn, ui } = setup();
    btn.fire("mouseenter");
    expect(ui.isOpen()).toBe(false);
    btn.fire("click");
    expect(ui.isOpen()).toBe(true);
  });
});

// Row changes forward to the main-owned callbacks (same values settings.ts
// would emit for the same interaction).
describe("quick settings rows emit", () => {
  it("basemap select forwards the choice (garbage never reaches main)", () => {
    const { opts, basemapSel } = setup();
    const sel = basemapSel();
    sel.value = "gibs";
    sel.fire("change");
    expect(opts.onBasemapChange).toHaveBeenCalledTimes(1);
    expect(opts.onBasemapChange).toHaveBeenCalledWith("gibs");
    sel.value = "banana";
    sel.fire("change");
    expect(opts.onBasemapChange).toHaveBeenCalledTimes(1);
    expect(sel.value).toBe("gibs");
  });

  it("product row commits, garbage never reaches main, sync mirrors without echo", () => {
    const { ui, opts, productSel } = setup({ basemap: "gibs" });
    const sel = productSel();
    sel.value = "gibs-noaa20";
    sel.fire("change");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1);
    expect(opts.onSatelliteProduct).toHaveBeenCalledWith("gibs-noaa20");
    sel.value = "nope";
    sel.fire("change");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1);
    ui.sync({ satelliteProduct: "gibs" });
    expect(sel.value).toBe("gibs");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1);
  });

  it("date commits on Enter and via the calendar change path; arrows shift", () => {
    const { opts, satDate, dayBtn } = setup({ basemap: "gibs", date: "2026-11-28" });
    const d = satDate();
    d.value = "2026-12-02";
    d.fire("change");
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-12-02");
    dayBtn("Previous day").fire("click");
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-12-01");
    dayBtn("Today").fire("click");
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith(todayIso());
    d.value = "2026-12-05";
    d.fire("keydown", { key: "Enter" });
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-12-05");
    d.value = "2026-13-99";
    d.fire("keydown", { key: "Escape" });
    expect(d.value).toBe("2026-12-05"); // restore, no emit
  });

  it("Update imagery calls the seam once per click", () => {
    const { opts, updateBtn } = setup({ basemap: "gibs" });
    updateBtn().fire("click");
    expect(opts.updateImagery).toHaveBeenCalledTimes(1);
  });

  it("blend emits a clamped int and updates its readout", () => {
    const { opts, blendSlider } = setup({ basemap: "gibs", blend: 60 });
    const s = blendSlider();
    s.value = "150";
    s.fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(100);
    expect(s.value).toBe("100");
    s.value = "42.6";
    s.fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(43);
  });

  it("3D checkbox emits; auto-off emits the slider number, auto-on emits auto", () => {
    const { opts, air3dCb, exagAuto, exagSlider } = setup({}, { on: false, exag: "auto", globe: true });
    air3dCb().checked = true;
    air3dCb().fire("change");
    expect(opts.onAir3d).toHaveBeenCalledWith(true);
    exagAuto().checked = false;
    exagAuto().fire("change");
    expect(opts.onAir3dExag).toHaveBeenLastCalledWith(5); // auto seeds the slider at 5
    exagSlider().value = "12.6";
    exagSlider().fire("input");
    expect(exagSlider().value).toBe("13");
    expect(opts.onAir3dExag).toHaveBeenLastCalledWith(13);
    exagAuto().checked = true;
    exagAuto().fire("change");
    expect(opts.onAir3dExag).toHaveBeenLastCalledWith("auto");
  });

  it("motion checkbox emits the new value", () => {
    const { opts, motion } = setup({}, {}, true);
    motion().checked = false;
    motion().fire("change");
    expect(opts.onMotion).toHaveBeenCalledTimes(1);
    expect(opts.onMotion).toHaveBeenCalledWith(false);
  });
});

// Date-row layout (user report 2026-12-09): the 280px panel squished the
// label beside the date input. The stack is structural — settings-date-row
// carries the full-width-label rule (style.css, panel-scoped) — pinned here;
// the label leads the row as a sibling of the controls it used to share a
// squeezed line with.
describe("quick settings date row layout", () => {
  it("the row carries the stacking class; label leads, input never shares its squeezed column", () => {
    const { dateRow, satDate } = setup({ basemap: "gibs" });
    const row = dateRow();
    const classes = row.className.split(" ");
    expect(classes).toContain("settings-row");
    expect(classes).toContain("settings-date-row");
    expect(row.children[0].tag).toBe("label");
    expect(satDate().parent).toBe(row);
  });
});

// The sync/mirror seam: main pushes state in after a change from EITHER
// surface; mirrors update controls without firing callbacks (no echo loop).
describe("quick settings sync mirrors", () => {
  it("basemap sync re-posts the choice and drives the row posture", () => {
    const { ui, opts, basemapSel, blendSlider, satDate } = setup({ basemap: "carto" });
    ui.sync({ basemap: "gibs" });
    expect(basemapSel().value).toBe("gibs");
    expect((satDate() as unknown as { disabled: boolean }).disabled).toBe(false);
    expect((blendSlider() as unknown as { disabled: boolean }).disabled).toBe(false);
    expect(opts.onBasemapChange).not.toHaveBeenCalled();
  });

  it("satelliteDate/blend/motion/air3d sync update controls without emitting", () => {
    const { ui, opts, satDate, blendSlider, motion, air3dCb } = setup({ basemap: "gibs", blend: 60 });
    ui.sync({ satelliteDate: "2026-12-01", blend: 80, motion: false, air3d: false });
    expect(satDate().value).toBe("2026-12-01");
    expect(blendSlider().value).toBe("80");
    expect(motion().checked).toBe(false);
    expect(air3dCb().checked).toBe(false);
    expect(opts.onSatelliteDate).not.toHaveBeenCalled();
    expect(opts.onBlend).not.toHaveBeenCalled();
    expect(opts.onMotion).not.toHaveBeenCalled();
    expect(opts.onAir3d).not.toHaveBeenCalled();
  });

  it("air3dExag sync flips the auto posture and the slider/readout", () => {
    const { ui, opts, exagAuto, exagSlider } = setup({}, { on: true, exag: "auto" });
    expect(exagSlider().value).toBe("5");
    ui.sync({ air3dExag: 8 });
    expect(exagAuto().checked).toBe(false);
    expect(exagSlider().value).toBe("8");
    ui.sync({ air3dExag: "auto" });
    expect(exagAuto().checked).toBe(true);
    expect(exagSlider().value).toBe("8"); // auto keeps the last manual position
    expect(opts.onAir3dExag).not.toHaveBeenCalled();
  });

  it("a blend sync is ignored while the slider is locked (no carto)", () => {
    const { ui, blendSlider } = setup({ basemap: "gibs", blend: 40, cartoAvailable: false });
    expect(blendSlider().value).toBe("100");
    ui.sync({ blend: 30 });
    expect(blendSlider().value).toBe("100");
  });

  it("setSatelliteDate mirrors without emitting (main's heal path)", () => {
    const { ui, opts, satDate } = setup({ basemap: "gibs" });
    ui.setSatelliteDate("2026-11-30");
    expect(satDate().value).toBe("2026-11-30");
    expect(opts.onSatelliteDate).not.toHaveBeenCalled();
  });
});

// The globe gate: mercator disables the 3D rows with the honest hint,
// exactly like settings.ts setGlobe.
describe("quick settings globe gating", () => {
  // Wave 27-B mirror of the settings date-row widening: a patch-view row
  // stays label-only — no date, no imagery refresh, no product write.
  it("a patch view keeps the date row visible but locked and never emits", () => {
    const { opts, satDate, dayBtn, dateRow, updateBtn, productSel } = setup({ basemap: "patch-latest" });
    for (const el of [satDate(), dayBtn("Previous day"), dayBtn("Today")]) {
      expect((el as unknown as { disabled?: boolean }).disabled).toBe(true);
    }
    expect(dateRow().className).not.toContain("settings-row-disabled");
    dayBtn("Today").fire("click");
    satDate().value = "2026-12-01";
    satDate().fire("change");
    satDate().fire("keydown", { key: "Enter" });
    expect(opts.onSatelliteDate).not.toHaveBeenCalled();
    updateBtn().fire("click");
    productSel().fire("change");
    expect(opts.updateImagery).not.toHaveBeenCalled();
    expect(opts.onSatelliteProduct).not.toHaveBeenCalled();
  });

  it("the stale patch note follows sync and the basemap gate", () => {
    const { ui, panel, basemapSel } = setup({ basemap: "patch-best" });
    const note = () => must(byClass(panel, "settings-patch-stale"), "stale note");
    const isHidden = () => (note() as unknown as { hidden?: boolean }).hidden === true;
    expect(isHidden()).toBe(true);
    ui.sync({ patchStaleDate: "2026-12-19" });
    expect(isHidden()).toBe(false);
    expect(note().textContent).toBe(PATCH_STALE_NOTE("2026-12-19"));
    basemapSel().value = "gibs";
    basemapSel().fire("change");
    expect(isHidden()).toBe(true);
    ui.sync({ patchStaleDate: null });
    expect(isHidden()).toBe(true);
  });

  it("3D rows are disabled with the hint when globe is off; setGlobe restores", () => {
    const { ui, air3dCb, exagAuto, exagSlider, air3dHint } = setup({}, { globe: false });
    for (const el of [air3dCb(), exagAuto(), exagSlider()]) {
      expect((el as unknown as { disabled: boolean }).disabled).toBe(true);
      expect(attr(el, "aria-disabled")).toBe("true");
    }
    expect(air3dHint().textContent).toBe("Switch to globe to enable");
    ui.setGlobe(true);
    expect((air3dCb() as unknown as { disabled: boolean }).disabled).toBe(false);
    expect(air3dHint().textContent).toBe("");
    ui.setGlobe(false);
    expect((air3dCb() as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(air3dHint().textContent).toBe("Switch to globe to enable");
  });

  it("globe on but 3D off keeps the exaggeration pair disabled", () => {
    const { air3dCb, exagAuto, exagSlider } = setup({}, { on: false, globe: true });
    expect((air3dCb() as unknown as { disabled: boolean }).disabled).toBe(false);
    expect((exagAuto() as unknown as { disabled: boolean }).disabled).toBe(true);
    expect((exagSlider() as unknown as { disabled: boolean }).disabled).toBe(true);
  });
});

describe("quick settings Aircraft 3D models row (wave 25 hatch)", () => {
  it("checkbox change emits onAirMesh3d with the new value", () => {
    const { opts, airMesh3dCb } = setup({}, { mesh: false, globe: true });
    airMesh3dCb().checked = true;
    airMesh3dCb().fire("change");
    expect(opts.onAirMesh3d).toHaveBeenCalledTimes(1);
    expect(opts.onAirMesh3d).toHaveBeenCalledWith(true);
  });

  it("mercator disables the mesh row with the hint; setGlobe restores it", () => {
    const { ui, airMesh3dCb, airMesh3dHint } = setup({}, { globe: false });
    expect((airMesh3dCb() as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(attr(airMesh3dCb(), "aria-disabled")).toBe("true");
    expect(airMesh3dHint().textContent).toBe("Switch to globe to enable");
    ui.setGlobe(true);
    expect((airMesh3dCb() as unknown as { disabled: boolean }).disabled).toBe(false);
    expect(airMesh3dHint().textContent).toBe("");
    ui.setGlobe(false);
    expect((airMesh3dCb() as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(airMesh3dHint().textContent).toBe("Switch to globe to enable");
  });

  it("sync({airMesh3d}) updates the checkbox without emitting (self-disable mirror)", () => {
    const { ui, opts, airMesh3dCb } = setup({}, { mesh: true, globe: true });
    expect(airMesh3dCb().checked).toBe(true);
    ui.sync({ airMesh3d: false });
    expect(airMesh3dCb().checked).toBe(false);
    expect(opts.onAirMesh3d).not.toHaveBeenCalled();
    ui.sync({ airMesh3d: true });
    expect(airMesh3dCb().checked).toBe(true);
  });
});

describe("quick settings labels-only row (wave 25b)", () => {
  it("seeds from boot and emits onLabelsOnly on change", () => {
    const { opts, labelsCb } = setup({}, {}, true, { labelsOnly: true });
    expect(labelsCb().checked).toBe(true);
    labelsCb().checked = false;
    labelsCb().fire("change");
    expect(opts.onLabelsOnly).toHaveBeenCalledWith(false);
  });

  it("sync({labelsOnly}) updates the checkbox without emitting", () => {
    const { ui, opts, labelsCb } = setup();
    expect(labelsCb().checked).toBe(false);
    ui.sync({ labelsOnly: true });
    expect(labelsCb().checked).toBe(true);
    expect(opts.onLabelsOnly).not.toHaveBeenCalled();
  });
});

describe("quick settings world-lock row (wave 25b)", () => {
  it("seeds from boot and emits onIconSizeMode on change", () => {
    const { opts, worldCb } = setup({}, {}, true, { sizeMode: "world" });
    expect(worldCb().checked).toBe(true);
    worldCb().checked = false;
    worldCb().fire("change");
    expect(opts.onIconSizeMode).toHaveBeenCalledWith("screen");
  });

  it("sync({iconSizeMode}) updates the checkbox without emitting", () => {
    const { ui, opts, worldCb } = setup();
    expect(worldCb().checked).toBe(false);
    ui.sync({ iconSizeMode: "world" });
    expect(worldCb().checked).toBe(true);
    expect(opts.onIconSizeMode).not.toHaveBeenCalled();
  });

  it("the icon-size slider carries min 25 / max 500 / step 5", () => {
    const { iconScaleSlider } = setup();
    expect(iconScaleSlider().min).toBe("25");
    expect(iconScaleSlider().max).toBe("500");
    expect(iconScaleSlider().step).toBe("5");
  });
});

const lodReadout = (s: { lodSlider: () => FakeEl }): FakeEl =>
  must(s.lodSlider().parent?.children.find((c) => c.tag === "span"), "LOD readout span");

describe("quick settings map-detail (LOD) rows (wave 27)", () => {
  it("the slider mirrors the settings Map tab and emits onMapLod with the parsed value", () => {
    const { opts, lodSlider } = setup();
    const slider = lodSlider();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("6");
    expect(slider.step).toBe("1");
    expect(slider.value).toBe("0");
    expect(lodReadout({ lodSlider }).textContent).toBe("Full detail");
    slider.value = "5";
    slider.fire("input");
    expect(opts.onMapLod).toHaveBeenCalledWith(5);
    expect(lodReadout({ lodSlider }).textContent).toBe("+5 stages coarse");
  });

  it("stream defaults on and emits onLodStream on change", () => {
    const { opts, lodStreamCb } = setup();
    expect(lodStreamCb().checked).toBe(true);
    lodStreamCb().checked = false;
    lodStreamCb().fire("change");
    expect(opts.onLodStream).toHaveBeenCalledWith(false);
  });

  it("the deep row hides while stream is on, in both seed and toggle postures", () => {
    const { lodStreamCb, lodDeepRow } = setup();
    expect(lodDeepRow().hidden).toBe(true);
    lodStreamCb().checked = false;
    lodStreamCb().fire("change");
    expect(lodDeepRow().hidden).toBe(false);

    const s = setup({}, {}, true, {}, { stream: false, deep: true });
    expect(s.lodDeepRow().hidden).toBe(false);
    expect(s.lodDeepCb().checked).toBe(true);
    s.lodDeepCb().checked = false;
    s.lodDeepCb().fire("change");
    expect(s.opts.onLodDeep).toHaveBeenCalledWith(false);
  });

  it("sync({mapLod, lodStream, lodDeep}) updates the rows without emitting", () => {
    const { ui, opts, lodSlider, lodStreamCb, lodDeepCb, lodDeepRow } = setup();
    ui.sync({ mapLod: 4, lodStream: false, lodDeep: true });
    expect(lodSlider().value).toBe("4");
    expect(lodReadout({ lodSlider }).textContent).toBe("+4 stages coarse");
    expect(lodStreamCb().checked).toBe(false);
    expect(lodDeepRow().hidden).toBe(false);
    expect(lodDeepCb().checked).toBe(true);
    expect(opts.onMapLod).not.toHaveBeenCalled();
    expect(opts.onLodStream).not.toHaveBeenCalled();
    expect(opts.onLodDeep).not.toHaveBeenCalled();
    ui.sync({ lodStream: true });
    expect(lodDeepRow().hidden).toBe(true);
  });
});

// Wave 27: a visible collapse affordance inside the panel (the hover-away and
// outside-click closes already existed; the button covers coarse pointers).
describe("quick settings collapse button", () => {
  it("hides the panel and keeps the surface closed", () => {
    const { panel, btn, isOpen } = setup();
    btn.fire("click");
    expect(isOpen()).toBe(true);
    const collapse = must(
      find(panel, (el) => attr(el, "aria-label") === "Collapse quick settings"),
      "collapse button",
    );
    collapse.fire("click");
    expect(isOpen()).toBe(false);
    expect(attr(btn, "aria-expanded")).toBe("false");
  });
});
