import { inflateSync } from "node:zlib";

// Minimal PNG reader for the harness: Playwright screenshots are always
// 8-bit non-interlaced (color type 0/2/6), which is exactly what Chrome
// composites — the honest pixel source for "what the user sees" checks.

export type Raster = { width: number; height: number; channels: 1 | 3 | 4; data: Uint8Array };

export function decodePng(buf: Buffer): Raster {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8];
      colorType = body[9];
      if (body[12] !== 0) throw new Error("interlaced PNG unsupported");
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`bit depth ${bitDepth} unsupported`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : (() => {
    throw new Error(`color type ${colorType} unsupported`);
  })();
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8Array(width * height * channels);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const line = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`filter ${filter}`);
      cur[x] = v & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/** Coverage stats over a box (device px): fraction fully-opaque, fraction
 * non-black (luma > `lumaMin`), and mean luma — black-composite vs gap vs
 * imagery are three different failures and this separates them. */
export function coverage(img: Raster, x0: number, y0: number, w: number, h: number, lumaMin = 24) {
  const { width, channels, data } = img;
  let opaque = 0;
  let bright = 0;
  let lumaSum = 0;
  let n = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * width + x) * channels;
      if (channels === 4 && data[i + 3] < 250) continue;
      n++;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      lumaSum += luma;
      if (luma > lumaMin) bright++;
      if (channels < 4 || data[i + 3] >= 250) opaque++;
    }
  }
  return { n, opaqueFrac: n ? opaque / n : 0, brightFrac: n ? bright / n : 0, meanLuma: n ? lumaSum / n : 0 };
}
