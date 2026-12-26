import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FastifyInstance } from "fastify";

// API keys managed from the Settings Data tab. Presence booleans are the
// only thing that ever leaves this module — a value never rides a response
// or a log line, not even as a length.
export const MANAGED_KEY_NAMES = [
  "OPENSKY_CLIENT_ID",
  "OPENSKY_CLIENT_SECRET",
  "AISSTREAM_API_KEY",
  "AISCAST_API_KEY",
  "CARTO_API_KEY",
  "ADSBLOL_API_KEY",
] as const;
export type ManagedKeyName = (typeof MANAGED_KEY_NAMES)[number];

export interface KeysStore {
  presence(): Promise<Record<ManagedKeyName, boolean>>;
  put(name: ManagedKeyName, value: string): Promise<void>;
}

let tmpSeq = 0;

export function createKeysStore(opts: { envFile: string }): KeysStore {
  const { envFile } = opts;

  async function readLines(): Promise<string[]> {
    try {
      return (await readFile(envFile, "utf8")).split(/\r?\n/);
    } catch {
      return [];
    }
  }

  // A key's value line: optional leading space, `NAME=`, rest = value.
  const lineRe = (name: string): RegExp => new RegExp(`^\\s*${name}\\s*=(.*)$`);

  return {
    async presence() {
      const lines = await readLines();
      const out = {} as Record<ManagedKeyName, boolean>;
      for (const name of MANAGED_KEY_NAMES) {
        out[name] = lines.some((l) => {
          const m = lineRe(name).exec(l);
          return m !== null && m[1].trim() !== "";
        });
      }
      return out;
    },

    async put(name, value) {
      const lines = await readLines();
      const re = new RegExp(`^\\s*${name}\\s*=`);
      const out: string[] = [];
      let wrote = false;
      for (const line of lines) {
        if (re.test(line)) {
          if (!wrote) {
            out.push(`${name}=${value}`);
            wrote = true;
          }
          continue; // duplicate lines collapse into the one written above
        }
        out.push(line);
      }
      while (out.length > 0 && out[out.length - 1] === "") out.pop(); // no blank gap before an append
      if (!wrote) out.push(`${name}=${value}`);
      await mkdir(dirname(envFile), { recursive: true });
      // tmp + rename (tilecache idiom): a reader sees the whole old file or
      // the whole new one. 0600: this file holds secrets.
      const tmp = `${envFile}.tmp-${process.pid}-${++tmpSeq}`;
      try {
        await writeFile(tmp, `${out.join("\n")}\n`, { mode: 0o600 });
        await rename(tmp, envFile);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
    },
  };
}

export function registerKeyRoutes(app: FastifyInstance, keys: KeysStore, log: (msg: string) => void): void {
  app.get("/settings/keys", async () => keys.presence());

  app.put("/settings/keys", async (req, reply) => {
    const body = req.body as { name?: unknown; value?: unknown } | null;
    const name = body?.name;
    if (typeof name !== "string" || !(MANAGED_KEY_NAMES as readonly string[]).includes(name))
      return reply.code(400).send({ error: "unknown key" });
    const value = body?.value;
    // A newline in a value would forge extra .env lines — reject, don't write.
    if (typeof value !== "string" || /[\r\n]/.test(value))
      return reply.code(400).send({ error: "value must be a string" });
    try {
      await keys.put(name as ManagedKeyName, value.trim());
    } catch (e) {
      // Name and error only — the value never enters a log line.
      log(`settings keys: ${name} save failed (${e instanceof Error ? e.message : String(e)})`);
      return reply.code(500).send({ error: "save failed" });
    }
    // dotenv's loaded config is never rewritten — the new value lands on the
    // next boot; the client's restart note says so.
    log(`settings keys: ${name} ${value.trim() === "" ? "cleared" : "saved"}`);
    return { saved: true, restartRequired: true };
  });
}
