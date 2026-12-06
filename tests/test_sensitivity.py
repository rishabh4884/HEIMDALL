import unittest

import numpy as np
from scipy.stats import chi2

from heimdall.targets.sensitivity import sensitivity


def record(times, errors=None):
    if errors is None:
        errors = [1.0] * len(times)
    points = [{"obs_id": str(i), "mjd": t, "flux_sigma_ujy": s} for i, (t, s) in enumerate(zip(times, errors))]
    series = {"series_id": "T", "points": points, "test": {"status": "COMPLETED", "weighted_mean_ujy": 100}}
    return {"analyses": {"variability": {"series": [series]}}}


class CadenceSensitivityTests(unittest.TestCase):
    def test_null_and_same_phase_alias_recover_the_false_alarm_level(self):
        for amplitude, times in [(0, [0, 1, 4]), (20, [0, 10, 20])]:
            result = sensitivity(record(times), 10, amplitude)
            self.assertAlmostEqual(result["series"][0]["phase_mean_power"], result["false_alarm_per_series"])

    def test_actual_noise_draws_agree_with_phase_averaged_power(self):
        times = np.array([0, 0.7, 1.2, 5])
        errors = np.array([1, 1.5, 3, 1.7])
        actual = sensitivity(record(times.tolist(), errors.tolist()), 6, 3)["series"][0]
        rng = np.random.default_rng(25517)
        phases = rng.uniform(0, 2 * np.pi, (40000, 1))
        flux = 3 * np.sin(2 * np.pi * times / 6 + phases) + rng.normal(size=(len(phases), 4)) * errors
        means = np.average(flux, weights=1 / errors ** 2, axis=1)
        recovered = np.mean(np.sum(((flux - means[:, None]) / errors) ** 2, axis=1) > chi2.isf(.01, 3))
        self.assertAlmostEqual(actual["phase_mean_power"], recovered, delta=.012)
        self.assertGreater(actual["phase_max_power"], actual["phase_min_power"])

    def test_missing_errors_and_refused_comparisons_do_not_produce_power(self):
        d = record([0, 1, 5], [1, None, 1])
        self.assertNotIn("phase_mean_power", sensitivity(d)["series"][0])
        s = d["analyses"]["variability"]["series"][0]
        s["comparability"] = {"status": "NOT_COMPARABLE"}
        s["points"][1]["flux_sigma_ujy"] = 1
        self.assertIn("eligible", sensitivity(d)["series"][0]["reason"])
        with self.assertRaises(ValueError):
            sensitivity(d, period_days=float("nan"))
