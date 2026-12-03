import { describe, expect, it, vi } from "vitest";
import { applyStoredProjection, createMapControls, type ControlMap } from "../src/map/controls.js";
import type { StorageLike } from "../src/data/icon-colors.js";

// Node-env Vitest without jsdom: minimal DOM shim (traffic-panel.test.ts
// idiom) plus a map stub capturing setProjection/getProjection/zoomIn/
// zoomOut/easeTo and dispatching move/load listeners.

type Listener = (e?: unknown) => void;

class FakeEl {
  className = "";
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  readonly style: Record<string, string> = {};
  private _textContent = "";
  private readonly listeners = new Map<string, Listener[]>();
  private readonly classes = new Set<string>();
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
  setAttribute(k: string, v: string): void {
    (this as Record<string, unknown>)[`attr:${k}`] = v;
  }
  attr(k: string): string | undefined {
    return (this as Record<string, unknown>)[`attr:${k}`] as string | undefined;
  }
  addEventListener(t: string, fn: Listener): void {
    const l = this.listeners.get(t) ?? [];
    l.push(fn);
    this.listeners.set(t, l);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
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
});

function makeStorage(initial: Record<string, string> = {}): StorageLike & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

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

function byClass(root: FakeEl, cls: string): FakeEl {
  return must(find(root, (el) => el.className.split(" ").includes(cls)), cls);
}

// 5.24.1 fidelity: Style#setProjection _checkLoaded()s on the RAW applied
// flag — it throws only before the stylesheet has been applied. The controls
// gate on exactly that: they call setProjection and swallow the one legal
// throw. What they must NOT gate on is isStyleLoaded()/loaded() — both
// aggregate source/image quiet, which live traffic updates (setFilter/
// setData mark _updatedSources) flip false constantly; that mismatch is the
// shipped-bug mechanism behind "the globe/flat button does not consistently
// work" (browser-verified 2026-12-03). The stub keeps a separate
// quietAggregate flag to model the divergence: setProjection obeys only
// styleLoaded, while quietAggregate can be false while styleLoaded is true.
// The stub mirrors the v5 round-trip: setProjection updates what
// getProjection reports.
function stubMap(opts: { styleLoaded?: boolean; projection?: string; quietAggregate?: boolean } = {}) {
  const listeners = new Map<string, Listener[]>();
  const onceListeners = new Map<string, Listener[]>();
  const bearing = { value: 0 };
  const state = {
    styleLoaded: opts.styleLoaded ?? false,
    tilesLoaded: false,
    // Style#serialize has no projection until one is set (the fetched
    // style-URL basemaps carry none — verified for OpenFreeMap dark).
    projection: opts.projection as string | undefined,
  };
  const add = (m: Map<string, Listener[]>, t: string, fn: Listener) => {
    const l = m.get(t) ?? [];
    l.push(fn);
    m.set(t, l);
  };
  const map = {
    bearing,
    state,
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    easeTo: vi.fn(),
    getBearing: vi.fn(() => bearing.value),
    getProjection: vi.fn(() => (state.styleLoaded ? { type: state.projection } : undefined)),
    setProjection: vi.fn((projection: { type?: string }) => {
      if (!state.styleLoaded) throw new Error("Style is not done loading"); // 5.24.1 Style#setProjection
      state.projection = projection.type;
    }),
    loaded: vi.fn(() => state.styleLoaded && state.tilesLoaded),
    isStyleLoaded: vi.fn(() => state.styleLoaded && (opts.quietAggregate ?? true)),
    once: vi.fn((t: string, fn: Listener) => add(onceListeners, t, fn)),
    on: vi.fn((t: string, fn: Listener) => add(listeners, t, fn)),
    off: vi.fn((t: string, fn: Listener) => {
      listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== fn));
    }),
    fire(t: string): void {
      if (t === "style.load") state.styleLoaded = true;
      if (t === "load") state.tilesLoaded = true;
      for (const fn of [...(listeners.get(t) ?? [])]) fn();
      const armed = onceListeners.get(t) ?? [];
      onceListeners.set(t, []);
      for (const fn of armed) fn();
    },
  };
  return map;
}

type StubMap = ReturnType<typeof stubMap>;

function setup(opts: { storage?: Record<string, string>; map?: StubMap; onSettings?: () => void } = {}) {
  const storage = makeStorage(opts.storage ?? {});
  const map = opts.map ?? stubMap();
  const root = new FakeEl("div");
  const control = createMapControls(storage, opts.onSettings);
  const el = control.onAdd(map as unknown as ControlMap) as unknown as FakeEl;
  root.appendChild(el);
  const buttons = ((): FakeEl[] => {
    const out: FakeEl[] = [];
    const walk = (n: FakeEl): void => {
      if (n.tag === "button") out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(el);
    return out;
  })();
  const projBtn = byClass(el, "map-control-projection");
  return { storage, map, root, el, control, buttons, projBtn };
}

describe("control row structure", () => {
  it("renders four aria-labelled buttons in one group, in order", () => {
    const { el, buttons } = setup();
    expect(byClass(el, "map-control-row").className).toContain("maplibregl-ctrl");
    expect(buttons.map((b) => b.className)).toEqual([
      "map-control-zoom-out",
      "map-control-zoom-in",
      "map-control-compass",
      "map-control-projection",
    ]);
    for (const b of buttons) {
      expect(b.attr("aria-label")).toBeTruthy();
      expect((b as unknown as { title: string }).title).toBe(b.attr("aria-label"));
      expect(b.attr("type")).toBe("button");
    }
  });
  it("onRemove unregisters the move listener and drops the element", () => {
    const { control, root, el, map } = setup();
    control.onRemove(map as unknown as ControlMap);
    expect(map.off).toHaveBeenCalledWith("move", expect.any(Function));
    expect(root.children).toEqual([]);
    expect(el.parent).toBe(null);
  });
});

describe("zoom and compass buttons", () => {
  it("zoom out/in drive zoomOut/zoomIn", () => {
    const { map, buttons } = setup();
    buttons[0].fire("click");
    buttons[1].fire("click");
    expect(map.zoomOut).toHaveBeenCalledTimes(1);
    expect(map.zoomIn).toHaveBeenCalledTimes(1);
  });
  it("compass click resets bearing AND pitch in one easeTo", () => {
    const { map, buttons } = setup();
    buttons[2].fire("click");
    expect(map.easeTo).toHaveBeenCalledTimes(1);
    expect(map.easeTo.mock.calls[0]?.[0]).toEqual({ bearing: 0, pitch: 0 });
  });
  it("the compass arrow reflects the bearing and tracks the move event", () => {
    const { map, el } = setup();
    const arrow = byClass(el, "map-control-compass-arrow");
    expect(map.getBearing).toHaveBeenCalled();
    expect(arrow.style.transform).toBe("rotate(0deg)");
    map.bearing.value = 42;
    map.fire("move");
    expect(arrow.style.transform).toBe("rotate(-42deg)");
  });
});

describe("projection toggle", () => {
  it("reflects the stored projection on add (absent = globe pressed, click goes flat)", () => {
    const { projBtn } = setup();
    expect(projBtn.attr("aria-pressed")).toBe("true");
    expect(projBtn.textContent).toBe("\u{1F310}");
    expect(projBtn.attr("aria-label")).toBe("Flat view");
  });
  it("a stored mercator boots unpressed with the flat icon", () => {
    const { projBtn } = setup({ storage: { "radar.projection": "mercator" } });
    expect(projBtn.attr("aria-pressed")).toBe("false");
    expect(projBtn.textContent).toBe("\u25A6");
    expect(projBtn.attr("aria-label")).toBe("Globe view");
  });
  it("is a no-op before the style loads (5.24.1 setProjection THROWS there)", () => {
    const { map, storage, projBtn } = setup({ storage: { "radar.projection": "mercator" } });
    // The stub throws exactly like 5.24.1 Style#setProjection pre-load;
    // the toggle must swallow it: nothing persists, the button does not
    // flip, and the click never throws out to the browser.
    expect(() => projBtn.fire("click")).not.toThrow();
    expect(map.setProjection).toHaveBeenCalledTimes(1); // attempted, threw, caught
    expect(storage.map.get("radar.projection")).toBe("mercator");
    expect(projBtn.attr("aria-pressed")).toBe("false");
  });
  it("toggles while sources churn, where isStyleLoaded() is falsely false", () => {
    // The shipped-bug regression: Style#loaded() (what isStyleLoaded()
    // returns) goes false on every setFilter/setData update — the live
    // feed's steady state — while setProjection succeeds regardless. The
    // old aggregate gate swallowed those clicks ("button does not
    // consistently work", user report 2026-12-03).
    const { map, storage, projBtn } = setup({
      storage: { "radar.projection": "mercator" },
      map: stubMap({ styleLoaded: true, quietAggregate: false }),
    });
    expect(map.isStyleLoaded()).toBe(false); // the exact state that used to drop the click
    projBtn.fire("click");
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(storage.map.get("radar.projection")).toBe("globe");
    expect(projBtn.attr("aria-pressed")).toBe("true");
  });
  it("toggles with tiles still loading (loaded() is false on slow links)", () => {
    const { map, projBtn } = setup({
      storage: { "radar.projection": "mercator" },
      map: stubMap({ styleLoaded: true }),
    });
    expect(map.loaded()).toBe(false); // tiles deliberately never arrive
    projBtn.fire("click");
    expect(map.setProjection).toHaveBeenCalledTimes(1);
  });
  it("toggle switches in place with one setProjection, persists, flips aria-pressed/icon/label", () => {
    const { map, storage, projBtn } = setup({
      storage: { "radar.projection": "mercator" },
      map: stubMap({ styleLoaded: true }),
    });
    projBtn.fire("click");
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(map.setProjection.mock.calls[0]?.[0]).toEqual({ type: "globe" });
    expect(storage.map.get("radar.projection")).toBe("globe");
    expect(projBtn.attr("aria-pressed")).toBe("true");
    expect(projBtn.textContent).toBe("\u{1F310}");
    expect(projBtn.attr("aria-label")).toBe("Flat view");
    expect((projBtn as unknown as { title: string }).title).toBe("Flat view");
    projBtn.fire("click");
    expect(map.setProjection.mock.calls[1]?.[0]).toEqual({ type: "mercator" });
    expect(storage.map.get("radar.projection")).toBe("mercator");
    expect(projBtn.attr("aria-pressed")).toBe("false");
    expect(projBtn.textContent).toBe("\u25A6");
    expect(projBtn.attr("aria-label")).toBe("Globe view");
  });
  it("round-trips the live style: the map now reports what the toggle set", () => {
    const { map, projBtn } = setup({
      storage: { "radar.projection": "mercator" },
      map: stubMap({ styleLoaded: true }),
    });
    projBtn.fire("click");
    expect(map.getProjection()).toEqual({ type: "globe" });
    projBtn.fire("click");
    expect(map.getProjection()).toEqual({ type: "mercator" });
  });
});

describe("gear button (settings modal opener)", () => {
  const gearOf = (el: FakeEl) => byClass(el, "map-control-settings");

  it("joins the row last when an opener is wired, with the shared affordances", () => {
    const { el, buttons } = setup({ onSettings: () => {} });
    expect(buttons.map((b) => b.className)).toEqual([
      "map-control-zoom-out",
      "map-control-zoom-in",
      "map-control-compass",
      "map-control-projection",
      "map-control-settings",
    ]);
    const gear = gearOf(el);
    expect(gear.attr("aria-label")).toBe("Settings");
    expect((gear as unknown as { title: string }).title).toBe("Settings");
    expect(gear.attr("aria-pressed")).toBe("false");
    expect(gear.attr("type")).toBe("button");
  });

  it("absent without an opener; setSettingsOpen is then a silent no-op", () => {
    const { el, control } = setup();
    expect(find(el, (b) => b.className.split(" ").includes("map-control-settings"))).toBeUndefined();
    expect(() => control.setSettingsOpen(true)).not.toThrow();
  });

  it("click forwards to the opener; Enter/Space are native to <button>", () => {
    const onSettings = vi.fn();
    const { el } = setup({ onSettings });
    gearOf(el).fire("click");
    expect(onSettings).toHaveBeenCalledTimes(1);
  });

  it("setSettingsOpen mirrors the modal state into aria-pressed", () => {
    const { el, control } = setup({ onSettings: () => {} });
    control.setSettingsOpen(true);
    expect(gearOf(el).attr("aria-pressed")).toBe("true");
    control.setSettingsOpen(false);
    expect(gearOf(el).attr("aria-pressed")).toBe("false");
  });

  it("pointerdown stops propagation so a gear press never drags the map", () => {
    const { el } = setup({ onSettings: () => {} });
    let stopped = false;
    gearOf(el).fire("pointerdown", { stopPropagation: () => (stopped = true) });
    expect(stopped).toBe(true);
  });
});

describe("applyStoredProjection (style-URL basemaps only)", () => {
  it("applies the stored globe once when loaded, as one in-place setProjection", () => {
    const { map, storage } = setup({ map: stubMap({ styleLoaded: true }) });
    storage.map.clear();
    applyStoredProjection(map as unknown as ControlMap, storage);
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(map.setProjection.mock.calls[0]?.[0]).toEqual({ type: "globe" });
  });
  it("stored mercator is applied too (matching name is a documented no-op downstream)", () => {
    const { map, storage } = setup({ map: stubMap({ styleLoaded: true }) });
    storage.map.set("radar.projection", "mercator");
    applyStoredProjection(map as unknown as ControlMap, storage);
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(map.setProjection.mock.calls[0]?.[0]).toEqual({ type: "mercator" });
  });
  it("overrides a globe-declaring remote style when the wish is flat", () => {
    const { map, storage } = setup({ map: stubMap({ styleLoaded: true, projection: "globe" }) });
    storage.map.set("radar.projection", "mercator");
    applyStoredProjection(map as unknown as ControlMap, storage);
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(map.getProjection()).toEqual({ type: "mercator" });
  });
  it("before style load, waits for the first style.load and lands exactly one apply", () => {
    const map = stubMap();
    const storage = makeStorage(); // absent → globe
    applyStoredProjection(map as unknown as ControlMap, storage);
    expect(map.setProjection).toHaveBeenCalledTimes(1); // immediate try, threw (caught)
    map.fire("style.load");
    map.fire("style.load");
    expect(map.setProjection).toHaveBeenCalledTimes(2); // applied once on the first event
    expect(map.setProjection.mock.calls[1]?.[0]).toEqual({ type: "globe" });
    expect(map.getProjection()).toEqual({ type: "globe" });
  });
  it("reads storage at fire time, so a mercator saved pre-load is honored", () => {
    const map = stubMap();
    const storage = makeStorage();
    applyStoredProjection(map as unknown as ControlMap, storage);
    storage.map.set("radar.projection", "mercator");
    map.fire("style.load");
    expect(map.setProjection).toHaveBeenCalledTimes(2);
    expect(map.setProjection.mock.calls[1]?.[0]).toEqual({ type: "mercator" });
  });
});
