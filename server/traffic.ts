import { execFile, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface TrafficRates {
  up: number;
  down: number;
  /** Current UTC-day total. */
  upTotal: number;
  downTotal: number;
  /** Rolling last-24-h total (hourly buckets incl. the in-progress hour). */
  up24: number;
  down24: number;
  /** lifetime.json cumulative + today, so today counts exactly once. */
  upLife: number;
  downLife: number;
}

export interface TrafficSample {
  at: number;
  /** Server boot (monitor creation) epoch ms. */
  bootAt: number;
  radar: TrafficRates;
  device: TrafficRates | null;
  top: { proc: string; bytes: number }[] | null;
}

export interface TrafficMonitorOpts {
  now?: () => number;
  spawnImpl?: (cmd: string, args: string[]) => Promise<string>;
  dir: string;
  log?: (msg: string) => void;
}

type DayRecord = { day: string; radarUp: number; radarDown: number; devUp: number; devDown: number };
type Counters = { radarUp: number; radarDown: number; devUp: number; devDown: number };
type CounterKey = keyof Counters;
type HourRecord = Counters & { hour: string };
type NetstatObs = { in: number; out: number };

const NETTOP_ARGS = ["-P", "-L", "1", "-x", "-J", "bytes_in,bytes_out"];
const NETTOP_EVERY_MS = 5_000; // nettop -L 1 itself blocks ~5 s for its first sample
const TOP_N = 15; // feeds the panel's process-row stepper (range 0–15)
const LOG_THROTTLE_MS = 10 * 60_000;
const HISTORY_CAP = 30;
const HOUR_MS = 3_600_000;
const HOURS_CAP = 48;
const COUNTER_KEYS = ["radarUp", "radarDown", "devUp", "devDown"] as const;

export function dayStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** UTC hour key, e.g. "2026-12-08T14". Zero-padded, so key order is time order. */
export function hourStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Sum ibytes/obytes over rows whose interface name starts with "en" and whose
 * flags column is the EXTENDED form (the billing header carries the IBYTES
 * column; per-row that is the `<Link#…>` row carrying the real counters —
 * lo0 and duplicate plain rows are excluded by construction).
 */
export function parseNetstat(out: string): NetstatObs | null {
  const lines = out.split("\n");
  const header = lines.find((l) => l.startsWith("Name"));
  if (!header) return null;
  if (!header.toUpperCase().includes("IBYTES")) return null; // EXTENDED (billing) column form
  let inB = 0;
  let outB = 0;
  let rows = 0;
  for (const line of lines) {
    const t = line.trim().split(/\s+/);
    if (t.length < 10 || !/^en\d/.test(t[0].replace(/\*+$/, ""))) continue;
    if (!t[2].startsWith("<Link#")) continue; // extended row only
    const nums = t.slice(-7); // Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
    if (!nums.every((n) => /^\d+$/.test(n))) continue;
    inB += Number(nums[2]);
    outB += Number(nums[5]);
    rows++;
  }
  return rows ? { in: inB, out: outB } : null;
}

/** nettop CSV row name is `name.pid`; display name drops the pid, then truncates at first '.'. */
function procName(raw: string): string {
  const i = raw.lastIndexOf(".");
  const stripped = i > 0 && /^\d+$/.test(raw.slice(i + 1)) ? raw.slice(0, i) : raw;
  const dot = stripped.indexOf(".");
  return dot > 0 ? stripped.slice(0, dot) : stripped;
}

export function parseNettop(out: string): { proc: string; in: number; out: number }[] | null {
  const lines = out.split("\n");
  const header = lines[0]?.split(",") ?? [];
  const iIn = header.indexOf("bytes_in");
  const iOut = header.indexOf("bytes_out");
  if (iIn < 0 || iOut < 0) return null;
  const rows: { proc: string; in: number; out: number }[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const c = line.split(",");
    const inRaw = c[iIn] ?? "";
    const outRaw = c[iOut] ?? "";
    if (!c[0] || !/^\d+$/.test(inRaw) || !/^\d+$/.test(outRaw)) return null;
    rows.push({ proc: procName(c[0]), in: Number(inRaw), out: Number(outRaw) });
  }
  return rows.length ? rows : null;
}

/** Top-n procs by bytes_in+bytes_out delta since `prev` (per-proc totals); negatives clamp to 0. */
export function topDelta(
  prev: Map<string, number>,
  next: { proc: string; in: number; out: number }[],
  n: number,
): { top: { proc: string; bytes: number }[]; seen: Map<string, number> } {
  const totals = new Map<string, number>();
  for (const r of next) totals.set(r.proc, (totals.get(r.proc) ?? 0) + r.in + r.out);
  const deltas: { proc: string; bytes: number }[] = [];
  for (const [proc, total] of totals) {
    const d = total - (prev.get(proc) ?? 0);
    if (d > 0) deltas.push({ proc, bytes: d });
  }
  deltas.sort((a, b) => b.bytes - a.bytes || (a.proc < b.proc ? -1 : a.proc > b.proc ? 1 : 0));
  return { top: deltas.slice(0, Math.max(0, n)), seen: totals };
}

/** The minimal surface every WAN-edge wrapper needs: one count() per body. */
export interface TrafficCounter {
  count(dir: "in" | "out", bytes: number): void;
}

export interface TrafficMonitor extends TrafficCounter {
  addBrowserDown(bytes: number): void;
  sample(): TrafficSample;
  watch(on: boolean): void;
  watchers(): number;
  start(): void;
  stop(): void;
}

export function createTrafficMonitor(opts: TrafficMonitorOpts): TrafficMonitor {
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const live = new Set<ChildProcess>();
  const spawn =
    opts.spawnImpl ??
    ((cmd: string, args: string[]): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = execFile(cmd, args, { maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          live.delete(child);
          if (err) reject(new Error(`${cmd}: ${errMsg(err)}`));
          else resolve(stdout);
        });
        live.add(child);
      }));

  const fresh = (): DayRecord => ({ day: dayStamp(now()), radarUp: 0, radarDown: 0, devUp: 0, devDown: 0 });
  const freshCounters = (): Counters => ({ radarUp: 0, radarDown: 0, devUp: 0, devDown: 0 });
  const addCounters = (into: Counters, from: Counters): void => {
    for (const k of COUNTER_KEYS) into[k] += from[k];
  };

  const bootAt = now();
  let dayRec: DayRecord = fresh();
  const hours = new Map<string, HourRecord>();
  let hoursDirty = false;
  let lifetime: Counters = freshCounters();
  let lifetimeDirty = false;
  let totalsLoaded = false;
  let dUp = 0;
  let dDown = 0;
  let dBrowser = 0;
  let lastAt = 0;
  let watcherCount = 0;
  let started = false;
  let stopped = false;
  let devRates = { up: 0, down: 0 };
  let devObs: (NetstatObs & { at: number }) | null = null;
  let nettopPrev = new Map<string, number>();
  let lastTop: TrafficSample["top"] = null;
  let netstatBusy = false;
  let nettopBusy = false;
  let lastNettopAt = 0;
  const lastLogAt = new Map<string, number>();
  let chain: Promise<void> = Promise.resolve();

  const throttleLog = (key: string, msg: string): void => {
    const t = now();
    if (t - (lastLogAt.get(key) ?? Number.NEGATIVE_INFINITY) < LOG_THROTTLE_MS) return;
    lastLogAt.set(key, t);
    log(msg);
  };

  const validCounters = (v: unknown): v is Counters => {
    const r = v as Counters;
    return !!r && COUNTER_KEYS.every((k) => Number.isFinite(r[k]) && r[k] >= 0);
  };

  const validDay = (v: unknown): v is DayRecord => {
    const r = v as DayRecord;
    return !!r && typeof r.day === "string" && validCounters(r);
  };

  const validHour = (v: unknown): v is HourRecord => {
    const r = v as HourRecord;
    return !!r && typeof r.hour === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(r.hour) && validCounters(r);
  };

  const appendHistory = (rec: DayRecord): Promise<void> =>
    (async () => {
      let arr: DayRecord[] = [];
      try {
        const parsed = JSON.parse(await readFile(join(opts.dir, "history.json"), "utf8"));
        if (Array.isArray(parsed)) arr = parsed.filter(validDay).filter((e) => e.day !== rec.day);
      } catch {
        // no/corrupt history file: start fresh
      }
      arr.push(rec);
      if (arr.length > HISTORY_CAP) arr = arr.slice(-HISTORY_CAP);
      const tmp = join(opts.dir, "history.json.tmp");
      await writeFile(tmp, JSON.stringify(arr));
      await rename(tmp, join(opts.dir, "history.json"));
    })();

  const enqueue = (fn: () => Promise<void>, label: string): void => {
    chain = chain
      .then(async () => {
        await mkdir(opts.dir, { recursive: true });
        await fn();
      })
      .catch((e) => throttleLog(`write:${label}`, `traffic: ${label} write failed: ${errMsg(e)}`));
  };

  const writeLifetime = (): void => {
    if (!lifetimeDirty) return;
    lifetimeDirty = false;
    const snap = { ...lifetime };
    enqueue(async () => {
      const tmp = join(opts.dir, "lifetime.json.tmp");
      await writeFile(tmp, JSON.stringify(snap));
      await rename(tmp, join(opts.dir, "lifetime.json"));
    }, "lifetime");
  };

  // Day-load reads day.json directly (not via the write chain) so a fresh
  // monitor's first sample sees the totals. Bytes counted while the read is
  // in flight merge into a same-day file; with a stale file they are kept
  // (today stays fresh — the rollover on the next sample archives the file).
  // Stale-day window (crash restart after midnight): the kept bytes win and
  // the stale file's totals are DROPPED — the next rollover archives the
  // in-memory day, never the discarded file. If a rollover already replaced
  // the day while the read was in flight (a count crossing midnight), the
  // file describes the previous day: it is dropped, the in-memory roll wins.
  const loadDay = (): void => {
    const targetDay = dayRec.day;
    const counted = { ...dayRec };
    void (async () => {
      try {
        const parsed = JSON.parse(await readFile(join(opts.dir, "day.json"), "utf8"));
        if (!validDay(parsed) || dayRec.day !== targetDay) return;
        const inc = (k: "radarUp" | "radarDown" | "devUp" | "devDown") => dayRec[k] - counted[k];
        const stale = parsed.day !== dayRec.day;
        const dirty = inc("radarUp") || inc("radarDown") || inc("devUp") || inc("devDown");
        if (stale && dirty) return;
        dayRec = stale
          ? parsed
          : {
              day: parsed.day,
              radarUp: parsed.radarUp + inc("radarUp"),
              radarDown: parsed.radarDown + inc("radarDown"),
              devUp: parsed.devUp + inc("devUp"),
              devDown: parsed.devDown + inc("devDown"),
            };
      } catch {
        // no/corrupt day file: start fresh
      }
    })();
  };

  // Lifetime and hourly loads are synchronous reads inside start(): both are
  // sum-merged into memory, and a lifetime.json load racing a rollover fold
  // is the one interleaving that sum-merge could not survive. loadDay above
  // stays async — its diff-merge is order-independent by construction.
  const loadTotals = (): void => {
    let seeded = false;
    try {
      const parsed = JSON.parse(readFileSync(join(opts.dir, "lifetime.json"), "utf8"));
      if (validCounters(parsed)) {
        addCounters(lifetime, parsed);
        seeded = true;
      }
    } catch {
      // no/corrupt lifetime file: seed from history below
    }
    if (!seeded) {
      try {
        const hist = JSON.parse(readFileSync(join(opts.dir, "history.json"), "utf8"));
        if (Array.isArray(hist)) {
          for (const e of hist) if (validDay(e)) addCounters(lifetime, e);
          lifetimeDirty = true; // persist the seed so later history evictions cannot shrink lifetime
          writeLifetime();
        }
      } catch {
        // no/corrupt history file either: lifetime starts at zero (nothing to persist)
      }
    }
    try {
      const cutoff = hourStamp(now() - (HOURS_CAP - 1) * HOUR_MS);
      const parsed = JSON.parse(readFileSync(join(opts.dir, "hours.json"), "utf8"));
      if (Array.isArray(parsed)) {
        for (const e of parsed) {
          if (!validHour(e) || e.hour < cutoff) continue;
          const bucket = hours.get(e.hour) ?? { hour: e.hour, ...freshCounters() };
          addCounters(bucket, e);
          hours.set(e.hour, bucket);
        }
      }
    } catch {
      // no/corrupt hours file: the rolling window rebuilds from now
    }
  };

  const rollIfNeeded = (today: string): void => {
    if (dayRec.day === today) return;
    const prev = dayRec;
    dayRec = { day: today, radarUp: 0, radarDown: 0, devUp: 0, devDown: 0 };
    enqueue(() => appendHistory(prev), "history");
    addCounters(lifetime, prev);
    lifetimeDirty = true;
    writeLifetime();
  };

  const writeDay = (): void => {
    const snap = { ...dayRec };
    enqueue(async () => {
      const tmp = join(opts.dir, "day.json.tmp");
      await writeFile(tmp, JSON.stringify(snap));
      await rename(tmp, join(opts.dir, "day.json"));
    }, "day");
  };

  const bumpHour = (at: number, field: CounterKey, bytes: number): void => {
    const key = hourStamp(at);
    const bucket = hours.get(key) ?? { hour: key, ...freshCounters() };
    bucket[field] += bytes;
    hours.set(key, bucket);
    hoursDirty = true;
  };

  const last24 = (at: number): Counters => {
    const cutoff = hourStamp(at - 23 * HOUR_MS);
    const sum = freshCounters();
    for (const b of hours.values()) if (b.hour >= cutoff) addCounters(sum, b);
    return sum;
  };

  const writeHours = (): void => {
    if (!hoursDirty) return;
    hoursDirty = false;
    const cutoff = hourStamp(now() - (HOURS_CAP - 1) * HOUR_MS);
    const arr: HourRecord[] = [];
    for (const [key, bucket] of hours) {
      if (key < cutoff) hours.delete(key);
      else arr.push({ ...bucket });
    }
    arr.sort((a, b) => (a.hour < b.hour ? -1 : 1));
    const out = arr.slice(-HOURS_CAP);
    enqueue(async () => {
      const tmp = join(opts.dir, "hours.json.tmp");
      await writeFile(tmp, JSON.stringify(out));
      await rename(tmp, join(opts.dir, "hours.json"));
    }, "hours");
  };

  const fireNetstat = (): void => {
    if (netstatBusy) return;
    netstatBusy = true;
    spawn("netstat", ["-ib"])
      .then((out) => {
        if (stopped) return;
        const obs = parseNetstat(out);
        if (!obs) {
          devRates = { up: 0, down: 0 };
          throttleLog("netstat-parse", "traffic: netstat output could not be parsed");
          return;
        }
        const t = now();
        if (!devObs) {
          devObs = { ...obs, at: t }; // first observation seeds: rate 0
          return;
        }
        const dIn = obs.in - devObs.in;
        const dOut = obs.out - devObs.out;
        const dt = t - devObs.at;
        devObs = { ...obs, at: t };
        if (dIn < 0 || dOut < 0) {
          devRates = { up: 0, down: 0 };
          throttleLog("netstat-wrap", "traffic: device counter wrap/reset — delta treated as 0");
          return;
        }
        dayRec.devDown += dIn;
        dayRec.devUp += dOut;
        bumpHour(t, "devDown", dIn);
        bumpHour(t, "devUp", dOut);
        devRates = dt > 0 ? { up: dOut / (dt / 1000), down: dIn / (dt / 1000) } : { up: 0, down: 0 };
      })
      .catch((e: unknown) => {
        if (stopped) return;
        devRates = { up: 0, down: 0 };
        throttleLog("netstat-spawn", `traffic: netstat failed: ${errMsg(e)}`);
      })
      .finally(() => {
        netstatBusy = false;
      });
  };

  const fireNettop = (at: number): void => {
    if (nettopBusy) return;
    nettopBusy = true;
    lastNettopAt = at;
    spawn("nettop", NETTOP_ARGS)
      .then((out) => {
        if (stopped) return;
        const rows = parseNettop(out);
        if (!rows) {
          lastTop = null;
          throttleLog("nettop-parse", "traffic: nettop output could not be parsed");
          return;
        }
        const { top, seen } = topDelta(nettopPrev, rows, TOP_N);
        nettopPrev = seen;
        lastTop = top;
      })
      .catch((e: unknown) => {
        if (stopped) return;
        lastTop = null;
        throttleLog("nettop-spawn", `traffic: nettop failed: ${errMsg(e)}`);
      })
      .finally(() => {
        nettopBusy = false;
      });
  };

  return {
    count(dir, bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return;
      const at = now();
      rollIfNeeded(dayStamp(at));
      if (dir === "out") {
        dayRec.radarUp += bytes;
        dUp += bytes;
        bumpHour(at, "radarUp", bytes);
      } else {
        dayRec.radarDown += bytes;
        dDown += bytes;
        bumpHour(at, "radarDown", bytes);
      }
    },
    addBrowserDown(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return;
      const at = now();
      rollIfNeeded(dayStamp(at));
      dayRec.radarDown += bytes;
      dBrowser += bytes;
      bumpHour(at, "radarDown", bytes);
    },
    sample() {
      const at = now();
      rollIfNeeded(dayStamp(at));
      if (!stopped) {
        fireNetstat();
        if (at - lastNettopAt >= NETTOP_EVERY_MS) fireNettop(at);
      }
      const elapsed = lastAt > 0 ? at - lastAt : 0;
      lastAt = at;
      const sec = elapsed > 0 ? elapsed / 1000 : 0;
      const up = sec > 0 ? dUp / sec : 0;
      const down = sec > 0 ? (dDown + dBrowser) / sec : 0;
      dUp = 0;
      dDown = 0;
      dBrowser = 0;
      writeDay();
      writeHours();
      writeLifetime();
      const r24 = last24(at);
      return {
        at,
        bootAt,
        radar: {
          up,
          down,
          upTotal: dayRec.radarUp,
          downTotal: dayRec.radarDown,
          up24: r24.radarUp,
          down24: r24.radarDown,
          upLife: lifetime.radarUp + dayRec.radarUp,
          downLife: lifetime.radarDown + dayRec.radarDown,
        },
        device: devObs
          ? {
              up: devRates.up,
              down: devRates.down,
              upTotal: dayRec.devUp,
              downTotal: dayRec.devDown,
              up24: r24.devUp,
              down24: r24.devDown,
              upLife: lifetime.devUp + dayRec.devUp,
              downLife: lifetime.devDown + dayRec.devDown,
            }
          : null,
        top: lastTop,
      };
    },
    watch(on) {
      watcherCount = Math.max(0, watcherCount + (on ? 1 : -1));
    },
    watchers() {
      return watcherCount;
    },
    start() {
      if (started) return;
      started = true;
      stopped = false;
      lastAt = now();
      if (!totalsLoaded) {
        totalsLoaded = true;
        loadTotals();
      }
      loadDay();
      fireNetstat();
    },
    stop() {
      stopped = true;
      // Clear `started` too so a later start() re-arms the monitor.
      started = false;
      for (const child of live) child.kill("SIGKILL");
      live.clear();
    },
  };
}
