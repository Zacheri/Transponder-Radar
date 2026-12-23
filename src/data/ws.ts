import type { AirKind, Craft, CraftKind } from "../../shared/craft.js";
import type { LonLat } from "../../shared/geo.js";
import type { RegionBox } from "./regions.js";
import type { WarmRange } from "./tile-warm.js";

export interface FeedStatus {
  opensky: {
    lastOkAt: number | null;
    lastError: string | null;
    pollMs: number;
    // Mirror of server FeedStatus.boost v2; null = no zones config live, absent
    // on legacy frames — every read optional-chained. zones = live auto zone
    // count, sectionsActive/Idle the manual side, creditsToday the memory-only
    // UTC-day zone spend, count = craft across live polled zones.
    boost?: {
      active: boolean;
      count: number;
      intervalMs: number | null;
      paused: "credits" | "standdown" | null;
      zones: number;
      sectionsActive: number;
      sectionsIdle: number;
      creditsToday: number;
    } | null;
  };
  ais: {
    connected: boolean;
    enabled: boolean;
    lastError: string | null;
    lastMessageAt: number | null;
    flushMs: number;
    // aiscast fill feed. Non-nullable by design: disabled = enabled:false
    // zeroed block, never null (mirror of server/hub.ts FeedStatus).
    // boxes: server-composed aiscast tiles as [[minLat,minLon],[maxLat,maxLon]]
    // edge pairs; optional-typed legacy idiom (mirror of server FeedStatus).
    secondary: { enabled: boolean; connected: boolean; lastError: string | null; lastMessageAt: number | null; attributions: string[]; boxes?: [[number, number], [number, number]][] };
  };
  // ADS-B viewport fills (spec 2026-12-08 §3): optional on legacy frames;
  // disabled = enabled:false zeroed block (mirror of server FeedStatus).
  adsblol?: AdsbFillStatus;
  adsbfi?: AdsbFillStatus;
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

export interface HistoryRange {
  from: number | null;
  to: number | null;
  snapshots: number;
  usedBytes?: number;
  pinnedBytes?: number;
  snapshotMs?: number;
}

export interface FaaStatus {
  state: "loading" | "ready" | "stale" | "error";
  updatedAt: number | null;
  aircraft: number;
  lastError: string | null;
}

// Mirror of server/icons.ts IconStatus — redeclared (client never
// imports server code); keep in sync by hand.
export interface IconStatus {
  state: "absent" | "downloading" | "ready" | "failed";
  count: number;
  updatedAt: number | null;
  lastError: string | null;
}

export interface AircraftInfo {
  nNumber: string;
  year: number | null;
  mfr: string | null;
  model: string | null;
  owner: string | null;
  city: string | null;
  state: string | null;
  source: "db" | "live";
}

export interface Pin {
  id: string;
  from: number;
  to: number;
}

export interface WindowChunk {
  seq: number;
  items: { ts: number; b64: string }[];
  done: boolean;
  reachedTo: number | null;
}

// Mirrors of server/tracks.ts TrackPoint/TrackReply and server/routes.ts
// AirportRef/FlightRoute — redeclared (client never imports server code);
// keep in sync by hand.
export interface TrackPoint {
  t: number;
  lat: number;
  lon: number;
  alt: number | null; // FEET end-to-end (see server/tracks.ts)
  onGround: boolean;
}

export interface TrackReply {
  path: TrackPoint[];
  fetchedAt: number;
  source: "both" | "history" | "opensky" | "none";
  budget: { autoLeft: number; hard: boolean };
}

export interface AirportRef {
  code: string;
  icao: string | null;
  iata: string | null;
  name: string | null;
  city: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
}

export interface FlightRoute {
  airline: string | null;
  dep: AirportRef | null;
  arr: AirportRef | null;
  source: "adsbdb" | "opensky";
}

// Mirror of server/traffic.ts TrafficSample — redeclared (client never
// imports server code); keep in sync by hand. The wave-22 fields are absent
// on legacy frames (the old traffic frame carried only the day totals) and
// every panel read of them is `??`-guarded.
export interface TrafficRates {
  up: number;
  down: number;
  /** Current UTC-day total. */
  upTotal: number;
  downTotal: number;
  /** Rolling last-24-h total (hourly buckets). */
  up24?: number;
  down24?: number;
  /** Lifetime counter + today. */
  upLife?: number;
  downLife?: number;
}

export interface TrafficSample {
  at: number;
  /** Server boot (monitor creation) epoch ms; absent on legacy frames. */
  bootAt?: number;
  radar: TrafficRates;
  device: TrafficRates | null;
  top: { proc: string; bytes: number }[] | null;
}

export interface StatusMessage {
  type: "status";
  feeds: FeedStatus;
  history: HistoryRange;
  faa: FaaStatus;
  icons: IconStatus;
  // Raw per-source journal census (wave 22); absent on legacy frames.
  sources?: { journalBytes: number; journalFiles: number; journalRefused: number } | null;
  // Tile cache status (mirror of server TileCacheStatus); absent on legacy
  // frames — every read ??-guarded. patch.staleDate drives the patch-view
  // stale note (wave 27-B); the rest has no client consumer yet.
  tiles?: {
    state: string;
    patch?: { staleDate?: string | null } | null;
    [k: string]: unknown;
  };
  serverTime: number;
  settings?: { storageCapGb: number; ramCacheGb: number; cacheUsedBytes: number; homeRegion?: { lat: number; lon: number } | null };
  pins?: Pin[];
  staleMs?: number;
  // Broadcast-geometry zone copies (mirror of server StatusPayload.hotzones;
  // auto zones id "auto:<n>", manual sections only while active with
  // manual/active true). Absent on legacy frames (the old single-hotzone
  // field was dropped in wave 10 — both ends ship together); id/manual/active
  // absent on pre-section-boost frames (extra fields ignored, both directions).
  hotzones?: {
    center: LonLat;
    halfW: number;
    halfH: number;
    count: number;
    kind: AirKind;
    id?: string;
    manual?: boolean;
    active?: boolean;
  }[];
}

export type RadarMessage =
  | { type: "snapshot"; craft: Craft[] }
  | { type: "update"; upsert: Craft[]; remove: string[] }
  | StatusMessage
  | { type: "timeline.state"; time: number | null; craft: Craft[]; seq?: number }
  | { type: "aircraft.info"; id: string; info: AircraftInfo | null }
  | { type: "pins"; pins: Pin[] }
  | { type: "timeline.window.chunk" } & WindowChunk
  | { type: "flight.track"; id: string; seq?: number } & TrackReply
  | { type: "flight.context"; id: string; seq?: number; route: FlightRoute | null }
  | ({ type: "traffic" } & TrafficSample);

// zones.config v2 (spec 2026-11-27 §D) — mirror of the server ZonesConfig,
// full-replace frame. sections carry enabled ADS-B boosts only (the client
// filters AIS: push feed, nothing to poll) and are capped by the assembler.
export interface ZonesSectionWire {
  id: string;
  kinds: AirKind[];
  boostMs: number;
  b: RegionBox;
}

export interface ZonesConfigV2Wire {
  kinds: CraftKind[];
  boostMs: number;
  auto: { enabled: boolean; createMin: number; standdownAt: 0 | 1 | 2 };
  sections: ZonesSectionWire[];
}

// ais.sections frame cap — mirror of AIS_SECTIONS_MAX in server/hub.ts.
export const AIS_SECTIONS_MAX = 6;

const trafficRatesOk = (r: unknown): boolean =>
  r != null &&
  typeof r === "object" &&
  ["up", "down", "upTotal", "downTotal"].every((k) => typeof (r as TrafficRates)[k as keyof TrafficRates] === "number");

export function parseRadarMessage(raw: string): RadarMessage | null {
  try {
    const msg = JSON.parse(raw) as RadarMessage;
    if (msg.type === "snapshot" && Array.isArray(msg.craft)) return msg;
    if (msg.type === "update" && Array.isArray(msg.upsert) && Array.isArray(msg.remove)) return msg;
    if (msg.type === "status" && msg.feeds != null && msg.history != null && msg.faa != null && typeof msg.serverTime === "number") {
      return msg;
    }
    if (
      msg.type === "timeline.state" &&
      (msg.time === null || typeof msg.time === "number") &&
      Array.isArray(msg.craft)
    ) {
      return msg;
    }
    if (msg.type === "aircraft.info" && typeof msg.id === "string" && (msg.info === null || (msg.info && typeof msg.info.nNumber === "string"))) return msg;
    if (msg.type === "pins" && Array.isArray(msg.pins)) return msg;
    if (
      msg.type === "timeline.window.chunk" &&
      typeof msg.seq === "number" &&
      Array.isArray(msg.items) &&
      typeof msg.done === "boolean" &&
      (msg.reachedTo === null || typeof msg.reachedTo === "number")
    ) {
      return msg;
    }
    if (
      msg.type === "flight.track" &&
      typeof msg.id === "string" &&
      msg.id.length > 0 &&
      Array.isArray(msg.path) &&
      typeof msg.fetchedAt === "number" &&
      (msg.source === "both" || msg.source === "history" || msg.source === "opensky" || msg.source === "none") &&
      msg.budget != null &&
      typeof msg.budget.autoLeft === "number" &&
      typeof msg.budget.hard === "boolean"
    ) {
      return msg;
    }
    if (
      msg.type === "flight.context" &&
      typeof msg.id === "string" &&
      msg.id.length > 0 &&
      (msg.route === null ||
        (msg.route != null && (msg.route.source === "adsbdb" || msg.route.source === "opensky")))
    ) {
      return msg;
    }
    // traffic: at/radar required-shape (rates numeric); device/top may be
    // null (server degrade), absent treated like null.
    if (
      msg.type === "traffic" &&
      typeof msg.at === "number" &&
      trafficRatesOk(msg.radar) &&
      (msg.device == null || trafficRatesOk(msg.device)) &&
      (msg.top == null || Array.isArray(msg.top))
    ) {
      return msg;
    }
    return null;
  } catch {
    return null;
  }
}

export interface RadarSocketHandlers {
  onSnapshot: (craft: Craft[]) => void;
  onUpdate: (upsert: Craft[], remove: string[]) => void;
  onConnection?: (status: "connecting" | "open" | "closed") => void;
  onStatus?: (s: StatusMessage) => void;
  onTimelineState?: (time: number | null, craft: Craft[], seq?: number) => void;
  onAircraftInfo?: (id: string, info: AircraftInfo | null) => void;
  onPins?: (pins: Pin[]) => void;
  onWindowChunk?: (chunk: WindowChunk) => void;
  // seq is echoed from the request (0 when omitted) so callers can drop
  // replies from superseded selections, same as onTimelineState.
  onFlightTrack?: (id: string, reply: TrackReply, seq?: number) => void;
  onFlightContext?: (id: string, route: FlightRoute | null, seq?: number) => void;
  onTraffic?: (sample: TrafficSample) => void;
}

export class RadarSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry: number | null = null;
  private attempts = 0;

  constructor(private url: string, private handlers: RadarSocketHandlers) {}

  send(obj: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  sendFeedRate(feed: string, ms: number): void {
    this.send({ type: "feed.rate", feed, ms });
  }

  // seq (monotonic from the caller) is echoed on the reply so stale replies
  // from superseded seeks can be dropped; omitted = legacy reply, always applied.
  sendTimelineSeek(time: number, seq?: number): void {
    this.send({ type: "timeline.seek", time, seq });
  }

  sendTimelineLive(): void {
    this.send({ type: "timeline.live" });
  }

  sendAircraftInfo(id: string): void {
    this.send({ type: "aircraft.info", id });
  }

  sendSettingsUpdate(patch: { storageCapGb?: number; ramCacheGb?: number; homeRegion?: { lat: number; lon: number } | null }): void {
    this.send({ type: "settings.update", patch });
  }

  // Viewport center for the aiscast follow tile (fire-and-forget).
  sendAisTile(lat: number, lon: number): void {
    this.send({ type: "ais.tile", lat, lon });
  }

  // Viewport center for the ADS-B fills (fire-and-forget; same lifecycle as
  // ais.tile but its own gate — spec 2026-12-08 §3).
  sendAdsbTile(lat: number, lon: number): void {
    this.send({ type: "adsb.tile", lat, lon });
  }

  // ais.sections (spec 2026-11-28 §C): drawn AIS boxes aiming the aiscast
  // home slot. Full replace, last-writer-wins, `[]` clears; sent on every
  // section change and every socket open (ais.tile lifecycle). The cap
  // mirrors AIS_SECTIONS_MAX in server/hub.ts; RegionBox ≡ BoundingBoxes.
  sendAisSections(b: RegionBox[]): void {
    this.send({ type: "ais.sections", b });
  }

  // tile.warm (wave 27-A): inclusive tile ranges to pre-fetch at a raster
  // source through the server's tile cache. Fire-and-forget, no reply frame
  // (ais.tile posture). WarmRange mirrors server/hub.ts WarmRangeWire and
  // src/data/tile-warm.ts; date rides only for the dated sources.
  sendTileWarm(source: string, date: string | undefined, ranges: WarmRange[]): void {
    this.send({ type: "tile.warm", source, ...(date ? { date } : {}), ranges });
  }

  // Hot-zone boost config: full replace, no reply frame (ais.tile posture).
  sendZonesConfig(cfg: ZonesConfigV2Wire): void {
    this.send({ type: "zones.config", ...cfg });
  }

  sendPinAdd(from: number, to: number): void {
    this.send({ type: "pin.add", from, to });
  }

  sendPinRemove(id: string): void {
    this.send({ type: "pin.remove", id });
  }

  sendTimelineWindow(seq: number, from: number, to: number, stride: number, maxBytes: number): void {
    this.send({ type: "timeline.window", seq, from, to, stride, maxBytes });
  }

  // Flight context pair (spec §E): seq is the client-side staleness key,
  // bumped on every selection change AND every refresh wave; auto=false
  // marks a manual refresh (exempt from the server's daily auto budget).
  sendFlightTrack(id: string, seq: number, auto: boolean): void {
    this.send({ type: "flight.track", id, seq, auto });
  }

  sendFlightContext(id: string, seq: number): void {
    this.send({ type: "flight.context", id, seq });
  }

  // Traffic panel (spec §B): watch gates the server's 1 Hz traffic frames;
  // report carries the browser WAN-down delta (fire-and-forget, ais.tile
  // posture).
  sendTrafficWatch(on: boolean): void {
    this.send({ type: "traffic.watch", on });
  }

  sendTrafficReport(down: number): void {
    this.send({ type: "traffic.report", down });
  }

  connect(): void {
    this.closed = false;
    this.open();
  }

  close(): void {
    this.closed = true;
    if (this.retry != null) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private open(): void {
    if (this.closed) return;
    this.handlers.onConnection?.("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      this.handlers.onConnection?.("open");
    };
    ws.onmessage = (ev) => {
      const msg = parseRadarMessage(ev.data as string);
      if (!msg) return;
      if (msg.type === "snapshot") this.handlers.onSnapshot(msg.craft);
      else if (msg.type === "update") this.handlers.onUpdate(msg.upsert, msg.remove);
      else if (msg.type === "status") this.handlers.onStatus?.(msg);
      else if (msg.type === "aircraft.info") this.handlers.onAircraftInfo?.(msg.id, msg.info);
      else if (msg.type === "pins") this.handlers.onPins?.(msg.pins);
      else if (msg.type === "timeline.window.chunk") this.handlers.onWindowChunk?.(msg);
      else if (msg.type === "flight.track")
        this.handlers.onFlightTrack?.(msg.id, { path: msg.path, fetchedAt: msg.fetchedAt, source: msg.source, budget: msg.budget }, msg.seq);
      else if (msg.type === "flight.context") this.handlers.onFlightContext?.(msg.id, msg.route, msg.seq);
      else if (msg.type === "traffic") this.handlers.onTraffic?.(msg);
      else this.handlers.onTimelineState?.(msg.time, msg.craft, msg.seq);
    };
    ws.onclose = () => {
      this.handlers.onConnection?.("closed");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = Math.min(15000, 500 * 2 ** this.attempts++);
    this.retry = window.setTimeout(() => this.open(), delay);
  }
}
