// GET /icons/catalog — the procedural airframe eyeball surface (spec
// accuracy bar): every airframe-table key and every family template drawn
// server-side from the same JS-reference plan rings the browser rasterizer
// fills, at final size and color, with the type key as the cell title.
import { AIRFRAME_FAMILIES, AIRFRAME_TABLE, TABLE_ALIASES, airframeFor } from "../shared/airframes.js";
import { buildAirframe } from "../shared/airframes-gen.js";
import { fitPlanRings, projectRing, ringPathD } from "../shared/airframes-plan.js";
import { PACK_COLORS } from "../shared/pack-transforms.js";

const CELL_PX = 84;

// Shape families that read military: the silhouettes and their color follow
// the family (same rule as the on-map color language).
const MILITARY_FAMILIES: ReadonlySet<string> = new Set([
  "fighter",
  "attack",
  "transport",
  "tanker_air",
  "isr",
  "milheli",
]);

/** Catalog/render color for an airframe key: red for the military shape
 *  families, the civil blue otherwise. */
export function airframeColor(key: string): string {
  const spec = airframeFor(key);
  return spec && MILITARY_FAMILIES.has(spec.family) ? PACK_COLORS.military : PACK_COLORS.civil;
}

/**
 * Final-size top-view SVG for one airframe key from the JS reference plan
 * rings — one closed <path> per ring in fixed part order, y-flipped so the
 * nose points up. Unknown key → null.
 */
export function catalogSvg(key: string, color = airframeColor(key)): string | null {
  const spec = airframeFor(key);
  if (!spec) return null;
  const rings = buildAirframe(spec).plan.rings;
  const fit = fitPlanRings(rings, CELL_PX);
  const paths = rings
    .map((r) => `<path d="${ringPathD(projectRing(r, fit))}" fill="${color}"/>`)
    .join("");
  return (
    `<svg viewBox="0 0 ${CELL_PX} ${CELL_PX}" width="${CELL_PX}" height="${CELL_PX}" role="img">` +
    `<title>${esc(key)}</title>${paths}</svg>`
  );
}

const esc = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const cell = (key: string, sub: string): string => {
  const svg = catalogSvg(key);
  return `<div class="cell">${svg ?? `<div class="noart">no spec</div>`}<div class="k">${esc(key)}</div><div class="s">${esc(sub)}</div></div>`;
};

/** The full gallery: every table entry (sorted), then the family
 *  templates. Aliases ride their target, so they are noted, not drawn. */
export function renderCatalog(): string {
  const aliasTargets = new Map<string, string[]>();
  for (const [alias, target] of Object.entries(TABLE_ALIASES)) {
    const list = aliasTargets.get(target) ?? [];
    list.push(alias);
    aliasTargets.set(target, list);
  }
  const typeCells = Object.keys(AIRFRAME_TABLE)
    .sort()
    .map((k) => {
      const aliases = aliasTargets.get(k);
      const sub = AIRFRAME_TABLE[k].family + (aliases ? ` · ${aliases.join(", ")}` : "");
      return cell(k, sub);
    })
    .join("\n");
  const familyCells = AIRFRAME_FAMILIES.map((f) => cell(f, "family template")).join("\n");
  const count = Object.keys(AIRFRAME_TABLE).length;
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>airframe catalog</title>
<style>
  body { background: #0b0e13; color: #d3dae3; font: 13px/1.4 system-ui, sans-serif; padding: 24px; }
  h1 { font-size: 15px; margin: 0 0 4px; }
  p { color: #8b96a5; margin: 0 0 20px; }
  h2 { font-size: 13px; color: #8b96a5; margin: 28px 0 12px; text-transform: uppercase; letter-spacing: .05em; }
  .grid { display: flex; flex-wrap: wrap; gap: 18px; }
  .cell { width: 92px; text-align: center; }
  .cell svg { background: #171d24; border-radius: 6px; }
  .k { font-weight: 600; margin-top: 4px; }
  .s { color: #8b96a5; font-size: 11px; }
  .noart { width: ${CELL_PX}px; height: ${CELL_PX}px; line-height: ${CELL_PX}px; background: #171d24; color: #ef5350; border-radius: 6px; margin: 0 auto; }
</style>
</head>
<body>
<h1>airframe catalog</h1>
<p>${count} types + ${AIRFRAME_FAMILIES.length} family templates — procedural silhouettes at final size (civil ${PACK_COLORS.civil}, military ${PACK_COLORS.military}). Aliases are noted under their target.</p>
<h2>Types (${count})</h2>
<div class="grid">
${typeCells}
</div>
<h2>Family templates (${AIRFRAME_FAMILIES.length})</h2>
<div class="grid">
${familyCells}
</div>
</body>
</html>
`;
}
