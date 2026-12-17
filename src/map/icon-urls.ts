import narrowbody from "../assets/icons/narrowbody.svg";
import widebody from "../assets/icons/widebody.svg";
import turboprop from "../assets/icons/turboprop.svg";
import bizjet from "../assets/icons/bizjet.svg";
import bizheli from "../assets/icons/bizheli.svg";
import piston from "../assets/icons/piston.svg";
import heli from "../assets/icons/heli.svg";
import fighter from "../assets/icons/fighter.svg";
import attack from "../assets/icons/attack.svg";
import transport from "../assets/icons/transport.svg";
import tanker_air from "../assets/icons/tanker_air.svg";
import isr from "../assets/icons/isr.svg";
import milheli from "../assets/icons/milheli.svg";
import cargo from "../assets/icons/cargo.svg";
import tanker from "../assets/icons/tanker.svg";
import passenger from "../assets/icons/passenger.svg";
import military_vessel from "../assets/icons/military_vessel.svg";
import fishing from "../assets/icons/fishing.svg";
import sailing from "../assets/icons/sailing.svg";
import pleasure from "../assets/icons/pleasure.svg";
import tug_work from "../assets/icons/tug_work.svg";
import service from "../assets/icons/service.svg";
import other from "../assets/icons/other.svg";

// Sea craft art, 1:1 with kind (the eager set the server icon registry
// lists and the kind registrar rasterizes). Air craft render procedurally
// (src/map/airframes-icons.ts); the family SVGs below stay only as that
// loader's emergency net.
export const ICON_URLS: Record<string, string> = {
  cargo,
  tanker,
  passenger,
  military_vessel,
  fishing,
  sailing,
  pleasure,
  tug_work,
  service,
  other,
};

// Emergency hand-replacement art only — the runtime never loads these;
// aircraft render through the procedural loader, whose fallback is the
// kind's af:<family> procedural raster (a spec exists for all 13 families).
export const FAMILY_SVG_URLS: Record<string, string> = {
  narrowbody,
  widebody,
  turboprop,
  bizjet,
  bizheli,
  piston,
  heli,
  fighter,
  attack,
  transport,
  tanker_air,
  isr,
  milheli,
};

export const ICON_NAMES: string[] = Object.keys(ICON_URLS);
