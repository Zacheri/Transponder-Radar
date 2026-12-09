import { describe, it, expect, vi } from "vitest";
import { createAdsbFill, normalizeReadsb } from "../server/adsb-fill.js";
import { CraftStore } from "../server/store.js";
import type { Craft } from "../shared/craft.js";

// The fill client (spec 2026-12-08 §3): aim-gated point polling, budgets,
// backoff, journaling, normalization to the shared Craft shape.

const ac = (over: Record<string, unknown> = {}) => ({
  hex: "A1B2C3",
  flight: "DAL123  ",
  lat: 34.1,
  lon: -118.2,
  alt_baro: 35000,
  gs: 460,
  track: 92.5,
  baro_rate: -10,
  seen: 1,
  ...over,
});

describe("normalizeReadsb", () => {
  it("maps readsb fields to Craft (feet/knots, trimmed callsign, lowercased hex)", () => {
    const c = normalizeReadsb(ac({}), 1_000_000)!;
    expect(c).toMatchObject({
      id: "a1b2c3",
      domain: "air",
      lat: 34.1,
      lon: -118.2,
      callsign: "DAL123",
      altitude: 35000,
      speed: 460,
      heading: 92.5,
      verticalRate: -10,
      onGround: false,
      stale: false,
    });
    expect(c.updatedAt).toBe(999_000); // seen=1 s ago
  });

  it("rejects non-hex ids and missing positions", () => {
    expect(normalizeReadsb(ac({ hex: "??" }), 0)).toBeNull();
    expect(normalizeReadsb(ac({ lat: undefined }), 0)).toBeNull();
  });

  it("ground state: alt_baro string GND marks onGround with altitude 0", () => {
    const c = normalizeReadsb(ac({ alt_baro: "ground" }), 0)!;
    expect(c.onGround).toBe(true);
    expect(c.altitude).toBe(0);
  });
});

const ok = (crafts: unknown[]) =>
  async () =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ ac: crafts }),
    }) as unknown as Promise<Response>;

function harness(opts: {
  center?: { lat: number; lon: number } | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  dayBudget?: number;
  apiKey?: string;
}) {
  const store = new CraftStore();
  const journals: string[] = [];
  const fill = createAdsbFill({
    provider: "adsblol",
    apiKey: opts.apiKey,
    feed: store,
    center: () => opts.center ?? null,
    dayBudget: opts.dayBudget ?? 5,
    fetchImpl: opts.fetchImpl ?? (ok([ac()]) as unknown as typeof fetch),
    journal: { write: (src, raw) => journals.push(`${src}:${raw.length}`) },
    now: opts.now ?? (() => 1_700_000_000_000),
  });
  return { store, journals, fill };
}

describe("createAdsbFill", () => {
  it("never aimed = never fetches", async () => {
    const fetchImpl = vi.fn(ok([ac()]));
    const { fill } = harness({ center: null, fetchImpl: fetchImpl as unknown as typeof fetch });
    await fill.runOnceForTest();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fill.status().dayCount).toBe(0); // idle is uncounted
  });

  it("aimed: fetches, upserts composite, journals raw", async () => {
    const { store, journals, fill } = harness({ center: { lat: 34, lon: -118 } });
    await fill.runOnceForTest();
    expect(store.get("a1b2c3")?.callsign).toBe("DAL123");
    expect(journals).toHaveLength(1);
    expect(journals[0].startsWith("adsblol:")).toBe(true);
    expect(fill.status().dayCount).toBe(1);
    expect(fill.status().lastOkAt).not.toBeNull();
  });

  it("daily budget pauses further polls until the status resets", async () => {
    let t = 1_700_000_000_000;
    const fetchImpl = vi.fn(ok([ac()]));
    const { fill } = harness({
      center: { lat: 34, lon: -118 },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      dayBudget: 2,
      now: () => t,
    });
    await fill.runOnceForTest();
    await fill.runOnceForTest();
    await fill.runOnceForTest();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fill.status().paused).toBe(true);
    // UTC next day: budget resets.
    t += 86_400_000;
    await fill.runOnceForTest();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fill.status().paused).toBe(false);
  });

  it("retry-after on 429 sets the backoff window", async () => {
    const fetchImpl = vi.fn(async () => {
      return {
        ok: false,
        status: 429,
        headers: new Headers({ "retry-after": "30" }),
        text: async () => "",
      } as unknown as Response;
    });
    const { fill } = harness({
      center: { lat: 34, lon: -118 },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await fill.runOnceForTest();
    expect(fill.status().lastError).toContain("429");
  });

  it("sends the api key when configured", async () => {
    const cap: { headers?: Headers } = {};
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      cap.headers = new Headers(init?.headers);
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{"ac":[]}' } as unknown as Response;
    });
    const { fill } = harness({
      center: { lat: 34, lon: -118 },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: "secret-key",
    });
    await fill.runOnceForTest();
    expect(cap.headers?.get("x-api-key")).toBe("secret-key");
  });

  it("setPollMs clamps to the fill band", () => {
    const { fill } = harness({ center: null });
    fill.setPollMs(1);
    expect(fill.pollIntervalMs).toBe(10_000);
    fill.setPollMs(9_999_999);
    expect(fill.pollIntervalMs).toBe(120_000);
    fill.setPollMs(Number.NaN);
    expect(fill.pollIntervalMs).toBe(120_000);
  });

  it("empty upserts are skipped (no store writes on an empty sky)", async () => {
    const { store, fill } = harness({
      center: { lat: 34, lon: -118 },
      fetchImpl: ok([]) as unknown as typeof fetch,
    });
    await fill.runOnceForTest();
    expect(store.size).toBe(0);
    expect(fill.status().lastError).toBeNull();
  });
});

// Composer interlock smoke: fills ride the composite like any feed.
import { createComposer } from "../server/compose.js";

describe("fill through the composer", () => {
  it("a fill position wins while OpenSky is quieter", () => {
    const store = new CraftStore();
    const composer = createComposer({ store });
    const feed = composer.feed("adsblol");
    const craft: Craft = {
      id: "a1b2c3",
      domain: "air",
      kind: "commercial",
      lat: 34.1,
      lon: -118.2,
      speed: 460,
      heading: 92,
      updatedAt: 5000,
    } as Craft;
    feed.upsert(craft, 5000);
    expect(store.get("a1b2c3")?.src).toBe("adsblol");
  });
});
