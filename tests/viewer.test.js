/*
 * Ordered page scenario against fake MapLibre. Await subtests because modules share
 * state: boot, interact before style readiness, then exercise overlays.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { captureWarnings, installBrowser, load, REPO, settle } from "./helpers/browser.js";

/*
 * The two-year fixture has missing combinations and a style for only the newer
 * year, exercising disabled controls and older-year fallback. store-catalog.test.js
 * covers the published catalog fixture.
 */
const CATALOG = {
  "http://localhost/tiles/mosaics/collection.json": path.join(REPO, "tests", "fixtures", "two-years", "collection.json"),
  "http://localhost/tiles/mosaics/style.json": path.join(REPO, "tests", "fixtures", "two-years", "style.json"),
  "http://localhost/tiles/mosaics/2022/item.json": path.join(REPO, "tests", "fixtures", "two-years", "item-2022.json"),
  "http://localhost/tiles/mosaics/2023/item.json": path.join(REPO, "tests", "fixtures", "two-years", "item-2023.json"),
  "data/inventories.json": path.join(REPO, "data", "inventories.json"),
};

const glaceLayers = (map) => [...map.layers.keys()].filter((id) => id.startsWith("glace-"));
const visible = (map, id) => map.getLayer(id)?.layout?.visibility === "visible";

test("the viewer", async (t) => {
  const page = installBrowser({ files: CATALOG });
  const { el, change, input } = page;

  await load("js/app.js");
  const { map } = page;
  // While the catalog loads, the panel says so in place of its controls, whose
  // placeholders keep it at its loaded size; the legend's title says so too.
  // Nothing over the map repeats it.
  const busy = () => el("raster-controls").getAttribute("aria-busy") === "true";
  assert.equal(busy(), true, "loading before the catalog");
  assert.equal(el("legend").getAttribute("aria-busy"), "true", "and so is the legend");
  assert.equal(el("raster-controls").hidden, false, "the placeholders hold the space");
  assert.equal(el("raster-loading").textContent, "Loading layers…");
  assert.equal(el("selection-summary").textContent, "Loading layers…");
  assert.equal(el("status").hidden, true);
  assert.equal(el("quantity-row").hidden, false, "QA rows are expected until known absent");
  await settle();
  assert.equal(busy(), false, "the controls once it has loaded");
  assert.equal(el("legend").hasAttribute("aria-busy"), false);

  await t.test("a wide viewport opens with the panel expanded", async () => {
    assert.equal(el("panel-shell").classList.contains("expanded"), true);
    assert.equal(el("panel-body").hasAttribute("inert"), false);
    assert.equal(el("sheet-handle").getAttribute("aria-expanded"), "true");
  });

  await t.test("the controls are three tabs, Layers first", async () => {
    const selected = (id) => el(id).getAttribute("aria-selected") === "true";
    assert.equal(selected("tab-layers"), true);
    assert.equal(el("raster-controls").hidden, false);
    assert.equal(el("inventories-section").hidden, true);
    assert.equal(el("extras").hidden, true);
    assert.equal(el("panel").querySelectorAll("details").length, 0, "nothing collapses any more");

    el("tab-map").click();
    assert.equal(selected("tab-map"), true);
    assert.equal(el("extras").hidden, false);
    assert.equal(el("raster-controls").hidden, true);
    el("tab-layers").click();
  });

  await t.test("the scale bar and the credits share one status line at the bottom right", () => {
    const isA = (cls) => (c) => c instanceof globalThis.maplibregl[cls];
    assert.equal(map.controls.find(isA("ScaleControl")), undefined);
    assert.equal(map.controls.find(isA("AttributionControl")), undefined);
    const line = page.control(".status-line");
    assert.ok(line.querySelector(".scale-bar") && line.querySelector(".credits"));
    const status = map.controls.find((c) => c.container === line);
    assert.equal(map.positions.get(status), "bottom-right");
    assert.match(line.textContent, /Basemap:©\u00a0OpenStreetMap contributors, Protomaps/);
  });

  await t.test("rotating onto a narrow screen lowers it to the compact sheet", async () => {
    page.setNarrow(true);
    assert.equal(el("panel-shell").classList.contains("expanded"), false, "the new width's default wins");
    page.setNarrow(false);
    assert.ok(el("panel-shell").classList.contains("expanded"));
  });

  await t.test("the style asks for a globe that flattens as you zoom in", async () => {
    // The bare `globe` type is a zoom interpolation, not a permanent globe:
    // MapLibre expands it to vertical-perspective at z11 and mercator at z12.
    assert.deepEqual(map.options.style.projection, { type: "globe" });
    assert.ok(map.options.zoom < 11, "the opening view is inside the round part");
  });

  await t.test("MapLibre draws the atmosphere around the globe", async () => {
    assert.equal(map.options.style.sky["atmosphere-blend"], 0.5);
  });

  await t.test("controls answer before the style has loaded", async () => {
    assert.equal(map.getLayer("hillshade"), undefined, "terrain is not fetched up front");

    change(el("hillshade"), true);
    change(el("grid"), true);
    change(el("basemap"), false);
    await settle();

    // The panel updates at once; only the map waits.
    assert.equal(el("hillshade-strength-row").hidden, false);
    assert.ok(
      !map.calls.some((call) => call.startsWith("+")),
      `nothing added to the map yet, got: ${map.calls.join(", ")}`,
    );
  });

  await t.test("ticks made during loading are honoured when the style arrives", async () => {
    map.fire("style.load");
    await settle();
    map.settle();

    assert.ok(map.getLayer("hillshade"), "hillshade created from the early tick");
    assert.ok(visible(map, "hillshade"));
    assert.ok(map.getLayer("grid-fill") && map.getLayer("grid-line"), "grid created");
    assert.equal(map.getLayer("places").layout.visibility, "none", "basemap labels hidden");
    assert.equal(el("status").hidden, true, "loading messages cleared");
  });

  await t.test("only the selected raster is created", async () => {
    // The head of each axis decides product and polarization; newest year wins.
    assert.deepEqual(glaceLayers(map), ["glace-coh12_vv-2023"]);
    assert.ok(visible(map, "glace-coh12_vv-2023"));
    assert.equal(el("year-value").textContent, "2023");
    assert.equal(el("selection-summary").textContent, "Coherence · VV · 2023", "the legend's title");
    assert.equal(el("year").getAttribute("aria-valuetext"), "2023", "the slider speaks the year, not its index");
  });

  await t.test("the panel opens on VV, and names the products in words", async () => {
    const faces = (id) => [...el(id).children].map((b) => b.textContent);
    assert.deepEqual(faces("product"), ["Coherence", "Backscatter"]);
    // The catalog's own spelling stays on the button, so nothing downstream has
    // to translate back.
    assert.deepEqual(
      [...el("product").children].map((b) => b.dataset.value),
      ["COH12", "RTC"],
    );

    assert.deepEqual(faces("pol"), ["VV", "VH", "RGB"], "VV is the left-hand button");
    const checked = (id) =>
      [...el(id).children].find((b) => b.getAttribute("aria-checked") === "true");
    assert.equal(checked("pol").dataset.value, "VV", "and the one selected");
    assert.equal(checked("product").dataset.value, "COH12");
  });

  await t.test("a catalog with no QA rasters shows no quantity row", async () => {
    // The fixture publishes none, as any build before them does. One button is
    // not a choice, so the row hides itself rather than standing there inert.
    assert.equal(el("quantity-row").hidden, true);
    assert.deepEqual([...el("quantity").children].map((b) => b.dataset.value), [""]);
  });

  await t.test("the description sits under the ramp and says what the layer is", async () => {
    assert.deepEqual(
      [...el("layer-info").children].map((line) => line.textContent),
      ["Coherence composite", "12-day baseline", "Local resolution weighted"],
    );
    // Under the color ramp rather than in a footer: it describes what the
    // controls above it just selected.
    assert.ok(el("raster-controls").contains(el("layer-info")));
    assert.ok(
      el("legend").compareDocumentPosition(el("layer-info")) &
        page.window.Node.DOCUMENT_POSITION_FOLLOWING,
      "and after the legend, not before it",
    );
  });

  await t.test("the scale names its color map instead of crediting it", async () => {
    assert.equal(el("cmap").textContent, "color map lipari");
    assert.equal(el("legend-credit"), null);
  });

  await t.test("the map options live in the Map tab", async () => {
    // The toggles moved inside it, and still work from there.
    assert.ok(el("extras").contains(el("hillshade-row")));
    assert.ok(el("extras").contains(el("grid")));
    assert.ok(el("extras").contains(el("basemap")));
    assert.ok(el("extras").contains(el("basemap-style")));
  });

  await t.test("the dark flavor's labels are lifted through the flavor, not patched after", async () => {
    // The generator reads label colors from the flavor it is handed, so the
    // override reaches every text layer with the generator's own 1 px halo —
    // a wider, blurred one drew a gray ring around small labels.
    for (const id of ["places", "roads_label"]) {
      const { paint } = map.getLayer(id);
      assert.equal(paint["text-color"], "#f8fafc", `${id} face`);
      assert.equal(paint["text-halo-color"], "#000000", `${id} halo`);
      assert.equal(paint["text-halo-width"], 1, `${id} keeps the generator's halo width`);
      assert.equal(paint["text-halo-blur"], undefined, `${id} is not blurred`);
    }
  });

  await t.test("Imagery replaces the vector fills but keeps labels independent", async () => {
    const buttons = [...el("basemap-style").children];
    assert.deepEqual(
      buttons.map((button) => button.textContent),
      ["Standard", "Imagery"],
    );
    assert.equal(buttons[0].getAttribute("aria-checked"), "true");
    assert.equal(map.getSource("world-imagery"), undefined, "imagery is lazy");

    buttons[1].click();
    await settle();
    const source = map.getSource("world-imagery");
    assert.deepEqual(source.tiles, [
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    ]);
    assert.equal(source.type, "raster");
    assert.equal(source.attribution, undefined, "the status line credits Esri's sources in view");
    map.fire("styledata", { dataType: "style" });
    assert.match(page.control(".status-line").textContent, /Imagery:Powered by Esri/);
    assert.ok(visible(map, "world-imagery"));
    assert.equal(map.getSky()["atmosphere-blend"], 0.8, "a stronger atmosphere over imagery");
    assert.equal(map.getLayer("earth").layout.visibility, "none");
    assert.equal(map.getLayer("water").layout.visibility, "none");
    assert.equal(map.getLayer("places").layout.visibility, "none", "the label toggle still wins");
    assert.ok(map.indexOf("world-imagery") < map.indexOf("glace-coh12_vv-2023"));

    change(el("basemap"), true);
    await settle();
    assert.equal(map.getLayer("places").layout.visibility, "visible", "labels overlay imagery");

    assert.equal(map.getLayer("places").paint["text-halo-width"], 1, "labels are not repainted over imagery");

    buttons[0].click();
    await settle();
    assert.equal(map.getLayer("world-imagery").layout.visibility, "none");
    assert.equal(map.getLayer("earth").layout.visibility, "visible");
    assert.equal(map.getLayer("water").layout.visibility, "visible");
    assert.equal(map.getSky()["atmosphere-blend"], 0.5, "a fainter one over the vector basemap");
  });

  await t.test("each layer credits the source it is actually drawing", async () => {
    /* Two sources declare none of their own — the GLACE archives and the DEM —
     * because each publishes its credit and a spec-level string would override
     * it. The fake map does no fetching, so what is assertable is that the page
     * leaves the field alone, and that the credit still appears conditionally:
     * MapLibre keys that on the source, not on where the string came from. */
    assert.equal(map.getSource("glace-coh12_vv-2023").attribution, undefined);
    assert.equal(map.getSource("terrain").attribution, undefined);
    assert.equal(map.getSource("terrain").url, "https://tiles.mapterhorn.com/tilejson.json");
    assert.match(
      el("hillshade-row").querySelector("button.credit").getAttribute("aria-label"),
      /Mapterhorn/,
      "and the panel credits the DEM from configuration either way",
    );

    // These two ride in one string so the length sort cannot scatter them.
    const basemap = map.getSource("protomaps").attribution;
    assert.match(basemap, /openstreetmap\.org\/copyright.*OpenStreetMap contributors/);
    assert.ok(
      basemap.indexOf("OpenStreetMap") < basemap.indexOf("Protomaps"),
      "OpenStreetMap, then Protomaps",
    );
  });

  await t.test("the renderer is credited by the status line, not by a basemap", async () => {
    /* A source is handed its attribution only once its TileJSON resolves, so
     * every credit riding on one is conditional on that request — which is why
     * the renderer's cannot. It is drawing whether the basemap loaded, failed,
     * or was swapped for the imagery. */
    const renderer = [...page.control(".status-line").querySelectorAll("a")].find((a) => a.textContent === "MapLibre");
    assert.equal(renderer.href, "https://maplibre.org/");
    assert.doesNotMatch(map.getSource("protomaps").attribution, /maplibre\.org/, "the basemap does not repeat it");
  });

  await t.test("data draws under the hillshade, and both under the labels", async () => {
    assert.ok(map.indexOf("glace-coh12_vv-2023") < map.indexOf("hillshade"));
    assert.ok(map.indexOf("hillshade") < map.indexOf("places"));
    // The grid was ticked before the style loaded, so it was created before the
    // hillshade; it still has to end up above it and below the labels.
    assert.ok(map.indexOf("hillshade") < map.indexOf("grid-fill"), "overlays sit above relief");
    assert.ok(map.indexOf("grid-line") < map.indexOf("places"), "and under the basemap labels");
  });

  await t.test("the view opens on the configured default rather than the data's own bounds", async () => {
    assert.deepEqual(map.options.center, [8.03, 46.51]);
    assert.equal(map.options.zoom, 10);
    assert.equal(map.options.minZoom, 1, "and cannot zoom out past a whole earth");
  });

  await t.test("the tile grid explains itself in an info box", async () => {
    const info = el("grid-row").querySelector(".credit");
    assert.equal(info.getAttribute("aria-label"), "Catalog tile grid: what it shows");
    info.click();
    const box = page.window.document.getElementById("popover");
    assert.match(box.textContent, /Randolph Glacier Inventory/);
    assert.equal(box.querySelector("a").href, "https://en.wikipedia.org/wiki/Military_Grid_Reference_System");
    info.click();
  });

  await t.test("the about dialog names the catalog's years and closes again", async () => {
    const about = el("about");
    assert.equal(el("about-years").textContent, "from 2022 to 2023");
    // The Copernicus notice for modified data names the years it covers.
    assert.equal(el("about-credit-years").textContent, "2022–2023");
    // One button ends the scrolling controls, after whichever tab is open.
    assert.equal(el("panel-body").lastElementChild, el("about-open"));
    el("about-open").click();
    assert.equal(about.open, true);
    assert.equal(page.window.document.activeElement, about.querySelector(".close"));
    about.querySelector(".close").click();
    assert.equal(about.open, false);
  });

  await t.test("the home button shows only while the catalog is out of view", async () => {
    const home = el("home");
    const shown = () => !home.hidden;
    assert.equal(home.textContent, "Back to the Alps", "a button on the map, in words");
    assert.equal(shown(), false, "over Aletsch");

    const { center, zoom } = map;
    map.center = { lng: -100, lat: 40 };
    map.fire("moveend");
    assert.equal(shown(), true, "panned off the catalog's extent");
    map.center = center;
    map.zoom = 3;
    map.fire("moveend");
    assert.equal(shown(), true, "zoomed out past the rasters");

    home.click();
    assert.deepEqual([map.center, map.zoom], [{ lng: 9.548, lat: 46.01 }, 6.64], "the overview");
    assert.equal(shown(), false);
    Object.assign(map, { center, zoom });
  });

  await t.test("changing product adds the new raster and hides the old", async () => {
    el("product").querySelector('[data-value="RTC"]').click();
    await settle();

    const added = glaceLayers(map);
    assert.equal(added.length, 2, "the previous layer is kept for instant scrubbing");
    assert.deepEqual(added.filter((id) => visible(map, id)), ["glace-rtc_vv-2023"]);
  });

  await t.test("opacity applies to the visible raster", async () => {
    input(el("opacity"), "40");
    await settle();
    assert.equal(map.getLayer("glace-rtc_vv-2023").paint["color-relief-opacity"], 0.4);
    assert.equal(el("opacity-value").textContent, "40%");
    assert.equal(el("opacity").style.getPropertyValue("--fill"), "40%", "the track fills to the knob");
  });

  await t.test("a new layer inherits the current opacity", async () => {
    el("pol").querySelector('[data-value="VH"]').click();
    await settle();
    assert.equal(map.getLayer("glace-rtc_vh-2023").paint["color-relief-opacity"], 0.4);
  });

  await t.test("a year with no archive for this combination is reported", async () => {
    // RTC/VH exists only in 2023; scrubbing back must say so rather than throw.
    input(el("year"), "0");
    await settle();

    assert.equal(el("year-value").textContent, "2022");
    assert.equal(el("year").style.getPropertyValue("--fill"), "0%");
    assert.equal(el("legend-note").textContent, "No Backscatter VH layer for 2022");
    assert.equal(el("layer-info").textContent, "");
    assert.equal(
      glaceLayers(map).filter((id) => visible(map, id)).length,
      0,
      "the previous layer is hidden rather than left showing the wrong year",
    );
  });

  await t.test("a product that does have that year stays selectable", async () => {
    const button = (node, value) => el(node).querySelector(`[data-value="${value}"]`);
    assert.equal(button("product", "COH12").disabled, false, "COH12 VH 2022 exists");
    assert.equal(button("pol", "VH").disabled, false, "the current choice is never disabled");

    button("product", "COH12").click();
    await settle();
    assert.deepEqual(glaceLayers(map).filter((id) => visible(map, id)), ["glace-coh12_vh-2022"]);
    assert.equal(el("status").hidden, true, "the message clears once a layer exists again");

    /* And now RTC is the one with nothing for this year. That is a gap in the
     * data rather than a combination that cannot exist, so the click is refused
     * outright — there is no other row to move that would rescue it, and moving
     * the year is the reader's call. */
    assert.equal(button("product", "RTC").disabled, true, "RTC VH 2022 was never built");
    assert.equal(button("product", "RTC").hasAttribute("aria-disabled"), false);
  });

  await t.test("the strength slider drives the shadow and highlight alpha", async () => {
    const paint = () => map.getLayer("hillshade").paint;
    // The slider's markup and the module start at the same strength.
    assert.equal(el("hillshade-strength").value, "50");
    assert.equal(el("hillshade-strength-value").textContent, "50%");
    assert.deepEqual(new Set(paint()["hillshade-shadow-color"]), new Set(["rgba(0, 0, 0, 0.500)"]));
    assert.deepEqual(new Set(paint()["hillshade-highlight-color"]), new Set(["rgba(255, 255, 255, 0.250)"]));
    input(el("hillshade-strength"), "20");
    await settle();
    assert.deepEqual(new Set(paint()["hillshade-shadow-color"]), new Set(["rgba(0, 0, 0, 0.200)"]));
    assert.deepEqual(new Set(paint()["hillshade-highlight-color"]), new Set(["rgba(255, 255, 255, 0.100)"]));
    assert.equal(el("hillshade-strength-value").textContent, "20%");
  });

  await t.test("one shadow and one highlight per light", async () => {
    const paint = map.getLayer("hillshade").paint;
    const lights = paint["hillshade-illumination-direction"].length;
    for (const property of ["illumination-altitude", "shadow-color", "highlight-color"]) {
      assert.equal(paint[`hillshade-${property}`].length, lights, property);
    }
  });

  await t.test("the shading is neutral, so the color ramp keeps its hue", async () => {
    // A hue of its own would shift the color map underneath it — a brown
    // shadow over cmc.lipari is no longer cmc.lipari.
    const gray = /^(#(?:0{6}|F{6})|rgba\((\d+), \2, \2, [\d.]+\))$/i;
    for (const property of ["shadow", "highlight"]) {
      for (const color of map.getLayer("hillshade").paint[`hillshade-${property}-color`]) {
        assert.match(color, gray, `${property} is off-gray: ${color}`);
      }
    }
  });

  await t.test("3D tilts the camera and drapes the map over the shared DEM", async () => {
    const threeD = page.control(".three-d");
    assert.equal(threeD.textContent, "3D", "a toggle keeps its name");
    assert.equal(threeD.getAttribute("aria-label"), "3D terrain");
    assert.equal(threeD.getAttribute("aria-pressed"), "false");
    assert.equal(map.getTerrain(), null);

    threeD.click();
    await settle();
    assert.deepEqual(map.getTerrain(), { source: "terrain", exaggeration: 1 });
    assert.equal(map.pitch, 60, "enabling 3D slants the view");
    assert.equal(threeD.textContent, "3D");
    assert.equal(threeD.getAttribute("aria-pressed"), "true");

    threeD.click();
    await settle();
    assert.equal(map.getTerrain(), null);
    assert.equal(map.pitch, 0, "disabling reverts to the overhead view");
    assert.equal(threeD.getAttribute("aria-pressed"), "false");
    assert.ok(map.getSource("terrain"), "the DEM stays for the hillshade");
  });

  await t.test("unticking the hillshade hides it rather than tearing it down", async () => {
    change(el("hillshade"), false);
    await settle();
    assert.equal(map.getLayer("hillshade").layout.visibility, "none");
    assert.ok(map.getSource("terrain"), "the terrain source is kept for the next tick");
  });

  await t.test("the inventory list is built from the index", async () => {
    assert.equal(el("inventories").children.length, 5);
    assert.equal(el("tab-inventories").hidden, false);
    assert.ok(el("inv-sgi2023"), "each row is keyed by inventory id");
  });

  await t.test("an inventory loads on first tick", async () => {
    change(el("inv-sgi2023"), true);
    await settle();
    assert.ok(map.getSource("inv-sgi2023"));
    /* Its archive has no credit of its own, so the source names the inventory's. */
    assert.equal(map.getSource("inv-sgi2023").attribution, "Glacier Monitoring Switzerland (GLAMOS)");
    assert.ok(map.getLayer("inv-line-sgi2023-casing") && map.getLayer("inv-line-sgi2023"));
    // Added last of all, and still under the labels rather than on top of them.
    assert.ok(map.indexOf("inv-line-sgi2023") < map.indexOf("places"));
    assert.ok(map.indexOf("inv-line-sgi2023-casing") < map.indexOf("inv-line-sgi2023"));
    assert.ok(map.indexOf("hillshade") < map.indexOf("inv-line-sgi2023-casing"));

    assert.ok(el("status").textContent.includes("Swiss Glacier Inventory 2023"));
    map.settle();
    assert.equal(el("status").hidden, true, "the message clears when the source loads");
  });

  await t.test("the swatch picks an outline color, now or for when the layer is added", async () => {
    const swatch = (id) => el(`inv-${id}`).parentElement.querySelector(".swatch");
    const palette = () => page.window.document.querySelector(".palette-popover");
    const chip = (color) => palette().querySelector(`[data-value="${color}"]`);
    // A swatch in a hidden tab cannot take focus back.
    el("tab-inventories").click();

    assert.equal(palette(), null);
    swatch("sgi2023").dispatchEvent(new page.window.Event("mouseenter"));
    swatch("sgi2023").dispatchEvent(new page.window.Event("focus"));
    assert.equal(palette(), null, "only a click opens it");

    swatch("sgi2023").click();
    // In the body, like the credit popover, so it can reach past the panel.
    assert.equal(palette().parentElement, page.window.document.body);
    assert.equal(palette().children.length, 9);
    assert.ok(swatch("sgi2023").classList.contains("popover-open"), "the box stays while open");
    assert.equal(page.window.document.activeElement, chip("#ff7f00"), "focus lands on the current color");
    assert.equal(chip("#ff7f00").getAttribute("aria-label"), "Orange", "named, not read out as a code");
    swatch("sgi2023").click();
    assert.equal(palette(), null, "a second click closes it");

    swatch("sgi2023").click();
    page.window.document.body.dispatchEvent(new page.window.Event("pointerdown", { bubbles: true }));
    assert.equal(palette(), null, "a press elsewhere closes it");

    swatch("sgi2023").click();
    const escape = new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    page.window.document.dispatchEvent(escape);
    assert.equal(palette(), null, "Escape closes it");
    assert.equal(page.window.document.activeElement, swatch("sgi2023"), "and hands focus back");
    assert.equal(swatch("sgi2023").classList.contains("popover-open"), false, "and drops the box");

    swatch("sgi2023").click();
    palette().dispatchEvent(new page.window.Event("mouseleave"));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(palette(), "the pointer leaving does not close a click-opened box");
    swatch("sgi2023").click();

    swatch("sgi2023").click();

    chip("#ffff33").click();
    assert.equal(map.getLayer("inv-line-sgi2023").paint["line-color"], "#ffff33");
    assert.equal(palette(), null, "a pick closes the box");
    assert.equal(page.window.document.activeElement, swatch("sgi2023"), "and focus stays in the panel");
    assert.equal(swatch("sgi2023").classList.contains("popover-open"), false);
    swatch("sgi2023").click();
    assert.equal(chip("#ffff33").getAttribute("aria-pressed"), "true");

    // Not added yet: the pick is what the layer is created with.
    swatch("agi5").click();
    assert.equal(page.window.document.querySelectorAll(".popover").length, 1, "one popover at a time");
    chip("#999999").click();
    assert.equal(map.getLayer("inv-line-agi5"), undefined);
    change(el("inv-agi5"), true);
    await settle();
    assert.equal(map.getLayer("inv-line-agi5").paint["line-color"], "#999999");
    change(el("inv-agi5"), false);
    await settle();
    el("tab-layers").click();
  });

  await t.test("a popup reports every overlay under the pointer", async () => {
    map.hits = [
      { layer: { id: "inv-line-sgi2023" }, properties: { name: "Aletschgletscher", year: 2023 } },
      { layer: { id: "grid-fill" }, properties: { mgrs_tile: "32TMS", glacier_fraction: 0.42 } },
    ];
    // Escape closes the last popup, which this click would otherwise only close.
    page.window.document.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape" }));
    map.fire("click", { point: { x: 10, y: 10 }, lngLat: { lng: 8, lat: 46 } });
    // A single click waits 250 ms for a second one.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    assert.equal(page.popups.length, 1);
    const text = page.popups.at(-1).content.textContent;
    assert.ok(text.includes("Aletschgletscher"));
    assert.ok(text.includes("32TMS"));
    assert.ok(text.includes("32N"), "the UTM zone is read off the tile name");
    assert.ok(text.includes("42.0 %"));
  });

  await t.test("markup in a feature property stays text", async () => {
    map.hits = [
      {
        layer: { id: "inv-line-sgi2023" },
        properties: { name: '<img src=x onerror="fail()">', year: 2023 },
      },
    ];
    // Escape closes the last popup, which this click would otherwise only close.
    page.window.document.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape" }));
    map.fire("click", { point: { x: 10, y: 10 }, lngLat: { lng: 8, lat: 46 } });
    // A single click waits 250 ms for a second one.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    const { content } = page.popups.at(-1);
    const wrapper = page.window.document.createElement("div");
    wrapper.append(content);
    assert.equal(wrapper.querySelector("img"), null, "no element was parsed out of the value");
    assert.ok(wrapper.textContent.includes("<img src=x"), "the value is shown verbatim");
  });

  await t.test("a failed overlay rolls back so re-ticking retries", async () => {
    change(el("inv-sgi2016"), true);
    await settle();
    assert.ok(map.getSource("inv-sgi2016"));

    const warnings = await captureWarnings(async () => {
      map.fire("error", { sourceId: "inv-sgi2016", error: new Error("HTTP 404") });
      await settle();
    });

    assert.equal(map.getSource("inv-sgi2016"), undefined);
    assert.equal(map.getLayer("inv-line-sgi2016"), undefined);
    assert.equal(el("inv-sgi2016").checked, false, "the box is unticked");
    assert.equal(
      el("status").textContent,
      "Error loading Swiss Glacier Inventory 2016. Tick it again to retry.",
      "in words, and how to retry",
    );
    assert.ok(warnings.some((line) => line.includes("HTTP 404")), "the detail goes to the console");

    change(el("inv-sgi2016"), true);
    await settle();
    assert.ok(map.getSource("inv-sgi2016"), "the second attempt is a fresh load");
  });

  await t.test("a failure is not cleared by an unrelated success", async () => {
    // Both write to one status element; the keys are what keep them apart. The
    // previous subtest left sgi2016 loading again, so it is still being watched.
    change(el("inv-pauletal2020"), true);
    await settle();
    assert.match(el("status").textContent, /Loading Alpine Glacier Inventory/);

    await captureWarnings(async () => {
      map.fire("error", { sourceId: "inv-sgi2016", error: new Error("HTTP 500") });
      await settle();
    });
    assert.match(el("status").textContent, /Error loading Swiss/, "a failure outranks another's progress");

    map.settle();
    await settle();
    assert.match(
      el("status").textContent,
      /Error loading Swiss/,
      "the other inventory finishing must not wipe the failure",
    );
  });

  await t.test("an inventory is described by its name and whichever identifier it carries", async () => {
    for (const id of ["rgi7", "pauletal2020"]) change(el(`inv-${id}`), true);
    await settle();
    map.hits = [
      {
        layer: { id: "inv-line-rgi7" },
        properties: { name: "Grosser Aletschgletscher", rgi_id: "RGI2000-v7.0-G-11-01450", year: 2003 },
      },
      { layer: { id: "inv-line-pauletal2020" }, properties: { glacier_nr: 1234, year: 2015 } },
    ];
    // Escape closes the last popup, which this click would otherwise only close.
    page.window.document.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape" }));
    map.fire("click", { point: { x: 10, y: 10 }, lngLat: { lng: 8, lat: 46 } });
    // A single click waits 250 ms for a second one.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();

    const text = page.popups.at(-1).content.textContent;
    assert.ok(text.includes("Grosser Aletschgletscher"));
    assert.ok(text.includes("RGI ID: RGI2000-v7.0-G-11-01450"));
    assert.ok(text.includes("Glacier number: 1234"));
    assert.equal(text.match(/Glacier name/g).length, 1, "an inventory without names says nothing of one");
  });
});
