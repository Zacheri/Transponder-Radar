import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// config evaluates at import time and dotenv never overwrites an existing
// process.env key, so each case sets the environment and re-imports fresh.
// The bare-`CARTO_API_KEY=` case is the bug this wave fixed: dotenv reads a
// valueless line as "" and `??` passed the empty string through instead of
// falling back to the retired VITE_CARTO_API_KEY.

const KEYS = ["CARTO_API_KEY", "VITE_CARTO_API_KEY"] as const;
const saved = new Map<string, string | undefined>();

beforeAll(() => {
  for (const k of KEYS) saved.set(k, process.env[k]);
});

afterAll(() => {
  for (const k of KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function loadConfig(): Promise<{ CARTO_API_KEY: string }> {
  vi.resetModules();
  const { config } = await import("../server/config.js");
  return config;
}

describe("config.CARTO_API_KEY", () => {
  it("falls back to VITE_CARTO_API_KEY when CARTO_API_KEY is the empty string", async () => {
    process.env.CARTO_API_KEY = "";
    process.env.VITE_CARTO_API_KEY = "vite-key";
    expect((await loadConfig()).CARTO_API_KEY).toBe("vite-key");
  });

  it("prefers CARTO_API_KEY when both are set", async () => {
    process.env.CARTO_API_KEY = "primary-key";
    process.env.VITE_CARTO_API_KEY = "vite-key";
    expect((await loadConfig()).CARTO_API_KEY).toBe("primary-key");
  });

  it("is the empty string when neither is set", async () => {
    process.env.CARTO_API_KEY = "";
    process.env.VITE_CARTO_API_KEY = "";
    expect((await loadConfig()).CARTO_API_KEY).toBe("");
  });
});
