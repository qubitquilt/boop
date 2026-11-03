#!/usr/bin/env python3
"""CLI-level tests for make_tables.py (stdlib unittest, no deps).

The load_validated_evidence gate is the reason these exist: unit tests on
the individual checks cannot catch a loader that stops calling one of them,
so each gate gets a CLI case that corrupts only that gate's input and
requires a non-zero exit with empty stdout. The valid case also runs the
per-PR tables for real, including a class-c row whose SAME_ISSUE_CALLS
lookup must run.

Shared run fixtures live in fixtures.py.

Run: python3 analysis/test_make_tables.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import evidence_guard
from fixtures import DEFAULT_CLASS_C_PR_KEY, PR_KEY, build_fake_run


class MakeTablesEndToEndTests(unittest.TestCase):
    """Run make_tables.py as a process against the synthetic run."""

    def run_classify(self, run_dir: Path, golden_dir: Path,
                     analysis_dir: Path, fingerprint_path: Path):
        return subprocess.run(
            [
                sys.executable,
                str(HERE / "classify.py"),
                "--run-dir", str(run_dir),
                "--golden-dir", str(golden_dir),
                "--analysis-dir", str(analysis_dir),
                "--fingerprint-file", str(fingerprint_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )

    def run_make_tables(self, analysis_dir: Path, fingerprint_path: Path,
                        results_path: Path):
        return subprocess.run(
            [
                sys.executable,
                str(HERE / "make_tables.py"),
                "--results-json", str(results_path),
                "--analysis-dir", str(analysis_dir),
                "--fingerprint-file", str(fingerprint_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )

    def prepare_analysis(self, base: Path, class_c_pr_key: str = DEFAULT_CLASS_C_PR_KEY):
        run_dir, golden_dir, analysis_dir, fingerprint_path = build_fake_run(
            base, class_c_pr_key=class_c_pr_key
        )
        result = self.run_classify(run_dir, golden_dir, analysis_dir, fingerprint_path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((analysis_dir / "coverage-map.json").exists())
        self.assertTrue((analysis_dir / "miss-classification.json").exists())
        return run_dir, golden_dir, analysis_dir, fingerprint_path

    def assert_rejected(self, result, token: str) -> None:
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(token, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_valid_inputs_render_per_pr_rows_and_class_c(self):
        """The valid case must actually reach the per-PR tables: a class-c
        row renders with its candidate, and the SAME_ISSUE_CALLS lookup is
        exercised (the 'no' cell)."""
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("## Coverage map", result.stdout)
            self.assertIn("### scotthamilton77/agents-config#1", result.stdout)
            # The exact class-c row: this ties the rendered "no" cell and the
            # candidate to the SAME_ISSUE_CALLS lookup, not just to any line
            # in the output.
            self.assertIn(
                "| 3 | `install.sh:504` | reliability | low | c (matching) | "
                "`install.sh:493` (novel_tp) | no | yes |",
                result.stdout,
            )
            # The recorded micro recall renders in the totals row.
            self.assertIn("0.143 (micro, recorded)", result.stdout)
            # A zero-data zero-recall PR still renders its section.
            self.assertIn("### simnaut/emdash#2", result.stdout)

    def test_bundle_micro_recall_matches_the_derived_evidence(self):
        """Reverting the fixture's micro-recall recompute must fail here: the
        bundle's recall has to equal covered/golden from the coverage rows,
        and the pinned counts must match the recorded aggregates."""
        import make_tables

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            evidence = make_tables.load_validated_evidence(
                run_dir / "scoring" / "results.json", analysis_dir, fingerprint_path
            )
            covered = sum(row["covered_golden_tp"] for row in evidence.coverage_rows)
            golden = sum(row["golden_tp"] for row in evidence.coverage_rows)
            macro_recall = json.loads(
                (run_dir / "scoring" / "results.json").read_text()
            )["macro"]["overall"]["grounded_recall"]
            self.assertEqual(evidence.micro_recall, covered / golden)
            self.assertEqual(evidence.micro_recall, macro_recall)
            self.assertEqual(evidence.pr_count, 6)
            self.assertEqual(evidence.golden_tp_count, 7)

    def test_recall_only_mismatch_rejects_before_rendering(self):
        """Only results.json's micro recall changes (the fingerprint and all
        derived evidence are untouched), so the failure must come from the
        recall check specifically — and nothing may reach stdout."""
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            results_path = run_dir / "scoring" / "results.json"
            results = json.loads(results_path.read_text())
            results["micro"]["overall"]["grounded_recall"] = 0.5
            results_path.write_text(json.dumps(results))
            result = self.run_make_tables(analysis_dir, fingerprint_path, results_path)
            self.assert_rejected(result, "grounded_recall")

    def test_changed_files_gate_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            changed_path = analysis_dir / "changed_files.json"
            changed_path.write_text(
                changed_path.read_text().replace("src/only-changed.py", "src/renamed.py")
            )
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "sha256 mismatch")

    def test_coverage_map_gate_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            coverage_path = analysis_dir / "coverage-map.json"
            rows = json.loads(coverage_path.read_text())
            rows[0]["candidates"] += 1
            coverage_path.write_text(json.dumps(rows))
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "does not reconcile")

    def test_classification_gate_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            records_path = analysis_dir / "miss-classification.json"
            records = json.loads(records_path.read_text())
            # Flip a class without changing any TP count: only the class
            # reconciliation can catch it.
            records[PR_KEY][0]["class"] = "b"
            records_path.write_text(json.dumps(records))
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "class-")

    def test_missing_classification_file_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            (analysis_dir / "miss-classification.json").unlink()
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "classify.py")

    def test_missing_derived_evidence_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = build_fake_run(base)
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "classify.py")

    def test_aggregate_mismatch_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            results_path = run_dir / "scoring" / "results.json"
            results = json.loads(results_path.read_text())
            results["macro"]["overall"]["candidate_count"] = 999
            results_path.write_text(json.dumps(results))
            result = self.run_make_tables(analysis_dir, fingerprint_path, results_path)
            self.assert_rejected(result, "candidate_count")

    def test_fingerprint_aggregate_mismatch_rejects_before_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(base)
            fingerprint = json.loads(fingerprint_path.read_text())
            fingerprint["aggregates"]["candidate_count"] = 999
            fingerprint_path.write_text(json.dumps(fingerprint, indent=2))
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "candidate_count")

    def test_class_c_without_call_entry_rejects(self):
        """A class-c row whose PR/index is not in SAME_ISSUE_CALLS must stop
        the render (simnaut/emdash#2 has no entries)."""
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, _, analysis_dir, fingerprint_path = self.prepare_analysis(
                base, class_c_pr_key="simnaut_emdash_2-41d75006"
            )
            result = self.run_make_tables(
                analysis_dir, fingerprint_path, run_dir / "scoring" / "results.json"
            )
            self.assert_rejected(result, "SAME_ISSUE_CALLS entry")


class RenderableEvidenceTests(unittest.TestCase):
    def test_hand_built_bundle_is_rejected(self):
        import make_tables

        with self.assertRaises(RuntimeError):
            make_tables.RenderableEvidence(
                token=object(),  # not the module token
                classification_records={},
                coverage_rows=[],
                changed_files_snapshot=evidence_guard.ChangedFiles(data={}, sha256=""),
                fingerprint={},
            )


if __name__ == "__main__":
    unittest.main()
