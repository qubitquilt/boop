#!/usr/bin/env python3
"""Tests for the comparison tooling (stdlib unittest, no deps).

The tooling's job is to report numbers that came from artifacts, and to
say "not recorded" when an artifact does not carry a number. These tests
pin both halves:

  - the fingerprint this tooling builds is the baseline's schema, and the
    baseline's own evidence_guard accepts it (a fingerprint of a
    different shape would narrow the guard's checks);
  - a run whose files carry no token numbers reports "not recorded", not
    a zero;
  - the class counts are summed over the pull requests the caller names.

The synthetic run comes from the baseline's own fixtures, so the shape
under test is the shape the baseline's scripts were built against.

Run: python3 benchmark/analysis/test_compare_runs.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
BASELINE_DIR = REPO_ROOT / "docs" / "bench-eval-20261102-150555"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(BASELINE_DIR / "analysis"))

import build_fingerprint  # noqa: E402
import compare_runs  # noqa: E402
import evidence_guard  # noqa: E402
from fixtures import build_fake_run  # noqa: E402


class FingerprintTests(unittest.TestCase):
    """The fingerprint this tooling writes is the baseline's schema."""

    def test_the_fingerprint_is_the_baseline_schema_and_the_guard_accepts_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _golden_dir, analysis_dir, _fingerprint_path = build_fake_run(base)
            fingerprint = build_fingerprint.build_fingerprint(
                run_dir, analysis_dir, "test-run", evidence_guard
            )
            self.assertEqual(fingerprint["run"], "test-run")
            self.assertEqual(
                sorted(fingerprint["aggregates"]),
                sorted(evidence_guard.REQUIRED_AGGREGATE_KEYS),
            )
            results = json.loads((run_dir / "scoring" / "results.json").read_text())
            self.assertEqual(
                fingerprint["aggregates"], evidence_guard.recorded_aggregates(results)
            )
            self.assertEqual(
                fingerprint["micro_grounded_recall"],
                evidence_guard.recorded_micro_recall(results),
            )
            self.assertEqual(
                fingerprint["changed_files_sha256"],
                evidence_guard.sha256_of(analysis_dir / "changed_files.json"),
            )
            # The guard's own loader accepts it: an incomplete
            # fingerprint must fail at load, so a schema drift here is a
            # hard failure, not a narrowed check.
            loaded = evidence_guard.load_fingerprint(
                _write_fingerprint(base, fingerprint)
            )
            self.assertEqual(loaded["run"], "test-run")


def _write_fingerprint(base: Path, fingerprint: dict) -> Path:
    path = base / "built-fingerprint.json"
    path.write_text(json.dumps(fingerprint, indent=2) + "\n")
    return path


class CostMetricTests(unittest.TestCase):
    """A number that was not recorded says so."""

    def test_tokens_per_review_is_not_recorded_when_the_files_carry_none(self):
        rows = [{"file": "a.json", "usage": {"time_in_ms": 100}}]
        value, source = compare_runs.tokens_per_review(rows)
        self.assertIsNone(value)
        self.assertIn("not recorded", source)
        self.assertIn("time_in_ms", source)

    def test_tokens_per_review_averages_the_reported_totals(self):
        rows = [
            {"file": "a.json", "usage": {"total_tokens": 100}},
            {"file": "b.json", "usage": {"total_tokens": 300}},
        ]
        value, source = compare_runs.tokens_per_review(rows)
        self.assertEqual(value, 200)
        self.assertIn("usage.total_tokens", source)

    def test_model_calls_per_review_reads_the_cost_accounting(self):
        rows = [{"model_calls": 4}, {"model_calls": 6}]
        value, source = compare_runs.model_calls_per_review(rows)
        self.assertEqual(value, 5)
        self.assertIn("model_calls", source)

    def test_model_calls_per_review_is_not_recorded_without_accounting(self):
        value, source = compare_runs.model_calls_per_review([])
        self.assertIsNone(value)
        self.assertIn("not recorded", source)

    def test_wall_clock_per_review_reads_the_findings_files(self):
        rows = [
            {"file": "a.json", "pr_key": "a", "usage": {"time_in_ms": 1000}},
            {"file": "b.json", "pr_key": "b", "usage": {"time_in_ms": 3000}},
        ]
        value, source = compare_runs.wall_ms_per_review(rows)
        self.assertEqual(value, 2)
        self.assertIn("time_in_ms", source)

    def test_wall_clock_per_review_is_not_recorded_without_a_clock(self):
        value, source = compare_runs.wall_ms_per_review(
            [{"file": "a.json", "usage": {}}]
        )
        self.assertIsNone(value)
        self.assertIn("not recorded", source)

    def test_the_cost_metrics_restrict_to_the_pull_requests_under_comparison(self):
        rows = [
            {"file": "a.json", "pr_key": "a", "usage": {"time_in_ms": 1000, "total_tokens": 10}},
            {"file": "b.json", "pr_key": "b", "usage": {"time_in_ms": 3000, "total_tokens": 30}},
        ]
        wall, _ = compare_runs.wall_ms_per_review(rows, {"a"})
        self.assertEqual(wall, 1)
        tokens, _ = compare_runs.tokens_per_review(rows, {"a"})
        self.assertEqual(tokens, 10)
        # A pull request the comparison does not cover is not counted.
        missing, source = compare_runs.wall_ms_per_review(rows, {"c"})
        self.assertIsNone(missing)
        self.assertIn("not recorded", source)


class ArmTests(unittest.TestCase):
    """The class counts come from the coverage map, over the pull
    requests the caller names."""

    def test_class_counts_sum_over_the_named_pull_requests(self):
        arm = compare_runs.Arm(Path("/run"), Path("/run/analysis"))
        arm.coverage_rows = [
            {
                "pr_key": "a",
                "golden_tp": 3,
                "candidates": 2,
                "matched_tp": 1,
                "matched_fp": 0,
                "novel_tp": 1,
                "unmatched_fp": 0,
                "grounded_recall": 1 / 3,
                "miss_a_scope": 0,
                "miss_b_coverage": 2,
                "miss_c_matching": 0,
                "miss_d_on_file_other_issue": 0,
                "covered_golden_tp": 1,
            },
            {
                "pr_key": "b",
                "golden_tp": 4,
                "candidates": 1,
                "matched_tp": 0,
                "matched_fp": 0,
                "novel_tp": 1,
                "unmatched_fp": 0,
                "grounded_recall": 0.0,
                "miss_a_scope": 1,
                "miss_b_coverage": 0,
                "miss_c_matching": 1,
                "miss_d_on_file_other_issue": 2,
                "covered_golden_tp": 0,
            },
        ]
        both = arm.class_counts()
        self.assertEqual(both["b"], 2)
        self.assertEqual(both["c"], 1)
        self.assertEqual(both["d"], 2)
        self.assertEqual(both["golden_tp"], 7)
        self.assertEqual(both["pr_count"], 2)
        only_a = arm.class_counts({"a"})
        self.assertEqual(only_a["b"], 2)
        self.assertEqual(only_a["c"], 0)
        self.assertEqual(only_a["pr_count"], 1)


class EndToEndTests(unittest.TestCase):
    """The tooling drives the baseline's own scripts against a run."""

    def test_analyse_arm_classifies_the_run_with_the_baseline_scripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, golden_dir, analysis_dir, _fingerprint = build_fake_run(base)
            arm = compare_runs.Arm(run_dir, analysis_dir)
            compare_runs.analyse_arm(
                arm,
                BASELINE_DIR / "analysis",
                golden_dir,
                corpus_dir=None,
                scratch=None,
                run_id="test-run",
            )
            self.assertTrue((analysis_dir / "run-fingerprint.json").exists())
            self.assertTrue((analysis_dir / "coverage-map.json").exists())
            self.assertTrue((analysis_dir / "miss-classification.json").exists())
            self.assertTrue((analysis_dir / "tables.md").exists())
            self.assertIn("Coverage map", (analysis_dir / "tables.md").read_text())
            counts = arm.class_counts()
            self.assertEqual(counts["b"], 2)
            self.assertEqual(counts["covered"], 1)


if __name__ == "__main__":
    unittest.main()
