# Wave 14 plan — satellite basemaps (spec: 2026-11-30-satellite-basemap-design.md)

Two parallel tasks (disjoint files; the wire contract is fixed by spec §A route
shapes), then close. SDD convention throughout.

## T1 — Server: source registry + routes + probes (§A/§B/§E-server)
Owns: `server/tilecache.ts`, `server/index.ts` (cache construction + route wiring
only), `test/tilecache.test.ts`, `test/integration.test.ts` (tiles block only).
- `TileSource` registry; sources `carto` (existing, legacy undated route),
  `gibs` (dated, jpg, z≤9 enforced 404), `cloudless` (static, jpg, z≤14).
- Routes: `/tiles/:source/:date?/:z/:x/:y.:ext` + legacy `/tiles/:z/:x/:y.png`
  → carto; `/tiles/probe/:source`; scan adopts legacy flat files as carto/static
  (no migration); cache paths `<source>/<date|static>/<z>/<x>/<y>.<ext>`;
  validation order incl. source-known + date rules; per-source probe semantics.
- All existing carto behavior byte-compatible (status shape, headers, eviction,
  unique tmp, traffic count).

## T2 — Client: basemap choices + settings UI (§C/§D/§E-client)
Owns: `src/data/basemap-cfg.ts`, `src/map/basemap.ts` (gibsStyle/cloudlessStyle +
attributions), `src/map/map.ts` (choice handling), `src/map/layers.ts` NO — style
layers for basemap live in map.ts; if a shared helper is needed it goes in
`src/map/basemap.ts`, `src/ui/settings.ts` (Map display group: select, date +
arrows, blend slider), `src/style.css` (group block), `src/main.ts` (blend →
setPaintProperty + persistence), plus `test/basemap-cfg.test.ts`,
`test/basemap.test.ts`, `test/settings-drawer.test.ts`, `test/style-validation.test.ts`.
- Auto matrix untouched; explicit gibs/cloudless persist + replay on network
  failure; blend stacks carto beneath satellite (raster-opacity on the satellite
  layer id); blend disabled at 100 when carto unavailable (status-driven? NO —
  settings stats has no tiles/carto field: rule, blend stack falls back to plain
  satellite when the carto probe previously failed — expose via the existing
  sticky-pref state, document).
- Satellite date: commit-on-enter + arrows + Today; sends nothing to the server
  except tile URL changes (map style source tiles refreshed by re-adding the
  source — document the refresh path chosen; maplibre rererefs on source swap).

## Close (controller)
Docs (AGENTS.md tile routes/sources + secrets table unchanged + settings group),
papertrail, scoped review wave, push (ssh key pending).

## Ruling addendum
- T2 must NOT touch `server/*`; T1 must NOT touch `src/*`. Route-shape changes
  go through the controller, not unilateral edits.
