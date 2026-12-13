import test from "node:test";
import assert from "node:assert/strict";
import { surveySubject } from "../heimdall/web/survey-tool.js";
import { surveyMarkers, surveyBounds, surveyMarkerLabel } from "../heimdall/web/survey-map.js";
import { historyPlot, surveyView, visitDetail } from "../heimdall/web/survey-view.js";

const missing = { n: 0, median_mag: null, eligible: false };
const v = { mjd: 59000, index: 0, n_frames: 3, bands: { W1: missing, W2: missing } };
const good = { n: 3, median_mag: 10.2, review_scale_mag: .03, eligible: true, representative: "obs3" };
const b = { W1: { accepted: false, reasons: ["saturation_or_unknown"] }, W2: { accepted: false, reasons: ["profile_fit"] } };
const rows = [1, 2, 3].map(i => ({ id: "obs" + i, visit: 0, ra_deg: 359.99, dec_deg: 63, bands: b, mjd: v.mjd + .1*i }));

test("a survey follows a saved version, or an explicitly selected ICRS position, including zero", () => {
  const field = { ra: 0, dec: 0, radius: .02 };
  assert.deepEqual(surveySubject({}, null, field).query, { ra: 0, dec: 0 });
  const state = { doc: { investigation_id: "v", target: { name: "Z" } } };
  assert.deepEqual(surveySubject(state, null, field).query, { version: "v" });
  assert.deepEqual(surveySubject(state, { ra: 120, dec: -4 }, field).query, { ra: 120, dec: -4 });
  assert.equal(surveySubject({ ...state, loading: true }, null, field).query, undefined);
  const fake = surveySubject({ doc: { data_origin: "SYNTHETIC" } }, field, field);
  assert.equal(fake.query, undefined);
  assert.doesNotMatch(surveyView(fake), /data-history/);
});

test("one real position per visit, excluded epochs visible, independent positions distinct", () => {
  const excluded = surveyMarkers({ neowise: { visits: [v], matches: rows } });
  assert.equal(excluded[0].row.id, "obs1");
  assert.match(surveyMarkerLabel(excluded[0], rows[0]), /excluded/);
  const visits = [{ ...v, bands: { W1: { ...good, representative: "obs1" }, W2: good } }];
  const points = surveyMarkers({ neowise: { visits, matches: rows, other_positions: [{ ra_deg: 1, dec_deg: 63 }] },
    "2mass": { matches: [rows[1]] } });
  assert.equal(points[0].row.id, "obs3");
  assert.deepEqual(points.map(p => p.id), ["visit:0", "mass", "nearby:0"]);
  assert.equal(points[0].rows.length, 3);
  const escaped = visitDetail(v, [{ ...rows[0], id: '"><b>unsafe' }]);
  assert.match(escaped, /Saturation/);
  assert.doesNotMatch(escaped, /<b>unsafe/);
});

test("missing bands have no artificial point and irregular visits use elapsed time", () => {
  assert.equal(historyPlot([v]), "");
  const visits = [0, 100, 400].map((dt,i) => ({ ...v, index: i, mjd: v.mjd + dt, bands: { W1: good, W2: missing } }));
  const plot = historyPlot(visits);
  assert.doesNotMatch(plot, /NaN|undefined|series-W2|<polyline/);
  const xs = [...plot.matchAll(/<circle cx="([\d.]+)"/g)].map(m => +m[1]);
  assert.equal((xs[1] - xs[0]) / (xs[2] - xs[0]), .25);
  const empty = surveyView({ name: "Field", data: { status: "COMPLETED", reference: {}, catalogues: {
    neowise: { status: "COMPLETED", visits: [v], n_matched_frames: 3, n_usable_frames: 0 } } } });
  assert.match(empty, /visit-bar/);
  assert.doesNotMatch(empty, /style=|NaN|undefined|history-plot/);
});

test("the framing radius remains local across the meridian and near a pole", () => {
  const at = (ra, dec) => ({ ra_deg: ra, dec_deg: dec });
  const a = surveyBounds([at(359.99, -4), at(.01, -4)]);
  assert.ok(Math.abs(a.ra) < .0001 && a.radius < .011);
  const b = surveyBounds([at(5, 89.999), at(185, 89.999)]);
  assert.ok(b.dec > 89.9999 && b.radius < .002);
  assert.equal(surveyBounds([]), null);
});
