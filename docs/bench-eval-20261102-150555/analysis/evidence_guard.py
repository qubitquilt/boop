#!/usr/bin/env python3
"""Shared evidence-integrity validation for the golden-miss analysis.

classify.py (classification + writes) and make_tables.py (rendering) both
reconcile their inputs against a run-fingerprint.json before producing
output. This module is the single implementation of that reconciliation —
run identity, candidate statuses, covered entries, and the derived evidence
the renderer reads — so the two scripts cannot drift apart when the
fingerprint schema changes.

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

The module has two job groups with different triggers:

  run-input checks      check_aggregates, check_micro_recall,
                        check_changed_files, check_candidate_statuses,
                        check_covered_entries — they change when the
                        scoring schema changes
  derived-evidence      check_coverage_map, check_classification_records —
  checks                they change when the table layout or the derived
                        JSON schema changes

Contract: loaders (load_fingerprint, load_changed_files) raise SystemExit
for an unreadable or incomplete input, because there is no partial result
to return; every check_* helper is pure (takes already-loaded data) and
returns a list of failure strings so a caller can accumulate and report
them together before writing or rendering anything.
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

    Raises SystemExit when the file is missing or incomplete — unlike the
    check_* helpers, which return failure lists, a fingerprint that fails
    its schema check leaves nothing to check against, so there is no
    partial result to accumulate or return. Every downstream check assumes
    the full schema; an incomplete fingerprint would otherwise silently
    skip the checks it does not carry.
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


def load_changed_files(changed_path: Path) -> tuple[dict, str]:
    """Load changed_files.json once: the same bytes feed both the parsed
    object and its sha256, so the hash a caller checks is the hash of the
    object it will classify with.

    Raises SystemExit for a missing or unparseable file (a loader, not a
    check): there is no partial result to return, and a caller that
    classified from an unreadable input would be worse than stopping.
    """
    if not changed_path.exists():
        raise SystemExit(
            f"no {changed_path}\n  run fetch_changed_files.py first (it "
            "writes changed_files.json into --analysis-dir)"
        )
    raw = changed_path.read_bytes()
    try:
        changed = json.loads(raw)
    except json.JSONDecodeError as error:
        raise SystemExit(
            f"{changed_path} is not valid JSON ({error}) — re-run "
            "fetch_changed_files.py rather than classifying from a "
            "corrupt diff input"
        ) from error
    return changed, hashlib.sha256(raw).hexdigest()


def check_changed_files(
    changed: dict, actual_sha256: str, results: dict, fingerprint: dict
) -> list[str]:
    """changed_files.json identity: the sha256 pinned in the fingerprint,
    and a PR-key set exactly equal to results.json's per-PR keys.

    changed_files.json decides every scope classification (class a vs
    b/c/d), so it must be bound to the recorded run before anything is
    written or rendered. Takes the object and its hash from
    load_changed_files, so the data checked here is exactly the data the
    caller classifies with. Returns failure strings.
    """
    failures = []
    expected_hash = fingerprint["changed_files_sha256"]
    if actual_sha256 != expected_hash:
        failures.append(
            f"changed_files.json sha256 mismatch: {actual_sha256} != recorded "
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


def covered_golden_tp_count(candidates: list[dict], golden_findings: list[dict]) -> int:
    """The number of distinct golden TP entries covered by matched
    candidates. Matched candidates may cover two entries; matched_fp
    candidates cover only golden FP entries, which never count."""
    golden_tp_indices = {
        index
        for index, finding in enumerate(golden_findings)
        if finding.get("tp_fp") == "tp"
    }
    covered = {
        golden_index
        for candidate in candidates
        if candidate.get("status") in ("matched_tp", "matched_fp")
        for golden_index in (candidate.get("covered_golden_indices") or [])
        if golden_index in golden_tp_indices
    }
    return len(covered)


def check_covered_entries(
    pr_key: str, candidates: list[dict], golden_findings: list[dict],
    recorded_metrics: dict,
) -> list[str]:
    """The covered-entry metric that drives the classification: matched
    candidates (any label) and the golden TP entries they cover must both
    reconcile with the recorded per-PR block. Returns failure strings."""
    failures = []
    matched_candidates = [
        candidate
        for candidate in candidates
        if candidate.get("status") in ("matched_tp", "matched_fp")
    ]
    if len(matched_candidates) != recorded_metrics["matched_count"]:
        failures.append(
            f"{pr_key}: {len(matched_candidates)} matched candidates, "
            f"results.json says matched_count "
            f"{recorded_metrics['matched_count']}"
        )
    if (
        sum(
            1
            for candidate in matched_candidates
            if candidate.get("status") == "matched_tp"
        )
        != recorded_metrics["matched_tp_count"]
    ):
        failures.append(
            f"{pr_key}: matched_tp candidates != recorded "
            f"matched_tp_count {recorded_metrics['matched_tp_count']}"
        )
    covered_tp_entries = covered_golden_tp_count(candidates, golden_findings)
    if covered_tp_entries != recorded_metrics["golden_covered_count"]:
        failures.append(
            f"{pr_key}: {covered_tp_entries} golden TP entries covered by "
            "matched candidates, results.json says golden_covered_count "
            f"{recorded_metrics['golden_covered_count']}"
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
    # Compared directly, like candidate_count above: a per-PR block missing
    # the key must fail, never skip the check.
    if novel_tp_count != recorded_metrics.get("novel_tp_count"):
        failures.append(
            f"{pr_key}: novel_tp candidates ({novel_tp_count}) != recorded "
            f"novel_tp_count ({recorded_metrics.get('novel_tp_count')})"
        )
    if novel_fp_count != recorded_metrics.get("unmatched_fp_count"):
        failures.append(
            f"{pr_key}: novel_fp candidates ({novel_fp_count}) != recorded "
            f"unmatched_fp_count ({recorded_metrics.get('unmatched_fp_count')})"
        )
    return failures


def check_coverage_map(coverage_rows: list[dict], fingerprint: dict) -> list[str]:
    """Bind the rendered coverage-map totals to the fingerprint: the sum of
    every per-PR row must reproduce the recorded aggregates, so a
    coverage-map.json derived from a different run cannot be rendered with
    a fingerprint that happens to match results.json. Returns failure
    strings."""
    failures = []
    totals = {
        key: sum(row[key] for row in coverage_rows)
        for key in (
            "golden_tp",
            "candidates",
            "matched_tp",
            "novel_tp",
            "covered_golden_tp",
            "matched_fp",
            "unmatched_fp",
        )
    }
    fingerprint_aggregates = fingerprint["aggregates"]
    bindings = {
        "golden_tp": fingerprint_aggregates["golden_tp_count"],
        "candidates": fingerprint_aggregates["candidate_count"],
        "matched_tp": fingerprint_aggregates["matched_tp_count"],
        "novel_tp": fingerprint_aggregates["novel_tp_count"],
        "unmatched_fp": fingerprint_aggregates["novel_fp_count"],
        # covered_golden_tp counts golden TP entries, not candidates; the
        # recorded aggregate for it is golden_covered_count.
        "covered_golden_tp": fingerprint_aggregates["golden_covered_count"],
    }
    for rendered_key, expected_value in bindings.items():
        if totals[rendered_key] != expected_value:
            failures.append(
                f"coverage-map.json total {rendered_key} "
                f"({totals[rendered_key]}) does not reconcile with the "
                f"fingerprint ({expected_value}) for run "
                f"{fingerprint['run']} — the rendered evidence belongs to "
                "a different run"
            )
    matched_fp_expected = (
        fingerprint_aggregates["matched_count"]
        - fingerprint_aggregates["matched_tp_count"]
    )
    if totals["matched_fp"] != matched_fp_expected:
        failures.append(
            f"coverage-map.json total matched_fp "
            f"({totals['matched_fp']}) does not reconcile with "
            f"matched_count - matched_tp_count ({matched_fp_expected}) for "
            f"run {fingerprint['run']}"
        )
    return failures


# The miss-classification class label -> the coverage-row column that
# renders it. The "matched" class counts golden TP entries (not candidates),
# which is why the coverage column is called covered_golden_tp.
CLASS_TO_COVERAGE_COLUMN = {
    "matched": "covered_golden_tp",
    "a": "miss_a_scope",
    "b": "miss_b_coverage",
    "c": "miss_c_matching",
    "d": "miss_d_on_file_other_issue",
}


def check_classification_records(
    classification_records: dict, coverage_rows: list[dict], fingerprint: dict
) -> list[str]:
    """Bind the rendered per-PR class counts to the coverage-map rows they
    sit beside: for every rendered PR the miss-classification records must
    produce exactly the a/b/c/d counts and the covered-entry count the row
    displays, AND their sum must equal the row's golden TP total. A PR
    missing from the records fails instead of counting as zero; a PR
    present only in the records fails instead of going uncounted; a record
    whose class was moved (d to matched, say) fails even though its TP
    count is unchanged; and offsetting golden_tp edits across rows fail the
    per-PR total check even though the run-wide sum holds.

    Returns failure strings.
    """
    failures = []
    rendered_pr_keys = {row["pr_key"] for row in coverage_rows}
    unrendered_pr_keys = sorted(set(classification_records) - rendered_pr_keys)
    if unrendered_pr_keys:
        failures.append(
            "miss-classification.json holds PRs coverage-map.json does not "
            f"render ({', '.join(unrendered_pr_keys)}) — the derived "
            "evidence disagrees with itself"
        )

    for row in coverage_rows:
        pr_key = row["pr_key"]
        if pr_key not in classification_records:
            failures.append(
                f"miss-classification.json has no records for {pr_key}, "
                "but coverage-map.json renders it — the derived evidence "
                "disagrees with itself"
            )
            continue
        class_counts = {key: 0 for key in CLASS_TO_COVERAGE_COLUMN}
        for record in classification_records[pr_key]:
            if record["tp_fp"] == "tp":
                class_counts[record["class"]] += 1
        rendered_row = {
            class_key: row[column]
            for class_key, column in CLASS_TO_COVERAGE_COLUMN.items()
        }
        for class_key, expected_value in rendered_row.items():
            if class_counts[class_key] != expected_value:
                failures.append(
                    f"miss-classification.json holds {class_counts[class_key]} "
                    f"class-{class_key} golden TPs for {pr_key}, "
                    f"coverage-map.json renders {expected_value} — the "
                    "derived evidence disagrees with itself"
                )
        classified_total = sum(class_counts.values())
        if classified_total != row["golden_tp"]:
            failures.append(
                f"miss-classification.json holds {classified_total} golden "
                f"TPs for {pr_key}, coverage-map.json renders "
                f"{row['golden_tp']} — the derived evidence disagrees with "
                "itself"
            )

    total_classified_tps = sum(
        1
        for pr_records in classification_records.values()
        for record in pr_records
        if record["tp_fp"] == "tp"
    )
    if total_classified_tps != fingerprint["aggregates"]["golden_tp_count"]:
        failures.append(
            f"miss-classification.json holds {total_classified_tps} golden "
            f"TPs across the run, the fingerprint says "
            f"{fingerprint['aggregates']['golden_tp_count']} for run "
            f"{fingerprint['run']}"
        )
    return failures
