# Wave 15 contracts survey — 3D aircraft (custom layer) vs the installed stack

Researched 2026-12-02 against the **installed** `node_modules/maplibre-gl@5.24.1`
(`dist/maplibre-gl.js`, minified — 59 physical lines, so anchors are quoted
strings, not line numbers) and `dist/maplibre-gl.d.ts`, style-spec **24.10.0**.
App anchors are `file:line` against the current tree. Highest-value output
first: **§5 lists every spec/research assumption the bundle disproves.**

Spec: `docs/superpowers/specs/2026-12-01-aircraft-3d-design.md`.
Research: `ML_Docs/research/elevation-rendering.md`.

## 1. Custom-layer API in the installed 5.24.1 bundle

### 1.1 What `render(...)` actually receives

The painter's per-layer draw function table has a `custom` entry (bundle,
inside the `draw` object; the whole body quoted — this is the *complete*
options object, verified against d.ts `CustomRenderMethodInput` at
maplibre-gl.d.ts:4901 which matches):

```js
custom:function(e,t,i,o){
  const{isRenderingGlobe:a}=o,            // internal only — NOT passed to the layer
        r=e.context, s=i.implementation,
        n=e.style.projection, l=e.transform,
        c=l.getProjectionDataForCustomLayer(a),
        h={ farZ:l.farZ, nearZ:l.nearZ, fov:l.fov*Math.PI/180,
            modelViewProjectionMatrix:l.modelViewProjectionMatrix,
            projectionMatrix:l.projectionMatrix,
            shaderData:{ variantName:n.shaderVariantName,
              vertexShaderPrelude:`const float PI = 3.141592653589793;\nuniform mat4 u_projection_matrix;\n${n.shaderPreludeCode.vertexSource}`,
              define:n.shaderDefine },
            defaultProjectionData:c },
        u=s.renderingMode?s.renderingMode:"2d";
  if("offscreen"===e.renderPass){ const t=s.prerender;
    t&&(e.setCustomLayerDefaults(), r.setColorMode(e.colorModeForRenderPass()),
        t.call(s,r.gl,h), r.setDirty(), e.setBaseState());
  } else if("translucent"===e.renderPass){
    e.setCustomLayerDefaults(), r.setColorMode(e.colorModeForRenderPass()),
    r.setStencilMode(ui.disabled);
    const t="3d"===u ? e.getDepthModeFor3D() : e.getDepthModeForSublayer(0,ci.ReadOnly);
    r.setDepthMode(t), s.render(r.gl,h), r.setDirty(), e.setBaseState(),
    r.bindFramebuffer.set(null);
  }
}
```

Concretely, `render(gl, options)` gets **exactly**:
`{ farZ, nearZ, fov (radians), modelViewProjectionMatrix, projectionMatrix,
shaderData:{variantName, vertexShaderPrelude, define},
defaultProjectionData }`.

- **No** `sourceData` per-tile array, **no** `isGlobalVelocityIncluded`, **no**
  `isGlobe`/`isRenderingGlobe` flag, **no** `transform`, no `pixelsToTileUnitsFactor`.
  Those are Mapbox-era / v6-era fields; none exist in 5.24.1.
- `render` is called **only in the `translucent` pass** (plus `prerender` in
  the `offscreen` pass when present). The opaque pass (which runs only when
  `!this.renderToTexture`, i.e. no terrain — we never have terrain) skips
  custom layers entirely.
- GL state at entry: `setCustomLayerDefaults()` = unbindVAO, cullFace/
  activeTexture/pixelStoreUnpack(+PremultiplyAlpha,+FlipY) reset to defaults.
  After exit the painter calls `setDirty()` + `setBaseState()` — the layer may
  leave GL state dirty. Blend is `(ONE, ONE_MINUS_SRC_ALPHA)` (premultiplied)
  per the d.ts doc (5106 ff).
- `r.bindFramebuffer.set(null)` after: main framebuffer restored.
- Color-mode note: `colorModeForRenderPass()` at entry.

### 1.2 `shaderData` / the “programVariables story”

- `programVariables`, `getShaderSource`, `prologue` — **0 occurrences in the
  installed bundle.** (Those are v6-era APIs.) 5.24.1 hands you strings and
  nothing else: you compile your own `WebGLProgram` via raw `gl`, cache keyed
  by `shaderData.variantName` + your source.
- `variantName` sources (bundle, projection classes):
  - mercator: `get shaderVariantName(){return qt}` with `qt="mercator"`;
    `shaderDefine` = `""` (empty).
  - globe: `get name(){return "vertical-perspective"}… get shaderVariantName(){return "globe"}
    get shaderDefine(){return "#define GLOBE"} get shaderPreludeCode(){return Zt.projectionGlobe}`.
  - the wrapper Globe projection delegates `shaderVariantName/Define/PreludeCode`
    to `currentProjection` — during the morph the transition projection
    (`vertical-perspective`, `transitionState=1`) is current, and its
    `shaderPreludeCode` is `Zt.projectionGlobe` while `u_projection_transition`
    rides along in `defaultProjectionData.projectionTransition`. So the prelude
    is the globe one for all of the globe side of the morph; `variantName`
    changes exactly once (mercator↔globe) — program cache per `variantName`,
    define per `shaderData.define` (`#define GLOBE`), as the official example does.
- The custom `vertexShaderPrelude` is literally
  `const float PI = 3.141592653589793;\nuniform mat4 u_projection_matrix;\n` +
  variant prelude. It does **not** include a `#version 300 es` header or
  precision qualifiers (MapLibre's own `useProgram` adds `#version 300 es`
  internally — bundle: `…const b=o?o.defines():[]; di(h)&&b.unshift("#version 300 es")…`
  — that path is private). **Our custom shader must add `#version 300 es`
  and its own precision qualifiers.**

#### `projectTileFor3D` — exists, but as GLSL, not JS

`shaderData.projectTileFor3D(pos, elevation)` **does not exist as a JS method**.
`projectTileFor3D` is a **GLSL function defined inside the
`shaderData.vertexShaderPrelude` string**. Quoting the installed bundle verbatim
(shader registry `Zt`, entries `projectionMercator` / `projectionGlobe`):

Mercator variant:
```glsl
float projectLineThickness(float tileY) {return 1.0;}
float projectCircleRadius(float tileY) {return 1.0;}
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {…poles clamp…}
vec4 projectTileWithElevation(vec2 posInTile,float elevation) {
  return u_projection_matrix*vec4(posInTile,elevation,1.0);}
vec4 projectTileFor3D(vec2 posInTile,float elevation) {
  return projectTileWithElevation(posInTile,elevation);}
```

Globe variant (everything a custom shader can call for globe-radial placement):
```glsl
#define GLOBE_RADIUS 6371008.8
uniform highp vec4 u_projection_tile_mercator_coords;
uniform highp vec4 u_projection_clipping_plane;
uniform highp float u_projection_transition;
uniform mat4 u_projection_fallback_matrix;
vec3 globeRotateVector(vec3 vec,vec2 angles) {…}
mat3 globeGetRotationMatrix(vec3 spherePos) {…}
float circumferenceRatioAtTileY(float tileY) {…}
float projectLineThickness(float tileY) {…}
vec3 projectToSphere(vec2 translatedPos,vec2 rawPos) {…}   // mercator 0..1 → unit sphere
vec3 projectToSphere(vec2 posInTile) {return projectToSphere(posInTile,vec2(0.0,0.0));}
float globeComputeClippingZ(vec3 spherePos) {
  return (1.0-(dot(spherePos,u_projection_clipping_plane.xyz)+u_projection_clipping_plane.w));}
vec4 interpolateProjection(vec2 posInTile,vec3 spherePos,float elevation) {
  vec3 elevatedPos=spherePos*(1.0+elevation/GLOBE_RADIUS);      // ← radial meters lift
  vec4 globePosition=u_projection_matrix*vec4(elevatedPos,1.0);
  globePosition.z=globeComputeClippingZ(elevatedPos)*globePosition.w;
  if (u_projection_transition>0.999) {return globePosition;}
  vec4 flatPosition=u_projection_fallback_matrix*vec4(posInTile,elevation,1.0);
  …blend by u_projection_transition…}
vec4 interpolateProjectionFor3D(vec2 posInTile,vec3 spherePos,float elevation) {
  vec3 elevatedPos=spherePos*(1.0+elevation/GLOBE_RADIUS);
  vec4 globePosition=u_projection_matrix*vec4(elevatedPos,1.0);
  if (u_projection_transition>0.999) {return globePosition;}
  vec4 fallbackPosition=u_projection_fallback_matrix*vec4(posInTile,elevation,1.0);
  return mix(fallbackPosition,globePosition,u_projection_transition);}
vec4 projectTile(vec2 posInTile) {return interpolateProjection(posInTile,projectToSphere(posInTile),0.0);}
vec4 projectTile(vec2 posInTile,vec2 rawPos) {…}
vec4 projectTileWithElevation(vec2 posInTile,float elevation) {…}
vec4 projectTileFor3D(vec2 posInTile,float elevation) {
  vec3 spherePos=projectToSphere(posInTile,posInTile);
  return interpolateProjectionFor3D(posInTile,spherePos,elevation);}
```

Semantics: **globe `elevation` = meters above the perfect sphere**
(`GLOBE_RADIUS 6371008.8` = JS-side `t.bD = Op = 6371008.8`, bundle-confirmed).
Mercator `z` = conformal mercator units — but fed through `mainMatrix` (below)
the z-scale is `worldSize/pixelsPerMeter`, i.e. **you can pass meters through
`projectTileFor3D` under both variants** with `defaultProjectionData`
uniforms; that's what the d.ts documents (4984-4998).
`u_projection_matrix` (from `mainMatrix`), `u_projection_fallback_matrix`,
`u_projection_tile_mercator_coords`, `u_projection_transition`,
`u_projection_clipping_plane` are the five uniforms to bind from
`defaultProjectionData` (a `ProjectionData`).
Note: during a morph, `interpolateProjectionFor3D`'s fallback leg interprets
`elevation` as mercator z — a meters-vs-mercator-units inconsistency while
`0 < u_projection_transition < 0.999`. Acceptable (feature is globe-only per
ruling 1); documented here so nobody "fixes" it later.

`verticalTranslate` and `globeMatrix`: **0 occurrences** — do not exist.

#### `defaultProjectionData` construction (bundle)

Mercator transform:
```js
getProjectionDataForCustomLayer(e=!0){
  const i=new t.a3(0,0,0,0,0),                       // OverscaledTileID z/x/y/w = 0
        o=this.getProjectionData({overscaledTileID:i,applyGlobeMatrix:e}),
        a=Pe(i,this.worldSize);
  t.U(a,this._viewProjMatrix,a);                     // viewProj × tilePos(identity tile)
  o.tileMercatorCoords=[0,0,1,1];                    // attrs = whole-world mercator 0..1
  const r=[t.a6,t.a6,this.worldSize/this._helper.pixelsPerMeter];  // [EXTENT, EXTENT, m→world]
  const s=identity(); t.S(s,a,r);                    // scale z by worldSize/pixelsPerMeter
  o.fallbackMatrix=s; o.mainMatrix=s; return o;}
```
Globe-aware wrapper (3D transform):
```js
getProjectionDataForCustomLayer(e=!0){
  const t=this._mercatorTransform.getProjectionDataForCustomLayer(e);
  if(!this.isGlobeRendering) return t;
  const i=this._verticalPerspectiveTransform.getProjectionDataForCustomLayer(e);
  i.fallbackMatrix=t.mainMatrix;                     // ← fallback = the mercator matrix
  return i;}
```
So: attribute coords are **world mercator 0..1** (`tileMercatorCoords
[0,0,1,1]`), z is meters (via the scale), `mainMatrix` is the current
projection's matrix, `fallbackMatrix` the mercator one, `clippingPlane`
present in the globe data (used by `interpolateProjection`, NOT by
`interpolateProjectionFor3D` — the 3D variant relies on the depth buffer,
see §1.3).

### 1.3 `renderingMode:"3d"` — depth, occlusion order, globe occlusion

- Wrapper class (`CustomStyleLayer`, bundle):
  `class Cp extends …{ constructor(t,e){super(t,{},e),
  this.onAdd=t=>{this.implementation.onAdd&&this.implementation.onAdd(t,t.painter.context.gl);},
  this.onRemove=t=>{this.implementation.onRemove&&this.implementation.onRemove(t,t.painter.context.gl);},
  this.implementation=t;}
  is3D(){return "3d"===this.implementation.renderingMode}
  hasOffscreenPass(){return void 0!==this.implementation.prerender}
  recalculate(){}updateTransitions(){}hasTransition(){return !1}
  serialize(){throw new Error("Custom layers cannot be serialized")}}`
- Depth modes (bundle):
  - `getDepthModeFor3D(){return new ci(this.context.gl.LEQUAL,ci.ReadWrite,this.depthRangeFor3D)}`
    with `depthRangeFor3D=[0,1-(order.length+2)*numSublayers*depthEpsilon]`.
    So a `"3d"` custom layer **reads AND writes** the shared depth buffer
    across nearly the full [0,1] range.
  - fill-extrusion (`region-walls`, `hotzone-walls` in this app) draws in the
    translucent pass with the identical `new ci(gl.LEQUAL, ReadWrite,
    depthRangeFor3D)` — 3D custom content and extrusion occlude each other by
    real depth, in painter order.
  - 2D layers: `getDepthModeForSublayer(0, ReadOnly)` (test) — read-only.
- Pass structure (bundle `painter.render`):
  ```js
  this.opaquePassCutoff=1/0;
  for(let e=0;e<s.length;e++) if(this.style._layers[s[e]].is3D()){this.opaquePassCutoff=e;break}
  …
  // translucent pass, bottom→top:
  this.opaquePassEnabledForLayer()||_||(_=!0,
    d.isRenderingGlobe && !this.style.map.terrain && this._renderTilesDepthBuffer());
  ```
  **This is the "occlusion behind the globe comes free" mechanism, and it is
  real.** Once the first `is3D()` layer is reached, on globe without terrain
  the painter draws the visible tile meshes into the **depth buffer**
  (`_renderTilesDepthBuffer` uses the `depth` program — under GLOBE its vertex
  shader is `gl_Position=projectTileFor3D(a_pos,0.0)` — with
  `getDepthModeFor3D()` write enabled). Our 3D lines/quads, drawn later in
  the same pass, LEQUAL-test against the sphere surface → far-side craft are
  depth-rejected. Verified by code reading; in-browser confirmation still owed
  (spec §A keeps that honest).
  Without terrain and without any `is3D()` layer nothing writes depth →
  current behavior unchanged when the toggle is off.
- Corollary (bundle): `getDepthModeForSublayer(e,t,i){if(!this.opaquePassEnabledForLayer())return ci.disabled;…}`
  — 2D layers **after** the first 3D layer render depth-DISABLED: they always
  paint on top of our 3D content (craft-icons/labels stay readable on top;
  sea icons will never be occluded by leader lines — matches today's flat
  stacking).
- `renderToTexture` (the only thing that forces `opaquePassCutoff=0`) exists
  **only when terrain is set** (bundle: created in `setTerrain`, destroyed on
  removal) — not our path.
- `setProjection` does **not** rebuild layers (bundle `Style.setProjection`:
  swaps the projection object only — `_layers`/`_order` untouched, no
  `style.load`). The custom layer survives the morph in-place; only
  `shaderData.variantName` flips (→ program cache) and a full style rebuild
  (basemap swap → `setStyle`/reload) is what loses it.
- `serialize()` throws, **but** `Style._serializeByIds` skips custom layers
  (`"custom"!==t.type&&(e[i]=t.serialize())`), so `map.getStyle()` works and
  simply omits air-3d. A style setStyle round-trip would silently drop it
  (we don't round-trip; the reload path re-adds at `style.load` anyway).

### 1.4 Lifecycle + addLayer validation

- Only `onAdd?(map, gl)`, `prerender?(gl, options)`, `render(gl, options)`,
  `onRemove?(map, gl)` (interface at d.ts:5077-5129, invoked by the `Cp`
  wrapper as quoted above). `onAdd` fires at the end of `Style.addLayer`
  (`r.onAdd&&r.onAdd(this.map)`).
- **`getId`/`isVisible`/`isActive` are NOT called** — 0 bundle occurrences of
  `implementation.isActive|implementation.isVisible|implementation.getId`.
  Those are Mapbox-0.x-era relics; do not implement them (they'd be dead code).
- `Style.addLayer` (bundle, quoted):
  ```js
  addLayer(e,i,o={}){ this._checkLoaded(); const a=e.id;
    if(this.getLayer(a)) return void this.fire(new ErrorEvent(new Error(`Layer "${a}" already exists on this map.`)));
    let r;
    if("custom"===e.type){
      if(Ni(this,t.bX(e)))return;             // custom validation, see below
      r=t.bT(e,this._globalState);            // "custom"===t.type → new Cp(t,e)
    } else { … this._validate(t.F.layer, `layers.${a}`, e, {arrayIndex:-1}, o) … }
    const s=i?this._order.indexOf(i):this._order.length;
    if(i && -1===s) this.fire(new ErrorEvent(new Error(`Cannot add layer "${a}" before non-existing layer "${i}".`)));
    else { this._order.splice(s,0,a); …; this._layers[a]=r; …; r.onAdd&&r.onAdd(this.map); } }
  ```
  Custom validation `t.bX` (bundle, quoted in full):
  ```js
  const e=[], n=t.id;
  void 0===n && e.push({message:`layers.${n}: missing required property "id"`});
  void 0===t.render && e.push({message:`layers.${n}: missing required method "render"`});
  t.renderingMode && "2d"!==t.renderingMode && "3d"!==t.renderingMode &&
    e.push({message:`layers.${n}: property "renderingMode" must be either "2d" or "3d"`});
  ```
  Errors go through `Ni=(e,i)=>t.C(e, i.filter(...))` → `function hs(t,e){…
  t.fire(new ErrorEvent(new Error(r.message))), n=!0 …}` — i.e. **validation
  errors fire map `error` events and the layer is silently not added** (no
  throw). `map.addLayer({type:"custom", id, render, renderingMode:"3d"},
  "craft-icons")` needs **nothing else**; the style-spec validator (`t.F.layer`)
  is skipped entirely for custom layers, and `beforeId` works normally.
- **`validateStyleMin` quirk (tested live against installed style-spec
  24.10.0):** feeding a style containing a custom layer returns
  `layers[1]: missing required property "source"` +
  `layers[1].type: expected one of [fill, line, …], "custom" found`.
  → Our style-validation tests must validate the host style **without**
  air-3d; air-3d's own "validation" = the 3-rule custom check above (assert
  id/render/renderingMode structurally).

### 1.5 Projection helpers / camera-relative question

- Bundle transform getters (quoted):
  `get modelViewProjectionMatrix(){return this._viewProjMatrix}` (mercator) /
  `{return this._globeViewProjMatrixNoCorrection}` (globe) / wrapper delegates
  to `currentTransform`. **World-space** (mercator 0..1 → clip); no
  camera-relative origin trick — same float-precision envelope as native
  layers, fine for our scale. There is **no camera-relative offset bug** to
  work around; coords fed to `projectTile*` are world 0..1 (`tileMercatorCoords
  [0,0,1,1]`) and the matrices translate-by-center internally.
- Public on `map.transform` (all present in bundle and d.ts on `ITransform`):
  - `getMatrixForModel(location, altitude?)` — d.ts:6160; bundle mercator:
    `const o=MercatorCoordinate.fromLngLat(e,i),a=o.meterInMercatorCoordinateUnits(),…
    translate(o.x,o.y,o.z)…scale(-a,a,a)`; globe:
    `rotateY(lng) rotateX(-lat) translate(0,0,1+i/GLOBE_RADIUS) rotateX(π/2) scale(k)`
    — i.e. a model matrix whose z is **meters**; documented "intended to be
    called from custom layers". Alternative to hand-built MVP math.
  - `getProjectionDataForCustomLayer(applyGlobeMatrix)` (d.ts:6164),
    `pixelsPerMeter` (5959), `locationToScreenPoint(lngLat, terrain?)` (6001,
    **surface only** — no altitude parameter), `lngLatToCameraDepth` (6100),
    `isLocationOccluded`, `cameraPosition`, `calculatePosMatrix(tileID)`,
    `clipSpaceToPixelsMatrix` (5940) and `pixelsToClipSpaceMatrix`.
  - **Not present anywhere:** `projectToClipSpace`, `locationToScreenVector`,
    `locationPoint3d`, `useGlobe` (as a transform method). The prompt's/spec's
    guesses `verticalTranslate`/`globeMatrix`: 0 hits (see §5).
- **Elevation-aware lng/lat/alt → screen: no public helper.** For the §B hit
  test, replicate the shader math CPU-side: mercator(x,y) → sphere unit pos
  (`projectToSphere` formula), `×(1+altMeters/6371008.8)`, multiply by
  `defaultProjectionData.mainMatrix` (cache the last one in `render`), then
  `transform.clipSpaceToPixelsMatrix` (bundle-confirmed, exposed) for
  clip→pixels. `transform.modelViewProjectionMatrix` alone is NOT usable for
  an elevated point on globe (it's the no-correction viewProj for surface
  coords); the mainMatrix path mirrors the shader exactly.
- Images: `map.listImages()` = `imageManager.listImages()` =
  `Object.keys(this.images)`; `map.getImage(name)` exists. `styleimagemissing`
  fires when the **renderer needs a missing image** (bundle: `getImage(a)||
  (this.fire(new t.n("styleimagemissing",{id:a})))`) — a demand event, NOT a
  registration event. **There is no “image registered” event.**

## 2. App seams (current shapes)

### 2.1 `src/data/features.ts`

- `CraftFeature.properties` (features.ts:20-31) already carries:
  `id, domain: "air"|"sea", kind, icon, stale, label, sublabel, speed,
  altitude: number|null, heading`. **There is no `air` boolean** — the flag
  is `domain` (line 22/76). `altitude` is already a property (line 83,
  `c.altitude ?? null`).
- Motion rewrite path: `toFeature` line 69
  `const pos = motion !== undefined ? effectivePosition(c, motion.nowMs) : undefined;`
  → line 73 coordinates only; altitude untouched.
- `buildFeatureCollection(crafts, opts)` (89-91) maps **all** crafts (air +
  sea) — no filtering here. The 3D layer's data source can filter
  `domain === "air"` itself from the same collection, or main can pass the
  store array + opts.motion to a second builder.
- Icon names are color-keyed (`base@hex` via `colorFor`, `iconFor` 53-61);
  pack names fall back to keyed family silhouettes when unregistered — the
  atlas UV lookup must key on the same `icon` property string the symbol
  layer consumes.

### 2.2 Layer chain / bottom anchor

- `craft-icons` id: layers.ts:16 (`craftLayerDefs`, defs order =
  craft-icons, craft-labels, craft-sublabels; `addCraftLayers` appends, 81-84).
- Insertion chain: every overlay module inserts with
  `const below = ["craft-icons","craft-labels"].find(id => map.getLayer(id))`
  — trackLayers.ts:75-76, hotzone.ts:66-67, aisTiles.ts:39-40,
  regions.ts:106-116 (regions also accept an explicit `beforeId`).
  `setupStyleLayers` call order (main.ts:664-671): craft → track → hotzone →
  aisTiles → regions. Resulting z-order bottom→top:
  `flight-trail, flight-predicted, flight-dest, hotzone-fill, hotzone-outline,
  hotzone-walls, ais-tile-outline, region-fill, region-outline, region-walls,
  region-preview-fill, region-preview-outline, craft-icons, craft-labels,
  craft-sublabels`. (Note: three fill-extrusion walls layers ride in this
  chain — they share the 3D depth mode, §1.3.)
- Basemap anchor (basemap.ts:187-188):
  `BASE_ANCHOR_LAYER_ID = "craft-icons"; OVERLAY_ANCHOR_IDS =
  ["flight-trail","hotzone-fill","ais-tile-outline","region-fill"];` — raster
  bases anchor under the **lowest overlay present**. air-3d belongs
  `map.addLayer(air3d, "craft-icons")` (directly under craft-icons, above
  region-preview-outline) — **must not** be inserted below `flight-trail`,
  or basemap swaps would bury it; anchoring at "craft-icons" keeps
  basemapAnchor untouched (its first entry flight-trail still present).
- Filter ownership: `buildIconFilter(visible)` (filter.ts) is the ONLY filter
  on all three craft layers (main.ts:904-908, from the filters drawer);
  `applyAir3d` must compose with it — air-hide flip is
  `["all", buildIconFilter(visible), ["!=", ["get","domain"], "air"]]`-style,
  **using `domain`, not `air`** (spec §A's `["get","air"]` filter is wrong —
  §5.1). The visible-set merge single-source rule (main passes live config)
  applies.

### 2.3 Icon registration → atlas hook

- Family/sea: `createKindIconRegistrar` (icons.ts:61-111): `ensure(keys)` →
  `map.hasImage(key)` / `map.addImage(key, tinted ImageData, {pixelRatio:2})`
  (line 77). Raster source size: family SVGs are 24×24 → 48 px data at
  pixelRatio 2 (icons.ts:5,15-16).
- Pack: `createPackIconLoader` (pack-icons.ts:57+): `ensure(names)` →
  `map.addImage(key, data, {pixelRatio:2})` at line 265, fixed 96×96
  `ImageData` (SIZE=96, line 35). Style-reload re-adds via
  `map.on("style.load")` listeners (icons.ts:104-108; pack-icons.ts:302-321)
  — that's the existing "survives style rebuild" idiom to mirror for
  GL resources.
- **No ready/batch events** (see §5.2): both registrars are promise-returning
  `ensure()`; the only events on the table are map `style.load` (re-add) and
  `styleimagemissing` (demand). `refresh()` already `await`s both and holds
  the combined set (`main.ts:340-342`, `lastRegistered` 251) — **that seam is
  the hook**: every successful refresh/rebuild pass ends with a settled
  registered set; the atlas builder can subscribe to a callback fired there
  (one line in main.refresh + onFrame), or diff `map.listImages()` per data
  tick. `getImage(name).data` gives the ImageData (width/height included).
- **Atlas source sizes differ**: pack rasters 96×96, family rasters 48×48
  (sea icons 48-ish too) — the atlas bin must carry per-cell size, and the
  on-screen size differs too (`icon-size` interpolate is symbol-layer-only;
  the custom quad must replicate zoom scaling `0.5@z0 → 1.1@z9` × raster pixel
  ratio itself to land the same glyph size, layers.ts:19).

### 2.4 Click / hover / selection (the paths the hit test must feed)

- `map.on("click","craft-icons")` (main.ts:926-939): early-return
  `if (regionArmed) return;` → `e.features[0].properties.id` →
  `lastPlayFrame?.get(id) ?? store.get(id)` → `panel.show(craft)` +
  `beginTrail(craft)`.
- Catch-all `map.on("click")` (940-947): also `regionArmed` early-return,
  then `map.queryRenderedFeatures(e.point,{layers:["craft-icons"]})`;
  **empty → `panel.hide()` + `clearTrail()`**. ⚠ With 3D on, the air subset
  is filtered out, so this catch-all fires on every visible lifted glyph —
  the 3D screen-space hit test must run inside this handler **before** the
  hide, and hit must short-circuit the hide.
- Hover: `map.on("mouseenter","craft-icons")` / `mouseleave` (948-955) set the
  canvas cursor (`pointer` / `""`), same armed guard. The 3D hover must reuse
  `map.getCanvas().style.cursor` — and yield to the drawer's crosshair
  (regions.ts:233-237 writes the same canvas cursor while armed).
- The drawer (armed-region) early-returns live in the four handlers above +
  `regionArmed` state at main.ts:116-117.

### 2.5 Settings Display group + persistence idiom

- Display group: settings.ts:257-274 — `motionRow` =
  `label > input[type=checkbox] + span`, `change` → `opts.setMotion(checked)`;
  aria-label "Smooth motion". The group is `displayGroup`
  (`settings-group-title` "Display") — the 3D checkbox + exaggeration rows go
  here.
- Slider idiom: `blendRow` (354-404) = label + `input[type=range]` +
  `span.settings-value`, `input` listener with clamp + `blendLocked` guard;
  disabled-state idiom `syncBlendRow()` (398-404): `input.disabled = off`,
  `aria-disabled`, `row.classList.toggle("settings-row-disabled", off)` +
  a lock flag (disabled inputs fire no events in a real browser — the guard
  is deliberate). `syncSatelliteRows` (382-389) is the second instance.
  The globe-only gating of the air3d rows should copy this exact pattern
  (re-sync on projection change — main needs a projection-change callback,
  e.g. listen `map.on("projectiontransition")` or wrap the toggle).
- Persistence: motion-cfg.ts (whole file, 25 lines) is the template:
  `load/save` pair, key `radar.motion`, throwing storage → default, save
  writes `"1"/"0"`. `radar.air3d` (+ exaggeration auto flag + manual value,
  e.g. `radar.air3dExag`) follow this. New small cfg module (or extend) —
  one writer (main), drawer only edits (`motionOn`/`setMotion` opt seam at
  settings.ts:126-127, wired at main.ts:169-177).

### 2.6 Projection toggle + `style.load` guards

- Toggle: `toggleProjection` (controls.ts:87-95) — `isStyleLoaded()` gate,
  one `map.setProjection({type})`, persist, sync. No layers re-add: v5
  in-place morph (file header comment 12-19). **air-3d survives this in the
  layer order** (§1.3); what must happen on toggle is (a) the globe-only
  hide/show of the layer + settings disabled state, and (b) the shader
  variant flips by itself (variantName-keyed program cache).
- Style rebuilds (basemap change → `needsBasemapReload` → `location.reload()`,
  main.ts:213-215; or a future diff-style swap): re-entry point is
  `setupStyleLayers()` (main.ts:664-683) registered on **both** `style.load`
  and `load` (684-685), fully idempotent (every adder guards on
  `map.getLayer`). `applyAir3d(on)` should be callable from
  `setupStyleLayers` (re-add the custom layer if the 3D flag says on) and be
  self-idempotent (`map.getLayer("air-3d")` guard) like every sibling.
- `map.ts` carries the projection on the inline style at creation; the
  OpenFreeMap fallback applies it once post-load (`applyStoredProjection`,
  controls.ts:142-151) — neither needs to know about air-3d beyond the
  style.load re-add.

### 2.7 Motion tick capture point

- `startMotionTick(MOTION_TICK_MS=200, () => refreshRun.request())`
  (main.ts:482-490); `refresh()` (329-369) is the single live builder:
  line 343-346 — `opts` built (motion opt only when `motionOn &&
  !replay.rewound`, 345), `setCraftData(map, buildFeatureCollection(crafts, opts))`
  (346). **Capture seam: hold the result of line 346's
  `buildFeatureCollection` in a module-scope `lastAirFc`-style variable**
  (filter `domain==="air"`) — that is exactly "the last built air feature
  collection with effective positions", rebuilt on every store tick, motion
  tick, color change and rewind flip, because every path funnels through
  `refresh()`.
- `effectivePosition` (motion.ts:19-30) is air-only, excludes onGround, speed
  ≤ 0, heading invalid, freezes at 150 s. Altitude is untouched by motion
  (frozen between fixes — spec §C accepts).

### 2.8 Replay frames

- Playback `onFrame(crafts, t)` (main.ts:377-407) builds features **without**
  the motion opt (line 379, `lastRegistered` reuse) and sets the same
  `craft` source; also stashes `lastPlayFrame` (378) that the click paths
  read. Seek/`timeline.state` (805-829) feeds `store.applySnapshot(crafts)`,
  which flows through `refresh()` as live-shaped data.
  → Capture seam #2: `onFrame` must also push its (non-motion) air features
  to the 3D layer, else playback frames leave stale altitude columns while
  ground symbols move. Playback frames carry full `Craft` incl.
  altitude/verticalRate/onGround (history snapshots spread `{...c}` —
  research §0; verified there).
- `ReplayGate` suppresses live updates while rewound; motion tick is disposed
  around rewind (`syncMotionTick`, called at every gate flip: 597, 697, 731,
  820).

### 2.9 `Craft.altitude` semantics (shared/craft.ts + server/normalize.ts)

- `shared/craft.ts:36-39` — `altitude?: number | null` (**feet**),
  `verticalRate?: number | null` (ft/min), `onGround?: boolean`
  (`onGround: Boolean(on_ground)` — always boolean for OpenSky craft).
- `server/normalize.ts:32` — `const altM = geo_altitude ?? baro_altitude;`
  → line 44 `altitude: altM != null ? Number(altM) * M_TO_FT : null`.
  **Geometric (GNSS) altitude preferred, baro fallback** — spec §F ruling 2's
  "(baro)" wording is imprecise (§5.3). Null when both altitudes are null
  (common for some transponders / on-ground). Sea craft never set it.
- Renderer converts ft → m (÷ 3.28084, `M_TO_FT`). Airborne rule mirrors
  effectivePosition but must NOT inherit its exclusions wholesale — spec §A
  renders null-altitude craft at ground with a 0 stub ("never skipped"),
  which is broader than `effectivePosition`'s speed/heading gate.

## 3. Test harness patterns

- **Closest custom-layer unit-test pattern**: `test/hotzone.test.ts` /
  `test/region-layers.test.ts` — pure defs/data-builder assertions +
  `validateStyleMin` on a host style WITHOUT custom layers + a stub map
  (`region-layers.test.ts:107-120`: `{ getLayer, getSource, addSource,
  addLayer(layer, before?) }` capturing ops). `test/basemap.test.ts:294-310`
  has the op-capture stub (`addLayer:${id}<${beforeId}` strings) — the exact
  pattern for asserting `applyAir3d` add/remove ordering and filter flips.
- **Filter-flip logic** → `test/filter.test.ts` idiom (pure builder → JSON
  expression assertions; also feed it through `validateStyleMin`'s
  expression validation as style-validation.test.ts does).
- **Full-style validation** pattern: `test/style-validation.test.ts` —
  `withBounds(...)` + `expect(validateStyleMin(style)).toEqual([])`.
  **Excludes any custom layer** (§1.4 quirk — verified live).
- **DOM-heavy UI (settings rows)**: `test/settings-drawer.test.ts` FakeEl
  shim (no jsdom; covers classList/checked/value/listeners);
  `test/map-controls.test.ts` for listener-dispatching map stubs;
  `test/motion-cfg.test.ts` for the localStorage load/save matrix.
- **No WebGL in node** (repo rule): program compile / draw / occlusion /
  pick feel stay browser-verified. The custom layer module should therefore
  export the pure parts (vertex/quad builder, hit test, UV atlas math,
  program-source assembly) so `test/air3d.test.ts` covers them without `gl`;
  `render()` self-disable (§D) is testable with a throwing fake gl.
- Style-spec version note: installed style-spec is 24.10.0 (the version the
  bundle resolves); custom-layer acceptance is the 3-rule check in §1.4.

## 4. Proposed task split (disjoint file ownership)

Shared contract (agree FIRST, in T1's module, T2/T3 import it): the
`air3d` public surface —
`createAir3dLayer(opts): CustomLayerInterface`, `setAir3dData(layer, crafts|features, nowMs?)`,
`applyAir3d(map, on)` semantics, `hitTestAir3d(layer, point): string | null`,
cfg keys/types.

- **T1 — engine** (owns, exclusively):
  - `src/map/air3d.ts` (new): custom layer object
    (`type:"custom"`, `renderingMode:"3d"`), program cache keyed by
    `shaderData.variantName`, uniform plumbing from `defaultProjectionData`,
    typed-array buffers (world mercator x,y + elevation m attrs), leader-line
    LINES draw + atlas TRIANGLES draw, self-disable on `render` throw,
    `map.triggerRepaint` posture, **and the pure helpers** (buffer builder,
    atlas UV packer, `hitTest` taking {point, mainMatrix cached-in-render,
    clipSpaceToPixelsMatrix, radius, craft list with altitude+heading}).
  - `src/data/air3d-cfg.ts` (new): `radar.air3d`, exaggeration auto+value
    (motion-cfg.ts posture).
  - Must NOT touch: main.ts, settings.ts, features.ts, layers.ts, icons.ts,
    pack-icons.ts, tests outside its own new test files.
- **T2 — wiring** (owns, exclusively):
  - `src/main.ts` (the only shared-feeling file; T1's module must not be
    edited by T2 — if the seam is wrong, comment + open item): capture last
    air FC in `refresh()` (~line 346) and `onFrame` (~379); `applyAir3d(on)`
    (add/remove `air-3d` at beforeId `"craft-icons"` + compose the
    craft-icons/labels filter flip with `buildIconFilter(visible)`);
    re-apply in `setupStyleLayers()`; globe gating via projection events +
    disabled-state push to settings; click/hover hit-test integration in the
    four handlers (926-955) incl. suppressing the catch-all hide; boot-load
    cfg.
  - `src/ui/settings.ts`: "3D altitude view" checkbox + Auto-exaggeration
    checkbox + manual slider in the existing Display group, disabled-state
    per the blend-row idiom.
  - Must NOT touch: air3d.ts internals, features.ts, layers.ts.
- **T3 — tests + docs** (owns, exclusively):
  - `test/air3d.test.ts` (builders incl. null-altitude/sea-exclusion/UVs,
    hit test with synthetic MVP + tie-break/radius, cfg matrix, applyAir3d
    op-capture stub, filter composition), `test/air3d-wiring.test.ts`
    (settings drawer rows + disabled matrix on the FakeEl shim), extend
    `test/style-validation.test.ts` only via its OWN new cases (host style
    unchanged; custom layer validated structurally).
  - `ML_Docs/research/w15-*.md` notes + `AGENTS.md` section update at the end.
  - Must NOT touch any `src/` file (files bugs back to T1/T2 as tickets).
- Merge order: T1 merges first (nothing imports it yet), T2 second, T3
  adapts. The gate (`npm test` → `typecheck` → `build`) runs per merge.

## 5. Spec/research assumptions the bundle (or code) disproves ⚠

1. **`["get","air"]` filter (spec §A) is wrong** — features carry
   `domain:"air"|"sea"` (features.ts:22). Use `["!=",["get","domain"],"air"]`,
   composed with `buildIconFilter(visible)` (single filter per layer, single
   writer at main.ts:904-908).
2. **"icon/pack registrars already emit ready events — hook, don't patch"
   (spec §A) is false as stated** — both registrars expose promise-returning
   `ensure()` and `style.load` re-add listeners only; no registration event
   exists (and maplibre's `styleimagemissing` is the inverse). Honest hook:
   the settled-registered-set seam in `refresh()`/`onFrame`, or a per-tick
   `map.listImages()` diff. Either is a ~1-line app hook, no maplibre patch.
3. **Altitude is geo-preferred (GNSS) with baro fallback, in FEET**
   (`normalize.ts:32,44`), not "baro" (spec §F ruling 2). Ruling intent
   stands (only one number); wording fixed.
4. **`render()` options are smaller than the prompt/d.ts-era field list**:
   no `sourceData`, no `isGlobe`/`isRenderingGlobe`, no `isGlobalVelocityIncluded`,
   no `programVariables`/`getShaderSource`/`prologue` (v6-era). `projectTileFor3D`
   is GLSL in `shaderData.vertexShaderPrelude`, not a JS method; `verticalTranslate`
   and `globeMatrix` do not exist at all.
5. **The custom shader must carry its own `#version 300 es` + precision** —
   `shaderData.vertexShaderPrelude` provides only PI + `u_projection_matrix`
   + the variant prelude; MapLibre's version-header insertion is private.
6. **`map.getStyle()` silently drops custom layers** (`serialize()` throws but
   `_serializeByIds` skips custom) — fine for us, but any style round-trip
   "feature" would eat the layer; keep the `setupStyleLayers` re-add guard.
7. **`getId`/`isVisible`/`isActive` are never called in 5.24.1** — legacy
   interface items; do not implement.
8. **Globe occlusion IS free — but only because the painter runs a one-shot
   `_renderTilesDepthBuffer()` (tile-surface depth prepass) the moment the
   first `is3D()` layer is reached (no-terrain globe).** It is not a general
   depth pass; do not assume it re-runs per layer or works with pitch tricks
   without browser confirmation. Also: 2D layers AFTER the 3D layer become
   depth-disabled (`opaquePassCutoff`) — expected here (labels must stay on
   top) but means the 3D layer never occludes craft-icons/labels.
9. **`validateStyleMin` rejects `type:"custom"`** (style-spec 24.10.0, tested
   live) — the style-validation test pattern must exclude air-3d; runtime
   addLayer validation for custom is the 3-rule check (id, render,
   renderingMode ∈ {2d,3d}), errors fire `error` events, layer silently not
   added on failure (no throw — wrap with own guard if applyAir3d must know).
10. **No elevation-aware public screen projection.** `transform.locationToScreenPoint`
    is surface-only; hit test must replicate `projectToSphere`×(1+alt/R)×mainMatrix
    on CPU (or use `getMatrixForModel(lngLat, altMeters)` with the right
    clip matrix), then `transform.clipSpaceToPixelsMatrix`.
11. **Atlas source rasters are two sizes** (pack 96 px, family/sea 48 px
    @pixelRatio 2) and symbol `icon-size` zoom-interpolation does not apply
    to custom quads — the atlas/quad builder owns size parity (layers.ts:19
    curve) itself.
12. MVP is world-space (no camera-relative pitfall), `tileMercatorCoords =
    [0,0,1,1]`; but during the morph the 3D prelude's mercator leg treats
    `elevation` as mercator units while the globe leg takes meters — visible
    only mid-morph, acceptable, documented (§1.2).
13. Spec §A says the layer sits "between the overlay rects and craft-icons":
    correct anchor is beforeId `"craft-icons"`; it must stay above
    `flight-trail` or it breaks the basemap bottom-anchor invariant
    (basemap.ts:179-188). Also `hotzone-walls`/`region-walls`
    (fill-extrusion, 50 km) share the 3D depth buffer — leader lines can be
    depth-occluded by section walls at high exaggeration (physically honest,
    note in PR).
