import test from "node:test";
import assert from "node:assert/strict";
import { fieldControlView, controlLink } from "../heimdall/web/field-controls.js";

const field = { data_origin: "REAL", request: { source_id: "irsa-spherex", radius_deg: .05, cutout_size_deg: .1 } };

test("missing controls never turn a failure into a measured zero or launch real jobs for synthetic data", () => {
  assert.match(controlLink(field), /Set up field controls/);
  assert.match(fieldControlView({ ...field, validation: { requested: true } }), /no results were recorded/);
  assert.doesNotMatch(controlLink({ ...field, data_origin: "SYNTHETIC" }), /field-controls/);
  const earlier = fieldControlView({ ...field, validation: { runs: [{ procedure: "injection_recovery", metrics: { n_injected: 12 } }] } });
  assert.match(earlier, /earlier run/);
  assert.doesNotMatch(earlier, /0 recovered|undefined|NaN/);
});

test("field report shows actual denominators, empty bins, limits and linked exposures", () => {
  const validation = { runs: [
    { procedure: "injection_recovery", metrics: { n_injected: 1, n_requested: 120, completeness_crossing: { target: .9, status: "UNRESOLVED" },
      completeness_by_snr: [{ snr: 2, injected: 1, recovered: 0, completeness: 0, interval_95: [0, .793] }, { snr: 5, injected: 0, recovered: 0 }],
      by_observation: [{ obs_id: "one<&", requested: 20, injected: 1, recovered: 0, detector: 1 }] } },
    { procedure: "null_detection_inverted", metrics: { n_images: 6, by_threshold: [{ operating: true, observed: 0, per_image: 0,
      per_image_interval_95: [0, .61481], threshold_sigma: 5, by_observation: [{ obs_id: "one<&", searchable_pixels: 299, observed: 0 },
        { obs_id: "two", searchable_pixels: 0, observed: null }] }] } }
  ] };
  const doc = { ...field, validation };
  const page = fieldControlView(doc);
  assert.match(controlLink(doc), /0 recovered · 1 placed of 120 requested/);
  for (const pattern of [/95% Wilson/, /0% – 79.3%/, /Untested/, /No reliable 90%/, /Try a wider field/, /nonzero rate/, /0 – 0.615/,
    /data-id="one&lt;&amp;"/, /299 searchable pixels/, /no inversion test/]) assert.match(page, pattern);
  assert.equal(page.match(/data-action="observation"/g).length, 2);
  assert.doesNotMatch(page, /one<&|NaN|undefined/);
  assert.doesNotMatch(fieldControlView({ ...doc, data_origin: "SYNTHETIC" }), /Try a wider field/);
});
