import { describe, expect, it, vi } from "vitest";
import { API_KEY_ROWS, createSettings, PATCH_STALE_NOTE } from "../src/ui/settings.js";
import type { SettingsStats } from "../src/ui/settings.js";
import { DEFAULT_ZONES_AUTO, type ZonesCfg } from "../src/ui/zones-cfg.js";
import type { Region } from "../src/data/regions.js";
import type { BasemapChoice, SatelliteDateHint } from "../src/data/basemap-cfg.js";
import { todayIso } from "../src/data/basemap-cfg.js";

// Node-env Vitest without jsdom: a minimal DOM shim covering exactly what
// createSettings touches (document.createElement/activeElement, classList,
// dataset, value/type/checked, child ops incl. replaceChildren and the
// textContent-clears-children idiom, listeners, window.setTimeout).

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
  replaceChildren(...cs: FakeEl[]): void {
    this.children = [];
    this.append(...cs);
  }
  id = "";
  setAttribute(k: string, v: string): void {
    (this as Record<string, unknown>)[`attr:${k}`] = v;
  }
  // Supports exactly the selector shapes the modal's focus trap uses:
  // a comma list of bare tag names and [attr] presence tokens.
  querySelectorAll(sel: string): FakeEl[] {
    const toks = sel.split(",").map((s) => s.trim());
    const out: FakeEl[] = [];
    const walk = (el: FakeEl): void => {
      for (const c of el.children) {
        const hit = toks.some((t) =>
          t.startsWith("[")
            ? (c as unknown as Record<string, unknown>)[`attr:${t.slice(1, -1)}`] !== undefined
            : c.tag === t,
        );
        if (hit) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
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

Object.assign(globalThis as object, {
  document: { createElement: (tag: string) => new FakeEl(tag), activeElement: null },
  window: {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: ReturnType<typeof setTimeout>) => clearTimeout(h),
  },
});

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

function allByClass(root: FakeEl, cls: string): FakeEl[] {
  const out: FakeEl[] = [];
  const walk = (el: FakeEl): void => {
    if (el.className.split(" ").includes(cls)) out.push(el);
    for (const c of el.children) walk(c);
  };
  walk(root);
  return out;
}

const attr = (el: FakeEl, k: string): string | undefined =>
  (el as unknown as Record<string, unknown>)[`attr:${k}`] as string | undefined;

const findInputs = (root: FakeEl): FakeEl[] => {
  const out: FakeEl[] = [];
  const walk = (el: FakeEl): void => {
    if (el.tag === "input") out.push(el);
    for (const c of el.children) walk(c);
  };
  walk(root);
  return out;
};

const STATS: SettingsStats = {
  storageCapGb: 10,
  ramCacheGb: 1,
  cacheUsedBytes: 0,
  usedBytes: 0,
  pinnedBytes: 0,
  pins: [],
};

// Fresh storage per modal: boot tab state and toggle persistence read the
// radar keys, so nothing may leak between tests.
function makeStorage(initial: Record<string, string> = {}): {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  map: Map<string, string>;
} {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    map,
  };
}

const DEFAULT_CFG: ZonesCfg = { kinds: [], boostMs: 30000, auto: DEFAULT_ZONES_AUTO };

function setup(
  motionOn = true,
  storage = makeStorage(),
  zonesInitial: ZonesCfg = DEFAULT_CFG,
  mapDisplay: {
    basemap?: BasemapChoice;
    date?: string;
    blend?: number;
    cartoAvailable?: boolean;
    hint?: SatelliteDateHint;
  } = {},
  air3d: { on?: boolean; exag?: "auto" | number; globe?: boolean; mesh?: boolean } = {},
  keys: {
    loadKeys?: () => Promise<Record<string, boolean>>;
    saveKey?: (name: string, value: string) => Promise<void>;
  } = {},
  wave25b: { labelsOnly?: boolean; sizeMode?: "screen" | "world" } = {},
  wave27: { lod?: number; stream?: boolean; deep?: boolean } = {},
) {
  const root = new FakeEl("div");
  let quickApply: ((patch: Record<string, unknown>) => void) | null = null;
  Object.assign(globalThis as object, { localStorage: storage });
  // Live-config holder: getZones() reads it, and tests mutate it to prove
  // every emit merges onto the CURRENT config (the auto-clobber guard).
  let live: ZonesCfg = zonesInitial;
  const opts = {
    satelliteProductInitial: "gibs-aqua" as const,
    onSatelliteProduct: vi.fn(),
    update: vi.fn(),
    removePin: vi.fn(),
    parkHome: vi.fn(),
    clearHome: vi.fn(),
    motionOn,
    setMotion: vi.fn(),
    iconScaleInitial: 100,
    setIconScale: vi.fn(),
    onArmRegion: vi.fn(),
    removeRegion: vi.fn(),
    zonesInitial,
    getZones: () => live,
    onZonesChange: vi.fn(),
    onRegionBoost: vi.fn(),
    kindColor: (k: string) => (k === "military" ? "#ff1122" : "#223344"),
    basemapInitial: mapDisplay.basemap ?? "carto",
    onBasemapChange: vi.fn(),
    satelliteDateInitial: mapDisplay.date ?? "2026-11-28",
    onSatelliteDate: vi.fn(),
    updateImagery: vi.fn(),
    blendInitial: mapDisplay.blend ?? 100,
    onBlend: vi.fn(),
    ...(mapDisplay.cartoAvailable === undefined ? {} : { cartoAvailable: mapDisplay.cartoAvailable }),
    ...(mapDisplay.hint === undefined ? {} : { satelliteDateHint: mapDisplay.hint }),
    air3dOn: air3d.on ?? true,
    setAir3d: vi.fn(),
    air3dExag: air3d.exag ?? "auto",
    setAir3dExag: vi.fn(),
    airMesh3dOn: air3d.mesh ?? true,
    setAirMesh3d: vi.fn(),
    globeInitial: air3d.globe ?? true,
    labelsOnlyOn: wave25b.labelsOnly ?? false,
    setLabelsOnly: vi.fn(),
    iconSizeMode: wave25b.sizeMode ?? "screen",
    setIconSizeMode: vi.fn(),
    mapLodInitial: wave27.lod ?? 0,
    setMapLod: vi.fn(),
    lodStreamOn: wave27.stream ?? true,
    setLodStream: vi.fn(),
    lodDeepOn: wave27.deep ?? false,
    setLodDeep: vi.fn(),
    onQuickSettingsChange: (apply: (patch: Record<string, unknown>) => void) => {
      quickApply = apply;
    },
    loadKeys: vi.fn(keys.loadKeys ?? (async () => ({}) as Record<string, boolean>)),
    saveKey: vi.fn(keys.saveKey ?? (async () => {})),
  };
  const ui = createSettings(root as unknown as HTMLElement, opts);
  // The modal surface: every behavioral test drives controls through the
  // open dialog (hidden panes stay in the tree, so finders reach them).
  ui.open();
  const setLive = (cfg: ZonesCfg): void => {
    live = cfg;
  };
  const park = must(
    find(root, (el) => el.tag === "button" && el.textContent.includes("Park")),
    "park button",
  );
  const clear = must(
    find(root, (el) => el.tag === "button" && el.textContent === "Clear"),
    "clear button",
  );
  const homeVal = must(byClass(root, "settings-home-value"), "home value display");
  const motion = must(
    find(root, (el) => el.tag === "input" && el.type === "checkbox" && attr(el, "aria-label") === "Smooth motion"),
    "smooth-motion checkbox",
  );
  const arm = (label: string) =>
    must(find(root, (el) => el.tag === "button" && el.textContent === label), `${label} button`);
  const byAria = (label: string, tag?: string) =>
    must(
      find(root, (el) => attr(el, "aria-label") === label && (tag === undefined || el.tag === tag)),
      `${label} control`,
    );
  return {
    ui,
    opts,
    root,
    storage,
    setLive,
    productSel: () => byAria("Satellite product", "select"),
    scrim: must(byClass(root, "settings-scrim"), "modal scrim"),
    dialog: must(byClass(root, "settings-modal"), "modal dialog"),
    closeBtn: must(byClass(root, "settings-modal-close"), "close button"),
    tab: (id: string) =>
      must(
        find(root, (el) => el.tag === "button" && attr(el, "role") === "tab" && el.id === `settings-tab-${id}`),
        `${id} tab`,
      ),
    pane: (id: string) =>
      must(find(root, (el) => el.tag === "div" && el.id === `settings-panel-${id}`), `${id} pane`),
    isActive: (el: FakeEl) => el.className.split(" ").includes("is-active"),
    isOpen: () => (must(byClass(root, "settings-scrim"), "scrim") as unknown as { hidden?: boolean }).hidden !== true,
    cap: must(
      find(root, (el) => el.tag === "input" && el.type === "number"),
      "storage-cap input",
    ),
    park,
    clear,
    homeVal,
    motion,
    armAds: arm("+ ADS-B area"),
    armAis: arm("+ AIS area"),
    rows: () => allByClass(root, "settings-region-row"),
    autoCb: () => byAria("Auto hot zones", "input"),
    minSlider: () => byAria("Auto zone formation minimum", "input"),
    rateSlider: () => byAria("Auto poll interval", "input"),
    standdown: () => byAria("Auto stand-down", "select"),
    today: () => must(byClass(root, "settings-boost-today"), "cr-today span"),
    basemapSel: () => byAria("Basemap", "select"),
    satDate: () => byAria("Satellite date", "input"),
    dateLabel: () =>
      must(
        find(root, (el) => el.tag === "label" && typeof el.textContent === "string" && el.textContent.startsWith("Satellite date")),
        "satellite-date label",
      ),
    dayBtn: (label: string) =>
      must(
        find(root, (el) => el.tag === "button" && attr(el, "aria-label") === label),
        `${label} button`,
      ),
    // The one-click switch offered by the placeholder hint (fix wave
    // 2026-12-05): text and aria-label are dynamic ("Use 2026-12-02").
    useBtn: () =>
      must(
        find(root, (el) => el.tag === "button" && el.textContent.startsWith("Use ")),
        "use-day button",
      ),
    // Intra-day slices (2026-12-08): "Update imagery" on the date row —
    // main fetches the newest slices through GET /tiles/refresh.
    updateBtn: () =>
      must(
        find(root, (el) => el.tag === "button" && el.textContent === "Update imagery"),
        "update-imagery button",
      ),
    blendSlider: () => byAria("Satellite blend", "input"),
    air3dCb: () => byAria("3D altitude view", "input"),
    exagAuto: () => byAria("Auto exaggeration", "input"),
    exagSlider: () => byAria("Altitude exaggeration", "input"),
    air3dHint: () => must(byClass(root, "settings-air3d-hint"), "3D hint"),
    airMesh3dCb: () => byAria("Aircraft 3D models", "input"),
    airMesh3dHint: () => must(byClass(root, "settings-airmesh-hint"), "mesh hint"),
    labelsCb: () => byAria("Labels only", "input"),
    worldCb: () => byAria("World-locked icons", "input"),
    iconScaleSlider: () => byAria("Icon size", "input"),
    lodSlider: () => byAria("Map detail", "input"),
    lodStreamCb: () => byAria("Stream at this detail", "input"),
    lodDeepCb: () => byAria("Pre-warm deeper zooms", "input"),
    lodDeepRow: () =>
      must(
        find(root, (el) => el.tag === "div" && el.className.split(" ").includes("settings-lod-deep-row")),
        "deep-warm row",
      ),
    lodNote: () => must(byClass(root, "settings-note"), "LOD note"),
    applyQuick: () => quickApply,
  };
}

describe("settings modal AIS fill home controls", () => {
  it("park and clear buttons invoke their opt callbacks", () => {
    const { opts, park, clear } = setup();
    park.fire("click");
    expect(opts.parkHome).toHaveBeenCalledTimes(1);
    expect(opts.clearHome).not.toHaveBeenCalled();
    clear.fire("click");
    expect(opts.clearHome).toHaveBeenCalledTimes(1);
  });

  it("setStats shows the parked home coords", () => {
    const { ui, homeVal } = setup();
    ui.setStats({ ...STATS, homeRegion: { lat: 35.5, lon: -139.25 } });
    expect(homeVal.textContent).toBe("35.50, -139.25");
  });

  it("setStats shows 'not parked' for a null or absent homeRegion", () => {
    const { ui, homeVal } = setup();
    ui.setStats({ ...STATS, homeRegion: null });
    expect(homeVal.textContent).toBe("not parked");
    ui.setStats(STATS);
    expect(homeVal.textContent).toBe("not parked");
  });
});

describe("settings modal smooth-motion row", () => {
  it("renders checked per the motionOn opt", () => {
    expect(setup(true).motion.checked).toBe(true);
    expect(setup(false).motion.checked).toBe(false);
  });

  it("change fires setMotion with the new checked value", () => {
    const { opts, motion } = setup(true);
    motion.checked = false; // a real browser flips checked before firing change
    motion.fire("change");
    expect(opts.setMotion).toHaveBeenCalledTimes(1);
    expect(opts.setMotion).toHaveBeenCalledWith(false);
    motion.checked = true;
    motion.fire("change");
    expect(opts.setMotion).toHaveBeenCalledTimes(2);
    expect(opts.setMotion).toHaveBeenLastCalledWith(true);
  });
});

describe("settings modal park-button no-key state", () => {
  // createSettings sets `disabled` on a real HTMLButtonElement; the shim
  // carries it as a plain property.
  const disabledOf = (el: FakeEl) => (el as unknown as { disabled?: boolean }).disabled;

  it("disables and relabels the park button when secondaryEnabled is false", () => {
    const { ui, park } = setup();
    expect(disabledOf(park)).toBeFalsy();
    ui.setStats({ ...STATS, secondaryEnabled: false });
    expect(disabledOf(park)).toBe(true);
    expect(park.textContent).toBe("Needs AISCAST_API_KEY");
  });

  it("restores enabled + text when secondaryEnabled flips true", () => {
    const { ui, park } = setup();
    ui.setStats({ ...STATS, secondaryEnabled: false });
    ui.setStats({ ...STATS, secondaryEnabled: true });
    expect(disabledOf(park)).toBe(false);
    expect(park.textContent).toBe("Park AIS fill tile here");
  });

  it("treats a legacy frame without secondaryEnabled as enabled", () => {
    const { ui, park } = setup();
    ui.setStats({ ...STATS, secondaryEnabled: false });
    ui.setStats(STATS);
    expect(disabledOf(park)).toBe(false);
    expect(park.textContent).toBe("Park AIS fill tile here");
  });
});

// spec 2026-11-26 §B: rows render from caller data; armed state is pushed
// back in from main (it can flip from map-side events), so clicks forward
// and setRegionArmed is the single re-render path.
const SEED: Region[] = [
  { id: "a", kind: "adsb", b: [[10, 100], [17, 112]] },
  { id: "b", kind: "ais", b: [[34.5, -120.25], [40, -115]] },
];

describe("settings modal Map sections list", () => {
  it("renders a row per region: chip color, label, size caption, title", () => {
    const { ui, rows } = setup();
    ui.setRegions(SEED);
    const r = rows();
    expect(r.length).toBe(2);
    expect(must(byClass(r[0], "settings-region-chip"), "chip").style.backgroundColor).toBe("#4fc3f7");
    expect(must(byClass(r[0], "settings-region-name"), "name").textContent).toBe("ADS-B area");
    expect(must(byClass(r[0], "settings-region-size"), "size").textContent).toBe("12° × 7°");
    expect(r[0].title).toBe("ADS-B area — click to remove");
    expect(must(byClass(r[1], "settings-region-chip"), "chip").style.backgroundColor).toBe("#4db6ac");
    expect(must(byClass(r[1], "settings-region-name"), "name").textContent).toBe("AIS area");
    expect(must(byClass(r[1], "settings-region-size"), "size").textContent).toBe("5.3° × 5.5°");
    expect(r[1].title).toBe("AIS area — click to remove");
  });

  it("shows the empty hint at boot and again when the list empties", () => {
    const { ui, root, rows } = setup();
    expect(rows().length).toBe(0);
    const hint = must(byClass(root, "settings-region-empty"), "empty hint");
    expect(hint.textContent).toBe("No sections yet — add one, then drag on the map.");
    ui.setRegions(SEED);
    expect(byClass(root, "settings-region-empty")).toBeUndefined();
    ui.setRegions([]);
    expect(rows().length).toBe(0);
    expect(byClass(root, "settings-region-empty")).toBeDefined();
  });

  it("clicking a row removes that region by id", () => {
    const { ui, opts, rows } = setup();
    ui.setRegions(SEED);
    rows()[0].fire("click");
    expect(opts.removeRegion).toHaveBeenCalledTimes(1);
    expect(opts.removeRegion).toHaveBeenCalledWith("a");
    rows()[1].fire("click");
    expect(opts.removeRegion).toHaveBeenLastCalledWith("b");
  });
});

describe("settings modal Map sections arm buttons", () => {
  it("arm forwards the kind; re-click forwards null; the other kind switches", () => {
    const { ui, opts, armAds, armAis } = setup();
    armAds.fire("click");
    expect(opts.onArmRegion).toHaveBeenCalledTimes(1);
    expect(opts.onArmRegion).toHaveBeenCalledWith("adsb");
    ui.setRegionArmed("adsb"); // main echoes the armed state back
    armAds.fire("click");
    expect(opts.onArmRegion).toHaveBeenLastCalledWith(null);
    armAis.fire("click");
    expect(opts.onArmRegion).toHaveBeenLastCalledWith("ais");
  });

  it("setRegionArmed marks exactly one button (aria-pressed + class)", () => {
    const { ui, armAds, armAis } = setup();
    expect(attr(armAds, "aria-pressed")).toBe("false");
    ui.setRegionArmed("ais");
    expect(attr(armAis, "aria-pressed")).toBe("true");
    expect(armAis.className.split(" ")).toContain("settings-btn-armed");
    expect(attr(armAds, "aria-pressed")).toBe("false");
    ui.setRegionArmed(null);
    expect(attr(armAis, "aria-pressed")).toBe("false");
    expect(armAis.className.split(" ")).not.toContain("settings-btn-armed");
  });
});

// User report 2026-11-27: the storage cap auto-applied mid-typing ("it
// applied the first digit"). The input now commits on Enter only; Escape and
// blur restore; the display reformats only on a committed Enter.
describe("settings storage-cap commits on Enter", () => {
  it("typing posts nothing; Enter posts one settings.update", () => {
    const { ui, opts, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    expect(cap.value).toBe("10");
    cap.value = "1";
    cap.fire("input");
    cap.value = "12";
    cap.fire("input");
    expect(opts.update).not.toHaveBeenCalled();
    cap.fire("keydown", { key: "Enter" });
    expect(opts.update).toHaveBeenCalledTimes(1);
    expect(opts.update).toHaveBeenCalledWith({ storageCapGb: 12 });
    expect(cap.value).toBe("12");
  });

  it("the display reformats only on commit: '012.50' commits 12.5 and rewrites", () => {
    const { ui, opts, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    cap.value = "012.50";
    expect(cap.value).toBe("012.50");
    expect(opts.update).not.toHaveBeenCalled();
    cap.fire("keydown", { key: "Enter" });
    expect(opts.update).toHaveBeenCalledWith({ storageCapGb: 12.5 });
    expect(cap.value).toBe("12.5");
  });

  it("Escape posts nothing and restores the committed value", () => {
    const { ui, opts, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    cap.value = "1099";
    cap.fire("keydown", { key: "Escape" });
    expect(opts.update).not.toHaveBeenCalled();
    expect(cap.value).toBe("10");
  });

  it("blur restores without posting; a later Enter still commits", () => {
    const { ui, opts, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    cap.value = "7";
    cap.fire("blur");
    expect(opts.update).not.toHaveBeenCalled();
    expect(cap.value).toBe("10");
    cap.value = "8";
    cap.fire("keydown", { key: "Enter" });
    expect(opts.update).toHaveBeenCalledTimes(1);
    expect(opts.update).toHaveBeenCalledWith({ storageCapGb: 8 });
  });

  it("Enter on empty or non-numeric input posts nothing and keeps the text", () => {
    const { ui, opts, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    cap.value = "";
    cap.fire("keydown", { key: "Enter" });
    cap.value = "abc";
    cap.fire("keydown", { key: "Enter" });
    expect(opts.update).not.toHaveBeenCalled();
    expect(cap.value).toBe("abc");
  });

  it("setStats does not overwrite a focused input mid-typing", () => {
    const { ui, cap } = setup();
    ui.setStats({ ...STATS, storageCapGb: 10 });
    const doc = globalThis.document as unknown as { activeElement: unknown };
    doc.activeElement = cap;
    cap.value = "4";
    ui.setStats({ ...STATS, storageCapGb: 10 });
    expect(cap.value).toBe("4");
    doc.activeElement = null;
  });
});

// The old drawer's header/footer collapse chrome is gone: the modal opens
// from the control-row gear and closes on Escape, a scrim click, or the
// header ×. Focus moves into the dialog on open and back on close.
describe("settings modal open/close", () => {
  it("boots closed: open() shows the dialog, close() hides it", () => {
    const { ui, isOpen, root } = setup();
    void root;
    expect(isOpen()).toBe(true); // setup opened it
    ui.close();
    expect(isOpen()).toBe(false);
    ui.open();
    expect(isOpen()).toBe(true);
  });

  it("Escape closes and focus returns to the opener", () => {
    const doc = globalThis.document as unknown as { activeElement: unknown };
    const gear = new FakeEl("button");
    doc.activeElement = gear;
    const { dialog, isOpen } = setup();
    expect(isOpen()).toBe(true);
    expect(doc.activeElement).not.toBe(gear); // focus moved into the dialog
    dialog.fire("keydown", { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(doc.activeElement).toBe(gear);
  });

  it("a scrim click closes; a click inside the dialog does not", () => {
    const { ui, scrim, dialog, isOpen } = setup();
    scrim.fire("click", { target: dialog });
    expect(isOpen()).toBe(true);
    scrim.fire("click", { target: scrim });
    expect(isOpen()).toBe(false);
    ui.open();
    scrim.fire("click", { target: dialog });
    expect(isOpen()).toBe(true);
  });

  it("bare scrim fire() closes (shim events carry no target)", () => {
    const { scrim, isOpen } = setup();
    scrim.fire("click");
    expect(isOpen()).toBe(false);
  });

  it("the close button closes the modal", () => {
    const { closeBtn, isOpen } = setup();
    expect(attr(closeBtn, "aria-label")).toBe("Close settings");
    closeBtn.fire("click");
    expect(isOpen()).toBe(false);
  });

  it("toggle flips both ways and isOpen mirrors the state", () => {
    const { ui, isOpen } = setup();
    expect(isOpen()).toBe(true);
    ui.toggle();
    expect(isOpen()).toBe(false);
    expect(ui.isOpen()).toBe(false);
    ui.toggle();
    expect(isOpen()).toBe(true);
    expect(ui.isOpen()).toBe(true);
    ui.open(); // idempotent
    expect(isOpen()).toBe(true);
  });

  it("onVisibility reports every open and close (gear aria-pressed glue)", () => {
    const { opts, ui } = setup();
    const seen: boolean[] = [];
    // createSettings keeps the opts object and reads onVisibility per call,
    // so installing it after boot drives the same seam main wires.
    (opts as { onVisibility?: (on: boolean) => void }).onVisibility = (on) => seen.push(on);
    ui.close();
    ui.open();
    ui.toggle();
    expect(seen).toEqual([false, true, false]);
  });

  it("Tab at the last focusable wraps to the first (and back with Shift)", () => {
    const { dialog, ui, root } = setup();
    void ui;
    void root;
    const items = dialog.querySelectorAll("button, input, select, [tabindex]");
    expect(items.length).toBeGreaterThan(3);
    const doc = globalThis.document as unknown as { activeElement: unknown };
    let prevented = false;
    const ev = { key: "Tab", shiftKey: false, preventDefault: () => (prevented = true) };
    items[items.length - 1].focus();
    dialog.fire("keydown", ev);
    expect(prevented).toBe(true);
    expect(doc.activeElement).toBe(items[0]);
    ev.shiftKey = true;
    doc.activeElement = items[0];
    dialog.fire("keydown", ev);
    expect(doc.activeElement).toBe(items[items.length - 1]);
  });
});

// spec 2026-11-27 §F: the Traffic boost group (auto knobs + moved rate
// slider) sits above Map sections, and EVERY emit merges onto the live
// config — the auto-clobber guard (T3 warning).
const LIVE_CFG: ZonesCfg = {
  kinds: ["military"],
  boostMs: 45000,
  auto: { enabled: true, createMin: 4, standdownAt: 1 },
};

describe("settings Traffic boost group", () => {
  it("renders above Map sections with auto, form-≥N, rate and stand-down controls", () => {
    const { root } = setup();
    const titles = allByClass(root, "settings-group-title").map((t) => t.textContent);
    expect(titles).toContain("Traffic boost");
    expect(titles.indexOf("Traffic boost")).toBeLessThan(titles.indexOf("Map sections"));
  });

  it("auto checkbox change emits auto.enabled merged onto the LIVE config", () => {
    const { opts, setLive, autoCb } = setup();
    setLive(LIVE_CFG);
    autoCb().checked = false;
    autoCb().fire("change");
    expect(opts.onZonesChange).toHaveBeenCalledTimes(1);
    expect(opts.onZonesChange.mock.calls[0][0]).toEqual({
      kinds: ["military"],
      boostMs: 45000,
      auto: { enabled: false, createMin: 4, standdownAt: 1 },
    });
  });

  it("form-≥N slider emits a rounded createMin, rewrites its value, updates the span", () => {
    const { opts, setLive, minSlider } = setup(true, undefined, {
      ...DEFAULT_CFG,
      auto: { enabled: true, createMin: 4, standdownAt: 0 },
    });
    setLive({ ...DEFAULT_CFG, auto: { enabled: true, createMin: 4, standdownAt: 0 } });
    const s = minSlider();
    s.value = "7";
    s.fire("input");
    expect((opts.onZonesChange.mock.calls.at(-1)![0] as ZonesCfg).auto.createMin).toBe(7);
    // Out-of-range programmatic values self-heal (clamp 2–10, round).
    s.value = "12.6";
    s.fire("input");
    expect(s.value).toBe("10");
    expect((opts.onZonesChange.mock.calls.at(-1)![0] as ZonesCfg).auto.createMin).toBe(10);
    const val = must(find(s.parent!, (el) => el.className.split(" ").includes("settings-value")), "N span");
    expect(val.textContent).toBe("10");
  });

  it("form-≥N slider is disabled with aria-disabled while auto is off, live on toggle", () => {
    const { minSlider, autoCb } = setup(true, undefined, {
      ...DEFAULT_CFG,
      auto: { enabled: false, createMin: 2, standdownAt: 0 },
    });
    expect((minSlider() as unknown as { disabled?: boolean }).disabled).toBe(true);
    expect(attr(minSlider(), "aria-disabled")).toBe("true");
    const row = must(minSlider().parent ?? undefined, "form row");
    expect(row.className.split(" ")).toContain("settings-row-disabled");
    autoCb().checked = true;
    autoCb().fire("change");
    expect((minSlider() as unknown as { disabled?: boolean }).disabled).toBe(false);
    expect(attr(minSlider(), "aria-disabled")).toBe("false");
  });

  it("auto-off disables the poll-rate slider and the stand-down select too, both directions", () => {
    const { rateSlider, standdown, autoCb } = setup(true, undefined, {
      ...DEFAULT_CFG,
      auto: { enabled: false, createMin: 2, standdownAt: 0 },
    });
    // Same treatment the form-≥N slider gets: disabled + aria-disabled + dim.
    for (const el of [rateSlider(), standdown()]) {
      expect((el as unknown as { disabled?: boolean }).disabled).toBe(true);
      expect(attr(el, "aria-disabled")).toBe("true");
      const row = must(el.parent ?? undefined, "boost control row");
      expect(row.className.split(" ")).toContain("settings-row-disabled");
    }
    autoCb().checked = true;
    autoCb().fire("change");
    for (const el of [rateSlider(), standdown()]) {
      expect((el as unknown as { disabled?: boolean }).disabled).toBe(false);
      expect(attr(el, "aria-disabled")).toBe("false");
      const row = must(el.parent ?? undefined, "boost control row");
      expect(row.className.split(" ")).not.toContain("settings-row-disabled");
    }
  });

  it("auto poll rate slider (moved from filters) emits a clamped boostMs", () => {
    const { opts, setLive, rateSlider } = setup();
    setLive({ ...LIVE_CFG, boostMs: 30000 });
    const s = rateSlider();
    s.value = "5000";
    s.fire("input");
    expect((opts.onZonesChange.mock.calls.at(-1)![0] as ZonesCfg).boostMs).toBe(10000);
    expect(s.value).toBe("10000");
    s.value = "500000";
    s.fire("input");
    expect((opts.onZonesChange.mock.calls.at(-1)![0] as ZonesCfg).boostMs).toBe(120000);
    expect(s.value).toBe("120000");
    // Kinds and auto are NOT this control's to change: they ride through.
    expect(opts.onZonesChange.mock.calls.at(-1)![0]).toEqual({
      kinds: ["military"],
      boostMs: 120000,
      auto: LIVE_CFG.auto,
    });
  });

  it("stand-down select maps its three options to 0/1/2", () => {
    const { opts, setLive, standdown } = setup();
    setLive(LIVE_CFG);
    const sel = standdown();
    const options = sel.children.map((o) => [o.value, o.textContent]);
    expect(options).toEqual([
      ["0", "never"],
      ["1", "after 1 boosted section"],
      ["2", "after 2 boosted sections"],
    ]);
    sel.value = "2";
    sel.fire("change");
    expect((opts.onZonesChange.mock.calls.at(-1)![0] as ZonesCfg).auto.standdownAt).toBe(2);
  });

  it("group header shows 'N cr today' from stats and hides at zero/absent", () => {
    const { ui, today } = setup();
    ui.setStats({ ...STATS, boostCreditsToday: 143 });
    expect(today().textContent).toBe("143 cr today");
    ui.setStats({ ...STATS, boostCreditsToday: 0 });
    expect(today().textContent).toBe("");
    ui.setStats(STATS);
    expect(today().textContent).toBe("");
  });
});

// Section boost editors (spec §F): chevron vs remove-click split, per-section
// enable/kinds/rate, and the money readout from shared/credits.
const BOOST_SEED: Region[] = [
  { id: "a", kind: "adsb", b: [[10, 100], [17, 112]] }, // 12° × 7° → cost 2
  { id: "b", kind: "adsb", b: [[0, 0], [4, 4]], boost: { enabled: true, kinds: ["military"], boostMs: 30000 } },
  { id: "c", kind: "ais", b: [[1, 1], [2, 2]] },
];

const chevrons = (row: FakeEl) =>
  row.children.filter((el) => el.className.split(" ").includes("settings-region-expand"));

const clickEvt = () => {
  let stopped = false;
  return { evt: { stopPropagation: () => (stopped = true) }, wasStopped: () => stopped };
};

describe("settings section boost editor", () => {
  it("ADS-B rows get a chevron (aria-expanded), AIS rows do not", () => {
    const { ui, rows } = setup();
    ui.setRegions(BOOST_SEED);
    const r = rows();
    expect(chevrons(r[0]).length).toBe(1);
    expect(chevrons(r[1]).length).toBe(1);
    expect(chevrons(r[2]).length).toBe(0);
    expect(attr(chevrons(r[0])[0], "aria-expanded")).toBe("false");
  });

  it("chevron click stops propagation, expands the editor, and never removes", () => {
    const { ui, opts, rows, root } = setup();
    ui.setRegions(BOOST_SEED);
    const { evt, wasStopped } = clickEvt();
    chevrons(rows()[0])[0].fire("click", evt);
    expect(wasStopped()).toBe(true);
    expect(opts.removeRegion).not.toHaveBeenCalled();
    expect(attr(chevrons(rows()[0])[0], "aria-expanded")).toBe("true");
    expect(byClass(root, "settings-region-editor")).toBeDefined();
    // Row click still removes.
    rows()[0].fire("click");
    expect(opts.removeRegion).toHaveBeenCalledWith("a");
  });

  it("editor shows enable, air-kind checkboxes (data-boost-kind, tinted, never data-kind) and rate", () => {
    const { ui, root, rows } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[0])[0].fire("click", clickEvt().evt);
    const ed = must(byClass(root, "settings-region-editor"), "editor");
    const cbs = findInputs(ed).filter((el) => el.type === "checkbox");
    const enable = cbs.find((el) => attr(el, "aria-label") === "Enable boost");
    expect(enable).toBeDefined();
    expect(enable!.checked).toBe(false);
    const kindCbs = cbs.filter((el) => el.dataset.boostKind !== undefined);
    expect(kindCbs.map((el) => el.dataset.boostKind)).toEqual(["commercial", "business", "military", "general"]);
    for (const el of cbs) expect(el.dataset.kind).toBeUndefined();
    expect(kindCbs.find((el) => el.dataset.boostKind === "military")!.style.accentColor).toBe("#ff1122");
    const slider = must(find(ed, (el) => el.tag === "input" && el.type === "range"), "rate slider");
    expect(attr(slider, "aria-label")).toBe("Section boost interval");
    // The stored-boost row seeds checked/enabled state from Region.boost.
    chevrons(rows()[1])[0].fire("click", clickEvt().evt);
    const eds = allByClass(root, "settings-region-editor");
    const ed2 = eds[eds.length - 1];
    const enable2 = must(find(ed2, (el) => attr(el, "aria-label") === "Enable boost"), "enable cb");
    expect(enable2.checked).toBe(true);
    const mil2 = must(find(ed2, (el) => el.dataset.boostKind === "military"), "military cb");
    expect(mil2.checked).toBe(true);
  });

  it("enable change emits {enabled:true, kinds:[], boostMs:30000} via onRegionBoost", () => {
    const { ui, opts, root, rows } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[0])[0].fire("click", clickEvt().evt);
    const ed = must(byClass(root, "settings-region-editor"), "editor");
    const enable = must(find(ed, (el) => attr(el, "aria-label") === "Enable boost"), "enable cb");
    enable.checked = true;
    enable.fire("change");
    expect(opts.onRegionBoost).toHaveBeenCalledWith("a", { enabled: true, kinds: [], boostMs: 30000 });
  });

  it("kind checkbox change emits canonical-order kinds preserving enable + rate", () => {
    const { ui, opts, root, rows } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[1])[0].fire("click", clickEvt().evt);
    const eds = allByClass(root, "settings-region-editor");
    const ed = eds[eds.length - 1];
    const gen = must(find(ed, (el) => el.dataset.boostKind === "general"), "general cb");
    gen.checked = true;
    gen.fire("change");
    const last = opts.onRegionBoost.mock.calls.at(-1)!;
    expect(last[0]).toBe("b");
    expect(last[1]).toEqual({ enabled: true, kinds: ["military", "general"], boostMs: 30000 });
  });

  it("rate slider emits a clamped boostMs and updates the ~cr/day readout", () => {
    const { ui, opts, root, rows } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[0])[0].fire("click", clickEvt().evt);
    const ed = must(byClass(root, "settings-region-editor"), "editor");
    const readout = must(byClass(ed, "settings-region-readout"), "readout");
    const cr = readout.children[0]; // shim: a parent's own textContent excludes children
    // 12° × 7° → area 84 → cost 2; 86 400 000/30 000 × 2 = 5 760.
    expect(cr.textContent).toBe("~5,760 cr/day");
    const slider = must(find(ed, (el) => el.tag === "input" && el.type === "range"), "rate slider");
    slider.value = "15000";
    slider.fire("input");
    expect(opts.onRegionBoost).toHaveBeenLastCalledWith("a", { enabled: false, kinds: [], boostMs: 15000 });
    expect(cr.textContent).toBe("~11,520 cr/day");
    slider.value = "900000";
    slider.fire("input");
    expect((opts.onRegionBoost.mock.calls.at(-1)![1] as { boostMs: number }).boostMs).toBe(120000);
  });

  it("setRegionActivity badges boosted ADS-B rows active/idle; unknown until first call", () => {
    const { ui, root, rows } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[1])[0].fire("click", clickEvt().evt);
    let lives = allByClass(root, "settings-region-live");
    expect(lives[lives.length - 1].textContent).toBe(""); // legacy frames: idle-unknown
    expect(lives[lives.length - 1].classList.contains("active")).toBe(false);
    ui.setRegionActivity(new Set(["zz"]));
    lives = allByClass(root, "settings-region-live");
    expect(lives[lives.length - 1].textContent).toBe("idle");
    expect(lives[lives.length - 1].classList.contains("active")).toBe(false);
    ui.setRegionActivity(new Set(["b"]));
    lives = allByClass(root, "settings-region-live");
    expect(lives[lives.length - 1].textContent).toBe("active");
    // The CSS accent is `.settings-region-live.active` — the renderer must
    // toggle the class, not just swap the text.
    expect(lives[lives.length - 1].classList.contains("active")).toBe(true);
  });

  it("setStats creditsToday does not disturb the editor's expansion", () => {
    const { ui, rows, root } = setup();
    ui.setRegions(BOOST_SEED);
    chevrons(rows()[0])[0].fire("click", clickEvt().evt);
    expect(byClass(root, "settings-region-editor")).toBeDefined();
    ui.setRegions(BOOST_SEED); // re-render path keeps the component-local set
    expect(byClass(root, "settings-region-editor")).toBeDefined();
    expect(byClass(root, "settings-boost-today")).toBeDefined();
  });
});

// Wave 14 §C: the Map display group — basemap select (the drawer's only
// select, stand-down idiom), satellite date (commit-on-enter + day arrows +
// Today, GIBS-only, max = UTC today), blend slider (0–100, satellite views
// only and honest-disable without carto — fix wave 2026-12-01 drawer honesty).
describe("settings Map display group", () => {
  const disabledOf = (el: FakeEl) => (el as unknown as { disabled?: boolean }).disabled;
  const disabled = (el: FakeEl) => disabledOf(el) === true;

  it("renders a titled group with the 8-option basemap select", () => {
    const { root, basemapSel } = setup();
    const titles = allByClass(root, "settings-group-title").map((t) => t.textContent);
    expect(titles).toContain("Map display");
    const sel = basemapSel();
    expect(sel.children.map((o) => [o.value, o.textContent])).toEqual([
      ["carto", "Dark — CARTO"],
      ["openfreemap", "Dark — OpenFreeMap"],
      ["gibs", "Satellite — true color (NASA GIBS)"],
      ["cloudless", "Satellite — cloudless (Sentinel-2)"],
      ["esri", "Satellite — Esri (street level)"],
      ["usgs", "Satellite — USGS (US, street level)"],
      ["patch-latest", "Satellite — patchwork: newest verified"],
      ["patch-best", "Satellite — patchwork: highest resolution"],
    ]);
    expect(sel.value).toBe("carto");
  });

  it("select change forwards the new choice", () => {
    const { opts, basemapSel } = setup();
    const sel = basemapSel();
    sel.value = "gibs";
    sel.fire("change");
    expect(opts.onBasemapChange).toHaveBeenCalledTimes(1);
    expect(opts.onBasemapChange).toHaveBeenCalledWith("gibs");
    sel.value = "openfreemap";
    sel.fire("change");
    expect(opts.onBasemapChange).toHaveBeenLastCalledWith("openfreemap");
  });

  it("the date row is enabled only while gibs is selected (live on change)", () => {
    const { satDate, dayBtn, basemapSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "carto" });
    for (const el of [satDate(), dayBtn("Previous day"), dayBtn("Next day"), dayBtn("Today")]) {
      expect(disabled(el)).toBe(true);
      expect(attr(el, "aria-disabled")).toBe("true");
    }
    basemapSel().value = "gibs";
    basemapSel().fire("change");
    for (const el of [satDate(), dayBtn("Previous day"), dayBtn("Next day"), dayBtn("Today")]) {
      expect(disabled(el)).toBe(false);
      expect(attr(el, "aria-disabled")).toBe("false");
    }
  });

  // Wave 27-B: the date row widened to the satellite family — patch views
  // keep it visible (label-only, the server picks the day) to carry the
  // stitch stale note; NO WRITE may ever leave a patch-view row — not the
  // date, not the imagery refresh, not the product.
  it("a patch view keeps the date row visible but locked and never emits", () => {
    const { opts, root, satDate, dayBtn, updateBtn, productSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "patch-latest" });
    for (const el of [satDate(), dayBtn("Previous day"), dayBtn("Next day"), dayBtn("Today")]) {
      expect(disabled(el)).toBe(true);
      expect(attr(el, "aria-disabled")).toBe("true");
    }
    expect(must(byClass(root, "settings-date-row"), "date row").className).not.toContain("settings-row-disabled");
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

  it("the patch stale note renders only for a patch view with a staleDate", () => {
    const { ui, root, basemapSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "patch-best" });
    const note = () => must(byClass(root, "settings-patch-stale"), "stale note");
    const isHidden = () => (note() as unknown as { hidden?: boolean }).hidden === true;
    ui.setStats(STATS); // legacy frame: no patch truth in, no note out
    expect(isHidden()).toBe(true);
    expect(note().textContent).toBe("");
    ui.setStats({ ...STATS, patchStaleDate: "2026-12-19" });
    expect(isHidden()).toBe(false);
    expect(note().textContent).toBe(PATCH_STALE_NOTE("2026-12-19"));
    expect(note().textContent).toBe("stale \u2014 2026-12-19");
    // The note describes the patch view; a gibs row must not inherit it…
    basemapSel().value = "gibs";
    basemapSel().fire("change");
    expect(isHidden()).toBe(true);
    // …and the next fresh stitch (staleDate null) clears it.
    basemapSel().value = "patch-best";
    basemapSel().fire("change");
    expect(isHidden()).toBe(false);
    ui.setStats({ ...STATS, patchStaleDate: null });
    expect(isHidden()).toBe(true);
  });

  // Intra-day slices (2026-12-08): GIBS publishes today through the UTC day,
  // so the row carries an Update button (main fetches /tiles/refresh, clears
  // the probe cache and rebuilds the source) and honest copy while the
  // effective date is today.
  it("an Update imagery button on the date row calls the seam once per click", () => {
    const { opts, updateBtn } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const btn = updateBtn();
    expect(disabled(btn)).toBe(false);
    btn.fire("click");
    expect(opts.updateImagery).toHaveBeenCalledTimes(1);
    btn.fire("click");
    expect(opts.updateImagery).toHaveBeenCalledTimes(2);
  });

  it("Update imagery rides the date row's enable posture (gibs only)", () => {
    const { updateBtn, basemapSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "carto" });
    expect(disabled(updateBtn())).toBe(true);
    expect(attr(updateBtn(), "aria-disabled")).toBe("true");
    basemapSel().value = "gibs";
    basemapSel().fire("change");
    expect(disabled(updateBtn())).toBe(false);
    expect(attr(updateBtn(), "aria-disabled")).toBe("false");
  });

  it("a today date row says the imagery fills in through the day", () => {
    const today = new Date().toISOString().slice(0, 10);
    const { dateLabel, updateBtn } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", date: today });
    expect(dateLabel().textContent).toBe("Satellite date (fills in through the day)");
    expect(String((dateLabel() as unknown as { title?: string }).title ?? "")).toContain(
      "grows as satellite passes arrive",
    );
    expect(disabled(updateBtn())).toBe(false);
  });

  it("the today note yields to a real hint and returns when the hint clears", () => {
    const today = new Date().toISOString().slice(0, 10);
    const { ui, dateLabel } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", date: today });
    ui.setSatelliteDateHint({ kind: "no-data" });
    expect(dateLabel().textContent).toBe("Satellite date (no satellite imagery available yet)");
    ui.setSatelliteDateHint({ kind: "none" });
    expect(dateLabel().textContent).toBe("Satellite date (fills in through the day)");
  });

  it("a past date row stays plain — the note is today-only", () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const { dateLabel } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", date: yesterday });
    expect(dateLabel().textContent).toBe("Satellite date");
  });

  // Fix wave 2026-12-05 — the date row renders the boot heal's verdict:
  // "switched" names the lost wish and the shown day, "placeholder" keeps the
  // no-imagery label and offers a one-click switch, "no-data" says nothing is
  // published anywhere yet.
  it("the date label is plain when the boot probe found imagery", () => {
    const { dateLabel } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    expect(dateLabel().textContent).toBe("Satellite date");
  });

  it("a switched hint names the wanted and shown days with an explanatory tooltip", () => {
    const { dateLabel, satDate } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "gibs",
      date: "2026-12-02",
      hint: { kind: "switched", wanted: "2026-12-04" },
    });
    expect(dateLabel().textContent).toBe("Satellite date (2026-12-04 has no imagery — showing 2026-12-02)");
    expect(String((dateLabel() as unknown as { title?: string }).title ?? "")).toBe(
      "This day is published later; the newest real imagery is shown automatically.",
    );
    // The input shows the SHOWN date — the map renders it, so the row lies by
    // omission otherwise.
    expect(satDate().value).toBe("2026-12-02");
  });

  it("a placeholder hint keeps the no-imagery label and offers a one-click Use button", () => {
    const { dateLabel, useBtn, opts } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "gibs",
      date: "2026-12-04",
      hint: { kind: "placeholder", useDate: "2026-12-02" },
    });
    expect(dateLabel().textContent).toBe("Satellite date (no imagery for this date)");
    expect(String((dateLabel() as unknown as { title?: string }).title ?? "").length).toBeGreaterThan(10);
    const btn = useBtn();
    expect(btn.textContent).toBe("Use 2026-12-02");
    btn.fire("click");
    expect(opts.onSatelliteDate).toHaveBeenCalledTimes(1);
    expect(opts.onSatelliteDate).toHaveBeenCalledWith("2026-12-02");
  });

  it("a no-data hint says nothing is published yet", () => {
    const { dateLabel } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "gibs",
      hint: { kind: "no-data" },
    });
    expect(dateLabel().textContent).toBe("Satellite date (no satellite imagery available yet)");
    expect(String((dateLabel() as unknown as { title?: string }).title ?? "").length).toBeGreaterThan(10);
  });

  it("no Use button while the row carries no placeholder hint", () => {
    const { root, ui } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const anyUse = () =>
      find(root, (el) => el.tag === "button" && el.textContent.startsWith("Use "));
    expect(anyUse()).toBeUndefined();
    ui.setSatelliteDateHint({ kind: "placeholder", useDate: "2026-12-02" });
    expect(anyUse()).toBeDefined();
    expect((anyUse() as unknown as { hidden?: boolean }).hidden).not.toBe(true);
    ui.setSatelliteDateHint({ kind: "none" });
    expect((anyUse() as unknown as { hidden?: boolean }).hidden).toBe(true);
  });

  it("setSatelliteDateHint flips the label both ways", () => {
    const { ui, dateLabel } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const plain = dateLabel().textContent;
    ui.setSatelliteDateHint({ kind: "no-data" });
    expect(dateLabel().textContent).toBe("Satellite date (no satellite imagery available yet)");
    ui.setSatelliteDateHint({ kind: "none" });
    expect(dateLabel().textContent).toBe(plain);
  });

  it("the native calendar picker commits via change (the no-keydown path)", () => {
    // Picking from the popup calendar fires change with a complete value and
    // NO Enter keydown — listening only to Enter silently dropped every
    // calendar pick (user: "nothing past 12/1 renders"), and blur restored.
    const { opts, satDate } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const d = satDate();
    d.value = "2026-12-02";
    d.fire("change");
    expect(opts.onSatelliteDate).toHaveBeenCalledTimes(1);
    expect(opts.onSatelliteDate).toHaveBeenCalledWith("2026-12-02");
    // blur after a committed change keeps the new value (no visual revert)
    d.fire("blur");
    expect(d.value).toBe("2026-12-02");
    expect(opts.onSatelliteDate).toHaveBeenCalledTimes(1);
  });

  it("change with an empty value commits nothing (cleared field mid-edit)", () => {
    const { opts, satDate } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const d = satDate();
    d.value = "";
    d.fire("change");
    expect(opts.onSatelliteDate).not.toHaveBeenCalled();
  });

  it("date commits on Enter only; Escape posts nothing and restores", () => {
    const { opts, satDate } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const d = satDate();
    expect(d.value).toBe("2026-11-28");
    d.value = "2026-12-04";
    d.fire("input");
    expect(opts.onSatelliteDate).not.toHaveBeenCalled();
    d.fire("keydown", { key: "Enter" });
    expect(opts.onSatelliteDate).toHaveBeenCalledTimes(1);
    expect(opts.onSatelliteDate).toHaveBeenCalledWith("2026-12-04");
    d.value = "2026-13-99";
    d.fire("keydown", { key: "Escape" });
    expect(opts.onSatelliteDate).toHaveBeenCalledTimes(1);
    expect(d.value).toBe("2026-12-04");
  });

  it("day arrows commit shifted dates and wrap months/years/leap days", () => {
    const { opts, satDate, dayBtn } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "gibs",
      date: "2026-03-01",
    });
    dayBtn("Previous day").fire("click");
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-02-28");
    expect(satDate().value).toBe("2026-02-28");
    dayBtn("Next day").fire("click"); // back over the boundary
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-03-01");

    const y = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", date: "2025-12-31" });
    y.dayBtn("Next day").fire("click");
    expect(y.opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-01-01");

    const leap = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", date: "2024-02-29" });
    leap.dayBtn("Next day").fire("click");
    expect(leap.opts.onSatelliteDate).toHaveBeenLastCalledWith("2024-03-01");
    leap.dayBtn("Previous day").fire("click");
    leap.dayBtn("Previous day").fire("click");
    expect(leap.opts.onSatelliteDate).toHaveBeenLastCalledWith("2024-02-28");
  });

  it("Today commits the current UTC date", () => {
    const { opts, satDate, dayBtn } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "gibs",
      date: "2020-01-01",
    });
    dayBtn("Today").fire("click");
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith(todayIso());
    expect(satDate().value).toBe(todayIso());
  });

  it("the date input caps at today (max = UTC today)", () => {
    const { satDate } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    expect((satDate() as unknown as { max?: string }).max).toBe(todayIso());
  });

  it("setSatelliteDate rewrites the input (main's corrupt→today heal)", () => {
    const { ui, opts, satDate, dayBtn } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    satDate().value = "banana";
    satDate().fire("keydown", { key: "Enter" });
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("banana"); // raw emit, main normalizes
    ui.setSatelliteDate("2026-11-30");
    expect(satDate().value).toBe("2026-11-30");
    dayBtn("Next day").fire("click"); // arrows build on the healed baseline
    expect(opts.onSatelliteDate).toHaveBeenLastCalledWith("2026-12-01");
  });

  it("blend slider emits rounded clamped ints 0–100 and updates its readout", () => {
    const { opts, blendSlider } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const s = blendSlider();
    const props = s as unknown as Record<string, string>;
    expect([props.min, props.max, props.step]).toEqual(["0", "100", "1"]);
    expect(s.value).toBe("100");
    s.value = "42.6";
    s.fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(43);
    expect(s.value).toBe("43");
    const val = must(find(s.parent!, (el) => el.className.split(" ").includes("settings-value")), "blend span");
    expect(val.textContent).toBe("43 %");
    s.value = "150";
    s.fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(100);
    expect(s.value).toBe("100");
    s.value = "-5";
    s.fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(0);
    // Garbage posts nothing.
    opts.onBlend.mockClear();
    s.value = "abc";
    s.fire("input");
    expect(opts.onBlend).not.toHaveBeenCalled();
  });

  it("blend starts from blendInitial; disabled at 100 when carto is unavailable", () => {
    const { blendSlider } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", blend: 65 });
    expect(disabled(blendSlider())).toBe(false);
    expect(blendSlider().value).toBe("65");
    const off = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs", blend: 40, cartoAvailable: false });
    expect(disabled(off.blendSlider())).toBe(true);
    expect(attr(off.blendSlider(), "aria-disabled")).toBe("true");
    expect(off.blendSlider().value).toBe("100");
    off.blendSlider().value = "30";
    off.blendSlider().fire("input");
    expect(off.opts.onBlend).not.toHaveBeenCalled();
  });

  it("blend is disabled unless a satellite basemap is selected (drawer honesty, like the date row)", () => {
    const { opts, blendSlider, basemapSel } = setup(true, undefined, DEFAULT_CFG, {
      basemap: "carto",
      blend: 40,
    });
    expect(disabled(blendSlider())).toBe(true);
    expect(attr(blendSlider(), "aria-disabled")).toBe("true");
    blendSlider().value = "20";
    blendSlider().fire("input");
    expect(opts.onBlend).not.toHaveBeenCalled();
    basemapSel().value = "cloudless";
    basemapSel().fire("change");
    expect(disabled(blendSlider())).toBe(false);
    expect(attr(blendSlider(), "aria-disabled")).toBe("false");
    blendSlider().value = "20";
    blendSlider().fire("input");
    expect(opts.onBlend).toHaveBeenLastCalledWith(20);
    // Wave 22: the deep-zoom choices join the blend family too.
    for (const choice of ["esri", "usgs"] as const) {
      basemapSel().value = choice;
      basemapSel().fire("change");
      expect(disabled(blendSlider())).toBe(false);
    }
    basemapSel().value = "openfreemap";
    basemapSel().fire("change");
    expect(disabled(blendSlider())).toBe(true);
    // Stays locked when a satellite view is picked without carto available.
    const off = setup(true, undefined, DEFAULT_CFG, { basemap: "cloudless", cartoAvailable: false });
    expect(disabled(off.blendSlider())).toBe(true);
  });
});

// Wave 15 §C: the Display group's 3D rows — globe-only gating (R3), the
// exaggeration pair disabled while 3D is off, and the auto/manual split.
describe("settings 3D altitude view rows", () => {
  const disabledOf = (el: FakeEl) => (el as unknown as { disabled?: boolean }).disabled;
  const dim = (el: FakeEl) => {
    // Checkboxes live inside their label; the dim class sits on the row.
    let row: FakeEl | null = el.parent;
    while (row && !row.className.split(" ").includes("settings-row")) row = row.parent;
    return row !== null && row.className.split(" ").includes("settings-row-disabled");
  };

  it("renders the checkbox + auto checkbox + 1–20 slider in the Display group", () => {
    const { root, air3dCb, exagAuto, exagSlider } = setup();
    const titles = allByClass(root, "settings-group-title").map((t) => t.textContent);
    expect(titles).toContain("Display");
    expect(air3dCb().type).toBe("checkbox");
    expect(exagAuto().type).toBe("checkbox");
    const props = exagSlider() as unknown as Record<string, string>;
    expect([exagSlider().type, props.min, props.max, props.step]).toEqual(["range", "1", "20", "1"]);
  });

  it("seeds from opts: on/exag number lands checked and positioned", () => {
    const { air3dCb, exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, {
      on: true,
      exag: 8,
      globe: true,
    });
    expect(air3dCb().checked).toBe(true);
    expect(exagAuto().checked).toBe(false);
    expect(exagSlider().value).toBe("8");
    const auto = setup(true, undefined, DEFAULT_CFG, {}, { on: false, exag: "auto", globe: true });
    expect(auto.air3dCb().checked).toBe(false);
    expect(auto.exagAuto().checked).toBe(true);
    expect(auto.exagSlider().value).toBe("5"); // auto seeds the slider at 5
  });

  it("checkbox change emits setAir3d with the new value", () => {
    const { opts, air3dCb } = setup(true, undefined, DEFAULT_CFG, {}, { on: false });
    air3dCb().checked = true;
    air3dCb().fire("change");
    expect(opts.setAir3d).toHaveBeenCalledTimes(1);
    expect(opts.setAir3d).toHaveBeenCalledWith(true);
  });

  it("mercator disables the 3D checkbox with the hint; setGlobe restores it live", () => {
    const { ui, air3dCb, air3dHint } = setup(true, undefined, DEFAULT_CFG, {}, { globe: false });
    expect(disabledOf(air3dCb())).toBe(true);
    expect(attr(air3dCb(), "aria-disabled")).toBe("true");
    expect(air3dHint().textContent).toBe("Switch to globe to enable");
    expect(dim(air3dCb())).toBe(true);
    // The stored wish stays visible under the disabled control.
    expect(air3dCb().checked).toBe(true);
    ui.setGlobe(true);
    expect(disabledOf(air3dCb())).toBe(false);
    expect(air3dHint().textContent).toBe("");
    expect(dim(air3dCb())).toBe(false);
    ui.setGlobe(false);
    expect(disabledOf(air3dCb())).toBe(true);
    expect(air3dHint().textContent).toBe("Switch to globe to enable");
  });

  it("setAir3dChecked flips the checkbox without persisting (R5 self-disable restore)", () => {
    const { ui, opts, air3dCb, exagAuto } = setup();
    expect(air3dCb().checked).toBe(true);
    ui.setAir3dChecked(false);
    expect(air3dCb().checked).toBe(false);
    expect(opts.setAir3d).not.toHaveBeenCalled(); // the stored wish stays untouched
    expect(disabledOf(exagAuto())).toBe(true); // dependent rows follow, live
    ui.setAir3dChecked(true);
    expect(air3dCb().checked).toBe(true);
    expect(disabledOf(exagAuto())).toBe(false);
    expect(opts.setAir3d).not.toHaveBeenCalled();
  });

  it("exag pair is disabled while 3D is off, live on the checkbox toggle", () => {
    const { air3dCb, exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, { on: false });
    expect(disabledOf(exagAuto())).toBe(true);
    expect(disabledOf(exagSlider())).toBe(true);
    expect(dim(exagAuto())).toBe(true);
    expect(dim(exagSlider())).toBe(true);
    air3dCb().checked = true;
    air3dCb().fire("change");
    expect(disabledOf(exagAuto())).toBe(false);
    // Auto is on → the slider stays individually disabled while the row dims.
    expect(disabledOf(exagSlider())).toBe(true);
    expect(dim(exagSlider())).toBe(true);
    exagAuto().checked = false;
    exagAuto().fire("change");
    expect(disabledOf(exagSlider())).toBe(false);
    expect(dim(exagSlider())).toBe(false);
  });

  it("mercator disables the exag pair even with the 3D wish stored on", () => {
    const { exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, {
      on: true,
      exag: 5,
      globe: false,
    });
    expect(disabledOf(exagAuto())).toBe(true);
    expect(disabledOf(exagSlider())).toBe(true);
  });

  it("auto-off emits the slider number; auto-on emits 'auto'", () => {
    const { opts, exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, { on: true, exag: "auto" });
    expect(exagSlider().value).toBe("5"); // auto seeds 5
    exagAuto().checked = false;
    exagAuto().fire("change");
    expect(opts.setAir3dExag).toHaveBeenCalledTimes(1);
    expect(opts.setAir3dExag).toHaveBeenLastCalledWith(5);
    exagAuto().checked = true;
    exagAuto().fire("change");
    expect(opts.setAir3dExag).toHaveBeenLastCalledWith("auto");
  });

  it("slider emits a clamped rounded number and updates its readout", () => {
    const { opts, exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, { on: true, exag: 5 });
    exagAuto().checked = false; // manual mode
    const s = exagSlider();
    s.value = "12.6";
    s.fire("input");
    expect(s.value).toBe("13");
    expect(opts.setAir3dExag).toHaveBeenLastCalledWith(13);
    const val = must(find(s.parent!, (el) => el.className.split(" ").includes("settings-value")), "× span");
    expect(val.textContent).toBe("13 ×");
    s.value = "0.2";
    s.fire("input");
    expect(s.value).toBe("1");
    expect(opts.setAir3dExag).toHaveBeenLastCalledWith(1);
    s.value = "99";
    s.fire("input");
    expect(s.value).toBe("20");
    expect(opts.setAir3dExag).toHaveBeenLastCalledWith(20);
  });

  it("slider emits nothing while auto is checked (guard parity)", () => {
    const { opts, exagAuto, exagSlider } = setup(true, undefined, DEFAULT_CFG, {}, { on: true, exag: "auto" });
    expect(exagAuto().checked).toBe(true);
    exagSlider().value = "9";
    exagSlider().fire("input");
    expect(opts.setAir3dExag).not.toHaveBeenCalled();
  });
});

// Tabbed sections: Map · Feeds · Boost · Sections · Data. Roving tabindex,
// arrow traversal, selection persisted in radar.settingsTab (corrupt → Map).
describe("settings modal tabs", () => {
  const TAB_IDS = ["map", "filters", "feeds", "boost", "sections", "data"];

  it("renders the six tabs and six panes in order with tab/tabpanel wiring", () => {
    const { root, tab, pane } = setup();
    const tablist = must(byClass(root, "settings-tabs"), "tablist");
    expect(attr(tablist, "role")).toBe("tablist");
    const labels = allByClass(root, "settings-tab").map((t) => t.textContent);
    expect(labels).toEqual(["Map", "Filters", "Feeds", "Boost", "Sections", "Data"]);
    for (const id of TAB_IDS) {
      const t = tab(id);
      const p = pane(id);
      expect(attr(t, "role")).toBe("tab");
      expect(attr(t, "aria-controls")).toBe(`settings-panel-${id}`);
      expect(attr(p, "role")).toBe("tabpanel");
      expect(attr(p, "aria-labelledby")).toBe(`settings-tab-${id}`);
    }
  });

  it("boots on Map: exactly one aria-selected tab and one active pane", () => {
    const { tab, pane, isActive } = setup();
    for (const id of TAB_IDS) {
      expect(attr(tab(id), "aria-selected")).toBe(String(id === "map"));
      expect(isActive(pane(id))).toBe(id === "map");
      // Roving tabindex: the selected tab is the only tab-stop.
      expect(attr(tab(id), "tabindex")).toBe(id === "map" ? "0" : "-1");
    }
  });

  it("tab click shows the right pane and persists radar.settingsTab", () => {
    const { tab, pane, isActive, storage } = setup();
    tab("boost").fire("click");
    expect(attr(tab("boost"), "aria-selected")).toBe("true");
    expect(attr(tab("map"), "aria-selected")).toBe("false");
    expect(isActive(pane("boost"))).toBe(true);
    expect(isActive(pane("map"))).toBe(false);
    expect(storage.map.get("radar.settingsTab")).toBe("boost");
    tab("data").fire("click");
    expect(storage.map.get("radar.settingsTab")).toBe("data");
  });

  it("a stored tab is restored at boot; corrupt or absent falls back to Map", () => {
    const storage = makeStorage({ "radar.settingsTab": "sections" });
    const t = setup(true, storage);
    expect(attr(t.tab("sections"), "aria-selected")).toBe("true");
    expect(t.isActive(t.pane("sections"))).toBe(true);

    const junk = setup(true, makeStorage({ "radar.settingsTab": "banana" }));
    expect(attr(junk.tab("map"), "aria-selected")).toBe("true");
    expect(junk.storage.map.get("radar.settingsTab")).toBe("banana"); // no rewrite until a user switch
  });

  it("arrow keys traverse the tabs with wrapping; Home/End jump", () => {
    const { tab } = setup();
    const ev = (key: string) => ({ key, preventDefault: () => {} });
    tab("map").fire("keydown", ev("ArrowRight"));
    expect(attr(tab("filters"), "aria-selected")).toBe("true");
    expect((globalThis.document as unknown as { activeElement: FakeEl }).activeElement).toBe(tab("filters"));
    tab("data").fire("keydown", ev("ArrowRight")); // wraps to the first
    expect(attr(tab("map"), "aria-selected")).toBe("true");
    tab("map").fire("keydown", ev("ArrowLeft")); // wraps to the last
    expect(attr(tab("data"), "aria-selected")).toBe("true");
    tab("data").fire("keydown", ev("Home"));
    expect(attr(tab("map"), "aria-selected")).toBe("true");
    tab("map").fire("keydown", ev("End"));
    expect(attr(tab("data"), "aria-selected")).toBe("true");
    tab("data").fire("keydown", ev("x")); // unrelated keys move nothing
    expect(attr(tab("data"), "aria-selected")).toBe("true");
  });

  it("every control lives on its assigned tab (no orphans, no cross-links)", () => {
    const { root, pane } = setup();
    const inPane = (id: string, el: FakeEl | undefined): boolean => {
      let n: FakeEl | null = el ?? null;
      while (n) {
        if (n === pane(id)) return true;
        n = n.parent;
      }
      return false;
    };
    const from = (label: string, tag: string) => find(root, (el) => attr(el, "aria-label") === label && el.tag === tag);
    expect(inPane("map", from("Basemap", "select"))).toBe(true);
    expect(inPane("map", from("Smooth motion", "input"))).toBe(true);
    expect(inPane("map", from("3D altitude view", "input"))).toBe(true);
    expect(inPane("map", from("Satellite blend", "input"))).toBe(true);
    expect(inPane("boost", from("Auto hot zones", "input"))).toBe(true);
    expect(inPane("boost", from("Auto stand-down", "select"))).toBe(true);
    expect(inPane("sections", from("Auto poll interval", "input"))).toBe(false); // not stranded there
    const park = find(root, (el) => el.tag === "button" && el.textContent.includes("Park AIS"));
    expect(inPane("sections", park)).toBe(true);
    const cap = find(root, (el) => el.tag === "input" && el.type === "number"); // storage cap
    expect(inPane("data", cap)).toBe(true);
    const feedGroup = must(byClass(pane("feeds"), "settings-group"), "feeds host");
    expect(feedGroup.children.length).toBeGreaterThanOrEqual(1); // titled host; main appends the sliders
  });

  it("controls on HIDDEN tabs keep responding while closed or unvisited", () => {
    // Stay on Map; drive status pushes whose rows live on other tabs.
    const { ui, park, homeVal, today } = setup();
    ui.setStats({ ...STATS, secondaryEnabled: false, boostCreditsToday: 7, homeRegion: { lat: 1, lon: 2 } });
    expect(park.textContent).toBe("Needs AISCAST_API_KEY"); // Sections tab, never visited
    expect(homeVal.textContent).toBe("1.00, 2.00");
    expect(today().textContent).toBe("7 cr today"); // Boost tab, never visited
    ui.setSatelliteDate("2026-11-15"); // Map tab's own control still works unopened elsewhere
    ui.setStats({ ...STATS, storageCapGb: 3, ramCacheGb: 0, cacheUsedBytes: 0, usedBytes: 0, pinnedBytes: 0, pins: [] });
    expect(today().textContent).toBe("");
    expect(park.textContent).toBe("Park AIS fill tile here");
  });

  it("Data tab reports the raw-source journal when status carries one (wave 22)", () => {
    const { ui, dialog } = setup();
    const line = () =>
      find(dialog, (el) => el.tag === "div" && String(el.textContent).startsWith("Raw sources:"));
    ui.setStats({ ...STATS, journal: { bytes: 12.5 * 1024 * 1024, files: 7 } });
    expect(line()?.textContent).toBe("Raw sources: 12.5 MB in 7 files (data/sources/)");
    // Legacy/absent census: the line hides rather than lie.
    ui.setStats({ ...STATS });
    expect(line()).toBeUndefined();
  });

  it("product row: commit emits, garbage never reaches main, mirror never emits", () => {
    const { ui, opts, productSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "gibs" });
    const sel = productSel();
    expect(sel.value).toBe("gibs-aqua");
    sel.value = "gibs-noaa20";
    sel.fire("change");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1);
    expect(opts.onSatelliteProduct).toHaveBeenCalledWith("gibs-noaa20");
    sel.value = "banana";
    sel.fire("change");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1);
    expect(sel.value).toBe("gibs-aqua");
    ui.setSatelliteProduct("gibs");
    expect(sel.value).toBe("gibs");
    expect(opts.onSatelliteProduct).toHaveBeenCalledTimes(1); // mirror, no echo
  });

  it("product row disables off GIBS (like the date row)", () => {
    const { productSel } = setup(true, undefined, DEFAULT_CFG, { basemap: "carto" });
    const sel = productSel();
    expect((sel as unknown as { disabled?: boolean }).disabled).toBe(true);
    expect(attr(sel, "aria-disabled")).toBe("true");
  });

  it("setStats/setRegions keep updating while the modal is CLOSED", () => {    const { ui, park, rows, isOpen } = setup();
    ui.close();
    expect(isOpen()).toBe(false);
    ui.setStats({ ...STATS, secondaryEnabled: false });
    ui.setRegions(SEED);
    expect((park as unknown as { disabled?: boolean }).disabled).toBe(true);
    expect(rows().length).toBe(2);
  });
  it("Filters tab joins the tablist in order and exposes its pane for main's mount", () => {
    const { ui, tab, pane, isActive } = setup();
    const t = tab("filters");
    expect(t.textContent).toBe("Filters");
    expect(ui.filtersHost).toBe(pane("filters"));
    // default selection stays Map; the Filters host survives unseen (main
    // mounts createFilters into it at boot, before anyone visits the tab)
    expect(attr(tab("map"), "aria-selected")).toBe("true");
    expect(isActive(pane("map"))).toBe(true);
    const ids: string[] = [];
    const walk = (el: FakeEl): void => {
      if (el.tag === "button" && attr(el, "role") === "tab") ids.push(el.id);
      for (const c of el.children) walk(c);
    };
    walk(setup().root);
    expect(ids).toEqual([
      "settings-tab-map",
      "settings-tab-filters",
      "settings-tab-feeds",
      "settings-tab-boost",
      "settings-tab-sections",
      "settings-tab-data",
    ]);
  });

});

// API keys (Data tab, 2026-12-09): masked write-only rows. Presence GET
// labels placeholders once at boot; Save PUTs through the main seam and the
// note tells the restart truth. Values never render — there are none to
// render — and the inputs start empty by construction.
describe("settings API keys", () => {
  const keyInput = (root: FakeEl, name: string): FakeEl =>
    must(
      find(root, (el) => el.tag === "input" && attr(el, "aria-label") === name),
      `${name} key input`,
    );
  const keyRow = (root: FakeEl, name: string): FakeEl =>
    must(keyInput(root, name).parent ?? undefined, `${name} key row`);
  const keyBtn = (root: FakeEl, label: string): FakeEl =>
    must(
      find(root, (el) => el.tag === "button" && attr(el, "aria-label") === label),
      `${label} button`,
    );
  const keyNote = (root: FakeEl, name: string): FakeEl =>
    must(
      keyRow(root, name).children.find((c) => c.className.split(" ").includes("settings-key-note")),
      `${name} key note`,
    );
  const placeholder = (root: FakeEl, name: string): string =>
    (keyInput(root, name) as unknown as { placeholder?: string }).placeholder ?? "";

  it("renders one masked row per managed key with a signup link", () => {
    const { root } = setup();
    expect(API_KEY_ROWS.length).toBe(6);
    for (const row of API_KEY_ROWS) {
      const input = keyInput(root, row.name);
      expect(input.type).toBe("password");
      expect(input.value).toBe("");
      const link = must(
        keyRow(root, row.name).children.find((c) => c.tag === "a"),
        `${row.name} signup link`,
      );
      const a = link as unknown as { href?: string; target?: string; rel?: string };
      expect(a.href).toBe(row.url);
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }
  });

  it("presence labels the placeholders at boot and echoes no value", async () => {
    const { root } = setup(true, makeStorage(), DEFAULT_CFG, {}, {}, {
      loadKeys: async () => ({ AISSTREAM_API_KEY: true, CARTO_API_KEY: true }),
    });
    await vi.waitFor(() => expect(placeholder(root, "AISSTREAM_API_KEY")).toBe("saved"));
    expect(placeholder(root, "CARTO_API_KEY")).toBe("saved");
    expect(placeholder(root, "AISCAST_API_KEY")).toBe("not set");
    expect(placeholder(root, "ADSBLOL_API_KEY")).toBe("not set");
    expect(keyInput(root, "AISSTREAM_API_KEY").value).toBe("");
  });

  it("a failed presence load says so honestly", async () => {
    const { root } = setup(true, makeStorage(), DEFAULT_CFG, {}, {}, {
      loadKeys: async () => {
        throw new Error("offline");
      },
    });
    await vi.waitFor(() => expect(placeholder(root, "AISSTREAM_API_KEY")).toBe("unknown"));
  });

  it("typing arms Save; saving PUTs, empties the input, and shows the restart note", async () => {
    const { root, opts } = setup();
    const input = keyInput(root, "ADSBLOL_API_KEY");
    const save = keyBtn(root, "Save ADSBLOL_API_KEY");
    expect(save.disabled).toBe(true);
    input.value = "mmb-key-123";
    input.fire("input");
    expect(save.disabled).toBe(false);
    save.fire("click");
    expect(opts.saveKey).toHaveBeenCalledWith("ADSBLOL_API_KEY", "mmb-key-123");
    await vi.waitFor(() =>
      expect(keyNote(root, "ADSBLOL_API_KEY").textContent).toContain("restart npm run dev to take effect"),
    );
    expect(keyNote(root, "ADSBLOL_API_KEY").textContent).toContain("saved");
    expect(input.value).toBe("");
    expect(save.disabled).toBe(true);
  });

  it("an empty save clears: the note says cleared (still a restart)", async () => {
    const { root, opts } = setup();
    const input = keyInput(root, "AISCAST_API_KEY");
    const save = keyBtn(root, "Save AISCAST_API_KEY");
    input.fire("input"); // touched, value empty
    save.fire("click");
    expect(opts.saveKey).toHaveBeenCalledWith("AISCAST_API_KEY", "");
    await vi.waitFor(() =>
      expect(keyNote(root, "AISCAST_API_KEY").textContent).toMatch(/^cleared — restart npm run dev/),
    );
  });

  it("a failed save keeps the row retryable", async () => {
    const { root } = setup(true, makeStorage(), DEFAULT_CFG, {}, {}, {
      saveKey: async () => {
        throw new Error("500");
      },
    });
    const input = keyInput(root, "CARTO_API_KEY");
    const save = keyBtn(root, "Save CARTO_API_KEY");
    input.value = "k";
    input.fire("input");
    save.fire("click");
    await vi.waitFor(() => expect(keyNote(root, "CARTO_API_KEY").textContent).toBe("save failed"));
    expect(save.disabled).toBe(false);
  });

  it("reveal toggles the mask, then masks again", () => {
    const { root } = setup();
    const input = keyInput(root, "AISSTREAM_API_KEY");
    const reveal = keyBtn(root, "Reveal AISSTREAM_API_KEY");
    reveal.fire("click");
    expect(input.type).toBe("text");
    expect(reveal.textContent).toBe("Hide");
    reveal.fire("click");
    expect(input.type).toBe("password");
    expect(reveal.textContent).toBe("Show");
  });
});

describe("settings Aircraft 3D models row (wave 25 hatch)", () => {
  const disabledOf = (el: FakeEl) => (el as unknown as { disabled?: boolean }).disabled;
  const dim = (el: FakeEl) => {
    let row: FakeEl | null = el.parent;
    while (row && !row.className.split(" ").includes("settings-row")) row = row.parent;
    return row !== null && row.className.split(" ").includes("settings-row-disabled");
  };

  it("renders in the Display group and seeds from opts.airMesh3dOn", () => {
    const { root, airMesh3dCb } = setup();
    const titles = allByClass(root, "settings-group-title").map((t) => t.textContent);
    expect(titles).toContain("Display");
    expect(airMesh3dCb().type).toBe("checkbox");
    expect(airMesh3dCb().checked).toBe(true); // default ON
    expect(setup(true, undefined, DEFAULT_CFG, {}, { mesh: false }).airMesh3dCb().checked).toBe(false);
  });

  it("checkbox change emits setAirMesh3d with the new value", () => {
    const { opts, airMesh3dCb } = setup(true, undefined, DEFAULT_CFG, {}, { mesh: false });
    airMesh3dCb().checked = true;
    airMesh3dCb().fire("change");
    expect(opts.setAirMesh3d).toHaveBeenCalledTimes(1);
    expect(opts.setAirMesh3d).toHaveBeenCalledWith(true);
  });

  it("mercator disables the mesh checkbox with the hint; setGlobe restores it live", () => {
    const { ui, airMesh3dCb, airMesh3dHint } = setup(true, undefined, DEFAULT_CFG, {}, { globe: false, mesh: true });
    expect(disabledOf(airMesh3dCb())).toBe(true);
    expect(attr(airMesh3dCb(), "aria-disabled")).toBe("true");
    expect(airMesh3dHint().textContent).toBe("Switch to globe to enable");
    expect(dim(airMesh3dCb())).toBe(true);
    expect(airMesh3dCb().checked).toBe(true); // stored wish stays visible
    ui.setGlobe(true);
    expect(disabledOf(airMesh3dCb())).toBe(false);
    expect(airMesh3dHint().textContent).toBe("");
    expect(dim(airMesh3dCb())).toBe(false);
    ui.setGlobe(false);
    expect(disabledOf(airMesh3dCb())).toBe(true);
    expect(airMesh3dHint().textContent).toBe("Switch to globe to enable");
  });

  it("setAirMesh3dChecked flips the checkbox without persisting (R5 self-disable restore)", () => {
    const { ui, opts, airMesh3dCb } = setup();
    expect(airMesh3dCb().checked).toBe(true);
    ui.setAirMesh3dChecked(false);
    expect(airMesh3dCb().checked).toBe(false);
    expect(opts.setAirMesh3d).not.toHaveBeenCalled(); // the stored wish stays untouched
    ui.setAirMesh3dChecked(true);
    expect(airMesh3dCb().checked).toBe(true);
  });
});

describe("labels-only row (Map tab)", () => {
  it("defaults unchecked and emits setLabelsOnly on change", () => {
    const s = setup();
    expect(s.labelsCb().checked).toBe(false);
    s.labelsCb().checked = true;
    s.labelsCb().fire("change");
    expect(s.opts.setLabelsOnly).toHaveBeenCalledWith(true);
  });

  it("seeds checked from the boot value", () => {
    const s = setup(true, undefined, DEFAULT_CFG, {}, {}, {}, { labelsOnly: true });
    expect(s.labelsCb().checked).toBe(true);
  });

  it("the quick-menu patch mirrors labelsOnly display-only (no emit)", () => {
    const s = setup();
    const apply = s.applyQuick();
    expect(apply).not.toBeNull();
    apply!({ labelsOnly: true });
    expect(s.labelsCb().checked).toBe(true);
    expect(s.opts.setLabelsOnly).not.toHaveBeenCalled();
  });
});

describe("modal posture on arming a section", () => {
  it("arming from the open modal closes it and emits the kind", () => {
    const s = setup();
    s.armAds.fire("click");
    expect(s.opts.onArmRegion).toHaveBeenCalledWith("adsb");
    expect(s.isOpen()).toBe(false);
  });

  it("disarming (a press while armed) closes nothing", () => {
    const s = setup();
    s.ui.setRegionArmed("adsb"); // main's echo: the adsb button is armed
    s.armAds.fire("click");
    expect(s.opts.onArmRegion).toHaveBeenCalledWith(null);
    expect(s.isOpen()).toBe(true);
  });

  it("a press while a different kind is armed arms it and closes the modal (drawing needs the map)", () => {
    const s = setup();
    s.ui.setRegionArmed("ais");
    s.armAds.fire("click");
    expect(s.opts.onArmRegion).toHaveBeenCalledWith("adsb");
    expect(s.isOpen()).toBe(false);
  });

  it("reopen then switch kinds closes the modal again", () => {
    const s = setup();
    s.armAds.fire("click"); // an ARM: the modal closes for drawing
    expect(s.isOpen()).toBe(false);
    s.ui.setRegionArmed("adsb"); // main's echo: adsb stays armed while closed
    s.ui.open(); // reopen to switch kinds
    s.armAis.fire("click");
    expect(s.opts.onArmRegion).toHaveBeenLastCalledWith("ais");
    expect(s.isOpen()).toBe(false);
  });
});

describe("icon-size bounds to 500 % and the world-lock row", () => {
  it("the slider carries min 25 / max 500 / step 5", () => {
    const s = setup();
    const slider = s.iconScaleSlider();
    expect(slider.min).toBe("25");
    expect(slider.max).toBe("500");
    expect(slider.step).toBe("5");
  });

  it("world-lock defaults unchecked and emits setIconSizeMode on change", () => {
    const s = setup();
    expect(s.worldCb().checked).toBe(false);
    s.worldCb().checked = true;
    s.worldCb().fire("change");
    expect(s.opts.setIconSizeMode).toHaveBeenCalledWith("world");
  });

  it("seeds checked from a world boot value", () => {
    const s = setup(true, undefined, DEFAULT_CFG, {}, {}, {}, { sizeMode: "world" });
    expect(s.worldCb().checked).toBe(true);
  });

  it("the quick-menu patch mirrors iconSizeMode display-only (no emit)", () => {
    const s = setup();
    s.applyQuick()!({ iconSizeMode: "world" });
    expect(s.worldCb().checked).toBe(true);
    expect(s.opts.setIconSizeMode).not.toHaveBeenCalled();
  });
});

// The hidden property is only exercised by the scrim/date rows in this shim;
// read it through a cast like isOpen() does.
const lodHidden = (el: FakeEl): boolean => (el as unknown as { hidden?: boolean }).hidden === true;
const lodReadout = (s: { lodSlider: () => FakeEl }): FakeEl =>
  must(s.lodSlider().parent?.children.find((c) => c.tag === "span"), "LOD readout span");

describe("map-detail (LOD) rows (Map tab, wave 27)", () => {
  it("the slider carries min 0 / max 6 / step 1 and seeds the readout from boot", () => {
    const s = setup();
    const slider = s.lodSlider();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("6");
    expect(slider.step).toBe("1");
    expect(slider.value).toBe("0");
    expect(lodReadout(s).textContent).toBe("Full detail");

    const s3 = setup(true, undefined, DEFAULT_CFG, {}, {}, {}, {}, { lod: 3 });
    expect(s3.lodSlider().value).toBe("3");
    expect(lodReadout(s3).textContent).toBe("+3 stages coarse");
  });

  it("the slider emits setMapLod with the parsed value and updates the readout", () => {
    const s = setup();
    s.lodSlider().value = "2";
    s.lodSlider().fire("input");
    expect(s.opts.setMapLod).toHaveBeenCalledTimes(1);
    expect(s.opts.setMapLod).toHaveBeenCalledWith(2);
    expect(lodReadout(s).textContent).toBe("+2 stages coarse");
  });

  it("stream defaults on and emits setLodStream on change", () => {
    const s = setup();
    expect(s.lodStreamCb().checked).toBe(true);
    s.lodStreamCb().checked = false;
    s.lodStreamCb().fire("change");
    expect(s.opts.setLodStream).toHaveBeenCalledWith(false);
  });

  it("the deep row stays hidden while stream is on, and follows the checkbox off", () => {
    const s = setup();
    expect(lodHidden(s.lodDeepRow())).toBe(true);
    s.lodStreamCb().checked = false;
    s.lodStreamCb().fire("change");
    expect(lodHidden(s.lodDeepRow())).toBe(false);
  });

  it("the deep row seeds visible with a stored stream-off, and emits setLodDeep", () => {
    const s = setup(true, undefined, DEFAULT_CFG, {}, {}, {}, {}, { stream: false, deep: true });
    expect(lodHidden(s.lodDeepRow())).toBe(false);
    expect(s.lodDeepCb().checked).toBe(true);
    s.lodDeepCb().checked = false;
    s.lodDeepCb().fire("change");
    expect(s.opts.setLodDeep).toHaveBeenCalledWith(false);
  });

  it("the raster note row renders", () => {
    const s = setup();
    expect(s.lodNote().textContent).toBe("Vector basemaps always render at full detail.");
  });

  it("the quick-menu patch mirrors mapLod/lodStream/lodDeep display-only (no emit)", () => {
    const s = setup();
    s.applyQuick()!({ mapLod: 4, lodStream: false, lodDeep: true });
    expect(s.lodSlider().value).toBe("4");
    expect(lodReadout(s).textContent).toBe("+4 stages coarse");
    expect(s.lodStreamCb().checked).toBe(false);
    expect(lodHidden(s.lodDeepRow())).toBe(false);
    expect(s.lodDeepCb().checked).toBe(true);
    expect(s.opts.setMapLod).not.toHaveBeenCalled();
    expect(s.opts.setLodStream).not.toHaveBeenCalled();
    expect(s.opts.setLodDeep).not.toHaveBeenCalled();
  });
});

// Wave 27: the modal minimizes to its title bar so the map is visible (and,
// with the scrim click-through, live) while the settings stay open.
describe("settings modal minimize", () => {
  it("– collapses to the title bar: body/tabs hidden, scrim pass-through, still open", () => {
    const { root, dialog, scrim, isOpen } = setup();
    const minBtn = must(byClass(root, "settings-modal-min"), "minimize button");
    const tabsEl = must(byClass(root, "settings-tabs"), "tablist");
    const bodyEl = must(byClass(root, "settings-modal-body"), "modal body");
    expect(tabsEl.hidden).toBeFalsy();
    minBtn.fire("click");
    expect(isOpen()).toBe(true); // minimizing is NOT closing
    expect(dialog.className.split(" ")).toContain("settings-modal--min");
    expect(scrim.className.split(" ")).toContain("settings-scrim--min");
    expect(tabsEl.hidden).toBe(true);
    expect(bodyEl.hidden).toBe(true);
    expect(attr(minBtn, "aria-expanded")).toBe("false");
    expect(attr(minBtn, "aria-label")).toBe("Expand settings");
  });

  it("restores on – again; Escape restores first and closes on the second press", () => {
    const { root, dialog, scrim, isOpen } = setup();
    const minBtn = must(byClass(root, "settings-modal-min"), "minimize button");
    const tabsEl = must(byClass(root, "settings-tabs"), "tablist");
    const dialogEl = dialog;
    minBtn.fire("click");
    minBtn.fire("click");
    expect(tabsEl.hidden).toBe(false);
    expect(dialog.className.split(" ")).not.toContain("settings-modal--min");
    expect(scrim.className.split(" ")).not.toContain("settings-scrim--min");
    expect(attr(minBtn, "aria-expanded")).toBe("true");
    minBtn.fire("click");
    dialogEl.fire("keydown", { key: "Escape" });
    expect(isOpen()).toBe(true);
    expect(tabsEl.hidden).toBe(false); // Escape expanded instead of closing
    dialogEl.fire("keydown", { key: "Escape" });
    expect(isOpen()).toBe(false);
  });

  it("closing resets the collapse: a reopen always shows the full panel", () => {
    const { root, ui, isOpen } = setup();
    const minBtn = must(byClass(root, "settings-modal-min"), "minimize button");
    const tabsEl = must(byClass(root, "settings-tabs"), "tablist");
    const bodyEl = must(byClass(root, "settings-modal-body"), "modal body");
    minBtn.fire("click");
    ui.close();
    expect(isOpen()).toBe(false);
    ui.open();
    expect(tabsEl.hidden).toBe(false);
    expect(bodyEl.hidden).toBe(false);
  });
});
