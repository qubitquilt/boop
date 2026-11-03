#!/usr/bin/env python3
"""Shared fixtures for the analysis-script tests (not a test module).

The synthetic run mirrors the real one: one data-rich non-zero-recall PR
(PR_KEY), one zero-recall PR carrying a class-c row (so the per-PR tables
and the class-c SAME_ISSUE_CALLS guard run end to end), and the remaining
zero-recall PR keys as zero-data PRs.

No TestCase subclasses live here, so unittest discovery never collects this
file; the two test modules import the builders they need.
"""

from __future__ import annotations

import json
from pathlib import Path

import evidence_guard

PR_KEY = "test-owner_test-repo_1-deadbeef"

ZERO_RECALL_PR_KEYS = [
    "Marvell-Consulting_statswales-frontend_626-30ba27a5",
    "PierreJanineh_TechDebtMCP_135-16a54f0f",
    "mheuss_chronicle_14-04ac4c02",
    "scotthamilton77_agents-config_1-1fc78970",
    "simnaut_emdash_2-41d75006",
]

# The zero-recall PR that carries the fixture's class-c row. make_tables.py
# must have a SAME_ISSUE_CALLS entry for this key at golden index 3 —
# agents-config#3 is the one that does. Passing a key without an entry
# (simnaut/emdash#2) exercises the guard's failure path instead; the
# valid-input CLI test asserts the class-c row line, so the entry
# disappearing fails the test.
DEFAULT_CLASS_C_PR_KEY = "scotthamilton77_agents-config_1-1fc78970"


def complete_fingerprint() -> dict:
    return {
        "run": "test-run",
        "aggregates": {
            "pr_count": 1,
            "candidate_count": 2,
            "matched_count": 1,
            "matched_tp_count": 1,
            "novel_tp_count": 1,
            "novel_fp_count": 0,
            "golden_tp_count": 3,
            "golden_covered_count": 1,
        },
        "micro_grounded_recall": 1 / 3,
        "changed_files_sha256": "a" * 64,
    }


def golden_findings() -> list[dict]:
    """PR_KEY's three golden TPs: index 0 is covered by the matched
    candidate, indices 1-2 share a changed file with no candidate."""
    return [
        {
            "file": "src/a.py", "start_line": 1, "end_line": 2,
            "message": "golden one", "tp_fp": "tp", "severity": "high",
            "category": "testing", "scope": "introduced-by-pr",
        },
        {
            "file": "src/only-changed.py", "start_line": 5, "end_line": 5,
            "message": "golden two", "tp_fp": "tp", "severity": "low",
            "category": "reliability", "scope": "introduced-by-pr",
        },
        {
            "file": "src/only-changed.py", "start_line": 9, "end_line": 9,
            "message": "golden three", "tp_fp": "tp", "severity": "low",
            "category": "correctness", "scope": "introduced-by-pr",
        },
    ]


def candidates() -> list[dict]:
    return [
        {
            "file": "src/a.py", "start_line": 1, "end_line": 1,
            "message": "candidate one", "status": "matched_tp",
            "covered_golden_indices": [0], "result_category": "testing",
        },
        {
            "file": "src/b.py", "start_line": 2, "end_line": 2,
            "message": "candidate two", "status": "novel_tp",
            "covered_golden_indices": [], "result_category": "reliability",
        },
    ]


def recorded_metrics() -> dict:
    return {
        "candidate_count": 2,
        "matched_count": 1,
        "matched_tp_count": 1,
        "novel_tp_count": 1,
        "unmatched_fp_count": 0,
        "golden_tp_count": 3,
        "golden_covered_count": 1,
        "grounded_recall": 1 / 3,
    }


def class_c_golden_findings() -> list[dict]:
    """The class-c PR's four golden TPs: indices 0-2 are out of scope
    (class a); index 3 is on a changed file with an unmatched candidate on
    it (class c). Index 3 is the key make_tables.py's SAME_ISSUE_CALLS
    knows for agents-config."""
    return [
        {
            "file": "src/absent-one.py", "start_line": 1, "end_line": 1,
            "message": "out of scope one", "tp_fp": "tp", "severity": "low",
            "category": "testing", "scope": "pre-existing",
        },
        {
            "file": "src/absent-two.py", "start_line": 2, "end_line": 2,
            "message": "out of scope two", "tp_fp": "tp", "severity": "low",
            "category": "reliability", "scope": "pre-existing",
        },
        {
            "file": "src/absent-three.py", "start_line": 3, "end_line": 3,
            "message": "out of scope three", "tp_fp": "tp", "severity": "low",
            "category": "correctness", "scope": "pre-existing",
        },
        {
            "file": "scripts/install.sh", "start_line": 504, "end_line": 508,
            "message": "the class-c golden finding", "tp_fp": "tp",
            "severity": "low", "category": "reliability",
            "scope": "introduced-by-pr",
        },
    ]


def class_c_candidates() -> list[dict]:
    return [{
        "file": "scripts/install.sh", "start_line": 493, "end_line": 493,
        "message": "an unmatched candidate on the golden file",
        "status": "novel_tp", "covered_golden_indices": [],
        "result_category": "reliability",
    }]


def class_c_metrics() -> dict:
    return {
        "candidate_count": 1,
        "matched_count": 0,
        "matched_tp_count": 0,
        "novel_tp_count": 1,
        "unmatched_fp_count": 0,
        "golden_tp_count": 4,
        "golden_covered_count": 0,
        "grounded_recall": 0.0,
    }


def zero_pr_metrics() -> dict:
    return {
        "candidate_count": 0,
        "matched_count": 0,
        "matched_tp_count": 0,
        "novel_tp_count": 0,
        "unmatched_fp_count": 0,
        "golden_tp_count": 0,
        "golden_covered_count": 0,
        "grounded_recall": 0.0,
    }


def coverage_rows() -> list[dict]:
    """The single-PR coverage row the guard unit tests bind against."""
    return [{
        "pr_key": PR_KEY,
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
    }]


def classification_records() -> dict:
    records = []
    for index, finding in enumerate(golden_findings()):
        records.append({
            "golden_index": index,
            "file": finding["file"],
            "category": finding["category"],
            "severity": finding["severity"],
            "tp_fp": "tp",
            "class": "matched" if index == 0 else "b",
        })
    return {PR_KEY: records}


def results_document() -> dict:
    metrics = recorded_metrics()
    return {
        "pr_count": 1,
        "macro": {"overall": dict(metrics)},
        "micro": {"overall": {"grounded_recall": 1 / 3}},
        "per_pr": [{"pr_key": PR_KEY, "metrics": {"overall": dict(metrics)}}],
    }


def build_fake_run(
    base: Path, class_c_pr_key: str = DEFAULT_CLASS_C_PR_KEY
) -> tuple[Path, Path, Path, Path]:
    """A minimal consistent run: PR_KEY is the data-rich non-zero-recall PR,
    class_c_pr_key carries the class-c row, and the remaining zero-recall
    keys are zero-data PRs. Writes scoring/, golden/, and an analysis dir
    holding changed_files.json; returns the four paths plus writes
    run-fingerprint.json next to the analysis dir's parent."""
    run_dir = base / "run"
    golden_dir = base / "golden"
    analysis_dir = base / "analysis"
    for directory in (run_dir / "scoring", golden_dir, analysis_dir):
        directory.mkdir(parents=True)

    zero_data_keys = [key for key in ZERO_RECALL_PR_KEYS if key != class_c_pr_key]
    all_pr_keys = [PR_KEY, class_c_pr_key] + zero_data_keys
    per_pr_metrics = (
        [recorded_metrics(), class_c_metrics()]
        + [zero_pr_metrics() for _ in zero_data_keys]
    )
    aggregate_keys = (
        "candidate_count", "matched_count", "matched_tp_count", "novel_tp_count",
        "unmatched_fp_count", "golden_tp_count", "golden_covered_count",
    )
    macro = {
        key: sum(metrics[key] for metrics in per_pr_metrics)
        for key in aggregate_keys
    }
    macro["grounded_recall"] = (
        macro["golden_covered_count"] / macro["golden_tp_count"]
        if macro["golden_tp_count"] else 0.0
    )
    results = results_document()
    results["pr_count"] = len(all_pr_keys)
    results["macro"] = {"overall": macro}
    # The micro recall must agree with the expanded totals: results_document()
    # carries the single-PR 1/3, which would flow into the fingerprint and
    # let the success tests pass on contradictory numbers.
    results["micro"] = {"overall": {"grounded_recall": macro["grounded_recall"]}}
    results["per_pr"] = (
        [
            {"pr_key": PR_KEY, "metrics": {"overall": dict(recorded_metrics())}},
            {"pr_key": class_c_pr_key, "metrics": {"overall": dict(class_c_metrics())}},
        ]
        + [{"pr_key": key, "metrics": {"overall": dict(zero_pr_metrics())}}
           for key in zero_data_keys]
    )
    (run_dir / "scoring" / "results.json").write_text(json.dumps(results))

    details = [
        {"pr_key": PR_KEY, "candidate_findings": candidates()},
        {"pr_key": class_c_pr_key, "candidate_findings": class_c_candidates()},
    ] + [{"pr_key": key, "candidate_findings": []} for key in zero_data_keys]
    (run_dir / "scoring" / "results.details.json").write_text(json.dumps(details))

    (golden_dir / f"{PR_KEY}.json").write_text(json.dumps({
        "pr_key": PR_KEY,
        "pr": {"repo": "https://github.com/test-owner/test-repo",
               "pr_number": 1, "base": "b" * 40, "head": "d" * 40},
        "findings": golden_findings(),
    }))
    (golden_dir / f"{class_c_pr_key}.json").write_text(json.dumps({
        "pr_key": class_c_pr_key,
        "pr": {"repo": "https://github.com/test-owner/class-c-repo",
               "pr_number": 1, "base": "b" * 40, "head": "d" * 40},
        "findings": class_c_golden_findings(),
    }))
    for key in zero_data_keys:
        # pr_key form is <owner>_<repo>_<n>-<head8>; the owner is the first
        # underscore-separated segment.
        owner = key.rsplit("_", 2)[0]
        (golden_dir / f"{key}.json").write_text(json.dumps({
            "pr_key": key,
            "pr": {"repo": f"https://github.com/{owner}",
                   "pr_number": 1, "base": "b" * 40, "head": "d" * 40},
            "findings": [],
        }))

    changed = {
        PR_KEY: ["src/a.py", "src/only-changed.py"],
        class_c_pr_key: ["scripts/install.sh"],
    }
    changed.update({key: [] for key in zero_data_keys})
    changed_path = analysis_dir / "changed_files.json"
    changed_path.write_text(json.dumps(changed, indent=2, sort_keys=True) + "\n")

    fingerprint = complete_fingerprint()
    fingerprint["aggregates"] = evidence_guard.recorded_aggregates(results)
    fingerprint["micro_grounded_recall"] = evidence_guard.recorded_micro_recall(results)
    fingerprint["changed_files_sha256"] = evidence_guard.sha256_of(changed_path)
    fingerprint_path = base / "run-fingerprint.json"
    fingerprint_path.write_text(json.dumps(fingerprint, indent=2))
    return run_dir, golden_dir, analysis_dir, fingerprint_path
