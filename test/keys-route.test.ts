import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../server/index.js";
import { CraftStore } from "../server/store.js";
import { OpenSkyPoller } from "../server/opensky.js";
import { AisClient } from "../server/ais.js";
import type { TrafficMonitor } from "../server/traffic.js";
import { MANAGED_KEY_NAMES } from "../server/keys.js";

// /settings/keys routes over a buildApp wired to tmp files only (the real
// .env is never touched — envFile is injected). The secret-shaped strings
// below are test fixtures, but the never-echo rule is asserted on them.

const offline: typeof fetch = async () => {
  throw new Error("offline test");
};

const noPoller = {
  feedStatus: { lastOkAt: null, lastError: null, pollMs: 120000 },
  setPollInterval: () => {},
  start: () => {},
  stop: () => {},
} as unknown as OpenSkyPoller;

const noAis = {
  isConnected: false,
  feedStatus: { lastError: null, lastMessageAt: null },
  secondaryStatus: { enabled: false, connected: false, lastError: null, lastMessageAt: null, attributions: [] },
  setBoxes: () => {},
  start: () => {},
  stop: () => {},
} as unknown as AisClient;

const noTraffic = {
  count: () => {},
  addBrowserDown: () => {},
  sample: () => ({} as never),
  watch: () => {},
  watchers: () => 0,
  start: () => {},
  stop: () => {},
} as unknown as TrafficMonitor;

type App = Awaited<ReturnType<typeof buildApp>>;

let dir: string;
let app: App | null = null;

async function makeApp(): Promise<App> {
  app = await buildApp({
    store: new CraftStore(),
    opensky: noPoller,
    ais: noAis,
    aiscast: noAis,
    traffic: noTraffic,
    recorder: null,
    faa: null,
    rawJournal: null,
    tileCache: null,
    fetchImpl: offline,
    log: () => {},
    settingsFile: join(dir, "settings.json"),
    pinFile: join(dir, "pins.json"),
    envFile: join(dir, ".env"),
  });
  return app;
}

const envPath = (): string => join(dir, ".env");
const readEnv = async (): Promise<string> => readFile(envPath(), "utf8");
const tmpResidue = async (): Promise<string[]> =>
  (await readdir(dir)).filter((f) => f.includes(".tmp-"));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "radar-keys-"));
});

afterEach(async () => {
  await app?.stop();
  app = null;
  await rm(dir, { recursive: true, force: true });
});

describe("GET /settings/keys", () => {
  it("answers presence booleans for exactly the managed names (missing .env: all false)", async () => {
    const server = await makeApp();
    const res = await server.app.inject({ url: "/settings/keys" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, boolean>;
    expect(Object.keys(body).sort()).toEqual([...MANAGED_KEY_NAMES].sort());
    for (const name of MANAGED_KEY_NAMES) expect(body[name]).toBe(false);
  });

  it("reports a saved key as true, neighbors untouched, and the payload never carries a value", async () => {
    await writeFile(envPath(), "AISSTREAM_API_KEY=sk-secret-9f2c\nCARTO_API_KEY=\n", "utf8");
    const server = await makeApp();
    const res = await server.app.inject({ url: "/settings/keys" });
    const body = res.json() as Record<string, boolean>;
    expect(body.AISSTREAM_API_KEY).toBe(true);
    expect(body.CARTO_API_KEY).toBe(false); // empty value line reads not-set
    expect(body.AISCAST_API_KEY).toBe(false);
    expect(body.ADSBLOL_API_KEY).toBe(false);
    expect(res.body).not.toContain("sk-secret-9f2c");
  });
});

describe("PUT /settings/keys", () => {
  it("creates .env when missing, saves the line, answers restart-honestly, echoes no value", async () => {
    const server = await makeApp();
    const res = await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "AISSTREAM_API_KEY", value: "sk-secret-9f2c" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ saved: true, restartRequired: true });
    expect(res.body).not.toContain("sk-secret-9f2c");
    expect(await readEnv()).toBe("AISSTREAM_API_KEY=sk-secret-9f2c\n");
    expect(((await stat(envPath())).mode & 0o077) === 0).toBe(true); // 0600, no group/other bits
    expect(await tmpResidue()).toEqual([]);
  });

  it("updates an existing line in place; comments and neighbor lines survive byte-for-byte", async () => {
    await writeFile(
      envPath(),
      "# radar secrets\nPORT=2001\nAISSTREAM_API_KEY=old-value\nOTHER=keep-me\n",
      "utf8",
    );
    const server = await makeApp();
    await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "AISSTREAM_API_KEY", value: "new-value" },
    });
    expect(await readEnv()).toBe("# radar secrets\nPORT=2001\nAISSTREAM_API_KEY=new-value\nOTHER=keep-me\n");
  });

  it("appends when the name is absent, preserving the rest of the file", async () => {
    await writeFile(envPath(), "PORT=2001\n", "utf8");
    const server = await makeApp();
    await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "CARTO_API_KEY", value: "carto-key" },
    });
    expect(await readEnv()).toBe("PORT=2001\nCARTO_API_KEY=carto-key\n");
  });

  it("empty value clears the key (presence goes false); surrounding lines stay", async () => {
    await writeFile(envPath(), "PORT=2001\nADSBLOL_API_KEY=lol-key\n", "utf8");
    const server = await makeApp();
    const res = await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "ADSBLOL_API_KEY", value: "" },
    });
    expect(res.statusCode).toBe(200);
    expect(await readEnv()).toBe("PORT=2001\nADSBLOL_API_KEY=\n");
    const presence = await server.app.inject({ url: "/settings/keys" });
    expect((presence.json() as Record<string, boolean>).ADSBLOL_API_KEY).toBe(false);
  });

  it("saves the OpenSky client pair (both lines, no value echo)", async () => {
    const server = await makeApp();
    for (const [name, value] of [
      ["OPENSKY_CLIENT_ID", "radar-client"],
      ["OPENSKY_CLIENT_SECRET", "os-secret-7a1b"],
    ] as const) {
      const res = await server.app.inject({
        method: "PUT",
        url: "/settings/keys",
        payload: { name, value },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("os-secret-7a1b");
    }
    expect(await readEnv()).toBe("OPENSKY_CLIENT_ID=radar-client\nOPENSKY_CLIENT_SECRET=os-secret-7a1b\n");
    const presence = await server.app.inject({ url: "/settings/keys" });
    const body = presence.json() as Record<string, boolean>;
    expect(body.OPENSKY_CLIENT_ID).toBe(true);
    expect(body.OPENSKY_CLIENT_SECRET).toBe(true);
    expect(presence.body).not.toContain("os-secret-7a1b");
  });

  it("collapses duplicate name lines to the single written one", async () => {
    await writeFile(envPath(), "AISCAST_API_KEY=a\nX=1\nAISCAST_API_KEY=b\n", "utf8");
    const server = await makeApp();
    await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "AISCAST_API_KEY", value: "winner" },
    });
    expect(await readEnv()).toBe("AISCAST_API_KEY=winner\nX=1\n");
  });

  it("rejects unknown names, non-string values, and newline-forged values; nothing is written", async () => {
    const server = await makeApp();
    const bad = [
      { name: "OPENSKY_BASIC_AUTH", value: "x" }, // retired auth spelling, not a managed name
      { name: "PATH", value: "x" },
      { name: "AISSTREAM_API_KEY", value: 123 },
      { name: "AISSTREAM_API_KEY" },
      { name: "AISSTREAM_API_KEY", value: "a\nEVIL=1" },
      { value: "x" },
    ];
    for (const payload of bad) {
      const res = await server.app.inject({ method: "PUT", url: "/settings/keys", payload });
      expect(res.statusCode).toBe(400);
    }
    const { existsSync } = await import("node:fs");
    expect(existsSync(envPath())).toBe(false);
  });

  it("a failed write never leaves a tmp residue (and never 200s)", async () => {
    await mkdir(envPath()); // the target is a directory: rename can only fail
    const server = await makeApp();
    const res = await server.app.inject({
      method: "PUT",
      url: "/settings/keys",
      payload: { name: "AISSTREAM_API_KEY", value: "sk-secret-9f2c" },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("sk-secret-9f2c");
    expect(await tmpResidue()).toEqual([]);
  });
});
