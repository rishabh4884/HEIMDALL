"""Acquisition and analysis share one metadata-only selector."""
import math
import random
import unittest
from types import SimpleNamespace

from heimdall.targets.investigate import _obs_time, select_observations


def row(i, t, det=1, fallback=None):
    def entry(x):
        return SimpleNamespace(value=x, is_available=x is not None)
    return SimpleNamespace(obs_id=f"o{i}", metadata={"mjd_avg_utc": entry(t), "time_start_mjd": entry(fallback),
                                                  "detector": entry(det), "release": entry("test")})


class SelectionTests(unittest.TestCase):
    def test_unused_even_division_and_singletons_are_redistributed(self):
        rows = [row(0, 100)]
        for e in range(1, 6):
            for d in (2, 4):
                rows.extend(row(len(rows), 100+e*100+j*.2, d) for j in range(8))
        for budget in (1, 2, 6, 8, 11, 16, 32, 64):
            chosen, rule = select_observations(rows, budget, 5.)
            self.assertEqual(len(chosen), budget)
            self.assertEqual(len(set(rule["priority_order"])), budget)
            self.assertEqual(rule["n_epochs_selected"], min(6,budget))
            self.assertEqual(rule["n_groups"], min(11,budget))
            self.assertEqual(sum(len(g["obs_ids"]) for g in rule["groups"]), budget)
            self.assertEqual(_obs_time(chosen[0]), 100.)
            if budget >= 2:
                self.assertGreaterEqual(_obs_time(chosen[-1]), 600.)
            if budget > 11:
                counts = [len(g["obs_ids"]) for g in rule["groups"] if g["n_available"] > 1]
                self.assertLessEqual(max(counts) - min(counts), 1)

    def test_more_exposures_keep_the_smaller_sample_across_random_cadences(self):
        rng = random.Random(708503)
        for _ in range(24):
            rows = [row(i, 58000+rng.randint(0,13)*50+rng.random()*3, rng.randint(1,6))
                    for i in range(rng.randint(7, 150))]
            rng.shuffle(rows)
            seq = select_observations(rows, 64, 5.)[1]["priority_order"]
            for cap in (1, 3, 12, 16, 24, 32, 64):
                rng.shuffle(rows)
                picks, selection = select_observations(rows, cap, 5.)
                self.assertEqual(selection["priority_order"], seq[:cap])
                times = list(map(_obs_time, picks))
                self.assertEqual(times, sorted(times))
                self.assertEqual(len(times), min(cap, len(rows)))

    def test_duplicate_observation_missing_and_invalid_times(self):
        rows = [row(0, float("nan"), fallback=58000.), row(0, 58000.), row(1, None), row(2, math.inf), row(3, "bad"), row(4, 58002.)]
        picks, rule = select_observations(rows, 16, 5.)
        self.assertEqual([o.obs_id for o in picks], ["o0", "o4"])
        self.assertEqual((rule["n_missing_time"], rule["n_duplicate_ids"], rule["n_timed_unique"]), (3,1,2))
        self.assertEqual(select_observations([row(0, None)], 16, 5.)[0], [])

    def test_single_detector_prefers_time_coverage_over_row_density(self):
        rows = [row(i, t) for i,t in enumerate([0,.01,.02,.03,.04,.05,1.9,4.])]
        self.assertEqual([_obs_time(o) for o in select_observations(rows, 3, 5.)[0]], [0,1.9,4.])

    def test_scarce_budget_covers_unique_epochs_with_uneven_detector_counts(self):
        rows = [row(i, 200.+i*.1, i+1) for i in range(6)] + [row(6, 500.), row(7, 520.)]
        chosen, rule = select_observations(rows, 3, 5.)
        self.assertEqual(len(chosen), 3)
        self.assertEqual(rule["n_epochs_selected"],3)
        self.assertEqual(rule["n_groups_available"],8)
