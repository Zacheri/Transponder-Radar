// Shared in-page helpers for browser-verify pages: synchronous framebuffer
// reads (captured GL context), PNG export, and render pumping.

export function readBox(gl: WebGL2RenderingContext, x: number, y: number, w: number, h: number): Uint8Array | null {
  const px = new Uint8Array(w * h * 4);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch {
    return null;
  }
  return px;
}

export function readCanvas(gl: WebGL2RenderingContext, w: number, h: number): Uint8Array | null {
  return readBox(gl, 0, 0, w, h);
}

/** GL bottom-left origin → upright PNG dataURL. */
export function canvasPng(gl: WebGL2RenderingContext, w: number, h: number): string | null {
  const px = readCanvas(gl, w, h);
  if (!px) return null;
  const cnv = document.createElement("canvas");
  cnv.width = w;
  cnv.height = h;
  const ctx = cnv.getContext("2d");
  if (!ctx) return null;
  const img = new ImageData(new Uint8ClampedArray(px), w, h);
  const flipped = new ImageData(w, h);
  for (let y = 0; y < h; y++)
    flipped.data.set(img.data.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  ctx.putImageData(flipped, 0, 0);
  return cnv.toDataURL("image/png");
}

/** Drive maplibre render frames until `done` (or timeout). */
export function pumpFrames(map: { once(e: string, cb: () => void): void; triggerRepaint(): void }, done: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      if (done()) return resolve(true);
      if (performance.now() - t0 > timeoutMs) return resolve(false);
      map.once("render", tick);
      map.triggerRepaint();
    };
    map.once("render", tick);
    map.triggerRepaint();
  });
}

export type BoxStats = { n: number; opaqueFrac: number; brightFrac: number; meanLuma: number };

/** Coverage over a GL-origin box: opaque fraction of ALL pixels (tile gaps
 * read alpha 0) and non-black fraction of the opaque ones (a missing
 * composite is opaque pure black). Three distinct failures separate
 * cleanly: no-tile = alpha 0, missing composite = black, imagery = colored. */
export function boxStats(px: Uint8Array, W: number, x0: number, y0: number, w: number, h: number, lumaMin = 24): BoxStats {
  let n = 0;
  let opaque = 0;
  let bright = 0;
  let lumaSum = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      n++;
      const i = (y * W + x) * 4;
      if (px[i + 3] < 250) continue;
      opaque++;
      const luma = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      lumaSum += luma;
      if (luma > lumaMin) bright++;
    }
  }
  return { n, opaqueFrac: n ? opaque / n : 0, brightFrac: opaque ? bright / opaque : 0, meanLuma: opaque ? lumaSum / opaque : 0 };
}
