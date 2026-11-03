#!/usr/bin/env python3
"""Shared evidence-integrity validation for the golden-miss analysis.

classify.py (classification + writes) and make_tables.py (rendering) both
reconcile their inputs against a run-fingerprint.json before producing
output. This module is the single implementation of that reconciliation, so
the two scripts cannot drift apart when the fingerprint schema changes.

A fingerprint file describes exactly one run and must carry:

  run                     the run id the fingerprint describes
  aggregates              the recorded aggregate counts; EVERY key in
                          REQUIRED_AGGREGATE_KEYS must be present
  micro_grounded_recall   the recorded micro grounded recall
  changed_files_sha256    sha256 of the changed_files.json the analysis
                          derives from

A fingerprint missing any of these fails loudly at load. A partial
fingerprint must never narrow the checks to the subset it happens to carry:
that fallback is the silent-regeneration bug this guard exists to stop.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

REQUIRED_AGGREGATE_KEYS = (
    "pr_count",
    "candidate_count",
    "matched_count",
    "matched_tp_count",
    "novel_tp_count",
    "novel_fp_count",
    "golden_tp_count",
    "golden_covered_count",
)

VALID_CANDIDATE_STATUSES = frozenset(
    {"matched_tp", "matched_fp", "novel_tp", "novel_fp"}
)


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_fingerprint(path: Path) -> dict:
    """Load and schema-check a run-fingerprint.json.

    Raises SystemExit when the file is missing or incomplete: every check
    downstream assumes the full schema, and an incomplete fingerprint would
    otherwise silently skip the checks it does not carry.
    """
    if not path.exists():
        raise SystemExit(
            f"no fingerprint file at {path}\n"
            "  --fingerprint-file must point at the run's "
            "run-fingerprint.json (the default is this script's directory)"
        )
    fingerprint = json.loads(path.read_text())

    failures: list[str] = []
    if not fingerprint.get("run"):
        failures.append(
            "fingerprint is missing 'run' (the id of the run it describes)"
        )
    fingerprint_aggregates = fingerprint.get("aggregates")
    if not isinstance(fingerprint_aggregates, dict):
        failures.append(
            "fingerprint is missing 'aggregates' — without it none of the "
            "aggregate checks can run, so the inputs cannot be verified "
            "against the recorded run"
        )
    else:
        for key in REQUIRED_AGGREGATE_KEYS:
            if key not in fingerprint_aggregates:
                failures.append(
                    f"fingerprint aggregates missing '{key}' — a partial "
                    "fingerprint would narrow the checks to the keys it "
                    "happens to carry"
                )
    if fingerprint.get("micro_grounded_recall") is None:
        failures.append("fingerprint is missing 'micro_grounded_recall'")
    if not fingerprint.get("changed_files_sha256"):
        failures.append("fingerprint is missing 'changed_files_sha256'")

    if failures:
        for failure in failures:
            print(f"FINGERPRINT INVALID: {failure}", file=sys.stderr)
        print(
            f"{len(failures)} fingerprint schema check(s) failed; fix "
            "run-fingerprint.json before running",
            file=sys.stderr,
        )
        raise SystemExit(1)
    return fingerprint


def recorded_aggregates(results: dict) -> dict:
    """The aggregate counts exactly as results.json records them.

    Keys match REQUIRED_AGGREGATE_KEYS; novel_fp_count is recorded in
    results.json under the name unmatched_fp_count.
    """
    macro = results["macro"]["overall"]
    return {
        "pr_count": results["pr_count"],
        "candidate_count": macro["candidate_count"],
        "matched_count": macro["matched_count"],
        "matched_tp_count": macro["matched_tp_count"],
        "novel_tp_count": macro["novel_tp_count"],
        "novel_fp_count": macro["unmatched_fp_count"],
        "golden_tp_count": macro["golden_tp_count"],
        "golden_covered_count": macro["golden_covered_count"],
    }


def recorded_micro_recall(results: dict) -> float:
    return results["micro"]["overall"]["grounded_recall"]


def check_aggregates(results: dict, fingerprint: dict) -> list[str]:
    """results.json aggregates vs the fingerprint. Returns failure strings."""
    fingerprint_aggregates = fingerprint["aggregates"]
    recorded = recorded_aggregates(results)
    failures = []
    for key in REQUIRED_AGGREGATE_KEYS:
        if recorded[key] != fingerprint_aggregates[key]:
            failures.append(
                f"recorded {key} = {recorded[key]}, fingerprint "
                f"({fingerprint['run']}) says "
                f"{fingerprint_aggregates[key]} — these outputs describe "
                "the fingerprinted run; a different input must not "
                "overwrite them"
            )
    return failures


def check_micro_recall(results: dict, fingerprint: dict) -> list[str]:
    """results.json micro grounded recall vs the fingerprint."""
    recorded = recorded_micro_recall(results)
    expected = fingerprint["micro_grounded_recall"]
    if recorded != expected:
        return [
            f"results.json micro grounded_recall ({recorded}) does not "
            f"match the fingerprint ({expected}) for run "
            f"{fingerprint['run']} — refusing to render totals from an "
            "unrelated run"
        ]
    return []


def check_changed_files(
    changed: dict, changed_path: Path, results: dict, fingerprint: dict
) -> list[str]:
    """changed_files.json identity: the sha256 pinned in the fingerprint,
    and a PR-key set exactly equal to results.json's per-PR keys.

    changed_files.json decides every scope classification (class a vs
    b/c/d), so it must be bound to the recorded run before anything is
    written or rendered. Returns failure strings.
    """
    failures = []
    actual_hash = sha256_of(changed_path)
    expected_hash = fingerprint["changed_files_sha256"]
    if actual_hash != expected_hash:
        failures.append(
            f"changed_files.json sha256 mismatch: {actual_hash} != recorded "
            f"{expected_hash} — the diff inputs changed since the committed "
            "analysis was derived"
        )
    results_pr_keys = {pr["pr_key"] for pr in results["per_pr"]}
    changed_pr_keys = set(changed.keys())
    if results_pr_keys != changed_pr_keys:
        missing = sorted(results_pr_keys - changed_pr_keys)
        extra = sorted(changed_pr_keys - results_pr_keys)
        failures.append(
            f"changed_files.json PR keys do not match results.json "
            f"(missing: {missing or 'none'}, extra: {extra or 'none'})"
        )
    return failures


def check_candidate_statuses(
    pr_key: str, candidates: list[dict], recorded_metrics: dict
) -> list[str]:
    """Per-PR candidate status validation: every status is one of the four
    judged outcomes, and the status partition reconciles with the recorded
    candidate_count and novel counts. Returns failure strings."""
    failures = []
    matched_count = 0
    novel_tp_count = 0
    novel_fp_count = 0
    for index, candidate in enumerate(candidates):
        status = candidate.get("status")
        if status not in VALID_CANDIDATE_STATUSES:
            failures.append(
                f"{pr_key}: candidate #{index} has invalid status "
                f"{status!r} — expected one of "
                f"{sorted(VALID_CANDIDATE_STATUSES)}"
            )
            continue
        if status in ("matched_tp", "matched_fp"):
            matched_count += 1
        elif status == "novel_tp":
            novel_tp_count += 1
        else:
            novel_fp_count += 1

    partition_total = matched_count + novel_tp_count + novel_fp_count
    recorded_total = recorded_metrics.get("candidate_count")
    if partition_total != recorded_total:
        failures.append(
            f"{pr_key}: partition check failed — matched ({matched_count}) "
            f"+ novel_tp ({novel_tp_count}) + novel_fp ({novel_fp_count}) "
            f"= {partition_total}, but recorded candidate_count is "
            f"{recorded_total}"
        )
    if (
        recorded_metrics.get("novel_tp_count") is not None
        and novel_tp_count != recorded_metrics["novel_tp_count"]
    ):
        failures.append(
            f"{pr_key}: novel_tp candidates ({novel_tp_count}) != recorded "
            f"novel_tp_count ({recorded_metrics['novel_tp_count']})"
        )
    if (
        recorded_metrics.get("unmatched_fp_count") is not None
        and novel_fp_count != recorded_metrics["unmatched_fp_count"]
    ):
        failures.append(
            f"{pr_key}: novel_fp candidates ({novel_fp_count}) != recorded "
            f"unmatched_fp_count ({recorded_metrics['unmatched_fp_count']})"
        )
    return failures
