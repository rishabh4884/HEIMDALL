// Pure frontend modules under node:test: identity/link model, transport classification, job polling, bands, epochs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { identify, investigationTarget, parse, parseCoordinates, serialize, orderItems, targetOfVersion } from "../heimdall/web/state.js";
import { ApiClient, FAILURE, classify, describe } from "../heimdall/web/api.js";
import { JobTracker, summarize, ACTIVE_MS, BACKOFF_MS } from "../heimdall/web/jobs.js";
import { planeInfo, allPlanes, fractionalChannel, measurementMarks } from "../heimdall/web/bands.js";
import { buildEpochs, positions, gaps, dwell, findEpoch, formatEpoch } from "../heimdall/web/timeline.js";
import { insidePolygon, area } from "../heimdall/web/sky.js";

test("coordinate reruns retain the saved precision, category and observing window", () => {
  const id = "COORD-118.30000-30.10000";
  const doc = { target: { target_id: id, seed_ra_deg: 118.30000421, seed_dec_deg: -30.10000031, category: "VARIABLE_STAR" },
    options: { detectors: [2, 6], mjd_start: 60999, blind_pipeline: false, mjd_end: null, save: true } };
  assert.deepEqual(investigationTarget(id, doc), { ra: 118.30000421, dec: -30.10000031, category: "VARIABLE_STAR",
    options: { detectors: [2, 6], mjd_start: 60999, blind_pipeline: false } });
  assert.equal(investigationTarget(id, {}), null);
  assert.deepEqual(investigationTarget("NASA-02", {}), { target_id: "NASA-02" });
});

test("an archived coordinate motion chart exposes only the observed positions", async () => {
  const { chartModel } = await import("../heimdall/web/charts.js");
  const { answerPage } = await import("../heimdall/web/views.js");
  const motion = { status: "COMPLETED", fitted_velocity_arcsec_yr: { total: 0, east: 0, north: 0, sigma_east: .5, sigma_north: .2 },
    catalogue_velocity_arcsec_yr: { total: 0 }, track: [{ obs_id: "obs", mjd: 60421, measured_offset_arcsec: [1, 2],
      expected_offset_arcsec: [0, 0], sigma_arcsec: [.3, .4] }], n_usable: 4, n_epochs: 3, baseline_days: 50,
    thresholds: { detect_sigma: 5 }, motion_detection_sigma: 0.2 };
  const state = { doc: { reference: { status: "COORDINATE_ONLY" }, data_origin: "REAL", analyses: { motion } }, panelErrors: {} };
  const chart = chartModel(state, () => true, "motion", 0);
  assert.deepEqual(chart.points.map(p => p.cls), ["observed"]);
  assert.match(answerPage(state), /catalogue proper-motion prediction is unavailable/i);
  state.doc.reference.status = "RESOLVED";
  assert.deepEqual(chartModel(state, () => true, "motion", 0).points.map(p => p.cls), ["observed", "reference"]);
  const named = answerPage(state);
  assert.match(named, /stationary-versus-moving test/i);
  assert.doesNotMatch(named, /a stationary source is rejected|NaN/);
});

test("view links round-trip every reproducible part and never carry credentials", () => {
  const view = { record: { kind: "version", id: "tinv:NASA-02:0c714738" }, camera: { ra: 331.1, dec: -56.8, span: .12 }, plane: 40,
    layers: { survey: true, grid: true }, filters: { detector: "2", start: 60800, waveEnd: 2.5 }, selection: { kind: "observation", id: "2025W17_4B_0017_1D2" },
    frame: "2025W17_4B_0017_1D2", tab: "deeper", compare: { a: "tinv:NASA-02:0c714738", b: "tinv:NASA-02:c3c6c224" }, twin: { a: "x1D2", b: "y1D2" }, separated: true, token: "secret" };
  const qs = serialize(view);
  assert.ok(!qs.includes("secret"));
  const back = parse(qs);
  assert.deepEqual(back.problems, []);
  assert.deepEqual(back.record, view.record);
  assert.deepEqual(back.camera, view.camera);
  assert.equal(back.plane, 40);
  assert.equal(back.layers.grid, true);
  assert.equal(back.layers.candidates, false);
  assert.deepEqual(back.filters, { detector: "2", start: 60800, waveEnd: 2.5 });
  assert.deepEqual(back.selection, view.selection);
  assert.equal(back.frame, view.frame);
  assert.equal(back.tab, "deeper");
  assert.deepEqual(back.compare, view.compare);
  assert.deepEqual(back.twin, view.twin);
  assert.equal(back.separated, true);
});

test("invalid or obsolete link parts are reported and dropped, valid parts kept", () => {
  const p = parse("version=tinv:bad&plane=200&ra=10&dec=95&span=1&sel=observation:abc&f.det=9&token=x&field=150.1,2.2,0.05");
  assert.equal(p.record.kind, "field");
  assert.equal(p.plane, undefined);
  assert.equal(p.camera, undefined);
  assert.deepEqual(p.selection, { kind: "observation", id: "abc" });
  assert.ok(p.problems.length >= 4);
  assert.ok(p.problems.some((x) => x.includes("Credentials")));
});

test("identifiers and coordinates are recognised", () => {
  assert.deepEqual(identify("tinv:NASA-02:0c714738"), { kind: "version", id: "tinv:NASA-02:0c714738" });
  assert.equal(identify("R20261115T103457-def358a0").kind, "run");
  assert.equal(identify("A".repeat(0) + "566467f7c64213b580e9dadda12bed810fdd036bca2fbbcdba24725e06fea527").kind, "product");
  assert.equal(identify("2025W17_4B_0017_1D2").kind, "observation");
  assert.equal(targetOfVersion("tinv:NASA-02:0c714738"), "NASA-02");
  const s = parseCoordinates("17:57:48.5 +04:41:36");
  assert.ok(Math.abs(s.ra - 269.452083) < 1e-5 && Math.abs(s.dec - 4.693333) < 1e-5);
  assert.deepEqual(parseCoordinates("150.1, 2.2"), { ra: 150.1, dec: 2.2 });
  assert.ok(parseCoordinates("361 0").error);
  assert.ok(parseCoordinates("10 -91").error);
});

test("coincident records are ordered deterministically", () => {
  const items = [{ kind: "source", id: "b" }, { kind: "observation", id: "z" }, { kind: "candidate", id: "c2" }, { kind: "observation", id: "a" }, { kind: "candidate", id: "c1" }];
  assert.deepEqual(orderItems(items).map((i) => i.id), ["c1", "c2", "a", "z", "b"]);
});

test("transport failures are distinct kinds", async () => {
  assert.equal(classify(503, { error: { code: "ARCHIVE_UNREACHABLE", category: "UPSTREAM_OUTAGE" } }), FAILURE.OUTAGE);
  assert.equal(classify(429, { error: { code: "QUEUE_FULL" } }), FAILURE.QUEUE_FULL);
  assert.equal(classify(401, { error: { code: "UNAUTHORIZED" } }), FAILURE.UNAUTHORIZED);
  assert.equal(classify(413, {}), FAILURE.TOO_LARGE);
  assert.equal(classify(500, { error: { code: "INTERNAL" } }), FAILURE.INTERNAL);
  const respond = (status, body) => async () => ({ ok: status < 400, status, json: async () => (typeof body === "function" ? body() : body) });
  const c = (f, online = true) => new ApiClient({ fetchImpl: f, online: () => online });
  await assert.rejects(c(respond(200, () => { throw new SyntaxError("x"); })).get("/health"), (e) => e.kind === FAILURE.MALFORMED);
  await assert.rejects(c(respond(200, [1])).get("/health"), (e) => e.kind === FAILURE.MALFORMED);
  await assert.rejects(c(async () => { throw new TypeError("fail"); }, false).get("/health"), (e) => e.kind === FAILURE.OFFLINE);
  await assert.rejects(c(async () => { throw new TypeError("fail"); }).get("/health"), (e) => e.kind === FAILURE.UNREACHABLE);
  await assert.rejects(c(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }).get("/health"), (e) => e.kind === FAILURE.TIMEOUT);
  await assert.rejects(c(respond(400, { error: { code: "INPUT_INVALID", message: "radius" } })).post("/runs", {}), (e) => e.kind === FAILURE.INVALID && e.message === "radius");
  assert.ok(describe({ kind: FAILURE.OUTAGE }).action.includes("not a scientific result"));
});

test("GETs are de-duplicated in flight and immutable records are cached; abort never cancels the shared request", async () => {
  let calls = 0;
  const f = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return { ok: true, status: 200, json: async () => ({ v: calls }) }; };
  const c = new ApiClient({ fetchImpl: f });
  const ctl = new AbortController();
  const a = c.get("/investigations/tinv:NASA-02:0c714738", { signal: ctl.signal });
  const b = c.get("/investigations/tinv:NASA-02:0c714738");
  ctl.abort();
  await assert.rejects(a, (e) => e.kind === FAILURE.ABORTED);
  assert.deepEqual(await b, { v: 1 });
  assert.deepEqual(await c.get("/investigations/tinv:NASA-02:0c714738"), { v: 1 });
  assert.equal(calls, 1);
  await c.get("/health"); await c.get("/health");
  assert.equal(calls, 3, "mutable resources are not cached");
});

function fakeTimers() {
  let now = 0; const q = [];
  return { now: () => now, setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; q.push(t); return t; }, clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); },
    async advance(ms) { now += ms; for (;;) { q.sort((a, b) => a.at - b.at); const t = q[0]; if (!t || t.at > now) break; q.shift(); await t.fn(); await new Promise((r) => setImmediate(r)); } }, pending: () => q.length };
}

test("job tracker: polls at the documented cadence, never resubmits, stops on terminal, survives reload, backs off on errors", async () => {
  const timers = fakeTimers();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const replies = [{ readiness: "PREPARING", job: { state: "DOWNLOADING" }, must_resubmit: false }, new Error("down"),
    { investigation_id: "tinv:NASA-02:0c714738", status: { execution: "COMPLETED" } }];
  const seen = [];
  const client = { get: async (path, opts) => { seen.push([path, opts]); const r = replies.shift(); if (r instanceof Error) throw Object.assign(r, { kind: "unreachable" }); return r; }, post: async () => { throw new Error("must not post"); } };
  const doc = { hidden: false, addEventListener() {} };
  const t = new JobTracker({ client, storage, timers, doc, now: timers.now });
  t.track("job:target_investigation:c03487f9482a", { label: "x" });
  await timers.advance(0);
  assert.equal(t.jobs.get("job:target_investigation:c03487f9482a").summary.state, "DOWNLOADING");
  await timers.advance(ACTIVE_MS);
  assert.ok(t.jobs.get("job:target_investigation:c03487f9482a").error);
  await timers.advance(BACKOFF_MS);
  const s = t.jobs.get("job:target_investigation:c03487f9482a").summary;
  assert.equal(s.terminal, true);
  assert.deepEqual(s.result, { kind: "version", id: "tinv:NASA-02:0c714738" });
  assert.equal(timers.pending(), 0, "terminal jobs are not polled");
  assert.ok(seen.every(([p, o]) => p.startsWith("/jobs/") && o.fresh));
  replies.push({ readiness: "PREPARING", job: { state: "QUEUED" }, must_resubmit: false });
  const reloaded = new JobTracker({ client, storage, timers, doc, now: timers.now });
  assert.ok(reloaded.jobs.has("job:target_investigation:c03487f9482a"), "tracked ids survive a reload");
  await timers.advance(0);
  assert.equal(reloaded.jobs.get("job:target_investigation:c03487f9482a").summary.state, "QUEUED", "a restored job is polled at once, not left unchecked");
});

test("job summary: outage with active auto-recovery is dormant, not final; must_resubmit is literal", () => {
  const d = summarize({ readiness: "UNAVAILABLE_AFTER_DEADLINE", must_resubmit: false, job: { state: "UNAVAILABLE_AFTER_DEADLINE", auto_recovery: { active: true, next_check_at: "2026-11-15T20:16:02+00:00" } } });
  assert.equal(d.dormant, true); assert.equal(d.terminal, false); assert.equal(d.mustResubmit, false); assert.equal(d.nextAttempt, "2026-11-15T20:16:02+00:00");
  const stopped = summarize({ readiness: "UNAVAILABLE_AFTER_DEADLINE", must_resubmit: true, job: { state: "UNAVAILABLE_AFTER_DEADLINE", auto_recovery: { active: false } } });
  assert.equal(stopped.terminal, true); assert.equal(stopped.mustResubmit, true);
  assert.equal(summarize({ readiness: "NO_COVERAGE", job: { state: "NO_COVERAGE" } }).terminal, true);
});

test("102 planes follow the published layout: band = detector, planes 51/52 blank", () => {
  const w = Array.from({ length: 102 }, (_, i) => .75 + i * .042);
  assert.deepEqual([planeInfo(1).detector, planeInfo(17).detector, planeInfo(18).detector, planeInfo(102).detector], [1, 1, 2, 6]);
  assert.deepEqual(allPlanes(w).filter((p) => p.blank).map((p) => p.plane), [51, 52]);
  assert.equal(planeInfo(51).channel, 17); assert.equal(planeInfo(52).channel, 1);
  assert.equal(fractionalChannel(w[20], 2, w), 3);
  assert.equal(fractionalChannel(9, 2, w), null, "outside the detector's planes is not guessed");
  const marks = measurementMarks([{ obs_id: "a", detector: 2, wavelength_um: 1.2, status: "MEASURED" }, { obs_id: "b", detector: 2, wavelength_um: null }]);
  assert.equal(marks[0].usable, null);
  assert.equal(measurementMarks([{ obs_id: "a", detector: 2, wavelength_um: 1.2, status: "MEASURED" }], [{ obs_id: "a", usable: false }])[0].usable, false);
  assert.equal(marks.length, 1);
});

test("epochs group simultaneous detectors, keep exclusions, and space by elapsed time or equal steps", () => {
  const rows = [{ obs_id: "a1", mjd: 100, detector: 2 }, { obs_id: "a2", mjd: 100.00001, detector: 5 }, { obs_id: "b", mjd: 101, usable: false, reasons: ["SAT"] },
    { obs_id: "c", mjd: 102 }, { obs_id: "d", mjd: 200 }, { obs_id: "bad", mjd: NaN }];
  const e = buildEpochs(rows);
  assert.equal(e.length, 4);
  assert.equal(e[0].observations.length, 2);
  assert.equal(e[1].excluded, true);
  assert.deepEqual(positions(e, "equal"), [0, 1 / 3, 2 / 3, 1]);
  assert.deepEqual(positions(e, "elapsed").map((x) => +x.toFixed(3)), [0, .01, .02, 1]);
  assert.deepEqual(gaps(e).map((g) => g.after), [2]);
  assert.ok(dwell(e, 2, "elapsed") > dwell(e, 0, "elapsed"));
  assert.equal(dwell(e, 0, "equal", 2), 500);
  assert.deepEqual(positions(buildEpochs([{ obs_id: "x", mjd: 5 }]), "elapsed"), [.5], "a single epoch is centred, not stretched");
  assert.ok(formatEpoch(60789.85618796).includes("2025-04-24 20:32") && formatEpoch(51544.5).includes("2000-01-01 12:00"));
});

test("region geometry: even-odd containment and area", () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.ok(insidePolygon(5, 5, sq)); assert.ok(!insidePolygon(15, 5, sq));
  assert.equal(area(sq), 100);
});

test("time lookup resolves UTC, fractional MJD and simultaneous exposures with explicit gap handling", () => {
  const epochs = buildEpochs([{ obs_id: "a", mjd: 40587 }, { obs_id: "b", mjd: 40587.00001 }, { obs_id: "c", mjd: 40588 }]);
  assert.deepEqual(findEpoch(epochs, "utc", "1970-01-01T12:00"), { index: 0, offsetDays: -.5 });
  assert.deepEqual(findEpoch(epochs, "mjd", "40587.5", "next"), { index: 1, offsetDays: .5 });
  assert.deepEqual(findEpoch(epochs, "mjd", "40588", "previous"), { index: 1, offsetDays: 0 });
  assert.deepEqual(findEpoch(epochs, "observation", "b"), { index: 0, observation: "b" });
  assert.match(findEpoch(epochs, "mjd", "40589", "next").error, /Observed range/);
  assert.match(findEpoch(epochs, "observation", "unseen").error, /current record or filters/);
  assert.ok(findEpoch(epochs, "utc", "garbage").error);
  assert.ok(findEpoch(epochs, "mjd", "").error);
});

test("constellation geometry frames split outlines across RA zero and respects CDS spelling", async () => {
  const { directoryMatch, outlineCamera } = await import("../heimdall/web/directory.js");
  const outlines = [{ cst: "Ser1", ra: [359, 358], dec: [0, 1] }, { cst: "Ser2", ra: [1, 2], dec: [0, 1] }];
  const camera = outlineCamera(outlines, "Ser");
  assert.ok(Math.min(camera.ra, 360 - camera.ra) < 0.01);
  assert.ok(camera.span >= 4 && camera.span < 8);
  assert.equal(outlineCamera(outlines, "Ori"), null);
  assert.ok(outlineCamera([{ cst: "Cra", ra: [11], dec: [-40] }], "CrA"));
  assert.ok(directoryMatch("bootes", "Boötes"));
  assert.deepEqual(parse(serialize({ record: { kind: "constellation", id: "CrA" } })).record, { kind: "constellation", id: "CrA" });
});

test("review findings retain method-specific reasons and never centre on rejected astrometry", async () => {
  const { reviewFindings } = await import("../heimdall/web/deep-dive.js");
  const doc = { reference: { ra_deg: 101, dec_deg: -39 },
    measurements: [{ obs_id: "A", centroid: { ra_deg: 10, dec_deg: 40 } }],
    analyses: { motion: { excluded: [{ obs_id: "A", reasons: ["CENTROID_NOT_CONVERGED"] }] },
      variability: { light_curve: [{ obs_id: "A", usable: false, reasons: ["LOW_SNR"] }, { obs_id: "B", usable: true }] } },
    candidates: [{ candidate_id: "C", kind: "MOTION", position: { ra_deg: 0, dec_deg: 0 }, candidate: { attention_level: "WATCH", attention_reason: { note: "Check association." } } }] };
  const [c, a] = reviewFindings(doc);
  assert.equal(c.id, "C");
  assert.equal(c.detail, "Check association.");
  assert.equal(c.camera.ra, 0);
  assert.equal(a.camera.ra, 101);
  assert.equal(a.checks.length, 2);
  assert.match(a.detail, /did not converge/);
  assert.match(a.detail, /low snr/);
  assert.deepEqual(reviewFindings({}), []);
});

test("saved views pin the immutable run or version, ignore a corrupt entry and deduplicate", async () => {
  const { pinnedQuery, savedPins, savePin } = await import("../heimdall/web/deep-dive.js");
  const data = new Map([["heimdall.deep-dive.v1.damaged", "{"]]);
  const storage = { get length() { return data.size; }, key: i => [...data.keys()][i], getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) };
  const query = pinnedQuery({ investigation_id: "tinv:NASA-01:deadbeef" }, { record: { kind: "target", id: "NASA-01" }, plane: 19, chart: "flux", tableView: true, axis: 1 });
  savePin(storage, "Field A", query);
  savePin(storage, "Field A", query);
  assert.equal(savedPins(storage).length, 1);
  assert.deepEqual(parse(query).record, { kind: "version", id: "tinv:NASA-01:deadbeef" });
  assert.equal(parse(query).chart, "flux");
  assert.equal(parse(query).tableView, true);
  assert.equal(parse(query).axis, 1);
  assert.equal(pinnedQuery({}, {}), null);
  assert.throws(() => savePin(storage, "Incomplete", "target=NASA-01"));
});

test("an exposure selects a nominal display plane only inside its detector and outside blank channels", async () => {
  const { exposurePlane } = await import("../heimdall/web/bands.js");
  const wavelengths = Array.from({ length: 102 }, (_, i) => 1 + i * .01);
  assert.equal(exposurePlane(1.184, 2, wavelengths), 19);
  assert.equal(exposurePlane(1.50, 3, wavelengths), null);
  assert.equal(exposurePlane(1.51, 4, wavelengths), null);
  assert.equal(exposurePlane(1.80, 2, wavelengths), null);
  assert.equal(exposurePlane(1.18, 2, []), null);
});

test("review links retain pinned version, origin and scope without accepting unrelated records", () => {
  const record = { kind: "version", id: "tinv:NASA-02:deadbeef" };
  for (const review of ["auto:exposure-review/1", "review:0123456789abcdef01234567"]) {
    assert.equal(parse(serialize({ record, review })).review, review);
    assert.equal(parse(serialize({ record: { kind: "target", id: "NASA-02" }, review })).review, undefined);
    assert.ok(parse(`target=NASA-02&review=${review}`).problems.length);
  }
  assert.ok(parse("version=tinv:NASA-02:deadbeef&review=unknown").problems.length);
});

test("opening a review prioritises flagged fits, then gap evidence, then measured fits", async () => {
  const { firstReviewExposure, reportFinding } = await import("../heimdall/web/deep-dive.js");
  const doc = { investigation_id: "A", measurements: [{obs_id: "B", expected: {ra_deg: 0, dec_deg: 1}}, {obs_id: "D"}] };
  const fit = { obs_id: "B", target_chi2_red: 6, control_median_chi2_red: 2, flagged: true };
  const report = { investigation_id: "A", image_fit: { ranked: [fit], skipped: [{obs_id: "D", reason: "Insufficient controls"}] },
    motion_sampling: { from_obs: "B", to_obs: "C", gap_days: 8 } };
  assert.equal(firstReviewExposure(report), "B");
  fit.flagged = false;
  assert.equal(firstReviewExposure(report), "C");
  assert.equal(reportFinding(report, doc, "B").anchor.ra, 0);
  assert.match(reportFinding(report, doc, "B").detail, /before the 8\.0-day gap/);
  assert.equal(reportFinding(report, {...doc, investigation_id: "old"}, "B"), null);
  assert.match(reportFinding(report, doc, "D").detail, /Insufficient controls/);
  delete report.motion_sampling;
  assert.equal(firstReviewExposure(report), "B");
  assert.equal(firstReviewExposure({}), null);
});

test("comparison markers keep Gaia IDs exact and reject coordinates from another exposure", async () => {
  const { comparisonStars } = await import("../heimdall/web/deep-dive.js");
  const id = "6412596458823395328";
  const fit = {controls: [{gaia_source_id: id}, {gaia_source_id: "6412596458823395329"}]};
  const position = {gaia_source_id: id, ra_deg: 0, dec_deg: 0};
  const result = {positions: [position], investigation_id: "v", obs_id: "img"};
  const [a, b] = comparisonStars(fit, result, "v", "img");
  assert.deepEqual(a.position, position);
  assert.equal(b.letter, "B");
  assert.equal(b.position, null);
  assert.equal(comparisonStars(fit, result, "v", "other")[0].position, null);
  assert.equal(comparisonStars(fit, result, "old", "img")[0].position, null);
});

test("a field shift survives missing target fits and links the right Gaia stars", async () => {
  const { firstReviewExposure, reviewStars, reportFinding } = await import("../heimdall/web/deep-dive.js");
  const { localFitView, predictionDetails } = await import("../heimdall/web/fit-review.js");
  const stars = [1, 2, 3, 4, 5].map(i => ({ star: ""+i, log_ratio: i / 2, references: ["other1", "other2"] }));
  const doc = { investigation_id: "A", measurements: [{obs_id:"O", mjd: 64000,
    control_fluxes: stars.map(s => ({gaia_source_id: "Gaia DR3 " + s.star}))}] };
  const check = { obs_id: "O", stars, matched: 5, higher: 4, flagged: true, ratio: 2.2, detector: 4,
    reference_image: { obs_id: "other1", shared: 5, matched_band: 1 } };
  const report = { investigation_id: "A", image_fit: {ranked: [], learning: { field_checks: [check] }},
    motion_sampling: { to_obs: "B" } };
  assert.equal(firstReviewExposure(report), "O");
  assert.match(reportFinding(report, doc, "O").detail, /4 of 5 stars/);
  assert.deepEqual(reviewStars(report, doc, "O").controls.map(c => c.gaia_source_id), ["5", "4", "3"]);
  assert.equal(reviewStars(report, {...doc, investigation_id: "Z"}, "O"), null);
  check.flagged = false;
  assert.equal(firstReviewExposure(report), "B");
  delete report.motion_sampling;
  assert.equal(firstReviewExposure(report), "O");
  const html = localFitView(report.image_fit, doc);
  assert.match(html, /1 matched in wavelength/);
  assert.match(html, /data-action="review-field-pair" data-id="O"/);
  assert.match(html, /2\.20×/);
  assert.match(predictionDetails({bracketed:false, baseline_flagged:true}), /original threshold was crossed/);
  assert.equal(localFitView({ranked:[]}, doc), "");
});
