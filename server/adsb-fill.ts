import type { Craft } from "../shared/craft.js";
import { classifyAir } from "./classify.js";
import type { CraftWriter } from "./store.js";
import type { RawJournalSink } from "./rawjournal.js";
import type { TrafficCounter } from "./traffic.js";

// ADS-B viewport fill (spec 2026-12-08 §3): a point query on the viewport
// center, mirroring the aiscast AIS fill shape — aimed by adsb.tile frames,
// idle until first aimed, newest-wins through the composer feed, raw-journaled
// verbatim. Two providers with the same response shape (adsb.lol v2 /
// adsb.fi opendata v3): readsb-flavored {"ac":[...]} aircraft.

export interface AdsbPoint {
  lat: number;
  lon: number;
}

export interface AdsbFillOpts {
  provider: "adsblol" | "adsbfi";
  apiKey?: string;
  feed: CraftWriter;
  center: () => AdsbPoint | null;
  pollMs?: number;
  dayBudget?: number;
  radiusNm?: number;
  traffic?: TrafficCounter;
  journal?: RawJournalSink;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  now?: () => number;
  onOk?: (crafts: Craft[]) => void;
}

export interface AdsbFillStatus {
  enabled: boolean;
  provider: string;
  lastOkAt: number | null;
  lastError: string | null;
  pollMs: number;
  dayCount: number;
  dayBudget: number;
  paused: boolean;
}

const PROVIDER_URL = {
  adsblol: (p: AdsbPoint, r: number) => `https://api.adsb.lol/v2/point/${p.lat}/${p.lon}/${r}`,
  adsbfi: (p: AdsbPoint, r: number) =>
    `https://opendata.adsb.fi/api/v3/lat/${p.lat}/lon/${p.lon}/dist/${r}`,
} as const;

const PROVIDER_BUDGET = { adsblol: 1000, adsbfi: 10000 } as const; // keyed/day caps
export const ADSBFILL_RATE_MIN_MS = 10_000; // 1 req/s upstream + fairness
export const ADSBFILL_RATE_MAX_MS = 120_000;
const BACKOFF_CAP_MS = 300_000;
const RADIUS_NM_MAX = 250;

interface ReadsbAircraft {
  hex?: string;
  flight?: string;
  lat?: number;
  lon?: number;
  alt_baro?: number | string;
  geom_altitude?: number | string;
  gs?: number;
  track?: number;
  baro_rate?: number;
  seen?: number;
  category?: string;
  r?: string; // registration, e.g. N-number
}

export function normalizeReadsb(ac: ReadsbAircraft, now: number): Craft | null {
  const hex = typeof ac.hex === "string" ? ac.hex.toLowerCase() : "";
  if (!/^[0-9a-f]{6}$/.test(hex)) return null;
  if (typeof ac.lat !== "number" || typeof ac.lon !== "number") return null;
  const onGround = ac.alt_baro === "ground";
  const altBaro = typeof ac.alt_baro === "number" ? ac.alt_baro : null;
  const altGeom = typeof ac.geom_altitude === "number" ? ac.geom_altitude : null;
  const cs = typeof ac.flight === "string" ? ac.flight.trim() : "";
  const seenAgo = typeof ac.seen === "number" && ac.seen >= 0 && ac.seen < 3600 ? ac.seen : null;
  return {
    id: hex,
    domain: "air",
    kind: classifyAir({ callsign: cs || undefined, spi: false }),
    lat: ac.lat,
    lon: ac.lon,
    speed: typeof ac.gs === "number" ? ac.gs : null,
    heading: typeof ac.track === "number" ? ac.track : null,
    callsign: cs || undefined,
    altitude: onGround ? 0 : altBaro ?? altGeom ?? null, // readsb feet already
    verticalRate: typeof ac.baro_rate === "number" ? ac.baro_rate : null, // fpm
    squawk: null,
    onGround,
    spi: false,
    updatedAt: seenAgo != null ? now - seenAgo * 1000 : now,
    stale: false,
  };
}

export function createAdsbFill(opts: AdsbFillOpts) {
  const log = (m: string) => opts.log?.(m);
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const radius = Math.min(opts.radiusNm ?? 120, RADIUS_NM_MAX);
  let pollMs = clamp(opts.pollMs ?? 10_000);
  const dayBudget = opts.dayBudget ?? PROVIDER_BUDGET[opts.provider];
  const key = opts.apiKey?.trim() || "";
  // Provider identity in the composite/status (adsblol may run keyless at the
  // lower budget — still the same source id).
  const sourceId = opts.provider as "adsblol" | "adsbfi";

  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let lastOkAt: number | null = null;
  let lastError: string | null = null;
  let backoffMs = 0;
  let dayUtc = "";
  let dayCount = 0;
  let budgetPaused = false;

  const today = () => new Date(now()).toISOString().slice(0, 10);

  function clamp(ms: number): number {
    return Math.min(ADSBFILL_RATE_MAX_MS, Math.max(ADSBFILL_RATE_MIN_MS, Math.round(ms)));
  }

  function tick() {
    if (stopped) return;
    void run().finally(() => {
      if (!stopped) timer = setTimeout(tick, backoffMs > 0 ? backoffMs : pollMs);
    });
  }

  async function run(): Promise<void> {
    if (today() !== dayUtc) {
      dayUtc = today();
      dayCount = 0;
      budgetPaused = false;
    }
    if (budgetPaused) return; // exhausted: silent until UTC tomorrow
    if (dayCount >= dayBudget) {
      budgetPaused = true;
      log(`adsb ${opts.provider}: daily budget (${dayBudget}) exhausted — paused until tomorrow`);
      return;
    }
    const center = opts.center();
    if (!center) return; // never aimed (no client viewport) — idle, uncounted
    dayCount += 1;
    try {
      const headers: Record<string, string> = {};
      if (key) headers["x-api-key"] = key;
      const res = await fetchImpl(PROVIDER_URL[opts.provider](center, radius), {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const retry = Number(res.headers.get("retry-after"));
        backoffMs = Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, BACKOFF_CAP_MS) : Math.min((backoffMs || pollMs) * 2, BACKOFF_CAP_MS);
        lastError = `HTTP ${res.status}`;
        log(`adsb ${opts.provider}: fetch failed — ${lastError}`);
        return;
      }
      const text = await res.text();
      opts.traffic?.count("in", Buffer.byteLength(text));
      opts.journal?.write(sourceId, text);
      const body = JSON.parse(text) as { ac?: ReadsbAircraft[] };
      const crafts: Craft[] = [];
      for (const ac of body.ac ?? []) {
        const c = normalizeReadsb(ac, now());
        if (c) crafts.push(c);
      }
      if (crafts.length > 0) opts.feed.upsert(crafts, now());
      opts.onOk?.(crafts);
      backoffMs = 0;
      lastOkAt = now();
      lastError = null;
    } catch (e) {
      backoffMs = Math.min((backoffMs || pollMs) * 2, BACKOFF_CAP_MS);
      lastError = e instanceof Error ? e.message : String(e);
      log(`adsb ${opts.provider}: fetch failed — ${lastError}`);
    }
  }

  return {
    start() {
      if (stopped) return;
      tick();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    setPollMs(ms: number) {
      if (!Number.isFinite(ms)) return;
      pollMs = clamp(ms);
    },
    get pollIntervalMs() {
      return pollMs;
    },
    status(): AdsbFillStatus {
      return {
        enabled: true,
        provider: opts.provider,
        lastOkAt,
        lastError,
        pollMs,
        dayCount,
        dayBudget,
        paused: budgetPaused,
      };
    },
    // Test seam: run one immediate tick and await it.
    runOnceForTest: run,
  };
}
