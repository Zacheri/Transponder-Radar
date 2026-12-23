import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { buildApp } from "../server/index.js";
import { CraftStore } from "../server/store.js";
import { OpenSkyPoller } from "../server/opensky.js";
import { AisClient } from "../server/ais.js";
import { Hub } from "../server/hub.js";
import { HistoryRecorder } from "../server/history.js";
import type { FaaProvider } from "../server/faa.js";
import { boxesFor, type BoundingBoxes } from "../server/ais-tiles.js";
import { resolveAirIcon } from "../server/icons.js";
import { createTileCache, defaultSources } from "../server/tilecache.js";
import type { AirKind } from "../shared/craft.js";
import type { Craft } from "../shared/craft.js";
import { sleep, waitFor } from "./util.js";

const PLANE: (string | number | boolean | null)[] = [
  "ac4963", "DAL539", "United States", 1700000000, 1700000000,
  -73.7, 40.6, 10000, false, 250, 90, 10, null, 10050, "1200", false, 2,
];

// Test-seam fetch for the airports/routes/tracks services: never hits the
// network; the services degrade deterministically (none/history/null sources).
const offline: typeof fetch = async () => {
  throw new Error("offline test");
};

const fakeFaa: FaaProvider = {
  lookup: (hex: string) =>
    hex === "ac4963"
      ? { nNumber: "N123A", year: 2001, mfr: "BOEING", model: "737-8DR", owner: "TEST LLC", city: "KANSAS CITY", state: "MO" }
      : null,
  merge: () => {},
  status: () => ({ state: "ready", updatedAt: null, aircraft: 1, lastError: null }),
  init: async () => {},
  stop: () => {},
};

// Deterministic incompressible blob (xorshift32 over a 36-char alphabet,
// ~5.2 bits/char): its gzip stays ~1:1, so a snapshot carrying one lands
// above the server's 1 MiB window clamp (phase (a) needs that margin).
function randStr(n: number): string {
  let s = 0x9e3779b9;
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const out: string[] = new Array(n);
  for (let i = 0; i < n; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    out[i] = chars[s % chars.length];
  }
  return out.join("");
}

describe("full pipeline (stub feeds -> hub)", () => {
  let httpServer: http.Server;
  let wsServer: WebSocketServer;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let port: number;
  let hport: number;
  let wport: number;
  let current: { time: number; states: (string | number | boolean | null)[][] } = { time: 0, states: [] };
  let appTmp: string;

  beforeAll(async () => {
    // Hermetic: settings + pins files live in a tmp dir, never the live data/.
    appTmp = await mkdtemp(join(tmpdir(), "radar-it-app-"));
    httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(current));
    });
    await new Promise<void>((r) => httpServer.listen(0, () => r()));
    hport = (httpServer.address() as { port: number }).port;

    wsServer = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wsServer.once("listening", () => r()));
    wport = (wsServer.address() as { port: number }).port;
    wsServer.on("connection", (socket) => {
      socket.send(JSON.stringify({
        MessageType: "ShipStaticData", MMSI: 999,
        Message: { ShipStaticData: { Name: "PIPELINE SHIP", Type: 70 } },
      }));
      socket.send(JSON.stringify({
        MessageType: "PositionReport", MMSI: 999,
        Message: { PositionReport: { Latitude: 50, Longitude: 5, Sog: 8, Cog: 180 } },
      }));
    });

    const store = new CraftStore();
    const opensky = new OpenSkyPoller({
      url: `http://127.0.0.1:${hport}/states/all`,
      pollMs: 50,
      graceMs: 30000,
      store,
      resolveIcon: (c) => {
        const rec = fakeFaa.lookup(c.id);
        return resolveAirIcon({
          kind: c.kind as AirKind,
          callsign: c.callsign,
          faaModel: rec?.model ?? null,
          faaMfr: rec?.mfr ?? null,
        });
      },
    });
    const ais = new AisClient({ url: `ws://127.0.0.1:${wport}`, apiKey: "test", store });
    const hub = new Hub({
      store,
      batchMs: 50,
      aisFlushMs: 50, // explicit: the test waits for a sea update within 3 s
      statusPayload: () => ({
        feeds: {
          opensky: opensky.feedStatus,
          ais: {
            connected: ais.isConnected,
            enabled: true,
            lastError: ais.feedStatus.lastError,
            lastMessageAt: ais.feedStatus.lastMessageAt,
            flushMs: 50, // mirrors the explicit aisFlushMs above
            secondary: { enabled: false, connected: false, lastError: null, lastMessageAt: null, attributions: [] },
          },
        },
        history: { from: null, to: null, snapshots: 0, usedBytes: 0, pinnedBytes: 0, snapshotMs: 60000 },
        settings: { storageCapGb: 10, ramCacheGb: 1, cacheUsedBytes: 0, homeRegion: null },
        pins: [],
        staleMs: 120000,
        faa: fakeFaa.status(),
        icons: { state: "absent", count: 0, updatedAt: null, lastError: null },
        tiles: {
          state: "ready",
          bytes: 0,
          files: 0,
          confirmedDates: 0,
          placeholdersRefused: 0,
          placeholdersPurged: 0,
          routes: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
          warms: { fetched: 0, cached: 0, refused: 0, today: 0 },
          patch: { staleDate: "2026-12-19" },
        },
        hotzones: [],
      }),
    });

    server = await buildApp({ store, hub, opensky, ais, recorder: null, faa: fakeFaa, fetchImpl: offline, settingsFile: join(appTmp, "settings.json"), pinFile: join(appTmp, "pins.json") });
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    port = (server.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await server.stop();
    await new Promise<void>((r) => httpServer.close(() => r()));
    await new Promise<void>((r) => wsServer.close(() => r()));
    await rm(appTmp, { recursive: true, force: true });
  });

  it("streams a snapshot and updates for both domains", async () => {
    current = { time: 0, states: [PLANE] };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));

    await waitFor(() => messages.length > 0, 3000);
    expect(messages[0].type).toBe("snapshot");

    await waitFor(() => messages.some((m) => m.type === "status"), 3000);
    const st = messages.find((m) => m.type === "status");
    expect(st.feeds.opensky.pollMs).toBeTypeOf("number");
    // wave 27-B: tiles.patch.staleDate (the stale-label's source field)
    // survives the hub -> client serialization intact.
    expect(st.tiles?.patch?.staleDate).toBe("2026-12-19");
    expect(st.history).toEqual({ from: null, to: null, snapshots: 0, usedBytes: 0, pinnedBytes: 0, snapshotMs: 60000 });

    await waitFor(
      () => messages.some((m: any) => m.type === "status" && m.feeds.ais?.lastMessageAt != null),
      3000,
    );
    const aisSt = messages.find((m: any) => m.type === "status" && m.feeds.ais?.lastMessageAt != null)!;
    expect(aisSt.feeds.ais.connected).toBe(true);
    expect(aisSt.feeds.ais.lastError).toBeNull();

    await waitFor(() => {
      const all = messages.flatMap((m) => m.upsert ?? (m.type === "snapshot" ? m.craft : []));
      return all.some((c: any) => c.id === "ac4963") && all.some((c: any) => c.id === "999");
    }, 3000);

    const all = messages.flatMap((m) => m.upsert ?? (m.type === "snapshot" ? m.craft : []));
    const plane = all.find((c: any) => c.id === "ac4963");
    const ship = all.find((c: any) => c.id === "999");
    expect(plane.domain).toBe("air");
    expect(ship.domain).toBe("sea");
    expect(ship.kind).toBe("cargo");
    expect(ship.shipName).toBe("PIPELINE SHIP");
    expect(plane.icon).toBe("af:B738"); // fakeFaa: 737-8DR / BOEING
    expect(ship.icon).toBeUndefined(); // AIS sets no icon — client falls back
    ws.close();
  });

  it("feed.rate frame changes the effective poll interval", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);
    ws.send(JSON.stringify({ type: "feed.rate", feed: "opensky", ms: 60000 }));
    await waitFor(() => server.opensky.feedStatus.pollMs === 60000, 3000);
    expect(server.opensky.feedStatus.pollMs).toBe(60000);
    ws.close();
  });

  it("aircraft.info frame returns the provider record end-to-end", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);
    ws.send(JSON.stringify({ type: "aircraft.info", id: "ac4963" }));
    await waitFor(() => frames.some((f) => f.type === "aircraft.info"), 3000);
    const infoMsg = frames.find((f) => f.type === "aircraft.info")!;
    expect(infoMsg.info.nNumber).toBe("N123A");
    expect(infoMsg.info.source).toBe("db");
    ws.close();
  });

  it("timeline.seek / timeline.live end-to-end (real recorder, incl. missing-snapshot error path)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radar-hist-it-"));
    let t = Date.now();
    const histCraft = (id: string): Craft => ({
      id, domain: "air", kind: "commercial", lat: 1, lon: 2, speed: null, heading: null, updatedAt: 0, stale: false,
    });
    const recorder = new HistoryRecorder({
      dir,
      snapshotMs: 60000,
      maxBytes: 10_000_000,
      now: () => (t += 1000),
    });
    await recorder.recordNow(() => [histCraft("h1")]);
    await recorder.recordNow(() => [histCraft("h2")]);
    const t2 = t;

    const store = new CraftStore();
    const hub = new Hub({ store, batchMs: 50 });
    const opensky = new OpenSkyPoller({
      url: `http://127.0.0.1:${hport}/states/all`,
      pollMs: 60000,
      graceMs: 30000,
      store,
    });
    const ais = new AisClient({ url: `ws://127.0.0.1:${wport}`, apiKey: "test", store });
    // Hermetic: settings + pins files share the tmp history dir (the
    // recorder's init() ignores non-snapshot files; the dir is removed below).
    const app2 = await buildApp({ store, hub, opensky, ais, recorder, faa: fakeFaa, fetchImpl: offline, settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json") });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    ws.send(JSON.stringify({ type: "timeline.seek", time: t2 }));
    await waitFor(() => messages.some((m) => m.type === "timeline.state"), 3000);
    const st = messages.find((m) => m.type === "timeline.state");
    expect(st.time).toBe(t2);
    expect(st.craft.map((c: any) => c.id)).toEqual(["h2"]);

    await rm(join(dir, `${t2}.json.gz`));
    ws.send(JSON.stringify({ type: "timeline.seek", time: t2 }));
    await waitFor(() => messages.filter((m) => m.type === "timeline.state").length >= 2, 3000);
    const st2 = messages.filter((m) => m.type === "timeline.state").pop();
    expect(st2.time).toBeNull();
    expect(st2.craft).toEqual([]);

    const snapsBefore = messages.filter((m) => m.type === "snapshot").length;
    ws.send(JSON.stringify({ type: "timeline.live" }));
    await waitFor(() => messages.filter((m) => m.type === "snapshot").length > snapsBefore, 3000);
    const live = messages.filter((m) => m.type === "snapshot").pop();
    expect(Array.isArray(live.craft)).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.close();
    await app2.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("pin.add with an inverted span normalizes to a pin; status echoes it; pin.remove clears both", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radar-hist-it-"));
    let t = Date.now();
    const histCraft = (id: string): Craft => ({
      id, domain: "air", kind: "commercial", lat: 1, lon: 2, speed: null, heading: null, updatedAt: 0, stale: false,
    });
    const recorder = new HistoryRecorder({
      dir,
      snapshotMs: 60000,
      maxBytes: 10_000_000,
      now: () => (t += 60_000), // 60 s spacing: the full span survives MIN_PIN_MS
    });
    await recorder.recordNow(() => [histCraft("h1")]);
    const t0 = t;
    await recorder.recordNow(() => [histCraft("h2")]);
    const t1 = t;
    await recorder.recordNow(() => [histCraft("h3")]);
    const t2 = t;

    const store = new CraftStore();
    const opensky = new OpenSkyPoller({
      url: `http://127.0.0.1:${hport}/states/all`,
      pollMs: 60000,
      graceMs: 30000,
      store,
    });
    const ais = new AisClient({ url: `ws://127.0.0.1:${wport}`, apiKey: "test", store });
    const app2 = await buildApp({ store, opensky, ais, recorder, faa: fakeFaa, fetchImpl: offline, settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json") });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    ws.send(JSON.stringify({ type: "pin.add", from: t2, to: t0 })); // inverted full span
    await waitFor(() => messages.some((m) => m.type === "pins" && m.pins.length === 1), 3000);
    const pin = messages.find((m) => m.type === "pins" && m.pins.length === 1).pins[0];
    expect(pin.from).toBe(t0); // normalized: from < to
    expect(pin.to).toBe(t2);
    expect(pin.from <= t1 && t1 <= pin.to).toBe(true); // full span covers the middle snapshot

    await waitFor(() => messages.some((m) => m.type === "status" && m.pins.length === 1), 3000);

    ws.send(JSON.stringify({ type: "pin.remove", id: pin.id }));
    const before = messages.length;
    await waitFor(() => messages.slice(before).some((m) => m.type === "pins" && m.pins.length === 0), 3000);
    await waitFor(() => messages.slice(before).some((m) => m.type === "status" && m.pins.length === 0), 3000);

    ws.close();
    await app2.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("settings.update clamps and echoes in the next status frame; the file on disk carries the clamped values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radar-hist-it-"));
    const store = new CraftStore();
    const opensky = new OpenSkyPoller({
      url: `http://127.0.0.1:${hport}/states/all`,
      pollMs: 60000,
      graceMs: 30000,
      store,
    });
    const ais = new AisClient({ url: `ws://127.0.0.1:${wport}`, apiKey: "test", store });
    const app2 = await buildApp({ store, opensky, ais, recorder: null, faa: fakeFaa, fetchImpl: offline, settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json") });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    ws.send(JSON.stringify({ type: "settings.update", patch: { storageCapGb: 0.0001, ramCacheGb: 99 } }));
    await waitFor(
      () =>
        messages.some(
          (m) => m.type === "status" && m.settings?.storageCapGb === 0.5 && m.settings?.ramCacheGb === 16,
        ),
      3000,
    );

    // persistSettingsDoc is fire-and-forget: bounded-poll the file.
    const settingsPath = join(dir, "settings.json");
    await waitFor(() => {
      try {
        const doc = JSON.parse(readFileSync(settingsPath, "utf8")) as { storageCapGb?: number; ramCacheGb?: number };
        return doc.storageCapGb === 0.5 && doc.ramCacheGb === 16;
      } catch {
        return false;
      }
    }, 3000);

    ws.close();
    await app2.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("timeline.window streams byte-budgeted chunks: sub-item budget, multi-chunk, and stride sampling", async () => {
    const dir = await mkdtemp(join(tmpdir(), "radar-hist-it-"));
    let t = Date.now();
    const blob = randStr(2_500_000);
    const histCraft = (id: string): Craft => ({
      id, domain: "air", kind: "commercial", lat: 1, lon: 2, speed: null, heading: null, updatedAt: 0, stale: false,
      callsign: blob,
    });
    const recorder = new HistoryRecorder({
      dir,
      snapshotMs: 60000,
      maxBytes: 10_000_000,
      now: () => (t += 1000),
    });
    await recorder.recordNow(() => [histCraft("h1")]);
    const t0 = t;
    await recorder.recordNow(() => [histCraft("h2")]);
    const t1 = t;
    await recorder.recordNow(() => [histCraft("h3")]);
    const t2 = t;
    await recorder.recordNow(() => [histCraft("h4")]);
    const t3 = t;

    // Above the server's 1 MiB window clamp: phase (a)'s sub-item budget survives the clamp.
    const itemGz = (await readFile(join(dir, `${t0}.json.gz`))).length;
    expect(itemGz).toBeGreaterThan(1 << 20);

    const store = new CraftStore();
    const opensky = new OpenSkyPoller({
      url: `http://127.0.0.1:${hport}/states/all`,
      pollMs: 60000,
      graceMs: 30000,
      store,
    });
    const ais = new AisClient({ url: `ws://127.0.0.1:${wport}`, apiKey: "test", store });
    const app2 = await buildApp({ store, opensky, ais, recorder, faa: fakeFaa, fetchImpl: offline, settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json") });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    const chunks = (seq: number) => messages.filter((m) => m.type === "timeline.window.chunk" && m.seq === seq);

    // (a) maxBytes strictly smaller than one item's gz size → first item only.
    ws.send(JSON.stringify({ type: "timeline.window", seq: 1, from: t0, to: t3, stride: 1, maxBytes: itemGz - 1 }));
    await waitFor(() => chunks(1).some((m) => m.done), 3000);
    const a = chunks(1);
    expect(a).toHaveLength(1);
    expect(a[0].items.map((i: any) => i.ts)).toEqual([t0]);
    expect(a[0].done).toBe(true);
    expect(a[0].reachedTo).toBe(t0);

    // (b) big budget, stride 1 → all four items, 3 per chunk, round-tripping.
    ws.send(JSON.stringify({ type: "timeline.window", seq: 2, from: t0, to: t3, stride: 1, maxBytes: 10_000_000 }));
    await waitFor(() => chunks(2).some((m) => m.done), 3000);
    const b = chunks(2);
    expect(b).toHaveLength(2);
    expect(b[0].items.map((i: any) => i.ts)).toEqual([t0, t1, t2]);
    expect(b[0].done).toBe(false);
    expect(b[0].reachedTo).toBeNull();
    expect(b[1].items.map((i: any) => i.ts)).toEqual([t3]);
    expect(b[1].done).toBe(true);
    expect(b[1].reachedTo).toBe(t3);
    const allB = [...b[0].items, ...b[1].items];
    const expectedIds = ["h1", "h2", "h3", "h4"];
    allB.forEach((item: any, i: number) => {
      const decoded = JSON.parse(gunzipSync(Buffer.from(item.b64, "base64")).toString("utf8")) as Craft[];
      expect(decoded.map((c) => c.id)).toEqual([expectedIds[i]]);
    });

    // (c) stride 2 → t0, t2 only.
    ws.send(JSON.stringify({ type: "timeline.window", seq: 3, from: t0, to: t3, stride: 2, maxBytes: 10_000_000 }));
    await waitFor(() => chunks(3).some((m) => m.done), 3000);
    const c = chunks(3);
    expect(c).toHaveLength(1);
    expect(c[0].items.map((i: any) => i.ts)).toEqual([t0, t2]);
    expect(c[0].done).toBe(true);
    expect(c[0].reachedTo).toBe(t2);

    ws.close();
    await app2.stop();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("procedural icon catalog route", () => {
  // Wave 25 retired the icon pack: /icons/list + /icons/:name are gone and
  // /icons/catalog renders the shared airframe table. Same hermetic stub
  // pattern the pack fixture used, minus the pack.
  const appTmp = mkdtempSync(join(tmpdir(), "radar-airframe-cat-it-"));
  let server: Awaited<ReturnType<typeof buildApp>>;
  let port: number;

  beforeAll(async () => {
    const store = new CraftStore();
    // Stub feed clients: pointing the real pollers anywhere would risk
    // network access (hermetic test). No hub injection: the server's own
    // status payload is part of what this case pins.
    const noPoller = {
      feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
      setPollInterval: () => {},
      start: () => {},
      stop: () => {},
    } as unknown as OpenSkyPoller;
    const noAis = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    server = await buildApp({ store, opensky: noPoller, ais: noAis, recorder: null, faa: null, fetchImpl: offline, settingsFile: join(appTmp, "settings.json"), pinFile: join(appTmp, "pins.json") });
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    port = (server.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await server.stop();
    rmSync(appTmp, { recursive: true, force: true });
  });

  it("GET /icons/catalog renders the airframe table (af: era)", async () => {
    const res = await server.app.inject({ url: "/icons/catalog" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("<svg");
    expect(res.body).toContain("<title>B738</title>");
    expect(res.body).toContain("narrowbody");
    expect(res.body).not.toContain("pw:");
  });

  it("the retired pack routes are gone", async () => {
    expect((await server.app.inject({ url: "/icons/list" })).statusCode).toBe(404);
    expect((await server.app.inject({ url: "/icons/rk%3ABAZ" })).statusCode).toBe(404);
  });

  it("the server's own status frame pins the retired-pack icons constant", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages: any[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    await waitFor(() => messages.some((m) => m.type === "status"), 3000);
    expect(messages.find((m) => m.type === "status").icons).toEqual({
      state: "absent",
      count: 0,
      updatedAt: null,
      lastError: null,
    });
    ws.close();
  });
});

describe("flight context frames (flight.track / flight.context)", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let port: number;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-fc-it-"));
    let t = Date.now();
    const histCraft = (id: string): Craft => ({
      id, domain: "air", kind: "commercial", lat: 40.5, lon: -74, speed: null, heading: null, updatedAt: 0, stale: false,
    });
    const recorder = new HistoryRecorder({
      dir, snapshotMs: 60000, maxBytes: 10_000_000, now: () => (t += 60_000),
    });
    await recorder.recordNow(() => [histCraft("h1")]);
    await recorder.recordNow(() => [histCraft("h1")]);

    const store = new CraftStore();
    // h1: air, no callsign (route ladder short-circuits before any fetch);
    // h2: air with callsign (offline ladder degrades to a negative, route null);
    // 999: sea (domain guard must short-circuit both handlers).
    const seed = Date.now();
    store.upsert(
      [
        { ...histCraft("h1"), updatedAt: seed },
        { ...histCraft("h2"), callsign: "DAL539", updatedAt: seed },
        { ...histCraft("999"), domain: "sea", kind: "cargo", updatedAt: seed },
      ],
      seed,
    );

    const noPoller = {
      feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
      setPollInterval: () => {},
      start: () => {},
      stop: () => {},
    } as unknown as OpenSkyPoller;
    const noAis = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    server = await buildApp({
      store, opensky: noPoller, ais: noAis, recorder, faa: null,
      fetchImpl: offline, settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json"), log: () => {},
    });
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    port = (server.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function connect(): Promise<{ ws: WebSocket; frames: any[] }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);
    return { ws, frames };
  }

  it("flight.track for an unknown id echoes an empty none-path with the request's seq", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.track", id: "deadbe", seq: 7 }));
    await waitFor(() => frames.some((f) => f.type === "flight.track" && f.id === "deadbe"), 3000);
    const fr = frames.find((f) => f.type === "flight.track" && f.id === "deadbe")!;
    expect(fr).toMatchObject({ seq: 7, path: [], fetchedAt: 0, source: "none", budget: { autoLeft: expect.any(Number), hard: false } });

    // seq omitted mirrors timeline.seek's legacy echo: 0.
    ws.send(JSON.stringify({ type: "flight.track", id: "deadbe2" }));
    await waitFor(() => frames.some((f) => f.type === "flight.track" && f.id === "deadbe2"), 3000);
    expect(frames.find((f) => f.type === "flight.track" && f.id === "deadbe2")!.seq).toBe(0);
    ws.close();
  });

  it("flight.context for an unknown id echoes route null with the request's seq", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.context", id: "deadbe", seq: 9 }));
    await waitFor(() => frames.some((f) => f.type === "flight.context" && f.id === "deadbe"), 3000);
    const fr = frames.find((f) => f.type === "flight.context" && f.id === "deadbe")!;
    expect(fr).toMatchObject({ seq: 9, route: null });
    ws.close();
  });

  it("sea ids short-circuit to the same empty echoes (no service call)", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.track", id: "999", seq: 1 }));
    ws.send(JSON.stringify({ type: "flight.context", id: "999", seq: 2 }));
    await waitFor(() => frames.some((f) => f.type === "flight.track" && f.id === "999") && frames.some((f) => f.type === "flight.context" && f.id === "999"), 3000);
    expect(frames.find((f) => f.type === "flight.track" && f.id === "999")).toMatchObject({ path: [], source: "none" });
    expect(frames.find((f) => f.type === "flight.context" && f.id === "999")).toMatchObject({ route: null });
    ws.close();
  });

  it("flight.track for a stored air craft replays its recorded history path", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.track", id: "h1", seq: 3 }));
    await waitFor(() => frames.some((f) => f.type === "flight.track" && f.id === "h1"), 3000);
    const fr = frames.find((f) => f.type === "flight.track" && f.id === "h1")!;
    expect(fr.seq).toBe(3);
    // Offline OpenSky → history-only merge of the two seeded snapshots.
    expect(fr.source).toBe("history");
    expect(fr.path.map((p: any) => [p.lat, p.lon])).toEqual([[40.5, -74], [40.5, -74]]);
    expect(fr.path[0].t).toBeLessThanOrEqual(fr.path[1].t);
    expect(fr.fetchedAt).toBeGreaterThan(0);
    expect(fr.budget).toEqual({ autoLeft: expect.any(Number), hard: false });
    ws.close();
  });

  it("flight.context calls the ladder with the STORE's callsign and degrades to null offline", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.context", id: "h1", seq: 4 })); // no callsign → null, no fetch
    ws.send(JSON.stringify({ type: "flight.context", id: "h2", seq: 5 })); // callsign, offline ladder → null
    await waitFor(() => frames.some((f) => f.type === "flight.context" && f.id === "h1") && frames.some((f) => f.type === "flight.context" && f.id === "h2"), 3000);
    expect(frames.find((f) => f.type === "flight.context" && f.id === "h1")).toMatchObject({ seq: 4, route: null });
    expect(frames.find((f) => f.type === "flight.context" && f.id === "h2")).toMatchObject({ seq: 5, route: null });
    ws.close();
  });

  it("malformed frames are dropped silently (no crash, no reply)", async () => {
    const { ws, frames } = await connect();
    ws.send(JSON.stringify({ type: "flight.track" })); // no id
    ws.send(JSON.stringify({ type: "flight.track", id: "h1", seq: "7" })); // string seq
    ws.send(JSON.stringify({ type: "flight.context", id: 5 })); // non-string id
    ws.send(JSON.stringify({ type: "flight.context", id: "h1", seq: -1 })); // negative seq
    // Liveness marker: a well-formed request is answered, and it is the ONLY
    // flight.* frame this socket received.
    ws.send(JSON.stringify({ type: "flight.track", id: "deadbe", seq: 11 }));
    await waitFor(() => frames.some((f) => f.type === "flight.track" && f.id === "deadbe"), 3000);
    const fc = frames.filter((f) => f.type === "flight.track" || f.type === "flight.context");
    expect(fc).toHaveLength(1);
    expect(fc[0]).toMatchObject({ id: "deadbe", seq: 11 });
    ws.close();
  });
});

describe("aiscast fill wiring", () => {
  // Fake aiscast client: captures every setBoxes push (the only observable
  // of the tile policy) and hands out a distinctive secondary status.
  function fakeAiscast(secondary?: Partial<AisClient["secondaryStatus"]>) {
    const calls: BoundingBoxes[][] = [];
    const fake = {
      calls,
      started: 0,
      stopped: 0,
      setBoxes(boxes: BoundingBoxes[]) {
        calls.push(boxes);
      },
      start() {
        fake.started += 1;
      },
      stop() {
        fake.stopped += 1;
      },
      secondaryStatus: {
        connected: true,
        lastError: null,
        lastMessageAt: 123,
        attributions: ["AISHub"],
        ...secondary,
      },
      client: null as unknown as AisClient,
    };
    fake.client = fake as unknown as AisClient;
    return fake;
  }

  const noPoller = {
    feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
    setPollInterval: () => {},
    start: () => {},
    stop: () => {},
  } as unknown as OpenSkyPoller;
  const noAis = {
    isConnected: false,
    feedStatus: { lastError: null, lastMessageAt: null },
    start: () => {},
    stop: () => {},
  } as unknown as AisClient;

  let dir: string;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let port: number;
  let fake: ReturnType<typeof fakeAiscast>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-aiscast-it-"));
    fake = fakeAiscast();
    server = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      aiscast: fake.client,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      settingsFile: join(dir, "settings.json"),
      pinFile: join(dir, "pins.json"),
      log: () => {},
    });
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    port = (server.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await server.stop();
    expect(fake.started).toBe(1); // started once the ais.tile test's first tile arrived (deferred connect)
    expect(fake.stopped).toBe(1);
    await rm(dir, { recursive: true, force: true });
  });

  async function connect(): Promise<{ ws: WebSocket; frames: any[] }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);
    return { ws, frames };
  }

  it("status embeds the client's secondaryStatus with enabled derived from the key", async () => {
    const { ws, frames } = await connect();
    await waitFor(() => frames.some((f) => f.type === "status"), 3000);
    const st = frames.find((f) => f.type === "status")!;
    expect(st.feeds.ais.secondary).toEqual({
      enabled: false, // no AISCAST_API_KEY in the test env
      connected: true,
      lastError: null,
      lastMessageAt: 123,
      attributions: ["AISHub"],
      boxes: [], // wave 9: tiles always on the wire, [] with no tiles
    });
    ws.close();
  });

  it("ais.tile follows; homeRegion composes [home, follow]; garbage drops the field; null clears", async () => {
    const { ws, frames } = await connect();
    const follow = { lat: 51.5, lon: -0.12 };
    const home = { lat: 35, lon: 139 };

    await waitFor(() => fake.calls.length >= 1, 3000); // boot push: no home, no follow
    expect(fake.calls[0]).toEqual([]);
    expect(fake.started).toBe(0); // deferred connect: no tiles, no network
    fake.calls.length = 0;

    ws.send(JSON.stringify({ type: "ais.tile", ...follow }));
    await waitFor(() => fake.calls.length === 1, 3000);
    expect(fake.calls[0]).toEqual([boxesFor(follow)]);
    expect(fake.started).toBe(1); // the first tile connects the feed

    ws.send(JSON.stringify({ type: "settings.update", patch: { homeRegion: home } }));
    await waitFor(() => fake.calls.length === 2, 3000);
    expect(fake.calls[1]).toEqual([boxesFor(home), boxesFor(follow)]); // order: [home, follow]
    await waitFor(
      () => frames.some((m) => m.type === "status" && m.settings?.homeRegion?.lat === 35 && m.settings?.homeRegion?.lon === 139),
      3000,
    );
    await waitFor(() => {
      try {
        const doc = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
        return doc.homeRegion?.lat === 35 && doc.homeRegion?.lon === 139;
      } catch {
        return false;
      }
    }, 3000);

    // Malformed tiles and a garbage homeRegion: no crash, no subscription
    // change, while the other patch fields still apply (Review Focus 3/4).
    const before = fake.calls.length;
    ws.send(JSON.stringify({ type: "ais.tile", lat: null, lon: 5 }));
    ws.send(JSON.stringify({ type: "ais.tile" }));
    ws.send(JSON.stringify({ type: "ais.tile", lat: "40", lon: 5 }));
    ws.send(JSON.stringify({ type: "settings.update", patch: { homeRegion: { lat: "x", lon: 5 }, ramCacheGb: 3 } }));
    await waitFor(
      () => frames.some((m) => m.type === "status" && m.settings?.ramCacheGb === 3 && m.settings?.homeRegion?.lat === 35),
      3000,
    );
    expect(fake.calls).toHaveLength(before);

    // Finite-but-oversized coords are accepted and clamped into a valid box.
    ws.send(JSON.stringify({ type: "ais.tile", lat: 1e12, lon: -1e12 }));
    await waitFor(() => fake.calls.length === before + 1, 3000);
    expect(fake.calls.at(-1)).toEqual([boxesFor(home), boxesFor({ lat: 80, lon: -170 })]);

    // Explicit null clears the parked tile; the follow tile stays.
    ws.send(JSON.stringify({ type: "settings.update", patch: { homeRegion: null } }));
    await waitFor(() => fake.calls.length === before + 2, 3000);
    expect(fake.calls.at(-1)).toEqual([boxesFor({ lat: 80, lon: -170 })]);
    await waitFor(
      () => frames.some((m) => m.type === "status" && m.settings?.ramCacheGb === 3 && m.settings.homeRegion === null),
      3000,
    );
    ws.close();
  });

  it("boots with a persisted homeRegion: the first push is the parked tile", async () => {
    const dir2 = await mkdtemp(join(tmpdir(), "radar-aiscast-it2-"));
    writeFileSync(join(dir2, "settings.json"), JSON.stringify({ storageCapGb: 10, ramCacheGb: 1, homeRegion: { lat: 10, lon: 20 } }));
    const fake2 = fakeAiscast({ connected: false, lastMessageAt: null, attributions: [] });
    const app2 = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      aiscast: fake2.client,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      settingsFile: join(dir2, "settings.json"),
      pinFile: join(dir2, "pins.json"),
      log: () => {},
    });
    expect(fake2.calls).toEqual([[[[0, 10], [20, 30]]]]); // compose+clamp of {10,20}, no follow yet
    expect(fake2.started).toBe(1); // a home at boot is a tile: connects immediately
    await app2.stop();
    expect(fake2.started).toBe(1);
    expect(fake2.stopped).toBe(1);
    await rm(dir2, { recursive: true, force: true });
  });

  it("without a key or an injected client the secondary block reads disabled and ais.tile is skipped", async () => {
    const dir2 = await mkdtemp(join(tmpdir(), "radar-aiscast-off-"));
    const logs: string[] = [];
    const app2 = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      settingsFile: join(dir2, "settings.json"),
      pinFile: join(dir2, "pins.json"),
      log: (m) => logs.push(m),
    });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;
    expect(logs.some((l) => l.startsWith("aiscast: AISCAST_API_KEY not set"))).toBe(true);

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    await waitFor(() => frames.some((f) => f.type === "status"), 3000);
    const st = frames.find((f) => f.type === "status")!;
    expect(st.feeds.ais.secondary).toEqual({
      enabled: false,
      connected: false,
      lastError: null,
      lastMessageAt: null,
      attributions: [],
      boxes: [], // disabled: present and empty
    });

    // Frames are processed (no crash) but change nothing observable.
    ws.send(JSON.stringify({ type: "ais.tile", lat: 10, lon: 20 }));
    ws.send(JSON.stringify({ type: "settings.update", patch: { homeRegion: { lat: 10, lon: 20 } } }));
    await waitFor(
      () => frames.some((f) => f.type === "status" && f.settings?.homeRegion?.lat === 10), // the setting persists…
      3000,
    );
    const last = frames.filter((f) => f.type === "status").at(-1)!;
    expect(last.feeds.ais.secondary).toEqual({ enabled: false, connected: false, lastError: null, lastMessageAt: null, attributions: [], boxes: [] }); // …without touching the feed
    const health = await app2.app.inject({ url: "/health" });
    expect(health.statusCode).toBe(200);
    ws.close();
    await app2.stop();
    await rm(dir2, { recursive: true, force: true });
  });

  it("secondary status carries the composed tile boxes as edge pairs", async () => {
    const { ws, frames } = await connect();
    const home = { lat: 35, lon: 139 };
    const follow = { lat: 51.5, lon: -0.12 };
    ws.send(JSON.stringify({ type: "settings.update", patch: { homeRegion: home } }));
    ws.send(JSON.stringify({ type: "ais.tile", ...follow }));
    await waitFor(
      () => frames.some((m) => m.type === "status" && (m.feeds?.ais?.secondary?.boxes?.length ?? 0) === 2),
      3000,
    );
    const boxes = frames.filter((m) => m.type === "status").at(-1)!.feeds.ais.secondary.boxes;
    // Same composition pushAisTiles sends: [home, follow], each as edge pairs.
    expect(boxes).toEqual([boxesFor(home), boxesFor(follow)]);
    ws.close();
  });

  it("ais.sections aim the home tile: largest wins, ties by arrival, cleared restores the parked home", async () => {
    // Fresh app: persisted home only, no follow tile, so every push is the
    // home slot alone and the precedence matrix is exact.
    const dir2 = await mkdtemp(join(tmpdir(), "radar-aisaim-it-"));
    writeFileSync(join(dir2, "settings.json"), JSON.stringify({ storageCapGb: 10, ramCacheGb: 1, homeRegion: { lat: 10, lon: 20 } }));
    const fake2 = fakeAiscast({ connected: false, lastMessageAt: null, attributions: [] });
    const app2 = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      aiscast: fake2.client,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      settingsFile: join(dir2, "settings.json"),
      pinFile: join(dir2, "pins.json"),
      log: () => {},
    });
    await app2.app.listen({ port: 0, host: "127.0.0.1" });
    const port2 = (app2.app.server.address() as { port: number }).port;
    expect(fake2.calls).toEqual([[[[0, 10], [20, 30]]]]); // boot: the parked home
    fake2.calls.length = 0;

    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    await waitFor(() => frames.some((f) => f.type === "status"), 3000);

    ws.send(JSON.stringify({ type: "ais.sections", b: [[[0, 0], [2, 4]]] }));
    await waitFor(() => fake2.calls.length === 1, 3000);
    expect(fake2.calls[0]).toEqual([boxesFor({ lat: 1, lon: 2 })]); // aim jumps to the section center

    ws.send(JSON.stringify({ type: "ais.sections", b: [[[0, 0], [2, 4]], [[40, 100], [50, 110]]] }));
    await waitFor(() => fake2.calls.length === 2, 3000);
    expect(fake2.calls[1]).toEqual([boxesFor({ lat: 45, lon: 105 })]); // larger-area section wins

    ws.send(JSON.stringify({ type: "ais.sections", b: [[[60, 60], [70, 70]], [[-20, -20], [-10, -10]]] }));
    await waitFor(() => fake2.calls.length === 3, 3000);
    expect(fake2.calls[2]).toEqual([boxesFor({ lat: 65, lon: 65 })]); // equal area: first by arrival wins

    ws.send(JSON.stringify({ type: "ais.sections", b: [[[80, -10], [90, 10]]] }));
    await waitFor(() => fake2.calls.length === 4, 3000);
    expect(fake2.calls[3]).toEqual([boxesFor({ lat: 80, lon: 0 })]); // oversized center clamps like a parked home

    // The status wire paints the aimed tile (shared compose, nothing re-derived),
    // while settings.homeRegion keeps echoing the parked doc value.
    await waitFor(
      () => frames.some((m) => m.type === "status" && JSON.stringify(m.feeds?.ais?.secondary?.boxes) === "[[[70,-10],[90,10]]]"),
      3000,
    );
    expect(frames.filter((m) => m.type === "status").at(-1)!.settings.homeRegion).toEqual({ lat: 10, lon: 20 });

    // Garbage frames die whole at the hub — no push at all — and the store
    // stays alive for the next valid frame.
    const before = fake2.calls.length;
    for (const frame of [
      { type: "ais.sections" },
      { type: "ais.sections", b: "x" },
      { type: "ais.sections", b: [[[0, 0], [1, 1]], 7] },
      { type: "ais.sections", b: [[[91, 0], [92, 1]]] },
      { type: "ais.sections", b: [[[0, 0], [-1, 1]]] },
      { type: "ais.sections", b: Array.from({ length: 7 }, (_, i) => [[i, i], [i + 1, i + 1]]) },
    ]) {
      ws.send(JSON.stringify(frame));
    }
    ws.send(JSON.stringify({ type: "ais.sections", b: [[[0, 0], [2, 4]]] }));
    await waitFor(() => fake2.calls.length === before + 1, 3000);
    expect(fake2.calls.at(-1)).toEqual([boxesFor({ lat: 1, lon: 2 })]);

    // b: [] clears (last-writer-wins) and the parked home tile comes back.
    ws.send(JSON.stringify({ type: "ais.sections", b: [] }));
    await waitFor(() => fake2.calls.length === before + 2, 3000);
    expect(fake2.calls.at(-1)).toEqual([boxesFor({ lat: 10, lon: 20 })]);

    ws.close();
    await app2.stop();
    expect(fake2.started).toBe(1); // boot home connected immediately; nothing re-starts
    expect(fake2.stopped).toBe(1);
    await rm(dir2, { recursive: true, force: true });
  });
});

describe("hot-zone boost wiring (zones.config frame + status)", () => {
  // Real OpenSkyPoller + the REAL index.ts status assembly (no injected hub):
  // the zones.config handler, the boost ride-through opensky.feedStatus, and
  // the hotzone wire mapping (dominantKind -> kind) are all under test. Only
  // the /states fetch is faked.
  const nowSec = () => Math.floor(Date.now() / 1000);
  // spi-true rows classify military (classifyAir); the two positions share a
  // 2° grid hood and keep centroid/half math exact in binary floats.
  const spiRow = (icao24: string, lat: number, lon: number): (string | number | boolean | null)[] => [
    icao24, "VIPER1", "United States", nowSec(), nowSec(),
    lon, lat, 10000, false, 250, 90, 10, null, 10050, "1200", true, 2,
  ];

  let dir: string;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let port: number;
  let states: (string | number | boolean | null)[][] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-hotzone-it-"));
    const store = new CraftStore();
    const opensky = new OpenSkyPoller({
      pollMs: 60,
      graceMs: 30000,
      store,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ states }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const ais = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    server = await buildApp({
      store, opensky, ais, recorder: null, faa: null, fetchImpl: offline,
      settingsFile: join(dir, "settings.json"), pinFile: join(dir, "pins.json"), log: () => {},
    });
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    port = (server.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const statusFrames = (frames: any[]) => frames.filter((f) => f.type === "status");

  it("zones.config arms the boost; a military cluster forms a hotzone in status; full replace clears it", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    await waitFor(() => statusFrames(frames).length >= 1, 3000);
    const base = statusFrames(frames).at(-1)!;
    expect(base.hotzones).toEqual([]); // idle server: explicit empty array, not absent
    expect(base.feeds.opensky.boost).toBeNull();

    // Invalid frames die at the validator; the well-formed one still applies
    // (the drop matrix itself is pinned in test/hub.test.ts).
    ws.send(JSON.stringify({ type: "zones.config", kinds: ["cargo"], boostMs: 30000 }));
    ws.send(JSON.stringify({ type: "zones.config", kinds: ["military"], boostMs: "30000" }));
    ws.send(JSON.stringify({ type: "zones.config", kinds: ["military"], boostMs: 30000 }));
    await waitFor(() => server.opensky.feedStatus.boost?.active === true, 3000);
    expect(server.opensky.feedStatus.boost?.count).toBe(0); // no military in the store yet
    await waitFor(() => {
      const st = statusFrames(frames).at(-1);
      return st?.hotzones?.length === 0 && st?.feeds?.opensky?.boost?.active === true;
    }, 3000);

    // Engineer 2 military rows into the stub /states payload: one globe poll
    // lands them, the next zone tick forms the zone (planZones runs ahead of
    // the credit gate, so the GEOMETRY needs no funded fetch).
    states = [spiRow("m001", 40, -100), spiRow("m002", 40.5, -100.5)];
    await server.opensky.pollOnce();
    await server.opensky.pollZoneOnce();
    await waitFor(() => (statusFrames(frames).at(-1)?.hotzones?.length ?? 0) > 0, 3000);
    const st = statusFrames(frames).at(-1)!;
    expect(st.hotzones).toHaveLength(1);
    expect(st.hotzones[0]).toEqual({
      center: { lat: 40.25, lon: -100.25 },
      halfW: 0.25,
      halfH: 0.25,
      count: 2,
      kind: "military", // dominantKind renamed on the wire
      id: "auto:0", // v2 identity; auto entries carry no manual/active flags
    });
    // boost rides opensky.feedStatus untouched (BoostStatus v2; no duplication).
    expect(st.feeds.opensky.boost).toEqual({
      active: true, count: 2, intervalMs: null, paused: "credits", zones: 1,
      sectionsActive: 0, sectionsIdle: 0, creditsToday: 0,
    });

    // Full replace with an empty kind set: the new config voids the zones.
    ws.send(JSON.stringify({ type: "zones.config", kinds: [], boostMs: 30000 }));
    await waitFor(() => server.opensky.zonesStatus.length === 0, 3000);
    await waitFor(() => statusFrames(frames).at(-1)?.hotzones?.length === 0, 3000);
    ws.close();
  });

  it("v2 frame: a manual section rides the full wire to status.hotzones (id + manual + active)", async () => {
    // The two military rows from the previous case are still in the stub
    // payload (and the store); no x-rate-limit-remaining header is served, so
    // nothing FUNDS — but the plan/activation layer runs before the credit
    // gate, so the active section still surfaces on the wire, unspent.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    ws.send(
      JSON.stringify({
        type: "zones.config",
        kinds: ["military"],
        boostMs: 30000,
        auto: { enabled: true, createMin: 2, standdownAt: 0 },
        sections: [{ id: "sec-1", kinds: ["military"], boostMs: 30000, b: [[39.5, -100.5], [40.5, -99.5]] }],
      }),
    );
    // Real async wait: drive plan builds and give the hub's 250 ms status
    // tick time to broadcast (the frame lands async; the armed zone tick
    // would be too late). test/util's waitFor is sync-predicate only, hence
    // the explicit loop.
    let armed = false;
    for (let i = 0; i < 60 && !armed; i++) {
      await server.opensky.pollZoneOnce();
      const hz = statusFrames(frames).at(-1)?.hotzones ?? [];
      armed = hz.some((z: any) => z.id === "sec-1" && z.manual === true && z.active === true);
      if (!armed) await sleep(50);
    }
    const st = statusFrames(frames).at(-1)!;
    expect(st.hotzones.find((z: any) => z.id === "sec-1")).toMatchObject({
      count: 2,
      kind: "military",
      manual: true,
      active: true,
    });
    expect(st.hotzones.some((z: any) => z.id === "auto:0")).toBe(true); // auto rides along
    expect(st.feeds.opensky.boost.sectionsActive).toBe(1);
    expect(st.feeds.opensky.boost.sectionsIdle).toBe(0);
    expect(st.feeds.opensky.boost.creditsToday).toBe(0); // unfunded tick spent nothing
    ws.close();
  });
});

describe("tile sources (wave 14 §A wiring)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tiles-it-"));
    const noPoller = {
      feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
      setPollInterval: () => {},
      start: () => {},
      stop: () => {},
    } as unknown as OpenSkyPoller;
    const noAis = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    // Default tile-cache construction: the source registry (carto + gibs +
    // cloudless) beside the settings dir, upstreams the offline test fetch.
    app = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      settingsFile: join(dir, "settings.json"),
      pinFile: join(dir, "pins.json"),
      log: () => {},
    });
  });

  afterAll(async () => {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("routes per-source tiles: verdicts before upstream, then the offline 502", async () => {
    const code = async (url: string) => (await app.app.inject({ url })).statusCode;
    expect(await code("/tiles/nosuch/1/0/0.jpg")).toBe(404); // unknown source
    expect(await code("/tiles/gibs/1/0/0.jpg")).toBe(400); // dated source, no date
    expect(await code("/tiles/gibs/2026-02-30/1/0/0.jpg")).toBe(400); // not a real date
    expect(await code("/tiles/gibs/2026-11-30/1/0/0.png")).toBe(404); // wrong ext, not sniffed
    expect(await code("/tiles/gibs/2026-11-30/10/0/0.jpg")).toBe(404); // z>9 never touches upstream
    expect(await code("/tiles/gibs/2026-11-30/1/0/0.jpg")).toBe(502); // well-formed → offline upstream
  });

  it("legacy flat route and per-source probes stay wired end-to-end", async () => {
    // carto still gates on the server key (environment-dependent): either
    // verdict is pre-upstream.
    const legacy = await app.app.inject({ url: "/tiles/2/1/0.png" });
    expect([502, 503]).toContain(legacy.statusCode);
    const gibs = await app.app.inject({ url: "/tiles/probe/gibs" });
    expect(gibs.statusCode).toBe(503); // offline fetch: not definitive, network:true
    expect(gibs.json()).toEqual({ ok: false, network: true });
    expect((await app.app.inject({ url: "/tiles/probe/nosuch" })).statusCode).toBe(404);
  });
});

describe("tile.warm frame (wave 27-A)", () => {
  // Real WS frame → the REAL index.ts handler → an injected tile cache whose
  // only upstream is this stub (every answer a storable jpeg: a dated body
  // ≤ 2048 B would read as a NASA placeholder and refuse — warm semantics
  // need store-able bytes). status.warms is the observation point.
  const warmUpstream: typeof fetch = async () =>
    ({
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "image/jpeg" : null) },
      arrayBuffer: async () => new Uint8Array(4096).fill(7).buffer as ArrayBuffer,
    }) as unknown as Response;

  let app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string;
  let port: number;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-warm-it-"));
    const noPoller = {
      feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
      setPollInterval: () => {},
      start: () => {},
      stop: () => {},
    } as unknown as OpenSkyPoller;
    const noAis = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    app = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      tileCache: createTileCache({
        dir: join(dir, "tiles"),
        sources: defaultSources("test-key"),
        fetchImpl: warmUpstream,
        log: () => {},
      }),
      settingsFile: join(dir, "settings.json"),
      pinFile: join(dir, "pins.json"),
      log: () => {},
    });
    await app.app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const statusFrames = (frames: any[]) => frames.filter((f) => f.type === "status");

  it("warms through the full pipeline into status; a malformed frame drops silently", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    let opened = false;
    ws.on("open", () => {
      opened = true;
    });
    await waitFor(() => opened, 3000);

    ws.send(
      JSON.stringify({
        type: "tile.warm",
        source: "gibs",
        date: "2026-11-30",
        ranges: [{ z: 1, x0: 0, x1: 0, y0: 0, y1: 1 }], // 2 tiles
      }),
    );
    await waitFor(() => (statusFrames(frames).at(-1)?.tiles?.warms?.fetched ?? 0) >= 2, 3000);
    const warmed = statusFrames(frames).at(-1)!;
    expect(warmed.tiles.warms).toEqual({ fetched: 2, cached: 0, refused: 0, today: 2 });

    // 25-tile range: dropped by the hub validator (24 max) — nothing moves,
    // no error frame, the tally below simply never changes.
    ws.send(
      JSON.stringify({
        type: "tile.warm",
        source: "gibs",
        date: "2026-11-30",
        ranges: [{ z: 2, x0: 0, x1: 5, y0: 0, y1: 4 }],
      }),
    );
    await sleep(400);
    expect(statusFrames(frames).at(-1)!.tiles.warms).toEqual({ fetched: 2, cached: 0, refused: 0, today: 2 });
    ws.close();
  });
});

describe("granule day invalidation seam (wave 27-B)", () => {
  // GET /tiles/refresh of a gibs product drops the granule index's day along
  // with the tile cache's — the seam is one wrapper at the index.ts register
  // site; tilecache itself never hears about granules (task 7 owns its
  // routing). A stub index records every invalidate call.
  let app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string;
  const invalidated: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-gran-seam-"));
    const noPoller = {
      feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
      setPollInterval: () => {},
      start: () => {},
      stop: () => {},
    } as unknown as OpenSkyPoller;
    const noAis = {
      isConnected: false,
      feedStatus: { lastError: null, lastMessageAt: null },
      start: () => {},
      stop: () => {},
    } as unknown as AisClient;
    app = await buildApp({
      store: new CraftStore(),
      opensky: noPoller,
      ais: noAis,
      recorder: null,
      faa: null,
      fetchImpl: offline,
      tileCache: createTileCache({
        dir: join(dir, "tiles"),
        sources: defaultSources("test-key"),
        fetchImpl: offline,
        log: () => {},
      }),
      granules: {
        day: async () => null,
        invalidate: (d) => {
          invalidated.push(d);
        },
        stats: () => ({ days: 0, lastError: null }),
      },
      settingsFile: join(dir, "settings.json"),
      pinFile: join(dir, "pins.json"),
      log: () => {},
    });
  });

  afterAll(async () => {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("invalidates on any gibs product's success, never on other verdicts", async () => {
    const get = async (url: string) => (await app.app.inject({ url })).statusCode;
    expect(await get("/tiles/refresh/gibs/2026-12-07")).toBe(200);
    expect(await get("/tiles/refresh/gibs-aqua/2026-12-07")).toBe(200);
    expect(await get("/tiles/refresh/gibs-noaa20/2026-12-06")).toBe(200);
    expect(await get("/tiles/refresh/carto/2026-12-07")).toBe(404); // not dated
    expect(await get("/tiles/refresh/cloudless/2026-12-07")).toBe(404);
    expect(await get("/tiles/refresh/gibs/not-a-date")).toBe(400);
    expect(invalidated).toEqual(["2026-12-07", "2026-12-07", "2026-12-06"]);
  });

  it("exposes the granule index on the buildApp result for the compositor", () => {
    expect(app.granules).not.toBeNull();
    expect(typeof app.granules!.invalidate).toBe("function");
  });
});
