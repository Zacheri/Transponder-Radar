import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  OPENFREEMAP_STYLE_URL,
  cartoStyle,
  healStaleSatelliteDate,
  resolveBasemap,
  satelliteStyle,
} from "./basemap.js";
import { applyStoredProjection, createMapControls, type MapControlRow } from "./controls.js";
import { loadSatelliteBlend, loadSatelliteDate } from "../data/basemap-cfg.js";
import type { BasemapChoice } from "../data/basemap-cfg.js";
import { loadProjection } from "../data/projection-cfg.js";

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
  /** Boot-probe verdict on the effective satellite date (fix wave 2026-12-04
   * (c)): true = no imagery for the date being shown, and nothing was
   * swapped — the settings date row says so. */
  satelliteDateHint: boolean;
}> {
  // Wave 13: the Carto key lives server-side only now — resolveBasemap asks
  // the local /tiles/probe route and sticks to the last definitive choice on
  // inconclusive probes (offline reloads keep using the tile cache).
  const choice = await resolveBasemap();
  const inline = choice !== "openfreemap";
  const projection = { type: loadProjection(localStorage) };
  // MapOptions still has no `projection` in 5.24.1, but an inline style
  // object does — and unlike 4.7.1, which silently ignored it, v5
  // honors it: the Carto basemap is built locally, so carrying the
  // stored projection on it at creation boots on the right projection
  // with zero reload. The OpenFreeMap fallback is a URL the map fetches
  // itself (it carries no projection of its own, verified 2026-11-27);
  // applyStoredProjection then applies the stored wish with one
  // in-place setProjection after the first load.
  let style: string | maplibregl.StyleSpecification;
  let satelliteDateHint = false;
  if (choice === "carto") style = { ...cartoStyle(), projection };
  else if (choice === "openfreemap") style = OPENFREEMAP_STYLE_URL;
  else {
    // Satellite boot (wave 14 §C): radar.satelliteDate/Blend restore
    // (corrupt → today / 100). Whether carto could deliver is unknown here —
    // the probe was rightly skipped — so the stack assumes it can; the
    // ruling lives on main's cartoAvailable.
    //
    // Stale-page heal first (fix wave 2026-12-04 (b)): a date stored by an
    // older build (provenance lost) can 404 or ride the all-black
    // placeholder forever — re-probe the EFFECTIVE date and re-seed it to
    // the newest real day before the style pins the tile URL; an explicit
    // pick is never swapped, only hinted.
    if (choice === "gibs") {
      const heal = await healStaleSatelliteDate();
      satelliteDateHint = heal.hint;
    }
    style = {
      ...satelliteStyle(choice, {
        date: loadSatelliteDate(localStorage),
        blend: loadSatelliteBlend(localStorage),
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
  return { map, basemap: choice, controls, satelliteDateHint };
}
