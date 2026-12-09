import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRawJournal } from "../server/rawjournal.js";

// The journal is the maximalist raw archive (spec 2026-12-08 §1): verbatim
// WAN bodies per source, gzip jsonl, fire-and-forget, size-capped.

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rawj-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

const filesIn = async (src: string): Promise<string[]> => {
  try {
    return (await readdir(join(dir, src))).filter((f) => f.endsWith(".jsonl.gz")).sort();
  } catch {
    return [];
  }
};

const linesOf = async (src: string, name: string): Promise<{ at: number; raw: string }[]> => {
  const gz = await readFile(join(dir, src, name));
  return gunzipSync(gz)
    .toString()
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
};

describe("rawJournal", () => {
  it("flushes pending writes per source into gzip jsonl on the timer", async () => {
    let t = 1_700_000_000_000;
    const j = createRawJournal({ dir, flushMs: 20, now: () => (t += 1) });
    j.write("opensky", '{"states":[]}');
    j.write("aisstream", "MSG-A");
    j.write("aisstream", "MSG-B");
    await new Promise((r) => setTimeout(r, 60));
    const os = await filesIn("opensky");
    const ais = await filesIn("aisstream");
    expect(os).toHaveLength(1);
    expect(ais).toHaveLength(1);
    expect((await linesOf("opensky", os[0])).map((l) => l.raw)).toEqual(['{"states":[]}']);
    expect((await linesOf("aisstream", ais[0])).map((l) => l.raw)).toEqual(["MSG-A", "MSG-B"]);
    await j.stop();
  });

  it("stop() flushes what is pending; writes after stop are refused", async () => {
    const j = createRawJournal({ dir, flushMs: 10_000 });
    j.write("opensky", "before");
    await j.stop();
    expect(await filesIn("opensky")).toHaveLength(1);
    const bytesBefore = j.stats().bytes;
    j.write("opensky", "after");
    expect(j.stats().refused).toBe(1);
    expect(j.stats().bytes).toBe(bytesBefore);
    expect(await filesIn("opensky")).toHaveLength(1);
  });

  it("invalid source names never touch the disk", async () => {
    const j = createRawJournal({ dir, flushMs: 10 });
    j.write("../evil", "x");
    j.write("A B", "x");
    j.write("", "x");
    await new Promise((r) => setTimeout(r, 40));
    expect((await readdir(dir)).filter((f) => !f.startsWith("."))).toEqual([]);
    expect(j.stats().refused).toBe(3);
    await j.stop();
  });

  it("evicts OLDEST files across sources until back under the cap", async () => {
    let t = 1_700_000_000_000;
    // High-entropy payloads: repeated 'x' would gzip to bytes and never hit the cap.
    const entropy = (): string => Array.from({ length: 70 }, () => Math.random().toString(36).slice(2)).join("");
    const j = createRawJournal({ dir, maxBytes: 1024, flushMs: 15, now: () => (t += 1_000) });
    j.write("opensky", `first-${entropy()}`);
    await new Promise((r) => setTimeout(r, 40));
    j.write("opensky", `second-${entropy()}`);
    await new Promise((r) => setTimeout(r, 40));
    j.write("aisstream", `third-${entropy()}`);
    await new Promise((r) => setTimeout(r, 40));
    await j.stop();
    expect(j.stats().bytes).toBeLessThanOrEqual(1024);
    expect(await filesIn("opensky")).toHaveLength(0); // oldest two gone
    const kept = await filesIn("aisstream");
    expect(kept).toHaveLength(1); // newest survives (alone it may still exceed the cap)
    expect((await linesOf("aisstream", kept[0]))[0].raw).toContain("third-");
  });

  it("adopts prior files at init and evicts them too when over cap", async () => {
    await mkdir(join(dir, "opensky"), { recursive: true });
    await writeFile(join(dir, "opensky", "100-a-000000.jsonl.gz"), gzipSync("old payload ".repeat(100)));
    await writeFile(join(dir, "opensky", "200-a-000001.jsonl.gz"), gzipSync("newer"));
    const j = createRawJournal({ dir, maxBytes: 1, flushMs: 5 });
    await new Promise((r) => setTimeout(r, 40));
    await j.stop();
    expect(await filesIn("opensky")).toEqual([]); // sweep + evict adopted then cleared
  });

  it("a disk failure path logs + refuses and never throws", async () => {
    // A regular FILE where the source dir must live: mkdir/mkdir-under fails.
    await writeFile(join(dir, "opensky"), "blocker");
    const seen: string[] = [];
    const j = createRawJournal({ dir, flushMs: 10, log: (m) => seen.push(m) });
    j.write("opensky", "payload");
    await new Promise((r) => setTimeout(r, 40));
    await j.stop();
    expect(j.stats().refused).toBe(1);
    expect(seen.some((m) => m.includes("write failed"))).toBe(true);
    expect(await filesIn("opensky")).toEqual([]);
  });
});
