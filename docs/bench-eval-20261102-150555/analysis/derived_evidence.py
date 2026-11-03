#!/usr/bin/env python3
"""Derived-evidence checks: bind the files the renderer reads to the run
fingerprint and to each other.

This is one of the two evidence-integrity modules. `evidence_guard.py`
holds the run-input checks (results.json aggregates, candidate statuses,
covered entries, changed_files.json) that change when the scoring schema
changes; this module holds the checks over the DERIVED evidence —
coverage-map.json and miss-classification.json — that change when the
table layout or the derived-JSON schema changes. The two triggers are
independent, so they live in independent modules.

Contract: every check_* helper is pure (takes already-loaded data) and
returns a list of failure strings, so a caller can accumulate and report
them together before rendering anything.
"""

from __future__ import annotations

# The miss-classification class label -> the coverage-row column that
# renders it. The "matched" class counts golden TP entries (not candidates),
# which is why the coverage column is called covered_golden_tp. The entry
# order is the column order of a coverage-map row.
# build_coverage_row in classify.py composes its class columns from this
# mapping, so the class-to-column pairing is declared once, here.
CLASS_TO_COVERAGE_COLUMN = {
    "a": "miss_a_scope",
    "b": "miss_b_coverage",
    "c": "miss_c_matching",
    "d": "miss_d_on_file_other_issue",
    "matched": "covered_golden_tp",
}

# The schema of one coverage-map row. check_coverage_map rejects rows that
# miss a column or carry an unknown one, so a row-schema change surfaces as
# a named failure instead of a KeyError deep in a sum.
COVERAGE_ROW_COLUMNS = (
    "pr_key",
    "golden_tp",
    "golden_fp_entries",
    "candidates",
    "matched_tp",
    "matched_fp",
    "novel_tp",
    "unmatched_fp",
    "grounded_recall",
    "miss_a_scope",
    "miss_b_coverage",
    "miss_c_matching",
    "miss_d_on_file_other_issue",
    "covered_golden_tp",
)


def check_coverage_map(coverage_rows: list[dict], fingerprint: dict) -> list[str]:
    """Bind the rendered coverage-map totals to the fingerprint: the sum of
    every per-PR row must reproduce the recorded aggregates, and every row
    must carry exactly the declared schema, so a coverage-map.json derived
    from a different run (or from a drifted row schema) cannot be rendered
    with a fingerprint that happens to match results.json. Returns failure
    strings."""
    failures = []

    for index, row in enumerate(coverage_rows):
        row_keys = set(row.keys())
        missing = sorted(set(COVERAGE_ROW_COLUMNS) - row_keys)
        unknown = sorted(row_keys - set(COVERAGE_ROW_COLUMNS))
        if missing or unknown:
            failures.append(
                f"coverage-map.json row {index} ({row.get('pr_key', '?')}) "
                f"does not match the row schema "
                f"(missing: {missing or 'none'}, unknown: {unknown or 'none'})"
            )
    if failures:
        # The row schema is broken, so the totals below would KeyError or
        # reconcile garbage; report the schema and stop here.
        return failures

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
        # unmatched_fp rows count novel-FP candidates; results.json records
        # the same value under the name unmatched_fp_count.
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
        expected_by_class = {
            class_key: row[column]
            for class_key, column in CLASS_TO_COVERAGE_COLUMN.items()
        }
        for class_key, expected_value in expected_by_class.items():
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
