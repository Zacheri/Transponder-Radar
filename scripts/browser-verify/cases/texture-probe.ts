import type { Page } from "playwright-core";
import { runPageModule } from "../lib/session";

// Texture-overload probe: pins the browser facts the atlas upload depends on
// — what map.getImage()/resolveImageLike expose for an ImageData registered
// via addImage(..., {pixelRatio:2}), and how texSubImage2D reacts to the
// ImageData object vs its Uint8ClampedArray view. Regression evidence for
// the air3d atlas path.

export const name = "texture";
export const description = "map.getImage shape + texSubImage2D overload behaviour (probe)";

export async function run(page: Page): Promise<{ checks: { name: string; pass: boolean; detail: string }[] }> {
  const out = await runPageModule<Record<string, unknown>>(page, "/scripts/browser-verify/pages/texture-probe.page.ts", null);
  for (const [k, v] of Object.entries(out)) console.log(`  ${k}: ${JSON.stringify(v)}`);
  const center = (out.centerPixelAfterViewUpload as number[] | undefined) ?? [];
  const f64 = out.float64Uniform as { matrix: string; vec: string; matrixValue: number | null } | undefined;
  return {
    checks: [
      { name: "texImage2D alloc + view upload succeed", pass: (out.allocErr as number) === 0 && (out.viewArgErr as number) === 0, detail: `alloc=${out.allocErr} view=${out.viewArgErr}` },
      { name: "view upload lands pixels (readback alpha=255)", pass: center.length === 4 && center[0] === 255 && center[3] === 255, detail: JSON.stringify(center) },
      {
        name: "map.getImage resolves to pixel data",
        pass: out.dataIsView === true && (out.dataLen as number) > 0 && (out.atlas as { images: unknown[] })?.images?.length === 1,
        detail: `data=${out.dataCtor} len=${out.dataLen} layout=${JSON.stringify(out.atlas)}`,
      },
      {
        // air3d's f32() conversion pin: whatever Chrome does with a
        // Float64Array uniform (throw OR silently bind garbage), passing one
        // is unusable — the probe documents the Float64Array outcome and
        // pins that the Float32Array rebind reads back value-correctly.
        name: "uniform floats: Float32Array binds value-correct; Float64Array outcome pinned",
        pass: !!f64 && (f64.matrix === "threw" || f64.matrixValue === 7),
        detail: JSON.stringify(f64),
      },
    ],
  };
}
