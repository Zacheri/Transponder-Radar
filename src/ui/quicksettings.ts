import { EXAG_MAX, EXAG_MIN } from "../data/air3d-cfg.js";
import { ICON_SCALE_MAX, ICON_SCALE_MIN, ICON_SCALE_STEP } from "../data/airframe-cfg.js";
import { MAP_LOD_MAX } from "../data/lod-cfg.js";
import {
  clampSatelliteBlend,
  isBasemapChoice,
  isSatelliteChoice,
  shiftIsoDate,
  todayIso,
  type BasemapChoice,
  type SatelliteDateHint,
} from "../data/basemap-cfg.js";
import {
  BASEMAP_OPTIONS,
  SATELLITE_PRODUCT_OPTIONS,
  isSatProductChoice,
  type SatProductChoice,
  DATE_LABEL,
  DATE_LABEL_HINT_DEFAULT,
  DATE_LABEL_NO_DATA,
  DATE_LABEL_NO_DATA_HINT,
  DATE_LABEL_NO_IMAGERY,
  DATE_LABEL_NO_IMAGERY_HINT,
  DATE_LABEL_SWITCHED_HINT,
  DATE_LABEL_TODAY,
  DATE_LABEL_TODAY_HINT,
  PATCH_STALE_NOTE,
  ICON_SCALE_LABEL,
  AIR_MESH3D_LABEL,
  LABELS_ONLY_LABEL,
  LABELS_ONLY_HINT,
  WORLD_LOCK_LABEL,
  WORLD_LOCK_HINT,
  MAP_LOD_LABEL,
  LOD_STREAM_LABEL,
  LOD_DEEP_LABEL,
  lodValueText,
} from "./settings.js";

// Quick settings menu: a compact dropdown of the Settings Map-tab
// map-display rows, docked top-left where the pre-modal filters drawer drew.
// The rows mirror settings.ts exactly (shared labels/hints, same disabled
// logic); every change forwards to main-owned setters, and main mirrors both
// surfaces through sync()/the settings applier — this component owns no
// persisted state, only the open/closed posture.

export interface QuickSettingsPatch {
  basemap?: BasemapChoice;
  satelliteDate?: string;
  satelliteProduct?: SatProductChoice;
  // status tiles.patch.staleDate (wave 27-B): null clears the note.
  patchStaleDate?: string | null;
  blend?: number;
  air3d?: boolean;
  air3dExag?: "auto" | number;
  airMesh3d?: boolean;
  motion?: boolean;
  iconScale?: number;
  labelsOnly?: boolean;
  iconSizeMode?: "screen" | "world";
  mapLod?: number;
  lodStream?: boolean;
  lodDeep?: boolean;
  globe?: boolean;
}

export interface QuickSettingsApi {
  // Mirrors main-owned state into the rows without ever emitting (no echo).
  sync: (patch: QuickSettingsPatch) => void;
  setSatelliteDate: (iso: string) => void;
  setSatelliteDateHint: (hint: SatelliteDateHint) => void;
  setGlobe: (on: boolean) => void;
  isOpen: () => boolean;
  close: () => void;
}

export interface QuickSettingsOpts {
  basemapInitial: BasemapChoice;
  satelliteDateInitial: string; // ISO YYYY-MM-DD (already normalized)
  satelliteDateHint?: SatelliteDateHint;
  blendInitial: number; // 0–100
  motionOn: boolean;
  iconScaleInitial: number; // 50–500
  onIconScale: (v: number) => void;
  labelsOnlyOn: boolean;
  onLabelsOnly: (on: boolean) => void;
  iconSizeMode: "screen" | "world";
  onIconSizeMode: (mode: "screen" | "world") => void;
  mapLodInitial: number; // 0–MAP_LOD_MAX
  onMapLod: (n: number) => void;
  lodStreamOn: boolean;
  onLodStream: (on: boolean) => void;
  lodDeepOn: boolean;
  onLodDeep: (on: boolean) => void;
  air3dOn: boolean;
  air3dExag: "auto" | number;
  airMesh3dOn: boolean;
  globeInitial: boolean;
  cartoAvailable?: boolean;
  updateImagery: () => Promise<void>;
  onBasemapChange: (choice: BasemapChoice) => void;
  onSatelliteDate: (iso: string) => void;
  satelliteProductInitial?: SatProductChoice;
  onSatelliteProduct?: (p: SatProductChoice) => void;
  onBlend: (blend: number) => void;
  onMotion: (on: boolean) => void;
  onAir3d: (on: boolean) => void;
  onAir3dExag: (v: "auto" | number) => void;
  onAirMesh3d: (on: boolean) => void;
}

// Grace so crossing the button→panel gap does not snap the panel shut.
const LEAVE_GRACE_MS = 300;

// Touch / coarse pointer: hover never happens, so the hover-open listener is
// skipped and the click toggle carries the surface. matchMedia absent (bare
// shims, old WebViews) → assume a hovering pointer.
function hoverCapable(): boolean {
  try {
    return typeof window.matchMedia === "function" ? !window.matchMedia("(hover: none)").matches : true;
  } catch {
    return true;
  }
}

export function createQuickSettings(root: HTMLElement, opts: QuickSettingsOpts): QuickSettingsApi {
  const wrap = document.createElement("div");
  wrap.className = "quick-settings";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "quick-settings-btn";
  btn.setAttribute("aria-label", "Quick settings");
  btn.setAttribute("aria-expanded", "false");
  btn.textContent = "\u2699\uFE0E"; // gear, text presentation
  const panel = document.createElement("div");
  panel.className = "quick-settings-panel";
  panel.hidden = true;
  // Collapse affordance (first child = top of the panel): the hover-away and
  // outside-click paths already hide the panel, but a coarse pointer that
  // click-opened it wants a visible way to do the same.
  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "quick-settings-collapse";
  collapseBtn.setAttribute("aria-label", "Collapse quick settings");
  collapseBtn.textContent = "\u2013";
  collapseBtn.addEventListener("click", () => {
    setOpen(false);
    btn.focus();
  });
  panel.appendChild(collapseBtn);
  wrap.append(btn, panel);
  root.appendChild(wrap);

  // Open/close posture. Hover opens (hover-capable pointers only); the button
  // click toggles everywhere; Escape and outside clicks close, and leaving
  // the button/panel closes after a grace window.
  const hovering = hoverCapable();
  let opened = false;
  let leaveTimer: number | null = null;
  function cancelLeave(): void {
    if (leaveTimer != null) {
      window.clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  }
  function onOutsideClick(e: Event): void {
    // In-browser, every panel-internal click bubbles here too: only a target
    // proven outside control+panel closes. (Node.contains(null) is true.)
    const target = e.target as Node | null;
    if (!target || wrap.contains(target)) return;
    setOpen(false);
  }
  function setOpen(on: boolean): void {
    if (on === opened) return;
    opened = on;
    panel.hidden = !on;
    btn.setAttribute("aria-expanded", String(on));
    if (on) document.addEventListener("click", onOutsideClick);
    else document.removeEventListener("click", onOutsideClick);
  }
  function scheduleClose(): void {
    cancelLeave();
    leaveTimer = window.setTimeout(() => {
      leaveTimer = null;
      setOpen(false);
    }, LEAVE_GRACE_MS);
  }
  function onKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape") return;
    cancelLeave();
    setOpen(false);
    btn.focus();
  }
  btn.addEventListener("click", () => setOpen(!opened));
  btn.addEventListener("keydown", onKeydown);
  panel.addEventListener("keydown", onKeydown);
  if (hovering) {
    btn.addEventListener("mouseenter", () => {
      cancelLeave();
      setOpen(true);
    });
    btn.addEventListener("mouseleave", scheduleClose);
    panel.addEventListener("mouseenter", cancelLeave);
    panel.addEventListener("mouseleave", scheduleClose);
  }

  // -- Basemap select (same options/order as the settings Map tab).
  const bmRow = document.createElement("div");
  bmRow.className = "settings-row";
  const bmLabel = document.createElement("label");
  bmLabel.textContent = "Basemap";
  const bmSel = document.createElement("select");
  bmSel.className = "settings-basemap-select";
  bmSel.setAttribute("aria-label", "Basemap");
  for (const [v, label] of BASEMAP_OPTIONS) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    bmSel.appendChild(o);
  }
  let basemap = opts.basemapInitial;
  bmSel.value = basemap;
  bmRow.append(bmLabel, bmSel);

  // -- Satellite date row: mirrors the settings date row verbatim (commit on
  // Enter + calendar change, day arrows, Today, Update imagery, Use-day on a
  // placeholder hint, and the same label/hint precedence).
  const dateRow = document.createElement("div");
  dateRow.className = "settings-row settings-date-row";
  const dateLabel = document.createElement("label");
  dateLabel.textContent = DATE_LABEL;
  dateLabel.title = DATE_LABEL_HINT_DEFAULT;
  let dateHint: SatelliteDateHint = opts.satelliteDateHint ?? { kind: "none" };
  const dateInput = document.createElement("input");
  dateInput.type = "date";
  dateInput.setAttribute("aria-label", "Satellite date");
  let committedDate = opts.satelliteDateInitial;
  dateInput.value = committedDate;
  dateInput.max = todayIso();
  // Locks every write the satellite rows can emit (date keys, calendar
  // change, arrows, Update imagery, product select) outside a gibs view
  // (mirror of settings.ts): patch views let the server pick the day, the
  // mosaic sources have no date. Disabled controls fire nothing in a real
  // browser; this guard is the Node-env parity mirror.
  let dateLocked = false;
  const restoreDate = (): void => {
    dateInput.value = committedDate;
  };
  dateInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      restoreDate();
      return;
    }
    if (e.key !== "Enter") return;
    if (dateLocked || dateInput.value === "") return;
    committedDate = dateInput.value;
    opts.onSatelliteDate(committedDate);
  });
  // The native calendar popup commits with `change` and no keydown at all.
  dateInput.addEventListener("change", () => {
    if (dateLocked) return;
    if (dateInput.value === "" || dateInput.value === committedDate) return;
    committedDate = dateInput.value;
    opts.onSatelliteDate(committedDate);
  });
  dateInput.addEventListener("blur", restoreDate);
  const dayBtn = (label: string, text: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "settings-btn settings-date-btn";
    b.setAttribute("aria-label", label);
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  };
  const commitDate = (iso: string): void => {
    if (dateLocked) return;
    committedDate = iso;
    dateInput.value = iso;
    opts.onSatelliteDate(iso);
  };
  const prevBtn = dayBtn("Previous day", "←", () => commitDate(shiftIsoDate(committedDate, -1)));
  const nextBtn = dayBtn("Next day", "→", () => commitDate(shiftIsoDate(committedDate, 1)));
  const todayBtn = dayBtn("Today", "Today", () => commitDate(todayIso()));
  const updateBtn = dayBtn("Update satellite imagery", "Update imagery", () => {
    if (dateLocked) return; // a locked row never writes (parity mirror)
    void Promise.resolve(opts.updateImagery()).catch(() => {
      updateBtn.disabled = true;
      updateBtn.setAttribute("aria-disabled", "true");
      setTimeout(() => syncSatelliteRows(), 2000);
    });
  });
  updateBtn.title =
    "Fetch the newest slices for the shown day — today fills in as satellite passes arrive.";
  const useBtn = dayBtn("Use newest satellite day", "", () => {
    if (dateHint.kind === "placeholder") commitDate(dateHint.useDate);
  });
  useBtn.hidden = true;
  const syncDateLabel = (): void => {
    if (dateHint.kind === "switched") {
      dateLabel.textContent = `${DATE_LABEL} (${dateHint.wanted} has no imagery \u2014 showing ${committedDate})`;
      dateLabel.title = DATE_LABEL_SWITCHED_HINT;
    } else if (dateHint.kind === "placeholder") {
      dateLabel.textContent = DATE_LABEL_NO_IMAGERY;
      dateLabel.title = DATE_LABEL_NO_IMAGERY_HINT;
    } else if (dateHint.kind === "no-data") {
      dateLabel.textContent = DATE_LABEL_NO_DATA;
      dateLabel.title = DATE_LABEL_NO_DATA_HINT;
    } else if (committedDate === todayIso()) {
      // Hint kinds win: the today note only renders on an otherwise-clean row.
      dateLabel.textContent = DATE_LABEL_TODAY;
      dateLabel.title = DATE_LABEL_TODAY_HINT;
    } else {
      dateLabel.textContent = DATE_LABEL;
      dateLabel.title = DATE_LABEL_HINT_DEFAULT;
    }
    useBtn.hidden = dateHint.kind !== "placeholder";
    if (dateHint.kind === "placeholder") {
      const text = `Use ${dateHint.useDate}`;
      useBtn.textContent = text;
      useBtn.setAttribute("aria-label", text);
    }
  };
  syncDateLabel();
  // Patch-view stale truth (wave 27-B mirror): rendered from the status
  // frame only while a patch view is the effective basemap.
  const patchStale = document.createElement("span");
  patchStale.className = "settings-value settings-patch-stale";
  patchStale.hidden = true;
  let patchStaleDate: string | null = null;
  const syncPatchStale = (): void => {
    const show = patchStaleDate !== null && (basemap === "patch-latest" || basemap === "patch-best");
    patchStale.hidden = !show;
    patchStale.textContent = show && patchStaleDate !== null ? PATCH_STALE_NOTE(patchStaleDate) : "";
  };
  dateRow.append(dateLabel, dateInput, prevBtn, nextBtn, todayBtn, updateBtn, useBtn, patchStale);

  // Product row (wave 22 mirror of the Map tab): same rows, same seams.
  const productRow = document.createElement("div");
  productRow.className = "settings-row settings-product-row";
  const productLabel = document.createElement("label");
  productLabel.textContent = "Satellite product";
  productLabel.title = "Which satellite's imagery to show. When one sensor has a gap (a dark region), try another.";
  const productSel = document.createElement("select");
  productSel.className = "settings-product-select";
  productSel.setAttribute("aria-label", "Satellite product");
  for (const [v, label] of SATELLITE_PRODUCT_OPTIONS) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    productSel.appendChild(o);
  }
  productSel.value = opts.satelliteProductInitial ?? "gibs-aqua";
  productSel.addEventListener("change", () => {
    if (dateLocked) return; // the row locks with the date row (parity mirror)
    if (!isSatProductChoice(productSel.value)) {
      productSel.value = opts.satelliteProductInitial ?? "gibs-aqua";
      return;
    }
    opts.onSatelliteProduct?.(productSel.value);
  });
  productRow.append(productLabel, productSel);

  // -- Blend slider (label overlay mix; locked to 100 without carto).
  const blendRow = document.createElement("div");
  blendRow.className = "settings-row";
  const blendLabel = document.createElement("label");
  blendLabel.textContent = "Satellite blend";
  const blendInput = document.createElement("input");
  blendInput.type = "range";
  blendInput.min = "0";
  blendInput.max = "100";
  blendInput.step = "1";
  blendInput.value = String(opts.blendInitial);
  blendInput.setAttribute("aria-label", "Satellite blend");
  blendLabel.title =
    "100 % is pure satellite. Lower values mix map labels over the imagery — the imagery always keeps its full brightness.";
  const blendVal = document.createElement("span");
  blendVal.className = "settings-value";
  blendVal.textContent = `${blendInput.value} %`;
  let blendLocked = false;
  blendInput.addEventListener("input", () => {
    if (blendLocked) return;
    const n = Number(blendInput.value);
    if (!Number.isFinite(n)) return;
    const v = clampSatelliteBlend(n);
    blendInput.value = String(v);
    blendVal.textContent = `${v} %`;
    opts.onBlend(v);
  });
  blendRow.append(blendLabel, blendInput, blendVal);

  // Satellite-family gate (wave 27-B, settings.ts mirror): patch views show
  // the date row for its note but keep every control locked — the server
  // picks the day. Carto/OpenFreeMap hide the rows entirely.
  function syncSatelliteRows(): void {
    const off = !isSatelliteChoice(basemap);
    const ctlOff = basemap !== "gibs";
    for (const ctl of [dateInput, prevBtn, nextBtn, todayBtn, updateBtn, useBtn, productSel]) {
      ctl.disabled = ctlOff;
      ctl.setAttribute("aria-disabled", String(ctlOff));
    }
    dateLocked = ctlOff;
    dateRow.classList.toggle("settings-row-disabled", off);
    productRow.classList.toggle("settings-row-disabled", ctlOff);
    syncPatchStale();
  }
  const cartoOk = opts.cartoAvailable !== false;
  if (!cartoOk) {
    blendInput.value = "100";
    blendVal.textContent = "100 %";
  }
  function syncBlendRow(): void {
    const off = !isSatelliteChoice(basemap) || !cartoOk;
    blendInput.disabled = off;
    blendInput.setAttribute("aria-disabled", String(off));
    blendRow.classList.toggle("settings-row-disabled", off);
    blendLocked = off;
  }
  bmSel.addEventListener("change", () => {
    if (!isBasemapChoice(bmSel.value)) {
      bmSel.value = basemap; // garbage never reaches main
      return;
    }
    basemap = bmSel.value as BasemapChoice;
    syncSatelliteRows();
    syncBlendRow();
    opts.onBasemapChange(basemap);
  });
  syncSatelliteRows();
  syncBlendRow();

  // -- 3D altitude view rows: globe-only, exaggeration pair also gated on
  // the 3D checkbox and auto mode — identical posture to settings.ts.
  const air3dRow = document.createElement("div");
  air3dRow.className = "settings-row";
  const air3dLabel = document.createElement("label");
  const air3dCb = document.createElement("input");
  air3dCb.type = "checkbox";
  air3dCb.checked = opts.air3dOn;
  air3dCb.setAttribute("aria-label", "3D altitude view");
  const air3dText = document.createElement("span");
  air3dText.textContent = "3D altitude view";
  air3dLabel.append(air3dCb, air3dText);
  const air3dHint = document.createElement("div");
  air3dHint.className = "settings-line settings-air3d-hint";
  air3dRow.append(air3dLabel, air3dHint);
  air3dCb.addEventListener("change", () => {
    opts.onAir3d(air3dCb.checked);
    syncAir3dRows();
  });

  const exagAutoRow = document.createElement("div");
  exagAutoRow.className = "settings-row";
  const exagAutoLabel = document.createElement("label");
  const exagAutoCb = document.createElement("input");
  exagAutoCb.type = "checkbox";
  exagAutoCb.checked = opts.air3dExag === "auto";
  exagAutoCb.setAttribute("aria-label", "Auto exaggeration");
  const exagAutoText = document.createElement("span");
  exagAutoText.textContent = "Auto exaggeration";
  exagAutoLabel.append(exagAutoCb, exagAutoText);
  exagAutoRow.appendChild(exagAutoLabel);
  exagAutoCb.addEventListener("change", () => {
    // Turning auto OFF emits the slider's current number (the drawer cannot
    // know the zoom-driven auto value — one-step flip is the honest seed).
    const n = Number(exagInput.value);
    opts.onAir3dExag(exagAutoCb.checked ? "auto" : Number.isFinite(n) ? n : 5);
    syncAir3dRows();
  });

  const exagRow = document.createElement("div");
  exagRow.className = "settings-row";
  const exagLabel = document.createElement("label");
  exagLabel.textContent = "Altitude exaggeration";
  const exagInput = document.createElement("input");
  exagInput.type = "range";
  exagInput.min = String(EXAG_MIN);
  exagInput.max = String(EXAG_MAX);
  exagInput.step = "1";
  exagInput.value = String(typeof opts.air3dExag === "number" ? opts.air3dExag : 5);
  exagInput.setAttribute("aria-label", "Altitude exaggeration");
  const exagVal = document.createElement("span");
  exagVal.className = "settings-value";
  exagVal.textContent = `${exagInput.value} ×`;
  exagInput.addEventListener("input", () => {
    if (exagAutoCb.checked) return;
    const n = Number(exagInput.value);
    if (!Number.isFinite(n)) return;
    const v = Math.min(EXAG_MAX, Math.max(EXAG_MIN, Math.round(n)));
    exagInput.value = String(v);
    exagVal.textContent = `${v} ×`;
    opts.onAir3dExag(v);
  });
  exagRow.append(exagLabel, exagInput, exagVal);

  // -- Aircraft 3D models (wave 25): mirrors the Settings Map-tab row.
  const airMesh3dRow = document.createElement("div");
  airMesh3dRow.className = "settings-row";
  const airMesh3dLabel = document.createElement("label");
  const airMesh3dCb = document.createElement("input");
  airMesh3dCb.type = "checkbox";
  airMesh3dCb.checked = opts.airMesh3dOn;
  airMesh3dCb.setAttribute("aria-label", AIR_MESH3D_LABEL);
  const airMesh3dText = document.createElement("span");
  airMesh3dText.textContent = AIR_MESH3D_LABEL;
  airMesh3dLabel.append(airMesh3dCb, airMesh3dText);
  const airMesh3dHint = document.createElement("div");
  airMesh3dHint.className = "settings-line settings-airmesh-hint";
  airMesh3dRow.append(airMesh3dLabel, airMesh3dHint);
  airMesh3dCb.addEventListener("change", () => opts.onAirMesh3d(airMesh3dCb.checked));

  let globeOn = opts.globeInitial;
  function syncAir3dRows(): void {
    const dead = !globeOn;
    const off = dead || !air3dCb.checked;
    const disable = (ctl: HTMLInputElement, row: HTMLElement, isOff: boolean): void => {
      ctl.disabled = isOff;
      ctl.setAttribute("aria-disabled", String(isOff));
      row.classList.toggle("settings-row-disabled", isOff);
    };
    disable(air3dCb, air3dRow, dead);
    air3dHint.textContent = dead ? "Switch to globe to enable" : "";
    disable(exagAutoCb, exagAutoRow, off);
    disable(exagInput, exagRow, off || exagAutoCb.checked);
    disable(airMesh3dCb, airMesh3dRow, dead);
    airMesh3dHint.textContent = dead ? "Switch to globe to enable" : "";
  }
  syncAir3dRows();

  // -- Smooth motion.
  const motionRow = document.createElement("div");
  motionRow.className = "settings-row";
  const motionLabel = document.createElement("label");
  const motionInput = document.createElement("input");
  motionInput.type = "checkbox";
  motionInput.checked = opts.motionOn;
  motionInput.setAttribute("aria-label", "Smooth motion");
  motionInput.addEventListener("change", () => opts.onMotion(motionInput.checked));
  const motionText = document.createElement("span");
  motionText.textContent = "Smooth motion";
  motionLabel.append(motionInput, motionText);
  motionRow.appendChild(motionLabel);

  // -- Icon size (mirrors the settings Display row).
  const iconScaleRow = document.createElement("div");
  iconScaleRow.className = "settings-row";
  const iconScaleLabel = document.createElement("label");
  iconScaleLabel.textContent = ICON_SCALE_LABEL;
  const iconScaleInput = document.createElement("input");
  iconScaleInput.type = "range";
  iconScaleInput.min = String(ICON_SCALE_MIN);
  iconScaleInput.max = String(ICON_SCALE_MAX);
  iconScaleInput.step = String(ICON_SCALE_STEP);
  iconScaleInput.value = String(opts.iconScaleInitial);
  iconScaleInput.setAttribute("aria-label", ICON_SCALE_LABEL);
  const iconScaleVal = document.createElement("span");
  iconScaleVal.className = "settings-value";
  iconScaleVal.textContent = `${iconScaleInput.value} %`;
  iconScaleInput.addEventListener("input", () => {
    const n = Number(iconScaleInput.value);
    if (!Number.isFinite(n)) return;
    iconScaleVal.textContent = `${n} %`;
    opts.onIconScale(n);
  });
  iconScaleRow.append(iconScaleLabel, iconScaleInput, iconScaleVal);

  // -- Map detail (LOD, wave 27): mirrors the settings Display rows; the
  // deep-warm row rides only while streaming is OFF.
  const lodRow = document.createElement("div");
  lodRow.className = "settings-row";
  const lodLabel = document.createElement("label");
  lodLabel.textContent = MAP_LOD_LABEL;
  const lodInput = document.createElement("input");
  lodInput.type = "range";
  lodInput.min = "0";
  lodInput.max = String(MAP_LOD_MAX);
  lodInput.step = "1";
  lodInput.value = String(opts.mapLodInitial);
  lodInput.setAttribute("aria-label", MAP_LOD_LABEL);
  const lodVal = document.createElement("span");
  lodVal.className = "settings-value";
  lodVal.textContent = lodValueText(opts.mapLodInitial);
  lodInput.addEventListener("input", () => {
    const n = Number(lodInput.value);
    if (!Number.isFinite(n)) return;
    lodVal.textContent = lodValueText(n);
    opts.onMapLod(n);
  });
  lodRow.append(lodLabel, lodInput, lodVal);

  const lodStreamRow = document.createElement("div");
  lodStreamRow.className = "settings-row";
  const lodStreamLabel = document.createElement("label");
  const lodStreamCb = document.createElement("input");
  lodStreamCb.type = "checkbox";
  lodStreamCb.checked = opts.lodStreamOn;
  lodStreamCb.setAttribute("aria-label", LOD_STREAM_LABEL);
  const lodStreamText = document.createElement("span");
  lodStreamText.textContent = LOD_STREAM_LABEL;
  lodStreamLabel.append(lodStreamCb, lodStreamText);
  lodStreamRow.append(lodStreamLabel);
  lodStreamCb.addEventListener("change", () => {
    opts.onLodStream(lodStreamCb.checked);
    syncLodDeepRow();
  });

  const lodDeepRow = document.createElement("div");
  lodDeepRow.className = "settings-row settings-lod-deep-row";
  const lodDeepLabel = document.createElement("label");
  const lodDeepCb = document.createElement("input");
  lodDeepCb.type = "checkbox";
  lodDeepCb.checked = opts.lodDeepOn;
  lodDeepCb.setAttribute("aria-label", LOD_DEEP_LABEL);
  const lodDeepText = document.createElement("span");
  lodDeepText.textContent = LOD_DEEP_LABEL;
  lodDeepLabel.append(lodDeepCb, lodDeepText);
  lodDeepRow.append(lodDeepLabel);
  lodDeepCb.addEventListener("change", () => opts.onLodDeep(lodDeepCb.checked));

  function syncLodDeepRow(): void {
    lodDeepRow.hidden = lodStreamCb.checked;
  }
  syncLodDeepRow();

  // -- Labels only (mirrors the settings Display row): hides the craft
  // icons (flat and 3D), keeps their text labels; both 3D modes stay out.
  const labelsRow = document.createElement("div");
  labelsRow.className = "settings-row";
  const labelsLabel = document.createElement("label");
  const labelsCb = document.createElement("input");
  labelsCb.type = "checkbox";
  labelsCb.checked = opts.labelsOnlyOn;
  labelsCb.setAttribute("aria-label", LABELS_ONLY_LABEL);
  const labelsText = document.createElement("span");
  labelsText.textContent = LABELS_ONLY_LABEL;
  labelsLabel.append(labelsCb, labelsText);
  labelsLabel.title = LABELS_ONLY_HINT;
  labelsRow.append(labelsLabel);
  labelsCb.addEventListener("change", () => opts.onLabelsOnly(labelsCb.checked));

  // -- World-locked icons (mirrors the settings Display row): constant world
  // size on the flat layer and the 3D bake.
  const worldRow = document.createElement("div");
  worldRow.className = "settings-row";
  const worldLabel = document.createElement("label");
  const worldCb = document.createElement("input");
  worldCb.type = "checkbox";
  worldCb.checked = opts.iconSizeMode === "world";
  worldCb.setAttribute("aria-label", WORLD_LOCK_LABEL);
  const worldText = document.createElement("span");
  worldText.textContent = WORLD_LOCK_LABEL;
  worldLabel.append(worldCb, worldText);
  worldLabel.title = WORLD_LOCK_HINT;
  worldRow.append(worldLabel);
  worldCb.addEventListener("change", () =>
    opts.onIconSizeMode(worldCb.checked ? "world" : "screen"),
  );

  panel.append(bmRow, dateRow, productRow, blendRow, air3dRow, exagAutoRow, exagRow, airMesh3dRow, motionRow, iconScaleRow, lodRow, lodStreamRow, lodDeepRow, labelsRow, worldRow);

  // Mirror main-owned state into the rows without emitting: the change
  // already ran through main's setters, so this is display-only posture.
  function sync(patch: QuickSettingsPatch): void {
    if (patch.basemap !== undefined && isBasemapChoice(patch.basemap) && patch.basemap !== basemap) {
      basemap = patch.basemap;
      bmSel.value = basemap;
      syncSatelliteRows();
      syncBlendRow();
    }
    if (patch.satelliteDate !== undefined) {
      committedDate = patch.satelliteDate;
      dateInput.value = committedDate;
      syncDateLabel();
    }
    if (patch.satelliteProduct !== undefined && isSatProductChoice(patch.satelliteProduct)) {
      productSel.value = patch.satelliteProduct;
    }
    if (patch.patchStaleDate !== undefined) {
      patchStaleDate = patch.patchStaleDate;
      syncPatchStale();
    }
    if (patch.blend !== undefined && !blendLocked) {
      blendInput.value = String(patch.blend);
      blendVal.textContent = `${patch.blend} %`;
    }
    if (patch.air3d !== undefined) air3dCb.checked = patch.air3d;
    if (patch.air3dExag !== undefined) {
      exagAutoCb.checked = patch.air3dExag === "auto";
      if (typeof patch.air3dExag === "number") {
        exagInput.value = String(patch.air3dExag);
        exagVal.textContent = `${patch.air3dExag} ×`;
      }
    }
    if (patch.motion !== undefined) motionInput.checked = patch.motion;
    if (patch.airMesh3d !== undefined) airMesh3dCb.checked = patch.airMesh3d;
    if (patch.iconScale !== undefined) {
      iconScaleInput.value = String(patch.iconScale);
      iconScaleVal.textContent = `${patch.iconScale} %`;
    }
    if (patch.mapLod !== undefined) {
      lodInput.value = String(patch.mapLod);
      lodVal.textContent = lodValueText(patch.mapLod);
    }
    if (patch.lodStream !== undefined) lodStreamCb.checked = patch.lodStream;
    if (patch.lodDeep !== undefined) lodDeepCb.checked = patch.lodDeep;
    syncLodDeepRow();
    if (patch.labelsOnly !== undefined) labelsCb.checked = patch.labelsOnly;
    if (patch.iconSizeMode !== undefined) worldCb.checked = patch.iconSizeMode === "world";
    if (patch.globe !== undefined) globeOn = patch.globe;
    syncAir3dRows();
  }

  return {
    sync,
    setSatelliteDate: (iso) => sync({ satelliteDate: iso }),
    setSatelliteDateHint: (hint) => {
      dateHint = hint;
      syncDateLabel();
    },
    setGlobe: (on) => sync({ globe: on }),
    isOpen: () => opened,
    close: () => {
      cancelLeave();
      setOpen(false);
    },
  };
}
