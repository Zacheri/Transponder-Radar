// Pure client-side playback core: virtual clock, lerp/skip frame modes,
// window buffer, render governor. No DOM, no Worker — the only global is
// atob (browsers and Node 16+).

import type { Craft } from "../../shared/craft.js";
import {
  PLAYBACK_TAIL_MS,
  SPEED_DEFAULT,
  SPEED_MAX,
  SPEED_MIN,
  WINDOW_MAX_BYTES_DEFAULT,
} from "../../shared/limits.js";
import type { WindowChunk } from "./ws.js";

export type PlaybackState = "idle" | "buffering" | "playing" | "paused";

export interface PlaybackWindowReq {
  seq: number;
  from: number;
  to: number;
  stride: number;
  maxBytes: number;
}

export interface PlaybackOpts {
  snapshotMs: () => number;
  staleMs: () => number;
  historyFrom: () => number | null;
  historyTo: () => number | null;
  requestWindow: (req: PlaybackWindowReq) => void;
  decode: (gz: ArrayBuffer) => Promise<Craft[]>;
  onFrame: (crafts: Craft[], t: number) => void;
  onState: (s: PlaybackState) => void;
  now: () => number;
  log?: (msg: string) => void;
}

export interface PlaybackApi {
  readonly state: PlaybackState;
  readonly cursor: number;
  start(t0: number): void;
  pause(): void;
  stop(): void;
  setSpeed(s: number): void;
  feed(chunk: WindowChunk): void;
  tick(nowMs: number): void;
  /**
   * Hard ceiling on render frames/sec (the cost the in-tick governor can't
   * see: the worker's reindex + symbol placement that follows each setData,
   * ~3-4x on globe). The governor may drop below it, never exceed it.
   */
  setRenderCap(fps: number): void;
}

/** Projection-aware ceiling for playback rendering (wave 23): the globe
 *  worker re-pays its point index on every source update, so playback
 *  trades render density for smoothness the live path already makes. */
export function playbackRenderCap(isGlobe: boolean): number {
  return isGlobe ? 12 : 20;
}

function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function lerpHeading(a: number | null, b: number | null, f: number): number | null {
  if (a === null || b === null) return a;
  return (a + ((b - a + 540) % 360 - 180) * f + 360) % 360;
}

export function lerpCrafts(a: Craft[], b: Craft[], f: number, t: number, staleMs: number): Craft[] {
  const bById = new Map(b.map((c) => [c.id, c]));
  const out: Craft[] = [];
  for (const ca of a) {
    const cb = bById.get(ca.id);
    if (cb === undefined) continue; // only in a: disappears
    out.push({
      ...ca,
      lat: ca.lat + (cb.lat - ca.lat) * f,
      lon: ca.lon + (cb.lon - ca.lon) * f,
      heading: lerpHeading(ca.heading, cb.heading, f),
      stale: t - cb.updatedAt > staleMs,
    });
  }
  const aIds = new Set(a.map((c) => c.id));
  for (const cb of b) {
    if (!aIds.has(cb.id)) out.push({ ...cb, stale: t - cb.updatedAt > staleMs }); // appears
  }
  return out;
}

export function createPlaybackEngine(opts: PlaybackOpts): PlaybackApi {
  let state: PlaybackState = "idle";
  let cursor = 0;
  let speed = SPEED_DEFAULT;
  let seq = 0;
  // Decode epoch: start/stop bump it so decodes still in flight when the
  // session ended never write into (re)used buffers.
  let session = 0;
  let lastTick = 0;
  let lastRender = 0;
  let targetFps = 60;
  let renderCap = 60;
  let ema = 0;
  let nextFrom: number | null = null;
  let inflightTo: number | null = null;
  const buffer = new Map<number, Craft[]>();
  // ts's whose decode has been dispatched but not resolved: dedups duplicate
  // chunk items before they reach the async decode.
  const inflightTs = new Set<number>();

  const snapMs = () => opts.snapshotMs();
  const effFps = () => Math.min(targetFps, renderCap);
  const advancePerFrame = () => (speed * 1000) / effFps();
  const lookAhead = () => Math.min(1_800_000, Math.max(600_000, advancePerFrame() * 8));

  function setState(s: PlaybackState): void {
    state = s;
    opts.onState(s);
  }

  // Newest buffered entry with ts <= cursor ("lo") and the next entry after
  // it ("hi"); hi.ts > cursor always holds while lo is the greatest <= cursor.
  function bracket(): { loTs: number; lo: Craft[]; hiTs: number | null; hi: Craft[] | null } | null {
    let loTs = -Infinity;
    let lo: Craft[] | null = null;
    let hiTs = Infinity;
    let hi: Craft[] | null = null;
    for (const [ts, crafts] of buffer) {
      if (ts <= cursor) {
        if (ts > loTs) {
          loTs = ts;
          lo = crafts;
        }
      } else if (ts < hiTs) {
        hiTs = ts;
        hi = crafts;
      }
    }
    return lo === null ? null : { loTs, lo, hiTs: hi === null ? null : hiTs, hi };
  }

  function trim(): void {
    const behind = cursor - 2 * snapMs();
    const ahead = cursor + lookAhead();
    let atOrAfterKept = false;
    let anchor: number | null = null; // nearest ts beyond the ahead bound
    for (const ts of buffer.keys()) {
      if (ts >= behind && ts <= ahead && ts >= cursor) atOrAfterKept = true;
      if (ts > ahead && (anchor === null || ts < anchor)) anchor = ts;
    }
    // A data hole wider than the lookAhead must not starve the cursor jump:
    // keep the nearest data ahead when the kept set has nothing at/after the cursor.
    const keep = atOrAfterKept ? null : anchor;
    for (const ts of [...buffer.keys()]) {
      if (ts < behind || (ts > ahead && ts !== keep)) buffer.delete(ts);
    }
  }

  function maybePromote(): void {
    if (state === "buffering" && bracket() !== null) {
      setState("playing");
      lastTick = opts.now();
    }
  }

  function requestNext(): void {
    if (state !== "buffering" && state !== "playing") return;
    if (inflightTo !== null) return;
    if (nextFrom === null) return;
    const to = opts.historyTo();
    if (to === null || nextFrom > to) return;
    seq++;
    const req: PlaybackWindowReq = {
      seq,
      from: nextFrom,
      to,
      stride: Math.max(1, Math.ceil(advancePerFrame() / snapMs())),
      maxBytes: WINDOW_MAX_BYTES_DEFAULT,
    };
    inflightTo = to;
    nextFrom = null;
    opts.requestWindow(req);
  }

  // Oldest / newest buffered snapshot ts (only called on a non-empty buffer).
  function minBufferedTs(): number {
    let m = Infinity;
    for (const ts of buffer.keys()) if (ts < m) m = ts;
    return m;
  }
  function maxBufferedTs(): number {
    let m = -Infinity;
    for (const ts of buffer.keys()) if (ts > m) m = ts;
    return m;
  }

  function start(t0: number): void {
    const from = opts.historyFrom();
    const to = opts.historyTo();
    if (from === null || to === null) return; // empty history: no-op
    let c = Math.max(from, Math.min(t0, to));
    // At (or past) the end there is nothing to play forward: anchor to the
    // recent tail so play is never a zero-length no-op.
    if (c >= to) c = Math.max(from, to - PLAYBACK_TAIL_MS);
    cursor = c;
    buffer.clear();
    targetFps = 60;
    ema = 0;
    lastRender = 0;
    lastTick = opts.now();
    seq++;
    session++;
    inflightTs.clear();
    inflightTo = null; // superseded request's chunk drops via the seq check
    // Seed the prefetch around the cursor (trim rear boundary behind,
    // historyTo ahead) — not at the start of history.
    nextFrom = Math.max(from, cursor - 2 * snapMs());
    setState("buffering");
    requestNext();
  }

  function pause(): void {
    setState("paused");
    lastTick = 0;
  }

  function stop(): void {
    setState("idle");
    buffer.clear();
    seq++;
    session++;
    inflightTs.clear();
    inflightTo = null;
    nextFrom = null;
  }

  function setSpeed(s: number): void {
    if (!Number.isFinite(s)) return;
    speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, s));
    seq++;
    // Supersede any in-flight request (its answer drops via the seq check):
    // clear it and re-seed nextFrom so the next tick's requestNext fires
    // with the new seq and stride.
    if (inflightTo !== null) {
      inflightTo = null;
      nextFrom = cursor;
    }
  }

  function feed(chunk: WindowChunk): void {
    if (chunk.seq !== seq) return; // superseded: dropped entirely
    const sess = session;
    for (const item of chunk.items) {
      // Dedup before the async decode: same ts twice in one chunk (or across
      // chunks) must not double-decode.
      if (buffer.has(item.ts) || inflightTs.has(item.ts)) continue;
      let bytes: ArrayBuffer;
      try {
        bytes = b64ToBuf(item.b64);
      } catch {
        opts.log?.(`playback: bad b64 for ts ${item.ts}`);
        continue;
      }
      inflightTs.add(item.ts);
      void opts.decode(bytes).then(
        (crafts) => {
          inflightTs.delete(item.ts);
          if (sess !== session) return; // session ended mid-decode: discard
          if (buffer.has(item.ts)) return; // landed by another path meanwhile
          buffer.set(item.ts, crafts);
          trim();
          maybePromote();
        },
        (err) => {
          inflightTs.delete(item.ts);
          if (sess !== session) return;
          opts.log?.(`playback: decode failed for ts ${item.ts}: ${String(err)}`);
        }
      );
    }
    if (chunk.done) {
      const reqTo = inflightTo;
      inflightTo = null;
      nextFrom = chunk.reachedTo === null ? (reqTo ?? 0) + 1 : chunk.reachedTo + 1;
    }
  }

  function tick(nowMs: number): void {
    if (state !== "buffering" && state !== "playing") return;
    requestNext();
    let br = bracket();
    if (br === null) {
      if (buffer.size > 0) {
        // Data hole around the cursor: data is buffered but nothing at or
        // below the cursor — jump the clock to the first buffered ts.
        const to = opts.historyTo();
        cursor = Math.min(minBufferedTs(), to ?? cursor);
        br = bracket();
        maybePromote();
      } else {
        // Stall: nothing buffered, the clock holds; flag it so the HUD does
        // not show playback running on air (maybePromote resumes on data).
        if (state === "playing") setState("buffering");
        return;
      }
    }
    if (state === "playing") {
      const dt = nowMs - lastTick;
      lastTick = nowMs;
      const to = opts.historyTo();
      // Stall, don't skip: never run past what the buffer can render (the
      // max never drags the cursor back while the seed is still loading).
      const want = cursor + speed * dt;
      const cap = Math.max(maxBufferedTs(), cursor);
      cursor = Math.min(want, cap, to ?? cursor);
      // Starved at the data frontier — the prefetch cannot keep pace and the
      // cursor pinned; reaching historyTo instead pauses after the final frame.
      if (want > cap && (to === null || cap < to)) setState("buffering");
    }
    if (nowMs - lastRender < 1000 / effFps()) return; // governor gate
    if (br === null) return;
    let frame: Craft[];
    if (
      br.hi !== null &&
      br.hiTs !== null &&
      advancePerFrame() < snapMs() &&
      br.hiTs - br.loTs <= 1.5 * snapMs()
    ) {
      const f = (cursor - br.loTs) / (br.hiTs - br.loTs);
      frame = lerpCrafts(br.lo, br.hi, f, cursor, opts.staleMs());
    } else {
      frame = br.lo.map((c) => ({ ...c, stale: cursor - c.updatedAt > opts.staleMs() }));
    }
    lastRender = nowMs;
    const t0 = opts.now();
    opts.onFrame(frame, cursor);
    const cost = opts.now() - t0;
    ema = ema ? 0.8 * ema + 0.2 * cost : cost;
    if (ema > 34) targetFps = targetFps === 60 ? 30 : 15;
    trim();
    const to = opts.historyTo();
    if (to !== null && cursor >= to) pause(); // after the final frame
  }

  return {
    get state() {
      return state;
    },
    get cursor() {
      return cursor;
    },
    start,
    pause,
    stop,
    setSpeed,
    feed,
    tick,
    setRenderCap(fps: number) {
      if (Number.isFinite(fps) && fps > 0) renderCap = Math.min(60, Math.max(4, fps));
    },
  };
}
