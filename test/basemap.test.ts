import { describe, it, expect } from "vitest";
import { OPENFREEMAP_STYLE_URL, cartoStyle, probeCarto } from "../src/map/basemap.js";

// Since wave 13 the browser never talks to the Carto CDN: tiles come from the
// local server's offline cache (/tiles/{z}/{x}/{y}.png) and the key check runs
// server-side at /tiles/probe. The placeholder byte-compare detection lives in
// test/tilecache.test.ts; these tests pin the local-URL contract and the
// probe-URL behavior.

describe("probeCarto", () => {
  it("hits the local probe route exactly once and resolves its ok", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      urls.push(String(input));
      return { ok: true };
    }) as unknown as typeof fetch;
    expect(await probeCarto(fetchImpl)).toBe(true);
    expect(urls).toEqual(["/tiles/probe"]);
  });

  it("rejects when the probe answers non-2xx (placeholder or no key)", async () => {
    const fetchImpl = (async () => ({ ok: false })) as unknown as typeof fetch;
    expect(await probeCarto(fetchImpl)).toBe(false);
  });

  it("rejects on network failure", async () => {
    const fetchImpl = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await probeCarto(fetchImpl)).toBe(false);
  });
});

describe("cartoStyle", () => {
  it("builds a raster style whose tiles come from the local cache, with no key", () => {
    const s = cartoStyle();
    expect(s.version).toBe(8);
    const carto = s.sources?.carto;
    expect(carto?.type).toBe("raster");
    expect((carto as any).tiles).toEqual(["/tiles/{z}/{x}/{y}.png"]);
    expect((carto as any).tileSize).toBe(256);
    expect((carto as any).attribution).toContain("CARTO");
    expect(JSON.stringify(s)).not.toContain("cartocdn");
    expect(JSON.stringify(s)).not.toContain("key=");
    expect(s.layers?.[0]).toEqual({ id: "carto", type: "raster", source: "carto" });
  });

  it("accepts the retired key argument without embedding it (legacy harnesses)", () => {
    expect(JSON.stringify(cartoStyle("abc"))).not.toContain("abc");
  });

  it("includes a glyphs source so text layers can render on the raster basemap", () => {
    expect(cartoStyle().glyphs).toContain("{fontstack}/{range}.pbf");
  });

  it("openfreemap fallback is a style URL", () => {
    expect(OPENFREEMAP_STYLE_URL).toBe("https://tiles.openfreemap.org/styles/dark");
  });
});
