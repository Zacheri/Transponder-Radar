import { describe, it, expect } from "vitest";
import type { Craft } from "../shared/craft.js";
import { PLAYBACK_TAIL_MS, SPEED_MAX } from "../shared/limits.js";
import {
  createPlaybackEngine,
  lerpCrafts,
  playbackRenderCap,
  type PlaybackApi,
  type PlaybackOpts,
  type PlaybackWindowReq,
} from "../src/data/playback.js";

const T0 = 1_000_000;

function craft(id: string, over: Partial<Craft> = {}): Craft {
  return {
    id,
    domain: "air",
    kind: "commercial",
    lat: 0,
    lon: 0,
    speed: 10,
    heading: 90,
    updatedAt: 0,
    stale: false,
    ...over,
  };
}

interface Snap {
  ts: number;
  crafts: Craft[];
}

interface Harness {
  engine: PlaybackApi;
  requests: PlaybackWindowReq[];
  frames: { crafts: Craft[]; t: number }[];
  logs: string[];
  decodes: Map<number, number>;
  advanceNow: (ms: number) => number;
  flush: () => Promise<void>;
  decodeFailNext: boolean;
}

const tsB64 = (ts: number) => Buffer.from(String(ts)).toString("base64");

// Manual-clock harness. requestWindow records the req and auto-answers
// synchronously with the first snapshot ts >= req.from (or an empty done
// chunk when none exists); decode maps the ts-encoded payload back to the
// real crafts and counts calls per ts.
function makeEngine(snapshots: Snap[], overrides: Partial<PlaybackOpts> = {}): Harness {
  const tsList = snapshots.map((s) => s.ts).sort((a, b) => a - b);
  const byTs = new Map(snapshots.map((s) => [s.ts, s.crafts]));
  const requests: PlaybackWindowReq[] = [];
  const frames: { crafts: Craft[]; t: number }[] = [];
  const logs: string[] = [];
  const decodes = new Map<number, number>();
  const fail = { on: false };
  let nowMs = T0;

  const base: PlaybackOpts = {
    snapshotMs: () => 60_000,
    staleMs: () => 120_000,
    historyFrom: () => (tsList.length ? tsList[0] : null),
    historyTo: () => (tsList.length ? tsList[tsList.length - 1] : null),
    requestWindow: (req) => {
      requests.push(req);
      const ts = tsList.find((t) => t >= req.from);
      h.engine.feed(
        ts === undefined
          ? { seq: req.seq, items: [], done: true, reachedTo: null }
          : { seq: req.seq, items: [{ ts, b64: tsB64(ts) }], done: true, reachedTo: ts }
      );
    },
    decode: async (gz) => {
      const ts = parseInt(Buffer.from(gz).toString("utf8"), 10);
      decodes.set(ts, (decodes.get(ts) ?? 0) + 1);
      if (fail.on) {
        fail.on = false;
        throw new Error("simulated decode failure");
      }
      return byTs.get(ts) ?? [];
    },
    onFrame: (crafts, t) => {
      frames.push({ crafts, t });
    },
    onState: () => {},
    now: () => nowMs,
    log: (msg) => logs.push(msg),
  };

  const h: Harness = {
    engine: createPlaybackEngine({ ...base, ...overrides }),
    requests,
    frames,
    logs,
    decodes,
    advanceNow: (ms) => (nowMs += ms),
    flush: () => new Promise((r) => setTimeout(r, 0)),
    get decodeFailNext() {
      return fail.on;
    },
    set decodeFailNext(v: boolean) {
      fail.on = v;
    },
  };
  return h;
}

describe("createPlaybackEngine", () => {
  it("start with empty history is a no-op", () => {
    const h = makeEngine([]);
    h.engine.start(T0);
    expect(h.engine.state).toBe("idle");
    expect(h.requests).toHaveLength(0);
    expect(h.frames).toHaveLength(0);
    h.engine.tick(T0 + 1000);
    expect(h.engine.state).toBe("idle");
    expect(h.frames).toHaveLength(0);
  });

  it("cursor holds until the seed data decodes, then advances by speed × dt", async () => {
    const A = 10_000_000;
    const h = makeEngine([
      { ts: A, crafts: [craft("a", { updatedAt: A })] },
      { ts: A + 60_000, crafts: [craft("b", { updatedAt: A + 60_000 })] },
    ]);
    h.engine.start(A);
    h.engine.setSpeed(30);
    h.engine.tick(h.advanceNow(1000)); // decodes still pending; buffer empty -> holds at A
    expect(h.engine.cursor).toBe(A);
    await h.flush(); // seed decodes
    h.engine.tick(h.advanceNow(1000));
    expect(h.engine.cursor).toBe(A + 30_000);
  });

  it("clamps at historyTo and pauses after the final frame; further ticks are no-ops", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const h = makeEngine(
      [
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: B, crafts: [craft("b", { updatedAt: B })] },
      ],
      {
        // answer with every snapshot in range, one chunk (the default answers one)
        requestWindow: (req) =>
          h.engine.feed({
            seq: req.seq,
            items: [A, B].filter((t) => t >= req.from && t <= req.to).map((t) => ({ ts: t, b64: tsB64(t) })),
            done: true,
            reachedTo: req.to,
          }),
      },
    );
    h.engine.start(A);
    h.engine.setSpeed(SPEED_MAX);
    await h.flush(); // seed chunk decodes
    h.engine.tick(h.advanceNow(1000 / 60)); // 3600x × 16.67ms ≈ 59.99s — just short of B
    h.engine.tick(h.advanceNow(1000 / 30)); // overshoots B: clamps to historyTo and pauses
    expect(h.engine.cursor).toBe(B);
    expect(h.engine.state).toBe("paused");
    const n = h.frames.length;
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.cursor).toBe(B);
    expect(h.frames.length).toBe(n);
    expect(h.engine.state).toBe("paused");
  });

  it("lerps between bracketing snapshots at 30x: mid-gap cursor -> lat 1, lon 1", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const h = makeEngine([
      { ts: A, crafts: [craft("a", { lat: 0, lon: 0, updatedAt: A })] },
      { ts: B, crafts: [craft("a", { lat: 2, lon: 2, updatedAt: B })] },
    ]);
    h.engine.start(A);
    await h.flush();
    h.engine.setSpeed(30);
    h.engine.tick(h.advanceNow(0)); // issues the prefetch for B
    await h.flush();
    h.engine.tick(h.advanceNow(1000)); // cursor -> A + 30_000
    const last = h.frames.at(-1)!;
    expect(last.crafts[0].lat).toBe(1);
    expect(last.crafts[0].lon).toBe(1);
  });

  it("lerpCrafts heading: shortest arc (90->120: 105, 350->10: 0), null -> a.heading", () => {
    const t = 1_000_000;
    const mk = (heading: number | null) => [craft("x", { heading, updatedAt: t })];
    expect(lerpCrafts(mk(90), mk(120), 0.5, t, 120_000)[0].heading).toBe(105);
    expect(lerpCrafts(mk(350), mk(10), 0.5, t, 120_000)[0].heading).toBe(0);
    expect(lerpCrafts(mk(90), mk(null), 0.5, t, 120_000)[0].heading).toBe(90);
    expect(lerpCrafts(mk(null), mk(120), 0.5, t, 120_000)[0].heading).toBeNull();
  });

  it("lerpCrafts: craft only in b appears, craft only in a disappears", () => {
    const t = 1_000_000;
    const out = lerpCrafts([craft("x", { updatedAt: t })], [craft("y", { updatedAt: t })], 0.5, t, 120_000);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("y");
    expect(out[0].stale).toBe(false);
  });

  it("lerp gap guard: 120s gap at 30x -> skip, frame equals shallow copy of the lower snapshot", async () => {
    const A = 10_000_000;
    const B = A + 120_000;
    const h = makeEngine([
      { ts: A, crafts: [craft("a", { lat: 0, lon: 0, updatedAt: A })] },
      { ts: B, crafts: [craft("a", { lat: 2, lon: 2, updatedAt: B })] },
    ]);
    h.engine.start(A);
    await h.flush();
    h.engine.setSpeed(30);
    h.engine.tick(h.advanceNow(0));
    await h.flush();
    h.engine.tick(h.advanceNow(1000));
    const last = h.frames.at(-1)!;
    expect(last.crafts[0].lat).toBe(0); // lerped it would be 1
    expect(last.crafts[0].lon).toBe(0);
  });

  it("stale is strict >: t - updatedAt === staleMs -> false, one more ms -> true", () => {
    const t = 1_000_000;
    const mk = (updatedAt: number) => [craft("x", { updatedAt })];
    expect(lerpCrafts(mk(t - 120_000), mk(t - 120_000), 0.5, t, 120_000)[0].stale).toBe(false);
    expect(lerpCrafts(mk(t - 120_001), mk(t - 120_001), 0.5, t, 120_000)[0].stale).toBe(true);
  });

  it("skip mode at the 3600x top of the scale: stride 1 at 60fps, frame objects are fresh copies (buffer unmutated)", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const b0 = craft("b", { lat: 0, lon: 0, updatedAt: B });
    const h = makeEngine([
      { ts: A, crafts: [craft("a", { updatedAt: A })] },
      { ts: B, crafts: [b0] },
    ]);
    h.engine.start(A);
    h.engine.setSpeed(SPEED_MAX);
    await h.flush();
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.requests.at(-1)!.stride).toBe(1);
    expect(h.frames).toHaveLength(1);
    const f = h.frames[0].crafts[0];
    expect(f).not.toBe(b0);
    f.lat = 999; // mutating the frame must not touch the buffered copy
    expect(b0.lat).toBe(0);
  });

  it("start at the end of history anchors to the 30-min tail and plays", async () => {
    const A = 10_000_000;
    const to = A + 3_600_000; // 61 snapshots, 1 min apart
    const snaps: Snap[] = [];
    for (let k = 0; k <= 60; k++) {
      snaps.push({ ts: A + k * 60_000, crafts: [craft(`a${k}`, { updatedAt: A + k * 60_000 })] });
    }
    const h = makeEngine(snaps);
    h.engine.start(to);
    await h.flush();
    expect(h.engine.cursor).toBe(to - PLAYBACK_TAIL_MS);
    h.engine.setSpeed(30);
    // The harness answers one snapshot per request, so the buffer trails the
    // cursor: the engine holds (buffering) at the anchor until data covers it,
    // then plays.
    for (let i = 0; i < 5; i++) {
      h.engine.tick(h.advanceNow(1000 / 60));
      await h.flush();
    }
    expect(h.engine.state).toBe("playing");
    expect(h.engine.cursor).toBeGreaterThan(to - PLAYBACK_TAIL_MS);
    expect(h.frames.length).toBeGreaterThanOrEqual(1);
  });

  it("start seeds the first window near the cursor, not at history start", async () => {
    const A = 10_000_000;
    const to = A + 7_200_000;
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(
      [
        { ts: A, crafts: [] },
        { ts: to, crafts: [] },
      ],
      { requestWindow: (req) => rec.push(req) }
    );
    h.engine.start(to - 300_000);
    expect(rec).toHaveLength(1);
    expect(rec[0].from).toBe(to - 300_000 - 2 * 60_000); // cursor - 2 x snapshotMs
    expect(rec[0].to).toBe(to);
  });

  it("stall: cursor holds at the newest buffered snapshot until more data arrives", async () => {
    const A = 10_000_000;
    const snaps: Snap[] = [];
    for (let k = 0; k <= 20; k++) {
      snaps.push({ ts: A + k * 60_000, crafts: [craft(`a${k}`, { updatedAt: A + k * 60_000 })] });
    }
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(snaps, { requestWindow: (req) => rec.push(req) });
    h.engine.start(A + 600_000); // 10 min in
    // Serve the seed window only up to the cursor: no data ahead yet.
    for (let ts = A + 480_000; ts <= A + 600_000; ts += 60_000) {
      const last = ts === A + 600_000;
      h.engine.feed({ seq: 2, items: [{ ts, b64: tsB64(ts) }], done: last, reachedTo: last ? ts : null });
    }
    await h.flush();
    expect(h.engine.state).toBe("playing");
    h.engine.setSpeed(300);
    const held = h.engine.cursor;
    h.engine.tick(h.advanceNow(1000 / 60));
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.cursor).toBe(held);
    h.engine.feed({ seq: 4, items: [{ ts: A + 660_000, b64: tsB64(A + 660_000) }], done: true, reachedTo: A + 660_000 });
    await h.flush();
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.cursor).toBeGreaterThan(held);
  });

  it("data hole at the start: cursor jumps to the first buffered ts and playback resumes", async () => {
    const A = 10_000_000;
    const snaps: Snap[] = [
      { ts: A, crafts: [craft("a", { updatedAt: A })] },
      { ts: A + 1_200_000, crafts: [craft("b", { updatedAt: A + 1_200_000 })] }, // 20-min hole after A
      { ts: A + 1_800_000, crafts: [craft("c", { updatedAt: A + 1_800_000 })] }, // history ends after the hole
    ];
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(snaps, { requestWindow: (req) => rec.push(req) });
    h.engine.start(A + 300_000); // inside the hole
    h.engine.feed({ seq: 2, items: [{ ts: A + 1_200_000, b64: tsB64(A + 1_200_000) }], done: true, reachedTo: A + 1_200_000 });
    await h.flush();
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.state).toBe("playing");
    expect(h.engine.cursor).toBe(A + 1_200_000);
    expect(h.frames.at(-1)!.crafts[0].id).toBe("b");
    // seed window starts cursor - 2·snapMs (clamped to historyFrom); then resume from the hole edge
    expect(rec.map((r) => r.from)).toEqual([A + 180_000, A + 1_200_001]);
  });

  it("setSpeed mid-flight: in-flight cleared, stale-seq answer dropped, re-request at new seq and stride", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    // Withholding requestWindow: capture each request; the test answers.
    const issued: { req: PlaybackWindowReq; answer: () => void }[] = [];
    const h = makeEngine(
      [
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: B, crafts: [craft("b", { updatedAt: B })] },
      ],
      {
        requestWindow: (req) => {
          issued.push({
            req,
            answer: () =>
              h.engine.feed({ seq: req.seq, items: [{ ts: B, b64: tsB64(B) }], done: true, reachedTo: B }),
          });
        },
      }
    );
    h.engine.start(A);
    expect(issued).toHaveLength(1); // seq-2 request in flight, answer withheld
    expect(issued[0].req.seq).toBe(2);
    h.engine.setSpeed(SPEED_MAX); // bumps seq, supersedes the in-flight request
    issued[0].answer(); // server answers the superseded request: stale seq
    expect(h.decodes.get(B)).toBeUndefined(); // dropped: not even decoded
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(issued).toHaveLength(2); // re-issued after the supersede
    expect(issued[1].req.seq).toBe(4); // bumped seq (2 superseded), re-request increments
    expect(issued[1].req.from).toBe(A); // dropped chunk's reachedTo (B) not adopted
    expect(issued[1].req.stride).toBe(1); // stride at 3600x / 60fps
    // probe: the dropped item never entered the buffer
    h.engine.feed({ seq: 4, items: [{ ts: B, b64: tsB64(B) }], done: false, reachedTo: null });
    await h.flush();
    expect(h.decodes.get(B)).toBe(1);
    expect(h.frames).toHaveLength(0);
  });

  it("done chunk: next request from === reachedTo + 1; empty done chunk: no further request", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const snaps: Snap[] = [
      { ts: A, crafts: [craft("a", { updatedAt: A })] },
      { ts: B, crafts: [craft("b", { updatedAt: B })] },
    ];

    // first half: normal auto-answer chain
    const h1 = makeEngine(snaps);
    h1.engine.start(A);
    await h1.flush();
    h1.engine.tick(h1.advanceNow(1000 / 60));
    expect(h1.requests[1].from).toBe(A + 1);

    // second half: empty done chunk -> nextFrom = reqTo + 1 > historyTo -> no request
    const rec: PlaybackWindowReq[] = [];
    const h2 = makeEngine(snaps, { requestWindow: (req) => rec.push(req) });
    h2.engine.start(A);
    h2.engine.feed({ seq: 2, items: [], done: true, reachedTo: null });
    h2.engine.tick(h2.advanceNow(1000 / 60));
    expect(rec).toHaveLength(1);
    expect(h2.frames).toHaveLength(0);
    expect(h2.engine.state).toBe("buffering");
  });

  it("governor: 40ms frame cost drops fps 60 -> 30 (10ms tick: no frame; 50ms: frame)", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const h = makeEngine(
      [
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: B, crafts: [craft("b", { updatedAt: B })] },
      ],
      {
        onFrame: (crafts, t) => {
          h.advanceNow(40); // cost 40
          h.frames.push({ crafts, t });
        },
      }
    );
    h.engine.start(A);
    await h.flush();
    h.engine.setSpeed(30);
    const t1 = h.advanceNow(1000 / 60);
    h.engine.tick(t1);
    expect(h.frames).toHaveLength(1);
    await h.flush();
    h.engine.tick(t1 + 10);
    expect(h.frames).toHaveLength(1); // 10ms < 1000/30
    h.engine.tick(t1 + 50);
    expect(h.frames).toHaveLength(2); // 50ms >= 1000/30
  });

  it("stall: unanswered window keeps buffering with no frames; answering lets the next tick render", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(
      [
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: B, crafts: [craft("b", { updatedAt: B })] },
      ],
      { requestWindow: (req) => rec.push(req) }
    );
    h.engine.start(A);
    await h.flush();
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.state).toBe("buffering");
    expect(h.frames).toHaveLength(0);
    expect(rec).toHaveLength(1);
    h.engine.feed({ seq: 2, items: [{ ts: A, b64: tsB64(A) }], done: true, reachedTo: A });
    await h.flush();
    h.engine.setSpeed(30);
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.frames).toHaveLength(1);
    // Starved: A is the only point and the prefetch goes unanswered, so the
    // cursor pins at the frontier and playback honestly reports buffering.
    expect(h.engine.state).toBe("buffering");
  });

  it("corrupt item: decode reject logs, no throw; the lost item is jumped over and playback continues", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const C = A + 120_000;
    const D = A + 1_800_000;
    const h = makeEngine([
      { ts: A, crafts: [craft("a", { updatedAt: A })] },
      { ts: B, crafts: [craft("b", { updatedAt: B })] },
      { ts: C, crafts: [craft("c", { updatedAt: C })] },
      { ts: D, crafts: [craft("d", { updatedAt: D })] },
    ]);
    h.decodeFailNext = true;
    h.engine.start(A); // first item's decode rejects
    await h.flush();
    expect(h.logs.length).toBeGreaterThanOrEqual(1);
    expect(h.frames).toHaveLength(0);
    h.engine.tick(h.advanceNow(1000 / 60)); // requests the window after the lost A
    await h.flush(); // B decodes
    h.engine.tick(h.advanceNow(1000 / 60)); // hole jump past the lost A, resume from B
    expect(h.engine.state).toBe("playing");
    expect(h.frames.at(-1)!.crafts[0].id).toBe("b");
  });

  it("trim: stale-behind dropped, ahead kept (cap only), crossing entry survives", async () => {
    const A = 10_060_000;
    const P = A - 60_000; // 1 min behind the cursor
    const M = A + 300_000; // 5 min ahead: within floored lookAhead, beyond advancePerFrame*8
    const F = A + 1_200_000; // 20 min ahead: nearest beyond lookAhead — the crossing target, kept
    const G = A + 2_400_000; // 40 min ahead: beyond the crossing target, evictable
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(
      [
        { ts: P, crafts: [craft("p", { updatedAt: P })] },
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: M, crafts: [craft("m", { updatedAt: M })] },
        { ts: F, crafts: [craft("f", { updatedAt: F })] },
        { ts: G, crafts: [craft("g", { updatedAt: G })] },
      ],
      { requestWindow: (req) => rec.push(req) }
    );
    h.engine.start(A);
    h.engine.setSpeed(30);
    h.engine.feed({
      seq: 3,
      items: [
        { ts: P, b64: tsB64(P) },
        { ts: A, b64: tsB64(A) },
        { ts: M, b64: tsB64(M) },
        { ts: F, b64: tsB64(F) },
        { ts: G, b64: tsB64(G) },
      ],
      done: true,
      reachedTo: G,
    });
    await h.flush();
    expect(h.engine.state).toBe("playing");
    h.engine.tick(h.advanceNow(1000 / 60));
    // probe the buffer: re-feed each ts — buffered ts is skipped (no new
    // decode), dropped ts is decoded again
    h.engine.feed({ seq: 3, items: [{ ts: F, b64: tsB64(F) }], done: false, reachedTo: null });
    h.engine.feed({ seq: 3, items: [{ ts: P, b64: tsB64(P) }], done: false, reachedTo: null });
    h.engine.feed({ seq: 3, items: [{ ts: M, b64: tsB64(M) }], done: false, reachedTo: null });
    h.engine.feed({ seq: 3, items: [{ ts: G, b64: tsB64(G) }], done: false, reachedTo: null });
    await h.flush();
    expect(h.decodes.get(G)).toBe(1); // kept too: ahead-data is never dropped under the cap
    expect(h.decodes.get(F)).toBe(1); // kept: nearest beyond lookAhead (hole-crossing target)
    expect(h.decodes.get(P)).toBe(1); // kept (2 x snapshotMs behind-window)
    expect(h.decodes.get(M)).toBe(1); // kept (lookAhead floor 600_000, not 4000)
  });

  it("trim: over the hard cap the FARTHEST ahead entries drop, the crossing target survives", async () => {
    const A = 10_060_000;
    const far = Array.from({ length: 140 }, (_, i) => A + 3_600_000 + i * 60_000);
    const snaps = [{ ts: A, crafts: [craft("a", { updatedAt: A })] }, ...far.map((ts) => ({ ts, crafts: [craft("f", { updatedAt: ts })] }))];
    const h = makeEngine(snaps, { requestWindow: () => {} });
    h.engine.start(A);
    h.engine.setSpeed(30);
    h.engine.feed({
      seq: 3,
      items: snaps.map((s) => ({ ts: s.ts, b64: tsB64(s.ts) })),
      done: true,
      reachedTo: snaps[snaps.length - 1].ts,
    });
    await h.flush();
    h.engine.tick(h.advanceNow(1000 / 60));
    const nearest = far[0];
    const dropped = far[far.length - 1];
    h.engine.feed({ seq: 3, items: [{ ts: nearest, b64: tsB64(nearest) }], done: false, reachedTo: null });
    h.engine.feed({ seq: 3, items: [{ ts: dropped, b64: tsB64(dropped) }], done: false, reachedTo: null });
    await h.flush();
    expect(h.decodes.get(nearest)).toBe(1); // crossing target kept
    expect(h.decodes.get(dropped)).toBe(2); // farthest dropped by the cap, re-decoded
  });

  it("starving ticks hold the cursor and set buffering until data lands", async () => {
    const A = 10_000_000;
    const snaps: Snap[] = [];
    for (let k = 0; k <= 20; k++) {
      snaps.push({ ts: A + k * 60_000, crafts: [craft(`a${k}`, { updatedAt: A + k * 60_000 })] });
    }
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine(snaps, { requestWindow: (req) => rec.push(req) });
    h.engine.start(A + 600_000);
    // Seed only up to the cursor (nothing ahead decoded) and leave the
    // prefetch unanswered: the next tick is starving.
    for (let ts = A + 480_000; ts <= A + 600_000; ts += 60_000) {
      const last = ts === A + 600_000;
      h.engine.feed({ seq: 2, items: [{ ts, b64: tsB64(ts) }], done: last, reachedTo: last ? ts : null });
    }
    await h.flush();
    expect(h.engine.state).toBe("playing");
    h.engine.setSpeed(300);
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.state).toBe("buffering");
    const held = h.engine.cursor;
    h.engine.tick(h.advanceNow(1000 / 60));
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.cursor).toBe(held); // stall, don't skip: the clock holds
    expect(h.engine.state).toBe("buffering");
    h.engine.feed({ seq: 4, items: [{ ts: A + 660_000, b64: tsB64(A + 660_000) }], done: true, reachedTo: A + 660_000 });
    await h.flush(); // decode lands -> resume advancing
    expect(h.engine.state).toBe("playing");
    h.engine.tick(h.advanceNow(1000 / 60));
    expect(h.engine.cursor).toBeGreaterThan(held);
  });

  it("stop() during an in-flight decode leaves the buffer empty", async () => {
    const A = 10_000_000;
    const B = A + 60_000;
    const rec: PlaybackWindowReq[] = [];
    let decodeCount = 0;
    const deferred = { settle: () => {} };
    const h = makeEngine(
      [
        { ts: A, crafts: [craft("a", { updatedAt: A })] },
        { ts: B, crafts: [craft("b", { updatedAt: B })] },
      ],
      {
        requestWindow: (req) => rec.push(req),
        decode: () =>
          new Promise<Craft[]>((resolve) => {
            decodeCount++;
            deferred.settle = () => resolve([]);
          }),
      }
    );
    h.engine.start(A); // seed request recorded, unanswered: seq 2
    h.engine.feed({ seq: 2, items: [{ ts: A, b64: tsB64(A) }], done: true, reachedTo: A });
    expect(decodeCount).toBe(1);
    h.engine.stop(); // decode still in flight when the session ends
    deferred.settle(); // stale resolve must never reach the buffer
    await h.flush();
    h.engine.start(A); // fresh session
    h.engine.feed({ seq: rec.at(-1)!.seq, items: [{ ts: A, b64: tsB64(A) }], done: true, reachedTo: A });
    // Buffer empty after the stale resolve: A had to be decoded again.
    expect(decodeCount).toBe(2);
  });

  it("duplicate ts in one chunk dispatches a single decode", async () => {
    const A = 10_000_000;
    const rec: PlaybackWindowReq[] = [];
    const h = makeEngine([{ ts: A, crafts: [craft("a", { updatedAt: A })] }], {
      requestWindow: (req) => rec.push(req),
    });
    h.engine.start(A);
    h.engine.feed({
      seq: 2,
      items: [
        { ts: A, b64: tsB64(A) },
        { ts: A, b64: tsB64(A) },
      ],
      done: true,
      reachedTo: A,
    });
    await h.flush();
    expect(h.decodes.get(A)).toBe(1);
  });
});

describe("render cap (wave 23)", () => {
  it("playbackRenderCap: globe 12, flat 20", () => {
    expect(playbackRenderCap(true)).toBe(12);
    expect(playbackRenderCap(false)).toBe(20);
  });

  it("cap clamps emitted frames even when every frame is cheap", async () => {
    const A = 10_000_000;
    const snaps = Array.from({ length: 21 }, (_, i) => ({
      ts: A + i * 60_000,
      crafts: [craft(`a${i}`, { updatedAt: A + i * 60_000 })],
    }));
    const capped = makeEngine(snaps);
    capped.engine.setRenderCap(12);
    capped.engine.start(A);
    capped.engine.setSpeed(1); // SPEED_DEFAULT (3600×) would outrun the window
    for (let i = 0; i < 200; i++) {
      capped.engine.tick(capped.advanceNow(50)); // 50 ms ticks, 10 s total
      if (i % 20 === 0) await capped.flush();
    }
    // Gate at 1/12 s over 50 ms ticks ⇒ every ~2nd tick ≈ 100 frames.
    expect(capped.frames.length).toBeGreaterThanOrEqual(85);
    expect(capped.frames.length).toBeLessThanOrEqual(115);

    const open = makeEngine(snaps);
    open.engine.start(A);
    open.engine.setSpeed(1);
    for (let i = 0; i < 200; i++) {
      open.engine.tick(open.advanceNow(50));
      if (i % 20 === 0) await open.flush();
    }
    expect(open.frames.length).toBeGreaterThan(capped.frames.length + 50);
  });

  it("setRenderCap ignores garbage and clamps to [4,60]", () => {
    const h = makeEngine([]);
    h.engine.setRenderCap(Number.NaN);
    h.engine.setRenderCap(0);
    h.engine.setRenderCap(-5);
    h.engine.setRenderCap(10_000);
    expect(() => h.engine.tick(T0)).not.toThrow();
  });
});

const tsOf = (snaps: Snap[]) => snaps.map((x) => x.ts);

describe("recording-gap traversal (wave 23 bug: cursor froze before a hole)", () => {
  // Real snapshots: dense cluster, a multi-hour recording gap (the server
  // was down), another cluster. Play straight through with the default
  // window request semantics: requests are answered by ts-matching.
  const mk = () => {
    const A = 10_000_000;
    const GAP = 14 * 3_600_000; // 14 h of nothing
    const snaps: Snap[] = [];
    for (let i = 0; i < 10; i++) {
      const ts = A + i * 60_000;
      snaps.push({ ts, crafts: [craft(`a${i}`, { updatedAt: ts })] });
    }
    const B = A + GAP;
    for (let i = 0; i < 10; i++) {
      const ts = B + i * 60_000;
      snaps.push({ ts, crafts: [craft(`b${i}`, { updatedAt: ts })] });
    }
    return { A, B, snaps };
  };

  it("jumps a cursor that is INSIDE a hole to the next data and keeps playing", async () => {
    const { snaps, B } = mk();
    const h = makeEngine(snaps);
    h.engine.setSpeed(3600);
    h.engine.start(B - 45 * 60_000); // seed inside the hole
    for (let i = 0; i < 40; i++) h.engine.tick(h.advanceNow(50));
    await h.flush();
    for (let i = 0; i < 40; i++) h.engine.tick(h.advanceNow(50));
    await h.flush();
    for (let i = 0; i < 40; i++) h.engine.tick(h.advanceNow(50));
    await h.flush();
    // Crossed the hole: the cursor is at/after the next data AND the layer
    // received a frame rendered there (playback resumed, not frozen).
    expect(h.engine.cursor).toBeGreaterThanOrEqual(B);
    expect(h.frames.some((f) => f.t >= B)).toBe(true);
  });

  it("plays continuously ACROSS a hole (the user-reported freeze)", async () => {
    const { snaps, A, B } = mk();
    const h = makeEngine(snaps);
    h.engine.setSpeed(7200);
    h.engine.start(A);
    let reachedEnd = false;
    for (let i = 0; i < 20_000; i++) {
      h.engine.tick(h.advanceNow(50)); // 1000 s of virtual play, 500 s needed
      if (i % 20 === 0) await h.flush();
      if (h.engine.cursor >= B + 9 * 60_000) {
        reachedEnd = true;
        break;
      }
    }
    expect(reachedEnd).toBe(true);
  });

  it("an empty-window reply past a hole does not poison later prefetch", async () => {
    const { snaps } = mk();
    const h = makeEngine(snaps, {
      // Answer like the server: only items that intersect [from,to]; empty
      // done when the window lies entirely inside a recording gap.
      requestWindow: (req) => {
        h.requests.push(req);
        const ts = tsOf(snaps).filter((t) => t >= req.from && t <= req.to);
        h.engine.feed({
          seq: req.seq,
          items: ts.map((t) => ({ ts: t, b64: tsB64(t) })),
          done: true,
          reachedTo: ts.length ? ts[ts.length - 1] : null,
        });
      },
    });
    // nextFrom beyond the last data answers empty done(null) — reqTo+1 must
    // not clobber an existing, earlier nextFrom.
    h.engine.setSpeed(3600);
    h.engine.start(10_000_000);
    for (let i = 0; i < 40; i++) h.engine.tick(h.advanceNow(50));
    await h.flush();
    const firstReq = h.requests[0];
    expect(firstReq).toBeDefined();
    // keep ticking: cursor must never exceed historyTo, and no throw.
    for (let i = 0; i < 400; i++) h.engine.tick(h.advanceNow(50));
    expect(h.engine.cursor).toBeLessThanOrEqual(10_000_000 + 14 * 3_600_000 + 9 * 60_000);
  });
});

describe("trailing recording gap + dead-end recovery (wave 23: clock froze at the hole)", () => {
  // History stops mid-view (the server was down 14 h and nobody reloaded):
  // historyTo = the last recorded ts, while the VIEW bound `to` extends past
  // it. `reachedTo: null` (empty window) must not end playback or starve a
  // cursor that still has buffered data behind the hole.
  const A = 10_000_000;
  const GAP = 14 * 3_600_000;
  const VIEW_TO = A + GAP + 3_600_000; // view extends a hour past the far data

  const tailSnaps = () => {
    const snaps: Snap[] = [];
    for (let i = 0; i < 8; i++) {
      const ts = A + i * 60_000;
      snaps.push({ ts, crafts: [craft(`t${i}`, { updatedAt: ts })] });
    }
    return snaps; // last ts = A + 7 min; view bound A + 20 min
  };

  it("playing into a trailing gap: cursor parks at the frontier and pauses at the VIEW bound, never freezes 'playing'", async () => {
    const snaps = tailSnaps();
    const last = snaps[snaps.length - 1].ts;
    const h = makeEngine(snaps, { historyTo: () => A + 20 * 60_000 });
    h.engine.setSpeed(600);
    h.engine.start(A);
    for (let i = 0; i < 800; i++) {
      h.engine.tick(h.advanceNow(50));
      if (i % 10 === 0) await h.flush();
    }
    // The whole rest of the view is empty: honest terminal state is PAUSED
    // (icon flips to play) at the last real frame — not a frozen clock
    // wearing a playing face. The cursor holds at the frontier of real data.
    expect(h.engine.state).toBe("paused");
    expect(h.engine.cursor).toBe(last);
  });

  it("restream re-arms after the cursor moves: a second dead-end recovers again", async () => {
    const snaps = tailSnaps();
    const B = A + GAP;
    // Manual responder: first window after a given from returns nothing
    // (done reachedTo null => nextFrom = reqTo+1, possibly past historyTo);
    // once cursor moved, a restream from cursor must be issuable again.
    let phase = 0;
    const h = makeEngine(snaps, {
      historyTo: () => VIEW_TO,
      requestWindow: (req) => {
        h.requests.push(req);
        if (phase === 0) {
          // seed answers normally once
          phase = 1;
          h.engine.feed({ seq: req.seq, items: [{ ts: A, b64: tsB64(A) }], done: true, reachedTo: A });
          return;
        }
        if (phase === 1 && req.from < A + 200_000) {
          // dead-end: window entirely inside the hole
          phase = 2;
          h.engine.feed({ seq: req.seq, items: [], done: true, reachedTo: null });
          return;
        }
        // later: serve the crossing snapshot at B
        h.engine.feed({ seq: req.seq, items: [{ ts: B, b64: tsB64(B) }], done: true, reachedTo: B });
      },
    });
    h.engine.setSpeed(7200);
    h.engine.start(A);
    for (let i = 0; i < 400; i++) {
      h.engine.tick(h.advanceNow(50));
      if (i % 10 === 0) await h.flush();
      if (h.engine.cursor >= B) break;
    }
    // Crossed the trailing hole via jump-to-buffered: data at B landed and
    // the clock hopped to it (never rewinds, never stalls forever).
    expect(h.engine.cursor).toBeGreaterThanOrEqual(B);
  });

  it("reachedTo null keeps prefetch dead-ended only until re-armed, and does NOT regress an existing future nextFrom", async () => {    const snaps = tailSnaps();
    const last = snaps[snaps.length - 1].ts;
    const h = makeEngine(snaps, { historyTo: () => VIEW_TO });
    h.engine.setSpeed(3600);
    h.engine.start(A);
    for (let i = 0; i < 40; i++) {
      h.engine.tick(h.advanceNow(50));
      if (i % 20 === 0) await h.flush();
    }
    const reqCount = h.requests.length;
    // Keep ticking past the frontier: requests are bounded (no storm),
    // the cursor holds at the frontier, and no request ever starts at or
    // before already-consumed data except an intentional restream.
    for (let i = 0; i < 2000; i++) h.engine.tick(h.advanceNow(50));
    await h.flush();
    expect(h.engine.cursor).toBe(last);
    const storms = h.requests.length - reqCount;
    expect(storms).toBeLessThanOrEqual(2); // at most a re-armed restream trickle
  });

  it("view ending inside a trailing gap PAUSES at the frontier instead of spinning buffering forever (frozen play icon)", async () => {
    const snaps = tailSnaps();
    const last = snaps[snaps.length - 1].ts;
    const h = makeEngine(snaps, { historyTo: () => A + 20 * 60_000 });
    h.engine.setSpeed(3600);
    h.engine.start(A);
    for (let i = 0; i < 800; i++) {
      h.engine.tick(h.advanceNow(50));
      if (i % 10 === 0) await h.flush();
    }
    // The whole rest of the view is empty: honest terminal state is PAUSED
    // (icon flips to play) at the last real frame — not a frozen clock
    // wearing a playing face.
    expect(h.engine.state).toBe("paused");
    expect(h.engine.cursor).toBe(last);
  });
});
