#!/usr/bin/env python3
"""Failure-path fixtures for the run-input guard (stdlib unittest, no deps).

Every failure path the guard implements gets a fixture: an incomplete
fingerprint (each missing piece), a sha256 mismatch, a PR-key mismatch, a
bad candidate status, a broken status partition, a missing per-PR novel
count, covered-entry drift, derived-evidence drift in either direction
(coverage-map totals, per-PR class counts), and the class-move case where
a TP count stays equal but a class flips.

The shared run fixtures live in fixtures.py; the make_tables.py CLI tests
live in test_make_tables.py.

The ClassifyEndToEnd tests run classify.py as a process against the
synthetic run and assert the real contract: a mismatch exits non-zero
BEFORE anything is written.

Run: python3 analysis/test_evidence_guard.py
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import derived_evidence
import evidence_guard
from fixtures import (
    PR_KEY,
    build_fake_run,
    candidates,
    classification_records,
    complete_fingerprint,
    coverage_rows,
    golden_findings,
    recorded_metrics,
    results_document,
)


class LoadFingerprintTests(unittest.TestCase):
    def write_and_load(self, fingerprint: dict):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "run-fingerprint.json"
            path.write_text(json.dumps(fingerprint))
            return evidence_guard.load_fingerprint(path)

    def test_missing_file_exits(self):
        with self.assertRaises(SystemExit):
            evidence_guard.load_fingerprint(Path("/nonexistent/fingerprint.json"))

    def test_missing_run_exits(self):
        fingerprint = complete_fingerprint()
        del fingerprint["run"]
        with self.assertRaises(SystemExit):
            self.write_and_load(fingerprint)

    def test_missing_aggregates_exits(self):
        fingerprint = complete_fingerprint()
        del fingerprint["aggregates"]
        with self.assertRaises(SystemExit):
            self.write_and_load(fingerprint)

    def test_partial_aggregates_exits(self):
        fingerprint = complete_fingerprint()
        del fingerprint["aggregates"]["golden_covered_count"]
        with self.assertRaises(SystemExit):
            self.write_and_load(fingerprint)

    def test_missing_micro_recall_exits(self):
        fingerprint = complete_fingerprint()
        del fingerprint["micro_grounded_recall"]
        with self.assertRaises(SystemExit):
            self.write_and_load(fingerprint)

    def test_missing_sha256_exits(self):
        fingerprint = complete_fingerprint()
        del fingerprint["changed_files_sha256"]
        with self.assertRaises(SystemExit):
            self.write_and_load(fingerprint)

    def test_complete_fingerprint_loads(self):
        self.assertEqual(self.write_and_load(complete_fingerprint())["run"], "test-run")


class CheckTests(unittest.TestCase):
    def test_check_aggregates_detects_mismatch(self):
        results = results_document()
        results["macro"]["overall"]["candidate_count"] = 999
        failures = evidence_guard.check_aggregates(results, complete_fingerprint())
        self.assertTrue(any("candidate_count" in f for f in failures))

    def test_check_aggregates_passes_when_equal(self):
        self.assertEqual(
            evidence_guard.check_aggregates(results_document(), complete_fingerprint()),
            [],
        )

    def test_check_micro_recall_detects_mismatch(self):
        results = results_document()
        results["micro"]["overall"]["grounded_recall"] = 0.5
        self.assertTrue(evidence_guard.check_micro_recall(results, complete_fingerprint()))

    def test_check_changed_files_detects_hash_mismatch(self):
        snapshot = evidence_guard.ChangedFiles(
            data={PR_KEY: ["src/a.py"]}, sha256="0" * 64
        )
        failures = evidence_guard.check_changed_files(
            snapshot, results_document(), complete_fingerprint()
        )
        self.assertTrue(any("sha256 mismatch" in f for f in failures))

    def test_check_changed_files_detects_key_set_mismatch(self):
        fingerprint = complete_fingerprint()
        results = results_document()
        results["per_pr"].append({
            "pr_key": "other-owner_other-repo_9-00000000",
            "metrics": {"overall": dict(recorded_metrics())},
        })
        snapshot = evidence_guard.ChangedFiles(
            data={PR_KEY: ["src/a.py"]},
            sha256=fingerprint["changed_files_sha256"],
        )
        failures = evidence_guard.check_changed_files(snapshot, results, fingerprint)
        self.assertTrue(any("PR keys do not match" in f for f in failures))

    def test_load_changed_files_missing_exits(self):
        with self.assertRaises(SystemExit):
            evidence_guard.load_changed_files(Path("/nonexistent/changed_files.json"))

    def test_load_changed_files_malformed_exits(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "changed_files.json"
            path.write_text("{not json")
            with self.assertRaises(SystemExit):
                evidence_guard.load_changed_files(path)

    def test_load_changed_files_hashes_the_raw_bytes(self):
        """The hash must be of the file's raw bytes, not of a
        re-serialization of the parsed object: the fixture carries
        non-canonical whitespace, so the two differ and a regression that
        hashed json.dumps(changed) would fail here."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "changed_files.json"
            raw = '{ "%s" : [ "src/a.py" ] }' % PR_KEY  # non-canonical bytes
            path.write_text(raw)
            snapshot = evidence_guard.load_changed_files(path)
        self.assertEqual(snapshot.data, {PR_KEY: ["src/a.py"]})
        raw_hash = hashlib.sha256(raw.encode("utf-8")).hexdigest()
        self.assertEqual(snapshot.sha256, raw_hash)
        reserialized_hash = hashlib.sha256(
            json.dumps(snapshot.data).encode("utf-8")
        ).hexdigest()
        self.assertNotEqual(snapshot.sha256, reserialized_hash)

    def test_check_coverage_map_rejects_unknown_column(self):
        rows = coverage_rows()
        rows[0]["made_up_column"] = 1
        failures = derived_evidence.check_coverage_map(rows, complete_fingerprint())
        self.assertTrue(any("does not match the row schema" in f for f in failures))

    def test_check_coverage_map_rejects_missing_column(self):
        rows = coverage_rows()
        del rows[0]["covered_golden_tp"]
        failures = derived_evidence.check_coverage_map(rows, complete_fingerprint())
        self.assertTrue(any("does not match the row schema" in f for f in failures))

    def test_check_candidate_statuses_rejects_unknown_status(self):
        candidates_list = candidates()
        candidates_list[1]["status"] = "mysteriously_unjudged"
        failures = evidence_guard.check_candidate_statuses(
            PR_KEY, candidates_list, recorded_metrics()
        )
        self.assertTrue(any("invalid status" in f for f in failures))

    def test_check_candidate_statuses_rejects_partition_break(self):
        metrics = recorded_metrics()
        metrics["candidate_count"] = 3
        failures = evidence_guard.check_candidate_statuses(PR_KEY, candidates(), metrics)
        self.assertTrue(any("partition check failed" in f for f in failures))

    def test_check_candidate_statuses_fails_on_missing_novel_count(self):
        metrics = recorded_metrics()
        del metrics["novel_tp_count"]
        failures = evidence_guard.check_candidate_statuses(PR_KEY, candidates(), metrics)
        self.assertTrue(any("novel_tp_count (None)" in f for f in failures))

    def test_check_candidate_statuses_fails_on_missing_unmatched_fp_count(self):
        metrics = recorded_metrics()
        del metrics["unmatched_fp_count"]
        failures = evidence_guard.check_candidate_statuses(PR_KEY, candidates(), metrics)
        self.assertTrue(any("unmatched_fp_count (None)" in f for f in failures))

    def test_check_covered_entries_detects_drift(self):
        metrics = recorded_metrics()
        metrics["golden_covered_count"] = 2
        failures = evidence_guard.check_covered_entries(
            PR_KEY, candidates(), golden_findings(), metrics
        )
        self.assertTrue(any("golden TP entries covered" in f for f in failures))

    def test_check_coverage_map_detects_drift(self):
        rows = coverage_rows()
        rows[0]["candidates"] = 999
        failures = derived_evidence.check_coverage_map(rows, complete_fingerprint())
        self.assertTrue(any("total candidates (999)" in f for f in failures))

    def test_check_coverage_map_passes_when_bound(self):
        self.assertEqual(
            derived_evidence.check_coverage_map(coverage_rows(), complete_fingerprint()),
            [],
        )

    def test_check_classification_records_detects_class_move(self):
        """A record moved from one class to another (b to matched here, the
        d-to-matched shape of the finding) keeps its PR's TP count
        unchanged; the per-class binding must still fail."""
        records = classification_records()
        moved = dict(records[PR_KEY][1])
        moved["class"] = "matched"  # b -> matched, no compensating change
        records[PR_KEY][1] = moved
        failures = derived_evidence.check_classification_records(
            records, coverage_rows(), complete_fingerprint()
        )
        self.assertTrue(any("class-b golden TPs" in f for f in failures))
        self.assertTrue(any("class-matched golden TPs" in f for f in failures))

    def test_check_classification_records_missing_pr_fails(self):
        records = classification_records()
        del records[PR_KEY]
        failures = derived_evidence.check_classification_records(
            records, coverage_rows(), complete_fingerprint()
        )
        self.assertTrue(any("no records for" in f for f in failures))

    def test_check_classification_records_unrendered_pr_fails(self):
        """A PR present only in miss-classification.json must not go
        uncounted: its TPs would otherwise escape the run-wide total."""
        records = classification_records()
        records["extra-owner_extra-repo_7-00000000"] = [
            {"golden_index": 0, "file": "src/z.py", "category": "testing",
             "severity": "low", "tp_fp": "tp", "class": "b"}
        ]
        failures = derived_evidence.check_classification_records(
            records, coverage_rows(), complete_fingerprint()
        )
        self.assertTrue(any("does not render" in f for f in failures))
        self.assertTrue(any("golden TPs across the run" in f for f in failures))

    def test_check_classification_records_detects_offsetting_golden_tp_edits(self):
        """golden_tp shifted 3/3 -> 4/2 keeps the run-wide total equal, so
        only the per-PR total check can catch it (the reported trap)."""
        second_pr = "second_owner_second-repo_2-11111111"
        rows = coverage_rows()
        rows.append(dict(rows[0], pr_key=second_pr))
        records = classification_records()
        records[second_pr] = classification_records()[PR_KEY]
        rows[0]["golden_tp"] = 4  # offsetting edits: sum still 6
        rows[1]["golden_tp"] = 2
        fingerprint = complete_fingerprint()
        fingerprint["aggregates"]["golden_tp_count"] = 6
        failures = derived_evidence.check_classification_records(records, rows, fingerprint)
        per_pr_total_failures = [f for f in failures if "golden TPs for" in f]
        self.assertEqual(len(per_pr_total_failures), 2)
        self.assertFalse(any("golden TPs across the run" in f for f in failures))

    def test_check_classification_records_passes_when_bound(self):
        self.assertEqual(
            derived_evidence.check_classification_records(
                classification_records(), coverage_rows(), complete_fingerprint()
            ),
            [],
        )


class BuildCoverageRowTests(unittest.TestCase):
    """Tie the producer (classify.build_coverage_row) to the declared row
    schema, so a dropped or renamed column fails here instead of only when
    make_tables runs on real data. The fixtures include a matched_fp
    candidate, so the matched_fp column is exercised rather than always
    zero."""

    def build_candidates(self) -> list[dict]:
        return candidates() + [{
            "file": "src/a.py", "start_line": 9, "end_line": 9,
            "message": "matched fp candidate", "status": "matched_fp",
            "covered_golden_indices": [], "result_category": "security",
        }]

    def build_metrics(self) -> dict:
        metrics = recorded_metrics()
        metrics["candidate_count"] = 3   # two judged candidates + one matched_fp
        metrics["matched_count"] = 2     # one matched_tp + one matched_fp
        return metrics

    def build_fingerprint(self) -> dict:
        fingerprint = complete_fingerprint()
        fingerprint["aggregates"]["candidate_count"] = 3
        fingerprint["aggregates"]["matched_count"] = 2
        return fingerprint

    def built_row(self) -> dict:
        sys.path.insert(0, str(HERE))
        import classify

        return classify.build_coverage_row(
            PR_KEY,
            classification_records()[PR_KEY],
            self.build_candidates(),
            self.build_metrics(),
        )

    def test_row_keys_match_the_declared_schema(self):
        self.assertEqual(
            set(self.built_row()),
            set(derived_evidence.COVERAGE_ROW_COLUMNS),
        )

    def test_built_row_carries_the_matched_fp_count(self):
        self.assertEqual(self.built_row()["matched_fp"], 1)

    def test_built_row_round_trips_through_check_coverage_map(self):
        failures = derived_evidence.check_coverage_map(
            [self.built_row()], self.build_fingerprint()
        )
        self.assertEqual(failures, [])

    def test_build_coverage_row_raises_on_schema_drift(self):
        sys.path.insert(0, str(HERE))
        import classify

        saved_columns = derived_evidence.COVERAGE_ROW_COLUMNS
        try:
            derived_evidence.COVERAGE_ROW_COLUMNS = saved_columns + ("bogus_column",)
            with self.assertRaises(RuntimeError):
                classify.build_coverage_row(
                    PR_KEY,
                    classification_records()[PR_KEY],
                    self.build_candidates(),
                    self.build_metrics(),
                )
        finally:
            derived_evidence.COVERAGE_ROW_COLUMNS = saved_columns


class ClassifyEndToEndTests(unittest.TestCase):
    def run_classify(self, base: Path, fingerprint_path: Path, analysis_dir: Path):
        return subprocess.run(
            [
                sys.executable,
                str(HERE / "classify.py"),
                "--run-dir", str(base / "run"),
                "--golden-dir", str(base / "golden"),
                "--analysis-dir", str(analysis_dir),
                "--fingerprint-file", str(fingerprint_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_happy_path_writes_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, golden_dir, analysis_dir, fingerprint_path = build_fake_run(base)
            result = self.run_classify(base, fingerprint_path, analysis_dir)
            self.assertEqual(result.returncode, 0, result.stderr)
            coverage = json.loads((analysis_dir / "coverage-map.json").read_text())
            self.assertEqual(coverage[0]["covered_golden_tp"], 1)
            self.assertEqual(coverage[0]["miss_b_coverage"], 2)
            records = json.loads((analysis_dir / "miss-classification.json").read_text())
            self.assertEqual(
                [record["class"] for record in records[PR_KEY]],
                ["matched", "b", "b"],
            )

    def test_fingerprint_mismatch_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            run_dir, golden_dir, analysis_dir, fingerprint_path = build_fake_run(base)
            fingerprint = json.loads(fingerprint_path.read_text())
            fingerprint["aggregates"]["candidate_count"] = 999  # never the fixture's real count
            fingerprint_path.write_text(json.dumps(fingerprint, indent=2))
            result = self.run_classify(base, fingerprint_path, analysis_dir)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("candidate_count", result.stderr)
            self.assertFalse((analysis_dir / "miss-classification.json").exists())
            self.assertFalse((analysis_dir / "coverage-map.json").exists())


if __name__ == "__main__":
    unittest.main()
