import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { gzip } from "node:zlib";
import { join } from "node:path";

// Append-only raw archive of every WAN ingest tick, journaled VERBATIM per
// source under data/sources/<source>/<ms>-<seq>.jsonl.gz (one gzip member per
// flush tick, one JSON line per write: {at, raw}). This is the maximalist
// record for the future per-source timeline (spec 2026-12-08 §1) — nothing
// reads it back today. Fire-and-forget by contract: write() enqueues and
// never throws, never blocks the ingest path; disk trouble logs once per
// throttle window and counts in stats().

const DEFAULT_FLUSH_MS = 5_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const LOG_THROTTLE_MS = 10 * 60_000;
const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface RawJournalOpts {
  dir: string;
  maxBytes?: number;
  flushMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Minimal sink shape the ingest edges depend on (full journal adds stats/stop). */
export interface RawJournalSink {
  write(source: string, raw: string): void;
}

export interface RawJournal {
  /** Enqueue one raw payload (upstream body / message frame), fire-and-forget. */
  write(source: string, raw: string): void;
  /** Bytes currently on disk + file count + writes refused since boot. */
  stats(): { bytes: number; files: number; refused: number };
  /** Stop the timer, flush what is pending. Resolves when the disk is quiet. */
  stop(): Promise<void>;
}

export function createRawJournal(opts: RawJournalOpts): RawJournal {
  const now = opts.now ?? Date.now;
  const flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const log = (m: string): void => opts.log?.(m);

  const pending = new Map<string, string[]>();
  let bytes = 0;
  let files = 0;
  let refused = 0;
  let seq = 0;
  // Per-boot nonce: two boots sharing a millisecond boundary cannot collide.
  const nonce = Date.now().toString(36);
  let stopped = false;
  let flushing: Promise<void> = Promise.resolve();
  const lastErr = new Map<string, number>();

  const throttleLog = (key: string, msg: string): void => {
    const at = now();
    if (at - (lastErr.get(key) ?? 0) < LOG_THROTTLE_MS) return;
    lastErr.set(key, at);
    log(msg);
  };

  // Recompute the on-disk census (adoption at init; honest cap after that),
  // then evict oldest-first (names are <ms>-<seq>, lexicographic = time order)
  // until back under the cap.
  const sweep = async (): Promise<{ path: string; size: number; name: string }[]> => {
    const all: { path: string; size: number; name: string }[] = [];
    let dirs: string[];
    try {
      dirs = (await readdir(opts.dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return all;
    }
    for (const src of dirs) {
      let names: string[];
      try {
        names = await readdir(join(opts.dir, src));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl.gz")) continue;
        const path = join(opts.dir, src, name);
        const st = await stat(path).catch(() => null);
        if (st) all.push({ path, size: st.size, name: `${name}@${src}` });
      }
    }
    bytes = all.reduce((s, f) => s + f.size, 0);
    files = all.length;
    return all.sort((a, b) => a.name.localeCompare(b.name));
  };

  const evict = async (): Promise<void> => {
    const all = await sweep();
    if (bytes <= maxBytes) return;
    for (const f of all) {
      if (bytes <= maxBytes) break;
      try {
        await unlink(f.path);
        bytes -= f.size;
        files -= 1;
      } catch (e) {
        throttleLog("evict", `rawjournal: evict failed: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
  };

  const flush = async (): Promise<void> => {
    if (pending.size === 0) return;
    const batch = [...pending.entries()];
    pending.clear();
    for (const [src, lines] of batch) {
      if (lines.length === 0) continue;
      const body = lines.join("\n") + "\n";
      const name = `${now()}-${nonce}-${String(seq++).padStart(6, "0")}.jsonl.gz`;
      try {
        const gz = await gzipPromise(body);
        const dir = join(opts.dir, src);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, name), gz);
        bytes += gz.byteLength;
        files += 1;
      } catch (e) {
        refused += lines.length;
        throttleLog("write", `rawjournal: ${src} write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await evict().catch(() => {});
  };

  const write = (source: string, raw: string): void => {
    if (stopped) {
      refused += 1;
      return;
    }
    if (!SOURCE_RE.test(source)) {
      refused += 1;
      throttleLog("source", `rawjournal: refused invalid source name`);
      return;
    }
    const q = pending.get(source);
    if (q) q.push(`{"at":${now()},"raw":${JSON.stringify(raw)}}`);
    else pending.set(source, [`{"at":${now()},"raw":${JSON.stringify(raw)}}`]);
  };

  const chain = (job: () => Promise<void>): Promise<void> => {
    const next = flushing.then(job, job);
    flushing = next.catch(() => {});
    return next;
  };

  const timer = setInterval(() => {
    chain(flush).catch(() => {});
  }, flushMs);
  timer.unref?.();

  // Adopt prior bytes so the cap is honest across restarts.
  void chain(async () => {
    await evict();
  });

  return {
    write,
    stats: () => ({ bytes, files, refused }),
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await flushing;
      await chain(flush);
      await flushing;
    },
  };
}

const gzipPromise = (body: string): Promise<Buffer> =>
  new Promise((res, rej) => gzip(Buffer.from(body), (e, out) => (e ? rej(e) : res(out))));
