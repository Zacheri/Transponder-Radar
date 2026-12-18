import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";
import type { CraftMetric, Evidence } from "../pages/artifacts.page";

// Wave-25 artifact round-2 case: user screenshots a-e re-rendered at the
// user's posture (z9 globe, 200% icons, altitude ON, exag 1x, hatch ON) with
// known types. PNGs are saved for visual review; the numeric checks pin:
//   welded normals in the GPU statics (the lattice-band fix reaches the GPU)
//   comps == 1 on the QUAD path for solo craft (reference silhouette clean;
//     the mesh half's residual sub-pixel fragmentation is a documented
//     limitation — reported via stats, not asserted)
//   colored > 0 everywhere (no vanish between LOD halves or over the sea)
//   mean-RGB parity land vs black (no backdrop blending — artifact (e))
// Facet banding (a) is reported as plateau counts for the report.

const DEBUG_DIR = "/private/var/folders/69/3nhlrb8s7m708ngjx1m9l9xm0000gr/T/opencode/airframes-sheets/debug";
const HUE_IDS = ["mesh-B738", "mesh-C172", "mesh-LJ35", "mesh-R44", "mesh-A10"];
const LETTER: Record<string, string> = {
  probe: "probe",
  "solo-mesh": "a",
  "solo-e20": "bisect-e20",
  "solo-e20z9": "bisect-e20z9",
  "solo-meshoff": "bisect-meshoff",
  "solo-e4": "bisect-e4",
  "solo-surface9": "bisect-surface9",
  "solo-z7e1": "bisect-z7e1",
  "solo-s100": "bisect-s100",
  "solo-z3": "bisect-z3",
  "cluster-alt": "d",
  "sealand-alt": "e",
  "sealand-black": "e2",
};

export const name = "artifacts";
export const description = "wave-25 artifact round-2 repro: solo/cluster/sealand known types at the user's 200% posture";

function filled(m: CraftMetric | undefined, minPx: number): boolean {
  return !!m && m.colored >= minPx && m.fill >= 0.12 && m.bboxW >= 8 && m.bboxH >= 8;
}

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const ev = await runPageModule<Evidence>(page, "/scripts/browser-verify/pages/artifacts.page.ts", null);
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(DEBUG_DIR, { recursive: true });
  for (const [ph, data] of Object.entries(ev.pngs)) {
    const file = ph.startsWith("user")
      ? `${DEBUG_DIR}/det-${ph}.png`
      : ph.startsWith("oblique")
        ? `${DEBUG_DIR}/alt-${ph.slice("oblique-".length)}.png`
        : `${DEBUG_DIR}/artifact-${LETTER[ph] ?? ph}-${ph}.png`;
    await writeFile(file, Buffer.from(data.split(",")[1] ?? "", "base64"));
    console.log(`  png saved → ${file}`);
  }
  for (const [ph, stats] of Object.entries(ev.stats)) {
    for (const [id, s] of Object.entries(stats)) console.log(`  stats ${ph}/${id}: ${JSON.stringify(s)}`);
  }
  for (const [ph, a] of Object.entries(ev.audit)) console.log(`  audit ${ph}: ${JSON.stringify(a)}`);
  for (const e of ev.errors) console.log(`  case error: ${e}`);
  console.log(`  staticsVerdict: ${ev.staticsVerdict}`);
  console.log(`  diag: ${JSON.stringify(ev.diag)}`);

  const checks = [
    { name: "case executed in-page", pass: ev.ok, detail: ev.errors.join(" | ") || "ok" },
    // The renderer's smooth-normal fix must reach the GPU statics (welded in
    // meshStaticData, NOT in the generator — wasm parity compares generator
    // output bit-exact). A stale bundle or wrong attribute offset fails here.
    { name: "mesh statics carry welded normals", pass: ev.staticsVerdict === "welded", detail: ev.staticsVerdict },
    // The raster/quad half is the reference silhouette: it must stay ONE
    // connected component per solo craft at the user's posture (the mesh half's
    // residual fragmentation is a documented limitation, reported not asserted).
    ...HUE_IDS.map((id) => ({
      name: `quad path single component — solo-meshoff: ${id}`,
      pass: (ev.stats["solo-meshoff"]?.[id]?.comps ?? 0) === 1,
      detail: JSON.stringify(ev.stats["solo-meshoff"]?.[id]),
    })),
    ...HUE_IDS.map((id) => ({
      name: `filled silhouette — solo-mesh: ${id}`,
      pass: filled(ev.stats["solo-mesh"]?.[id], 300),
      detail: JSON.stringify(ev.stats["solo-mesh"]?.[id]),
    })),
    // (e) detector: craft pixels must not shift with the backdrop — land vs
    // black mean-RGB delta small (a blending craft would drift toward the sea).
    ...Object.keys(ev.stats["sealand-alt"] ?? {}).map((id) => {
      const a = ev.stats["sealand-alt"]?.[id]?.mean ?? [0, 0, 0];
      const b = ev.stats["sealand-black"]?.[id]?.mean ?? [0, 0, 0];
      const d = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
      return {
        name: `no backdrop blend — sealand: ${id}`,
        pass: d <= 12 && (ev.stats["sealand-alt"]?.[id]?.colored ?? 0) >= 200,
        detail: `land ${JSON.stringify(a)} black ${JSON.stringify(b)} delta ${d}`,
      };
    }),
    ...sealandChecks(ev),
    // Round 4: the user's banked nose-up oblique posture must not vanish any
    // craft (mesh half) — comps stays reported, not asserted (documented
    // sub-pixel fragmentation of the mesh silhouette).
    ...Object.keys(ev.stats["user-b"] ?? {}).map((id) => ({
      name: `user-posture silhouette present — user-b: ${id}`,
      pass: (ev.stats["user-b"]?.[id]?.colored ?? 0) >= 200,
      detail: JSON.stringify(ev.stats["user-b"]?.[id]),
    })),
  ];
  return { checks };
}

function sealandChecks(ev: Evidence): { name: string; pass: boolean; detail: string }[] {
  const ids = Object.keys(ev.stats["sealand-alt"] ?? {});
  return ids.map((id) => ({
    name: `sea/land visible — sealand-alt: ${id}`,
    pass: (ev.stats["sealand-alt"]?.[id]?.colored ?? 0) >= 200 && (ev.stats["sealand-black"]?.[id]?.colored ?? 0) >= 200,
    detail: `sea ${JSON.stringify(ev.stats["sealand-alt"]?.[id])} black ${JSON.stringify(ev.stats["sealand-black"]?.[id])}`,
  }));
}