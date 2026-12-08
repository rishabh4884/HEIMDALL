import { test } from "node:test";
import assert from "node:assert/strict";
import { atlasPoint, equatorialToGalactic, hammer, projectSky, SurveyImage, surveyDirection, surveyProjection, tileSample } from "../heimdall/web/hips.js";
import { atlasRadii, openProjection, closeProjection } from "../heimdall/web/sky.js";

test("Hammer round trips known equatorial positions, including across the RA seam", () => {
  for (const [ra, dec] of [[266.405, -28.936], [0.001, 20], [359.999, -30], [150.1, 2.2]]) {
    const [gotRA, gotDec] = atlasPoint(...hammer(...equatorialToGalactic(ra, dec)));
    const difference = ((gotRA - ra + 540) % 360) - 180;
    assert.ok(Math.abs(difference) < 1e-6);
    assert.ok(Math.abs(gotDec - dec) < 1e-6);
  }
  assert.equal(atlasPoint(1, 1), null);
});

test("HEALPix NESTED tile agrees with the IRSA tutorial's example", () => {
  const [index, x, y] = tileSample(60.8109955, 51.3404038, 5, 9);
  assert.equal(index, 445);
  assert.ok(x >= 0 && x < 512 && y >= 0 && y < 512);
});

test("a reused raster paints the picked tile and clears pixels outside the new footprint", () => {
  // Red/green encode the atlas tile; blue encodes the row within it.
  const atlas = { width: 64 * 32, height: 64 * 24, data: new Uint8ClampedArray(768 * 64 * 64 * 4) };
  for (let y = 0; y < atlas.height; y++) {
    for (let x = 0; x < atlas.width; x++) {
      const id = (y >> 6) * 32 + (x >> 6), at = (y * atlas.width + x) * 4;
      atlas.data[at] = id & 255;
      atlas.data[at + 1] = id >> 8;
      atlas.data[at + 2] = y % 64;
      atlas.data[at + 3] = 255;
    }
  }
  const width = 31, height = 19;
  const image = Object.create(SurveyImage.prototype);
  image.layer = {};
  image.context = { createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }), putImageData() {} };
  const [center, tilt] = equatorialToGalactic(359.97, -61.3);
  const g = { center, tilt, amount: 0, left: 0, top: 0, right: width, bottom: height, cx: width / 2, cy: height / 2, rx: width, ry: height };
  image.render(atlas, g, width, height, 0, true);
  const first = image.output;
  assert.equal(first.data[3], 255);
  g.rx = width / 2; g.ry = height / 2;
  image.render(atlas, g, width, height, 0, true);
  assert.equal(image.output, first);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sky = atlasPoint((g.cx - x - .5) / g.rx, (g.cy - y - .5) / g.ry, center, tilt);
      const at = (y * width + x) * 4;
      assert.equal(first.data[at + 3], sky ? 255 : 0);
      if (!sky) continue;
      const [id, , row] = tileSample(...sky, 3, 6, true);
      assert.equal(first.data[at] + 256 * first.data[at + 1], id);
      assert.ok(Math.abs(first.data[at + 2] - Math.max(0, Math.min(63, row))) <= .500001);
    }
  }
});

test("overview and high-resolution pixels address the same HEALPix parent", () => {
  for (const [ra, dec] of [[60.81, 51.34], [266.405, -28.936], [270, -89.5], [0, 0]]) {
    const [coarse] = tileSample(ra, dec, 3, 6);
    const [fine] = tileSample(ra, dec, 5, 9);
    assert.equal(coarse, Math.floor(fine / 16));
  }
});

test("the entire all-sky ellipse fits wide, narrow and short viewports", () => {
  for (const [width, height] of [[1400, 680], [360, 540], [940, 220], [310, 160]]) {
    const { rx, ry } = atlasRadii(width, height);
    assert.ok(2 * rx <= width - 19);
    assert.ok(2 * ry <= height - 19);
    assert.equal(rx, 2 * ry);
  }
});

test("a recentered zoom keeps projection and image sampling aligned across the RA seam", () => {
  const center = equatorialToGalactic(359.9, 38);
  const [ra, dec] = atlasPoint(...projectSky(.1, 38.2, ...center), ...center);
  assert.ok(Math.abs(ra - .1) < 1e-6);
  assert.ok(Math.abs(dec - 38.2) < 1e-6);
});

test("the full-sky outline opens smoothly into a field view", () => {
  assert.deepEqual(openProjection(.9, 0, 0), [.9, 0]);
  assert.ok(openProjection(.9, 0, .8)[0] > 2);
  for (const zoom of [0, .1, .45, .8, .999]) {
    const [x, y] = closeProjection(...openProjection(.65, -.4, zoom), zoom);
    assert.ok(Math.abs(x - .65) < 1e-10 && Math.abs(y + .4) < 1e-10);
  }
});

test("survey pixels and the picking projection agree at arbitrary sky positions, poles and seams", () => {
  let seed = 0xbbab29;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const centres = [[0, 0], [359.99999, 86], [240, -89.99], [120, 89.99]];
  for (let i = 0; i < 28; i++) centres.push([360 * random(), Math.asin(2 * random() - 1) * 180 / Math.PI]);
  for (const [ra, dec] of centres) {
    const [centre, tilt] = equatorialToGalactic(ra, dec);
    const rotation = surveyProjection(centre, tilt);
    const out = [];
    for (const span of [.002, .75, 70, 260, 360]) {
      const amount = 1 - (span / 360) ** 3;
      for (let i = 0; i < 65; i++) {
        const x = (2 * random() - 1) * 1.7 * span / 360, y = (2 * random() - 1) * 1.7 * span / 360;
        const reference = atlasPoint(...closeProjection(x, y, amount), centre, tilt);
        assert.equal(surveyDirection(x, y, amount, rotation, out), !!reference);
        if (!reference) continue;
        const [a, b] = reference;
        assert.ok(Math.abs(((90 * out[0] - a + 540) % 360) - 180) < 1e-7);
        assert.ok(Math.abs(out[1] - Math.sin(b * Math.PI / 180)) < 1e-12);
      }
    }
  }
});
