import { test } from "node:test";
import assert from "node:assert/strict";
import { previewCell, previewFor, previewPanel, measuredTrial } from "../heimdall/web/recovery-preview.js";
import { peakDock, peakTable } from "../heimdall/web/peak-view.js";

function fixture() {
  const row = {
    obs_id: "image",
    sha256: "a".repeat(64),
    detector: 3,
    mjd: 60800,
    wavelength_um: 2.2,
    state: "NO_PEAK",
    accepted: [],
    rejected: [],
  };
  const excluded = { ...row, obs_id: "edge", sha256: "b".repeat(64), excluded: "MASK_OR_EDGE" };
  const shared = { run_id: "run", results_hash: "science", source_hash: "parent" };
  const score = {
    obs_id: row.obs_id,
    sha256: row.sha256,
    detector: 3,
    status: "PREVIEW",
    estimate: 0.65,
    inputs: { noise_ratio: 1.2, peak_density: 0.05, n_peaks: 66, area_px: 4 },
    log_odds_terms: { noise_ratio: 0.22, peak_density: -0.53 },
  };
  const p = {
    ...shared,
    status: "COMPLETED",
    schema: "heimdall.recovery_forecast/1",
    authority: "review_only",
    model: "offset_recovery/1",
    multiple: 7,
    min_sites: 8,
    fit: { fields: 10, beta: [0.92] },
    omitted_field: "<omitted>",
    validation: {
      all: { mae: 0.1038, bias: 0.039 },
      images: 132,
      fields: 12,
      detectors: { D3: { images: 25, mae: 0.102, bias: 0.071 } },
    },
    rows: {
      image: score,
      edge: { obs_id: "edge", sha256: excluded.sha256, detector: 3, status: "WITHHELD", reason: "MASK_OR_EDGE" },
    },
  };
  const rows = [row, excluded];
  const ctx = {
    data: {
      ...shared,
      data_origin: "REAL",
      forecast: p,
      request: { version: "tinv:COORD-0.00000+0.00000:aaaa0000", source_hash: "parent" },
      solar: { queries: [] },
      gaia: {},
      comparison: {
        rows,
        n_requested: 2,
        n_searchable: 1,
        n_nearby: 0,
        n_hit_epochs: 0,
        n_epochs: 1,
        controls: { offsets: [] },
      },
    },
    rows,
    index: 0,
    offset: null,
  };
  const trial = {
    ...shared,
    data_origin: "REAL",
    schema: "heimdall.contrast_response/1",
    method: "contrast_response/1",
    obs_id: row.obs_id,
    sha256: row.sha256,
    status: "COMPLETED",
    common: 10,
    levels: [3, 5, 7, 10],
    fluxes_ujy: [9, 15, 21, 30],
    summary: { field: { common_recovered: [2, 3, 6, 7] }, paired: { common_recovered: [1, 2, 4, 5] } },
  };
  return { ctx, row, p, score, trial };
}

test("only the pinned real exposure and the review model may produce a forecast", () => {
  const { ctx, row, p, score } = fixture();
  const data = ctx.data;
  assert.equal(previewFor(data, row), score);
  for (const k of [
    "run_id",
    "source_hash",
    "results_hash",
    "multiple",
    "min_sites",
    "schema",
    "model",
    "authority",
    "status",
  ]) {
    assert.equal(previewFor({ ...data, forecast: { ...p, [k]: "other" } }, row).reason, "MISMATCH");
  }
  assert.equal(previewFor({ ...data, data_origin: "SYNTHETIC" }, row), null);
  assert.equal(previewPanel({ ...ctx, data: { ...data, forecast: null } }), "");
  for (const attr of [{ sha256: "other" }, { obs_id: "another" }, { detector: 1 }, { excluded: "SATURATED" }]) {
    assert.equal(previewFor(data, { ...row, ...attr }).reason, "MISMATCH");
  }
  for (const v of [NaN, Infinity, 1.1, -1, "0.5", null]) {
    score.estimate = v;
    assert.doesNotMatch(previewPanel(ctx), /7×|Measure|% forecast/);
  }
});

test("the panel and rows distinguish simulation from evidence and keep the original exposure index", () => {
  const { ctx, score } = fixture();
  assert.match(peakDock(ctx, false), /Expected simulated recovery at 7× noise · 65%/);
  const html = peakTable(ctx, "forecast");
  assert.match(html, /data-peak="row" data-idx="0"/);
  assert.doesNotMatch(html, /data-peak="row" data-idx="1"/);
  assert.match(html, /D3 bias \+7.1 pp/);
  assert.match(html, /Measure 7×/);
  assert.match(html, /&lt;omitted&gt;/);
  assert.doesNotMatch(html, /<omitted>/);
  assert.match(peakTable({ ...ctx, index: 1 }), /Masked pixels/);
  assert.match(previewCell({ ...score, estimate: 0 }), /0%/);
  assert.match(previewCell({ ...score, estimate: 1 }), /100%/);
});

test("direct comparison uses the field response at 7× on common paths only", () => {
  const { p, score, trial, ctx } = fixture();
  assert.deepEqual(measuredTrial(p, score, trial), { level: 3, hits: 6, n: 10, fraction: 0.6, flux: 21 });
  const html = previewPanel(ctx, trial);
  assert.match(html, /60% measured/);
  assert.match(html, /6\/10 paths · -5 pp/);
  assert.match(html, /\+21 µJy/);
  assert.match(html, /Inspect 7×/);
  for (const n of [0, 7, 8]) {
    trial.common = n;
    trial.summary.field.common_recovered[2] = 0;
    const view = previewPanel(ctx, trial);
    if (n === 8) assert.match(view, /0% measured/);
    else {
      assert.match(view, /comparison needs 8/);
      assert.doesNotMatch(view, /vs forecast|% measured/);
    }
  }
});

test("missing or mismatched trials never invent a zero", () => {
  const { trial, p, score, ctx } = fixture();
  for (const k of [
    "schema",
    "method",
    "results_hash",
    "run_id",
    "source_hash",
    "obs_id",
    "sha256",
    "data_origin",
    "status",
    "common",
  ]) {
    assert.equal(measuredTrial(p, score, { ...trial, [k]: "other" }), null);
  }
  for (const change of [
    { summary: {} },
    { levels: [3, 5, 10] },
    { common: 5 },
    { common: 25 },
    { fluxes_ujy: [9, 15, 0, 30] },
  ]) {
    assert.equal(measuredTrial(p, score, { ...trial, ...change }), null);
    assert.doesNotMatch(previewPanel(ctx, { ...trial, ...change }), /measured|vs forecast/);
  }
  score.status = "WITHHELD";
  score.reason = "OUTSIDE_TRAINING_RANGE";
  assert.match(previewPanel(ctx, trial), /6 of 10 paths recovered/);
  assert.doesNotMatch(previewPanel(ctx, trial), /Measure recovery directly/);
  assert.match(previewPanel(ctx, trial), /outside the training range/);
  assert.doesNotMatch(previewPanel(ctx, trial), /65%/);
});
