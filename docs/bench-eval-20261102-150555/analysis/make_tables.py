#!/usr/bin/env python3
"""Emit the markdown tables for GOLDEN-MISS-ANALYSIS.md from the derived
JSON (miss-classification.json, coverage-map.json, changed_files.json).

The per-row judgments that are not mechanically derivable — whether an
unmatched candidate is arguably the same issue as the golden finding it
shares a file with — are encoded in SAME_ISSUE_CALLS below, one call per
golden row, written after reading both messages. Everything else is read
from the JSON. A class-c row without a SAME_ISSUE_CALLS entry is an error,
not an empty cell: a regenerated classification must not render silently
without its human judgments.

Usage: python3 make_tables.py --results-json <run-dir>/scoring/results.json
(writes the markdown tables to stdout; the GOLDEN-MISS-ANALYSIS.md tables
are this output, spliced in verbatim. --results-json supplies the recorded
micro grounded recall quoted in the totals row — quoted, not re-derived.
--fingerprint-file (default: the run-fingerprint.json beside this script)
is validated against results.json AND against the derived evidence that is
rendered — the coverage-map and miss-classification totals and the
changed_files.json sha256 must all reconcile with the fingerprint before
anything renders, so an unrelated run cannot splice its numbers into these
tables. --analysis-dir names the directory holding the derived evidence;
the default is this script's directory.)
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

import evidence_guard

HERE = Path(__file__).resolve().parent


def pr_label(pr_key: str) -> str:
    """`<owner>_<repo>_<n>-<head8>` -> `owner/repo#n` (owner never contains
    an underscore on GitHub)."""
    m = re.match(r"^(.*)_(\d+)-[0-9a-f]{8}$", pr_key)
    if not m:
        return pr_key
    owner_repo, n = m.group(1), m.group(2)
    owner, repo = owner_repo.split("_", 1)
    return f"{owner}/{repo}#{n}"

# Same-issue calls for class-c golden TPs (key "<pr_key>#<golden_index>"):
#   "no"            - the candidate describes a different defect
#   "no (same family)" - different defect, but same file + same topic family
#                     and (mostly) overlapping lines; a broader candidate on
#                     the same lines could plausibly have matched
SAME_ISSUE_CALLS = {
    "Marvell-Consulting_statswales-frontend_626-30ba27a5#0": (
        "no",
        "same new test file, adjacent lines; golden = download.path() returns "
        "null on remote browsers, candidate = test only covers the unfiltered route",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#0": (
        "no (same family)",
        "candidate line 448 sits inside the golden range 438-454; both harden "
        "reads of the user-supplied path (golden: missing abs-path validation, "
        "candidate: FIFO/non-regular-file check)",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#1": (
        "no (same family)",
        "same line 32, the same ALLOWED_FLAGS_RE literal; golden: 'd' flag "
        "wrongly rejected, candidate: '$' matches a trailing newline",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#2": (
        "no",
        "golden is onRuleError wiring (handlers.ts:90), candidate is the FIFO check",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#4": (
        "no (same family)",
        "same line 32 regex; golden: duplicate flags accepted, candidate: newline bypass",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#5": (
        "no",
        "golden: flags-error pushed but compile continues (:255-278); candidates "
        "are the size cap (:153) and the newline bypass (:32)",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#6": (
        "no (same family)",
        "overlapping lines 439-448 in the same read path; golden: raw path leaked "
        "into the MCP error response, candidate: FIFO check",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#7": (
        "no",
        "golden: flag-normalization logic duplicated; candidates: regex gaps",
    ),
    "PierreJanineh_TechDebtMCP_135-16a54f0f#9": (
        "no",
        "golden is a missing test for the null-stats path; candidate is a defect",
    ),
    "mheuss_chronicle_14-04ac4c02#6": (
        "no (same family)",
        "same file, same orphan-consistency concern, opposite failure directions: "
        "golden = sweep continues when delete_file fails and reports success; "
        "candidate = row orphan when the process stops between file removal and "
        "row deletion",
    ),
    "mheuss_chronicle_14-04ac4c02#13": (
        "no",
        "golden: shared /tmp test fixture; candidate: orphan-row consistency",
    ),
    "mheuss_chronicle_14-04ac4c02#17": (
        "no",
        "duplicate golden of #13 (shared /tmp fixture)",
    ),
    "scotthamilton77_agents-config_1-1fc78970#3": ("no", "candidates are the two Codex-discovery claims (:493/:496); golden is the sync_directory trailing-warn flow"),
    "scotthamilton77_agents-config_1-1fc78970#4": ("no", "candidates are the Codex claims; golden is --tools deduplication"),
    "scotthamilton77_agents-config_1-1fc78970#6": ("no", "candidates are the Codex claims; golden is shasum vs sha256sum portability"),
    "scotthamilton77_agents-config_1-1fc78970#7": ("no", "candidates are the Codex claims; golden is the mktemp trap cleanup"),
    "scotthamilton77_agents-config_1-1fc78970#18": ("no", "candidates are the Codex claims; golden is TOML template validation"),
    "scotthamilton77_agents-config_1-1fc78970#24": ("no", "candidates are the Codex claims; golden is the unconditional jq requirement"),
}

CLASS_LABEL = {
    "a": "a (scope)",
    "b": "b (coverage)",
    "c": "c (matching)",
    "d": "d (on-file, other issue)",
    "matched": "matched",
}

PR_TITLE = {
    "Marvell-Consulting_statswales-frontend_626-30ba27a5": "Marvell-Consulting/statswales-frontend#626",
    "PierreJanineh_TechDebtMCP_135-16a54f0f": "PierreJanineh/TechDebtMCP#135",
    "mheuss_chronicle_14-04ac4c02": "mheuss/chronicle#14",
    "scotthamilton77_agents-config_1-1fc78970": "scotthamilton77/agents-config#1",
    "simnaut_emdash_2-41d75006": "simnaut/emdash#2",
}
ZERO_RECALL_PRS = list(PR_TITLE)


def esc(s: str) -> str:
    return s.replace("|", "\\|") if s else s


def basename_of(path: str) -> str:
    return path.rsplit("/", 1)[-1]


def cand_label(c: dict) -> str:
    return f"`{basename_of(c['file'])}:{c['lines'][0]}` ({c['status']})"


def per_pr_table(pk: str, records: list[dict]) -> str:
    rows = []
    fp_entries = []
    for r in records:
        if r["tp_fp"] != "tp":
            fp_entries.append(r)
            continue
        idx = r["golden_index"]
        loc = f"`{basename_of(r['file'])}:{r['start_line']}`"
        cls = CLASS_LABEL[r["class"]]
        if r["class"] == "c":
            cands = "; ".join(cand_label(c) for c in r["candidates_same_file"] if c["status"].startswith("novel"))
            key = f"{pk}#{idx}"
            if key not in SAME_ISSUE_CALLS:
                raise RuntimeError(
                    f"no SAME_ISSUE_CALLS entry for class-c golden row {key}; "
                    "a regenerated classification must not render without "
                    "its human judgment — add the call after reading both "
                    "messages, then re-run"
                )
            same = SAME_ISSUE_CALLS[key][0]
        elif r["class"] == "d":
            cands = "; ".join(cand_label(c) for c in r["candidates_same_file"])
            same = "— (candidate matched a golden FP entry)"
        elif r["class"] == "b":
            if r["candidates_same_dir"]:
                d = r["candidates_same_dir"][0]
                cands = f"— (nearest: `{basename_of(d['file'])}`, {d['status']})"
            else:
                cands = "— none in file or directory"
            same = "—"
        else:
            cands = "—"
            same = "—"
        cat_carried = "yes" if r["golden_category_among_pr_candidates"] else "**no**"
        rows.append(
            f"| {idx} | {loc} | {r['category']} | {r['severity']} | {cls} | {cands} | {same} | {cat_carried} |"
        )
    fp_line = ""
    if fp_entries:
        parts = [f"#{r['golden_index']} ({r['category']}, `{basename_of(r['file'])}`, class {r['class']})" for r in fp_entries]
        fp_line = (
            "\n\nGolden FP entries in this PR (not recall misses; listed for the FP column): "
            + ", ".join(parts)
            + "."
        )
    header = (
        "| # | Golden file:line | Category | Sev | Class | Unmatched candidate(s) on the file | Same issue? | Golden cat among candidates? |\n"
        "| --- | --- | --- | --- | --- | --- | --- | --- |"
    )
    return header + "\n" + "\n".join(rows) + fp_line


def coverage_map(
    coverage_rows: list[dict], changed_files: dict, micro_recall: float,
    pr_count: int,
) -> str:
    header = (
        "| PR | Diff files | Golden TP | Cands | Matched TP | Novel TP | FP | Grounded R | a | b | c | d |"
        "\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )
    rows = []
    order = sorted(coverage_rows, key=lambda r: (r["grounded_recall"], -r["golden_tp"]))
    for row in order:
        diff_file_count = len(changed_files[row["pr_key"]])
        rows.append(
            f"| {pr_label(row['pr_key'])} | {diff_file_count} | {row['golden_tp']} | {row['candidates']} | {row['matched_tp']} | "
            f"{row['novel_tp']} | {row['matched_fp'] + row['unmatched_fp']} | {row['grounded_recall']:.3f} | "
            f"{row['miss_a_scope']} | {row['miss_b_coverage']} | {row['miss_c_matching']} | {row['miss_d_on_file_other_issue']} |"
        )
    totals = {
        key: sum(row[key] for row in coverage_rows)
        for key in ("golden_tp", "candidates", "matched_tp", "novel_tp", "matched_fp", "unmatched_fp",
                    "miss_a_scope", "miss_b_coverage", "miss_c_matching", "miss_d_on_file_other_issue")
    }
    files_total = sum(len(paths) for paths in changed_files.values())
    rows.append(
        f"| **{pr_count} PRs** | {files_total} | **{totals['golden_tp']}** | **{totals['candidates']}** | **{totals['matched_tp']}** | "
        f"**{totals['novel_tp']}** | **{totals['matched_fp'] + totals['unmatched_fp']}** | {micro_recall:.3f} (micro, recorded) | "
        f"**{totals['miss_a_scope']}** | **{totals['miss_b_coverage']}** | **{totals['miss_c_matching']}** | **{totals['miss_d_on_file_other_issue']}** |"
    )
    return header + "\n" + "\n".join(rows)


def category_rollup_five(records: dict) -> str:
    """Golden categories of the five zero-recall PRs' TPs vs whether any
    candidate in the same PR carried that category."""
    stats: dict[str, dict[str, int]] = defaultdict(lambda: {"tp": 0, "missed": 0, "cat_absent": 0})
    for pr_key in ZERO_RECALL_PRS:
        for record in records[pr_key]:
            if record["tp_fp"] != "tp":
                continue
            category_stat = stats[record["category"]]
            category_stat["tp"] += 1
            if record["class"] in ("b", "c"):
                category_stat["missed"] += 1
                if not record["golden_category_among_pr_candidates"]:
                    category_stat["cat_absent"] += 1
    header = (
        "| Golden category | Golden TPs (5 PRs) | Missed (b+c) | Missed and no candidate carried the category |"
        "\n| --- | ---: | ---: | ---: |"
    )
    rows = []
    for category in sorted(stats, key=lambda name: -stats[name]["tp"]):
        category_stat = stats[category]
        rows.append(
            f"| {category} | {category_stat['tp']} | {category_stat['missed']} | {category_stat['cat_absent']} |"
        )
    return header + "\n" + "\n".join(rows)


def missed_category_all25(records: dict, golden_tp_count: int) -> str:
    missed_by_category: Counter = Counter()
    for pr_records in records.values():
        for record in pr_records:
            if record["tp_fp"] == "tp" and record["class"] in ("a", "b", "c", "d"):
                missed_by_category[record["category"]] += 1
    header = (
        "| Category | Missed golden TPs, all 25 PRs (a+b+c+d) |"
        "\n| --- | ---: |"
    )
    rows = [
        f"| {category} | {count} |" for category, count in missed_by_category.most_common()
    ]
    total_missed = sum(missed_by_category.values())
    return (
        header
        + "\n"
        + "\n".join(rows)
        + f"\n\nTotal missed: {total_missed} of {golden_tp_count}."
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--results-json", required=True,
        help="the run's scoring/results.json; supplies the recorded micro "
        "grounded recall quoted in the totals row (quoted, not re-derived)",
    )
    parser.add_argument(
        "--analysis-dir", default=str(Path(__file__).resolve().parent),
        help="directory holding the derived evidence: changed_files.json, "
        "coverage-map.json, miss-classification.json (default: this "
        "script's directory)",
    )
    parser.add_argument(
        "--fingerprint-file",
        default=str(Path(__file__).resolve().parent / "run-fingerprint.json"),
        help="run-fingerprint.json path (default: this script's directory, "
        "the fingerprint of run 20261102-150555; pass another run's "
        "fingerprint file to render that run instead)",
    )
    args = parser.parse_args()

    derived_dir = Path(args.analysis_dir)
    fingerprint = evidence_guard.load_fingerprint(Path(args.fingerprint_file))
    fingerprint_aggregates = fingerprint["aggregates"]
    results = json.loads(Path(args.results_json).read_text())

    # Run identity: results.json must be the fingerprinted run's, in
    # aggregates and in the micro recall the totals row quotes.
    identity_failures = evidence_guard.check_aggregates(results, fingerprint)
    identity_failures.extend(evidence_guard.check_micro_recall(results, fingerprint))

    # The rendered evidence must belong to the same run: the derived
    # changed_files.json is pinned by sha256, and the coverage-map and
    # miss-classification totals must reconcile with the fingerprint.
    changed_path = derived_dir / "changed_files.json"
    if not changed_path.exists():
        raise SystemExit(
            f"no {changed_path}\n  run fetch_changed_files.py first (it "
            "writes changed_files.json into --analysis-dir)"
        )
    changed_files = json.loads(changed_path.read_text())
    identity_failures.extend(
        evidence_guard.check_changed_files(
            changed_files, changed_path, results, fingerprint
        )
    )

    coverage_path = derived_dir / "coverage-map.json"
    if not coverage_path.exists():
        raise SystemExit(
            f"no {coverage_path}\n  run classify.py first (it writes "
            "coverage-map.json and miss-classification.json into "
            "--analysis-dir)"
        )
    coverage_rows = json.loads(coverage_path.read_text())
    rendered_totals = {
        key: sum(row[key] for row in coverage_rows)
        for key in (
            "golden_tp",
            "candidates",
            "matched_tp",
            "novel_tp",
            "matched",
            "matched_fp",
            "unmatched_fp",
        )
    }
    fingerprint_bindings = {
        "golden_tp": fingerprint_aggregates["golden_tp_count"],
        "candidates": fingerprint_aggregates["candidate_count"],
        "matched_tp": fingerprint_aggregates["matched_tp_count"],
        "matched": fingerprint_aggregates["golden_covered_count"],
        "novel_tp": fingerprint_aggregates["novel_tp_count"],
        "unmatched_fp": fingerprint_aggregates["novel_fp_count"],
    }
    for rendered_key, expected_value in fingerprint_bindings.items():
        if rendered_totals[rendered_key] != expected_value:
            identity_failures.append(
                f"coverage-map.json total {rendered_key} "
                f"({rendered_totals[rendered_key]}) does not reconcile with "
                f"the fingerprint ({expected_value}) for run "
                f"{fingerprint['run']} — the rendered evidence belongs to a "
                "different run"
            )
    matched_fp_expected = (
        fingerprint_aggregates["matched_count"]
        - fingerprint_aggregates["matched_tp_count"]
    )
    if rendered_totals["matched_fp"] != matched_fp_expected:
        identity_failures.append(
            f"coverage-map.json total matched_fp "
            f"({rendered_totals['matched_fp']}) does not reconcile with "
            f"matched_count - matched_tp_count ({matched_fp_expected}) for "
            f"run {fingerprint['run']}"
        )

    classification_path = derived_dir / "miss-classification.json"
    if not classification_path.exists():
        raise SystemExit(
            f"no {classification_path}\n  run classify.py first (it writes "
            "coverage-map.json and miss-classification.json into "
            "--analysis-dir)"
        )
    classification_records = json.loads(classification_path.read_text())
    total_classified_tps = 0
    for row in coverage_rows:
        pr_key = row["pr_key"]
        classified_tps = sum(
            1
            for record in classification_records.get(pr_key, [])
            if record["tp_fp"] == "tp"
        )
        total_classified_tps += classified_tps
        if classified_tps != row["golden_tp"]:
            identity_failures.append(
                f"miss-classification.json holds {classified_tps} golden "
                f"TPs for {pr_key}, coverage-map.json says "
                f"{row['golden_tp']} — the derived evidence disagrees with "
                "itself"
            )
    if total_classified_tps != fingerprint_aggregates["golden_tp_count"]:
        identity_failures.append(
            f"miss-classification.json holds {total_classified_tps} golden "
            f"TPs across the run, the fingerprint says "
            f"{fingerprint_aggregates['golden_tp_count']} for run "
            f"{fingerprint['run']}"
        )

    if identity_failures:
        for failure in identity_failures:
            print(f"MISMATCH: {failure}", file=sys.stderr)
        print(
            f"{len(identity_failures)} identity check(s) failed; nothing "
            "rendered",
            file=sys.stderr,
        )
        raise SystemExit(1)

    micro_recall = evidence_guard.recorded_micro_recall(results)

    out: list[str] = []
    out.append("## Per-PR classified tables (the five zero-recall PRs)\n")
    for pk in ZERO_RECALL_PRS:
        counts = Counter(r["class"] for r in classification_records[pk] if r["tp_fp"] == "tp")
        out.append(f"### {PR_TITLE[pk]}\n")
        out.append(
            f"Classes: {counts['a']} a / {counts['b']} b / {counts['c']} c / {counts['d']} d "
            f"({counts['a'] + counts['b'] + counts['c'] + counts['d']} golden TPs, none matched).\n"
        )
        out.append(per_pr_table(pk, classification_records[pk]) + "\n")
    out.append("## Coverage map, all 25 PRs\n")
    out.append(
        coverage_map(coverage_rows, changed_files, micro_recall, fingerprint_aggregates["pr_count"])
        + "\n"
    )
    out.append("## Golden-category join, the five zero-recall PRs\n")
    out.append(category_rollup_five(classification_records) + "\n")
    out.append("## Missed golden TPs by category, all 25 PRs\n")
    out.append(
        missed_category_all25(classification_records, fingerprint_aggregates["golden_tp_count"])
        + "\n"
    )

    print("\n".join(out))


if __name__ == "__main__":
    main()
