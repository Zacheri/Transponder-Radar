import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";
import type { CraftStats, Evidence } from "../pages/airframes-repro.page";

// Wave-25 stick/sliver repro case: real-GL screenshots of the air-3d layer
// with known synthetic craft in all three settings phases (surface+mesh,
// altitude+mesh, surface raster-only), saved as PNGs for visual review, plus
// per-craft pixel stats that separate a FILLED silhouette from a stick or
// sliver (a stick is a few thin lines: tiny fill ratio, no two-sided extent).

const DEBUG_DIR = "/private/var/folders/69/3nhlrb8s7m708ngjx1m9l9xm0000gr/T/opencode/airframes-sheets/debug";
const MESH_IDS = ["mesh-b738", "mesh-b738-h0", "mesh-c172-novrate"];

export const name = "airframes-repro";
export const description = "wave-25 stick/sliver repro: filled silhouettes at both LOD halves, both placements";

function filled(s: CraftStats | undefined): boolean {
  return !!s && s.colored >= 100 && s.fill >= 0.15 && s.bboxW >= 8 && s.bboxH >= 8;
}

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/airframes-repro.page.ts", null);
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(DEBUG_DIR, { recursive: true });
  for (const [ph, data] of Object.entries(ev.pngs)) {
    const file = `${DEBUG_DIR}/repro-${ph}.png`;
    await writeFile(file, Buffer.from(data.split(",")[1] ?? "", "base64"));
    console.log(`  png saved → ${file}`);
  }
  for (const [ph, stats] of Object.entries(ev.stats)) {
    for (const [id, s] of Object.entries(stats)) console.log(`  stats ${ph}/${id}: ${JSON.stringify(s)}`);
  }
  if (ev.audit) console.log(`  audit: ${JSON.stringify(ev.audit)}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);
  for (const w of ev.consoleWarns) console.log(`  console.warn: ${w}`);

  const PHASE_IDS: Record<string, string[]> = {
    surface: MESH_IDS,
    altitude: MESH_IDS,
  };
  const RASTER_PHASES = ["surface", "altitude", "raster"];

  const checks = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
    ...Object.entries(PHASE_IDS).flatMap(([ph, ids]) =>
      ids.map((id) => ({
        name: `filled silhouette — ${ph}: ${id}`,
        pass: filled(ev.stats[ph]?.[id]),
        detail: JSON.stringify(ev.stats[ph]?.[id]),
      })),
    ),
    ...RASTER_PHASES.map((ph) => ({
      name: `raster block visible — ${ph}`,
      pass: (ev.stats[ph]?.["raster-block"]?.colored ?? 0) >= 100,
      detail: JSON.stringify(ev.stats[ph]?.["raster-block"]),
    })),
  ];
  return { checks };
}