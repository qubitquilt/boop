#!/usr/bin/env python3
"""Tests for the instrument validation and the plan-coverage report.

Two things the comparison depends on, and both are claims about a run
rather than about the tooling, so the tests pin them:

  - the judge's agreement with the recorded baseline is COUNTED per
    metric, and every pull request that disagrees is NAMED with its two
    numbers — a validation that reported only an aggregate would hide
    the pull request that broke;
  - the label vocabulary the judge actually used is counted and shown,
    so a label outside the prompt's `"tp" | "fp"` is visible instead of
    being folded into a number that then reads as a judgement.

And the plan-coverage report: the plan line and the fallback line are
different arms, and the report says which pull request is which.

Run: python3 benchmark/analysis/test_judge_validation.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import compare_runs  # noqa: E402
import plan_coverage  # noqa: E402
import validate_judge  # noqa: E402


def _row(pr_key: str, **columns) -> dict:
    row = {
        "pr_key": pr_key,
        "golden_tp": 3,
        "golden_fp_entries": 0,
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
    }
    row.update(columns)
    return row


class AgreementTests(unittest.TestCase):
    """The agreement is counted per metric, and the disagreements are
    named with both numbers."""

    def test_agreement_counts_the_matches_and_names_the_disagreements(self):
        reference = {"a": _row("a"), "b": _row("b")}
        candidate = {"a": _row("a"), "b": _row("b", miss_b_coverage=3)}
        agree, disagree, rows = validate_judge.agreement(
            reference, candidate, ["a", "b"], "miss_b_coverage"
        )
        self.assertEqual(agree, 1)
        self.assertEqual(disagree, ["b"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["pr_key"], "b")
        self.assertEqual(rows[0]["recorded_baseline"], 2)
        self.assertEqual(rows[0]["old_arm_rejudged"], 3)

    def test_a_ratio_agrees_within_the_precision_it_is_recorded_at(self):
        reference = {"a": _row("a", grounded_recall=1 / 3)}
        candidate = {"a": _row("a", grounded_recall=0.3333333333333333)}
        agree, disagree, _rows = validate_judge.float_agreement(
            reference, candidate, ["a"], "grounded_recall"
        )
        self.assertEqual(agree, 1)
        self.assertEqual(disagree, [])

    def test_a_ratio_that_moved_is_a_disagreement(self):
        reference = {"a": _row("a", grounded_recall=1 / 3)}
        candidate = {"a": _row("a", grounded_recall=0.5)}
        agree, disagree, rows = validate_judge.float_agreement(
            reference, candidate, ["a"], "grounded_recall"
        )
        self.assertEqual(agree, 0)
        self.assertEqual(disagree, ["a"])
        self.assertEqual(rows[0]["old_arm_rejudged"], 0.5)


class LabelVocabularyTests(unittest.TestCase):
    """The label the judge actually used is counted, not folded away."""

    def test_the_classifier_labels_are_counted(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "results.details.json"
            path.write_text(json.dumps([
                {"pr_key": "a", "candidate_findings": [
                    {"status": "novel_fp", "classifier_tp_fp": "true"},
                    {"status": "novel_fp", "classifier_tp_fp": "true"},
                    {"status": "matched_tp", "classifier_tp_fp": None},
                ]},
            ]))
            counts = validate_judge.classifier_labels(path)
            self.assertEqual(counts, {"true": 2})

    def test_no_details_file_means_no_labels(self):
        with tempfile.TemporaryDirectory() as tmp:
            counts = validate_judge.classifier_labels(Path(tmp) / "absent.json")
            self.assertEqual(counts, {})


class CoverageDeltaTests(unittest.TestCase):
    """What moved between two arms is named: the pull request, the file,
    the line and the category."""

    def _arm(self, covered_indices):
        arm = compare_runs.Arm(Path("/run"), Path("/run/analysis"))
        arm.coverage_rows = [_row("a")]
        arm.miss_records = {
            "a": [
                {
                    "golden_index": index,
                    "file": f"src/file{index}.py",
                    "start_line": index + 1,
                    "category": "reliability",
                    "tp_fp": "tp",
                    "class": "matched" if index in covered_indices else "b",
                }
                for index in range(3)
            ]
        }
        return arm

    def test_a_dropped_entry_is_named_with_its_file_and_line(self):
        reference = self._arm({0, 1})
        new = self._arm({0})
        rows = compare_runs.coverage_delta(reference, new)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["pr_key"], "a")
        self.assertEqual([entry["golden_index"] for entry in rows[0]["dropped"]], [1])
        self.assertEqual(rows[0]["dropped"][0]["file"], "src/file1.py")
        self.assertEqual(rows[0]["dropped"][0]["start_line"], 2)
        self.assertEqual(rows[0]["gained"], [])

    def test_a_gained_entry_is_named_too(self):
        reference = self._arm({0})
        new = self._arm({0, 1})
        rows = compare_runs.coverage_delta(reference, new)
        self.assertEqual([entry["golden_index"] for entry in rows[0]["gained"]], [1])
        self.assertEqual(rows[0]["dropped"], [])

    def test_arms_that_cover_the_same_entries_produce_no_rows(self):
        rows = compare_runs.coverage_delta(self._arm({0, 1}), self._arm({0, 1}))
        self.assertEqual(rows, [])

    def test_a_golden_fp_entry_is_not_a_covered_entry(self):
        arm = compare_runs.Arm(Path("/run"), Path("/run/analysis"))
        arm.coverage_rows = [_row("a")]
        arm.miss_records = {
            "a": [{"golden_index": 0, "file": "src/x.py", "start_line": 1,
                   "category": "testing", "tp_fp": "fp", "class": "matched"}]
        }
        self.assertEqual(compare_runs.covered_entries(arm, "a"), {})


class PlanCoverageTests(unittest.TestCase):
    """The plan line and the fallback line are different arms."""

    def test_the_log_yields_a_verdict_per_pull_request(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "run.log"
            path.write_text("\n".join([
                json.dumps({"stage": "plan", "msg": plan_coverage.PLAN_LINE,
                            "pr": "owner/repo#1", "packets": 2,
                            "changed_ranges": 3, "assigned_ranges": 3}),
                json.dumps({"stage": "plan", "msg": plan_coverage.FALLBACK_LINE,
                            "pr": "owner/other#2",
                            "reason": "the plan left 1 changed range(s) unassigned"}),
                json.dumps({"stage": "expert", "msg": "starting", "pr": "owner/repo#1"}),
            ]) + "\n")
            verdicts = plan_coverage.parse_log(path)
            self.assertEqual(len(verdicts), 2)
            self.assertTrue(verdicts["owner/repo#1"]["ran_plan"])
            self.assertEqual(verdicts["owner/repo#1"]["packets"], 2)
            self.assertFalse(verdicts["owner/other#2"]["ran_plan"])
            self.assertIn("unassigned", verdicts["owner/other#2"]["reason"])

    def test_a_later_verdict_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "run.log"
            path.write_text("\n".join([
                json.dumps({"stage": "plan", "msg": plan_coverage.FALLBACK_LINE,
                            "pr": "owner/repo#1", "reason": "first"}),
                json.dumps({"stage": "plan", "msg": plan_coverage.PLAN_LINE,
                            "pr": "owner/repo#1", "packets": 1}),
            ]) + "\n")
            verdicts = plan_coverage.parse_log(path)
            self.assertTrue(verdicts["owner/repo#1"]["ran_plan"])

    def test_a_survey_stage_fallback_is_a_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "run.log"
            path.write_text(json.dumps({
                "stage": "survey", "msg": plan_coverage.FALLBACK_LINE,
                "pr": "owner/repo#1",
                "reason": "the survey named no contract card",
            }) + "\n")
            verdicts = plan_coverage.parse_log(path)
            self.assertFalse(verdicts["owner/repo#1"]["ran_plan"])
            self.assertEqual(
                verdicts["owner/repo#1"]["fallback_stage"], "survey"
            )
            self.assertIn("no contract card", verdicts["owner/repo#1"]["reason"])

    def test_the_findings_key_is_attached_when_the_findings_are_known(self):
        with tempfile.TemporaryDirectory() as tmp:
            findings = Path(tmp) / "findings"
            findings.mkdir()
            (findings / "owner_repo_1-deadbeef.json").write_text("{}")
            path = Path(tmp) / "run.log"
            path.write_text(json.dumps({"stage": "plan", "msg": plan_coverage.PLAN_LINE,
                                        "pr": "owner/repo#1"}) + "\n")
            verdicts = plan_coverage.parse_log(path)
            plan_coverage.attach_keys(verdicts, findings)
            self.assertEqual(verdicts["owner/repo#1"]["pr_key"], "owner_repo_1-deadbeef")


class ArmSplitTests(unittest.TestCase):
    """The plan group and the fallback group are separated, so the
    reviewer's model and the plan's shape are not confused."""

    def _arms(self, plan_b, fallback_b):
        arms = {}
        for name, plan_delta, fallback_delta in (
            ("old arm, re-judged (same judge)", 0, 0),
            ("new arm, plan pipeline (same judge)", 10, 1),
        ):
            arm = compare_runs.Arm(Path("/run"), Path("/run/analysis"))
            arm.coverage_rows = [
                _row("plan-pr", miss_b_coverage=plan_b + plan_delta),
                _row("fallback-pr", miss_b_coverage=fallback_b + fallback_delta),
            ]
            arms[name] = arm
        return arms

    def test_the_split_reports_each_group_and_the_growth_in_each(self):
        arms = self._arms(2, 4)
        plan_coverage = {
            "pull_requests": [
                {"pr": "a#1", "pr_key": "plan-pr", "ran_plan": True},
                {"pr": "b#2", "pr_key": "fallback-pr", "ran_plan": False},
            ]
        }
        document = compare_runs.render_arm_split(
            arms, None, "old arm, re-judged (same judge)",
            "new arm, plan pipeline (same judge)", plan_coverage,
        )
        self.assertIn("Ran the plan (the new shape)", document)
        self.assertIn("Fell back (the old shape, the new model)", document)
        # The plan group's growth is named separately from the fallback
        # group's, because one is the shape and the other is the model.
        self.assertIn("grew on BOTH groups", document)
        self.assertIn("+10", document)
        self.assertIn("+1", document)
        self.assertIn("| 1 | 3 | 2 | 12 | +10 |", document)
        self.assertIn("| 1 | 3 | 4 | 5 | +1 |", document)

    def test_no_split_without_a_plan_coverage_artifact(self):
        arms = self._arms(25, 119)
        document = compare_runs.render_arm_split(
            arms, None, "old arm, re-judged (same judge)",
            "new arm, plan pipeline (same judge)", None,
        )
        self.assertEqual(document, "")


class DocumentTests(unittest.TestCase):
    """The comparison document carries the instrument validation, the
    plan coverage and the coverage verdict."""

    def test_the_document_carries_the_validation_the_plan_coverage_and_the_verdict(self):
        arms = {
            "recorded baseline (judge: claude-sonnet-5)": compare_runs.Arm(
                Path("/base"), Path("/base/analysis")
            ),
            "old arm, re-judged (same judge)": compare_runs.Arm(
                Path("/old"), Path("/old/analysis")
            ),
            "new arm, plan pipeline (same judge)": compare_runs.Arm(
                Path("/new"), Path("/new/analysis")
            ),
        }
        for name, arm in arms.items():
            arm.coverage_rows = [_row("a")]
            arm.results = {"eval_config": {"matcher_model": "m", "classifier_model": "m"}}
        arms["recorded baseline (judge: claude-sonnet-5)"].coverage_rows = [_row("a")]
        arms["new arm, plan pipeline (same judge)"].coverage_rows = [
            _row("a", miss_b_coverage=3)
        ]
        validation = {
            "judge": "the free model",
            "verdict_paragraph": "**The judge reproduces the baseline.**",
            "metrics": [
                {
                    "label": "Coverage misses (class b)",
                    "agree": 1, "total": 1, "rate": 1.0,
                    "disagree_count": 0, "rows": [],
                }
            ],
            "split": {"classifier_labels": {"true": 3}},
        }
        document = compare_runs.render(
            arms,
            compare_runs.comparison_rows(arms, None),
            None,
            [],
            {name: {} for name in arms},
            "old arm, re-judged (same judge)",
            "new arm, plan pipeline (same judge)",
            validation=validation,
            plan_coverage={
                "plan_ran": 4, "fell_back": 1, "pull_request_count": 5,
                "pull_requests": [
                    {
                        "pr": "owner/repo#1",
                        "ran_plan": True,
                        "reason": "",
                        "packets": 1,
                        "changed_ranges": 2,
                        "assigned_ranges": 2,
                    },
                    {
                        "pr": "owner/other#2",
                        "ran_plan": False,
                        "reason": "the plan left 1 changed range(s) unassigned",
                        "packets": None,
                        "changed_ranges": None,
                        "assigned_ranges": None,
                    },
                ],
            },
            delta_rows=[],
            cost_notes=["**A caveat.**"],
        )
        self.assertIn("The judge reproduces the baseline.", document)
        self.assertIn("Coverage misses (class b)", document)
        self.assertIn("4 of 5 pull request(s) in the new run ran the plan", document)
        self.assertIn("The coverage-miss class (b) GREW", document)
        self.assertIn("**A caveat.**", document)


if __name__ == "__main__":
    unittest.main()
