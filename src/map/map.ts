import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  OPENFREEMAP_STYLE_URL,
  browserSatProbe,
  browserSessionStorage,
  cartoStyle,
  healStaleSatelliteDate,
  resolveBasemap,
  satelliteBootProvenance,
  satelliteStyle,
  viewTileSpec,
  type SatProduct,
} from "./basemap.js";
import { applyStoredProjection, createMapControls, type MapControlRow } from "./controls.js";
import {
  loadBasemap,
  loadSatelliteBlend,
  loadSatelliteDate,
  satelliteDateProvenance,
} from "../data/basemap-cfg.js";
import type { BasemapChoice, SatelliteDateHint } from "../data/basemap-cfg.js";
import { loadProjection } from "../data/projection-cfg.js";
import { loadMapLod } from "../data/lod-cfg.js";

/**
 * Boots on the resolved basemap: the probe matrix for carto/openfreemap,
 * a stored satellite choice untouched (see resolveBasemap). The resolved
 * choice travels back to main — it seeds the Map display drawer and carries
 * the only carto-availability signal the blend stack has.
 */
export async function createMap(
  container: HTMLElement,
  onSettings?: () => void,
): Promise<{
  map: maplibregl.Map;
  basemap: BasemapChoice;
  controls: MapControlRow;
  /** Boot-heal verdict on the effective satellite date (fix wave
   * 2026-12-05): drives the settings date row's honest labeling. */
  satelliteDateHint: SatelliteDateHint;
  /** The EFFECTIVE satellite date the map booted on (fix wave 2026-12-07):
   * heal.date, which on a budget overrun may carry a probe-cache render
   * preference that storage deliberately does not get. main seeds its date
   * state from here, not from a second loadSatelliteDate read. The product
   * half of the pair (wave 21) follows the same rule via heal.product. */
  satelliteDate: string;
  /** Effective GIBS true-color product (meaningful only for a gibs boot). */
  satelliteProduct: SatProduct;
}> {
  // Wave 13: the Carto key lives server-side only now — resolveBasemap asks
  // the local /tiles/probe route and sticks to the last definitive choice on
  // inconclusive probes (offline reloads keep using the tile cache).
  // The pre-boot satellite provenance must be read BEFORE resolveBasemap:
  // the resolver seeds radar.satelliteDate(+marker) for a gibs boot, which
  // would erase the "fresh" (nothing stored) case the boot telemetry reports.
  const provBefore = loadBasemap(localStorage) === "gibs" ? satelliteDateProvenance(localStorage) : null;
  // Boot viewport = the app's fixed opening view (center below) for the seed
  // walk too — the same wave-22 softening the heal at the bottom of this
  // function already used; a strict seed made boot and recheck disagree.
  const choice = await resolveBasemap(fetch, localStorage, browserSatProbe(), undefined, viewTileSpec(40, -98, 5));
  const inline = choice !== "openfreemap";
  const projection = { type: loadProjection(localStorage) };
  // Render-detail cap (wave 27-A): read HERE, beside the other boot-config
  // reads — the FIRST basemap style is built in this function, before main
  // restores radar.mapLod for the settings rows, so reading it only there
  // would boot the first paint uncapped no matter what storage says.
  const lodCap = loadMapLod(localStorage);
  // MapOptions still has no `projection` in 5.24.1, but an inline style
  // object does — and unlike 4.7.1, which silently ignored it, v5
  // honors it: the Carto basemap is built locally, so carrying the
  // stored projection on it at creation boots on the right projection
  // with zero reload. The OpenFreeMap fallback is a URL the map fetches
  // itself (it carries no projection of its own, verified 2026-11-27);
  // applyStoredProjection then applies the stored wish with one
  // in-place setProjection after the first load.
  let style: string | maplibregl.StyleSpecification;
  let satelliteDateHint: SatelliteDateHint = { kind: "none" };
  let satelliteDate = loadSatelliteDate(localStorage);
  let satelliteProduct: SatProduct = "gibs";
  if (choice === "carto") style = { ...cartoStyle(lodCap), projection };
  else if (choice === "openfreemap") style = OPENFREEMAP_STYLE_URL;
  else {
    // Satellite boot (wave 14 §C): radar.satelliteDate/Blend restore
    // (corrupt → today / 100). Whether carto could deliver is unknown here —
    // the probe was rightly skipped — so the stack assumes it can; the
    // ruling lives on main's cartoAvailable.
    //
    // Stale-page heal first (fix wave 2026-12-05): re-probe the EFFECTIVE
    // date before the style pins the tile URL. A missing (404-everywhere)
    // day heals regardless of provenance — an explicit wish moves to
    // radar.satelliteDateWanted and the hint names both days; an explicit
    // uniform day stays, hinted with the newest real day. On a budget
    // overrun the fallback prefers a probe-cache-vouched real day (fix wave
    // 2026-12-07) — the render reads heal.date, not a second storage load.
    if (choice === "gibs") {
      const heal = await healStaleSatelliteDate(
        fetch,
        localStorage,
        undefined,
        undefined,
        undefined,
        browserSatProbe(),
        browserSessionStorage(),
        // Boot viewport = the app's fixed opening view (center below): a day
        // that is real WHERE THE USER STARTS is renderable even if remote
        // probe samples are dark stragglers (wave 22 dark-straggler fix).
        viewTileSpec(40, -98, 5),
      );
      satelliteDateHint = heal.hint;
      satelliteDate = heal.date;
      satelliteProduct = heal.product;
      // Boot telemetry (fix wave 2026-12-05): the saga that hid WHAT an open
      // page believed for three days ends here — one honest, greppable line.
      const prov = satelliteBootProvenance(heal.healed, provBefore);
      const hint =
        heal.hint.kind === "none"
          ? ""
          : heal.hint.kind === "switched"
            ? ` hint=switched wanted=${heal.hint.wanted}`
            : heal.hint.kind === "placeholder"
              ? ` hint=placeholder use=${heal.hint.useDate}`
              : " hint=no-data";
      console.info(`[radar] basemap=gibs product=${heal.product} date=${heal.date} provenance=${prov}${hint}`);
    }
    style = {
      ...satelliteStyle(choice, {
        date: satelliteDate,
        product: satelliteProduct,
        blend: loadSatelliteBlend(localStorage),
        lodCap,
      }),
      projection,
    };
  }
  const map = new maplibregl.Map({
    container,
    style,
    // Start facing continental North America (user ruling: the app's
    // primary audience watches US traffic; zoom 1.5 frames the continent
    // on globe and mercator alike).
    center: [-98, 40],
    zoom: 1.5,
    attributionControl: false,
  });
  const controls = createMapControls(localStorage, onSettings);
  map.addControl(controls, "top-right");
  map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
  if (!inline) applyStoredProjection(map, localStorage);
  return { map, basemap: choice, controls, satelliteDateHint, satelliteDate, satelliteProduct };
}
