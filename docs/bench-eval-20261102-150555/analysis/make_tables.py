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
micro grounded recall quoted in the totals row — quoted, not re-derived —
and --fingerprint (default: the run-fingerprint.json beside this script)
validates that results.json's aggregates and recall belong to the
fingerprinted run before anything renders; a mismatch exits non-zero.)
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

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


def coverage_map(cov: list[dict], changed: dict, micro_recall: float) -> str:
    header = (
        "| PR | Diff files | Golden TP | Cands | Matched TP | Novel TP | FP | Grounded R | a | b | c | d |"
        "\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )
    rows = []
    order = sorted(cov, key=lambda r: (r["grounded_recall"], -r["golden_tp"]))
    for r in order:
        n = len(changed[r["pr_key"]])
        rows.append(
            f"| {pr_label(r['pr_key'])} | {n} | {r['golden_tp']} | {r['candidates']} | {r['matched_tp']} | "
            f"{r['novel_tp']} | {r['matched_fp'] + r['unmatched_fp']} | {r['grounded_recall']:.3f} | "
            f"{r['miss_a_scope']} | {r['miss_b_coverage']} | {r['miss_c_matching']} | {r['miss_d_on_file_other_issue']} |"
        )
    tot = {
        k: sum(r[k] for r in cov)
        for k in ("golden_tp", "candidates", "matched_tp", "novel_tp", "matched_fp", "unmatched_fp",
                  "miss_a_scope", "miss_b_coverage", "miss_c_matching", "miss_d_on_file_other_issue")
    }
    files_total = sum(len(v) for v in changed.values())
    rows.append(
        f"| **25 PRs** | {files_total} | **{tot['golden_tp']}** | **{tot['candidates']}** | **{tot['matched_tp']}** | "
        f"**{tot['novel_tp']}** | **{tot['matched_fp'] + tot['unmatched_fp']}** | {micro_recall:.3f} (micro, recorded) | "
        f"**{tot['miss_a_scope']}** | **{tot['miss_b_coverage']}** | **{tot['miss_c_matching']}** | **{tot['miss_d_on_file_other_issue']}** |"
    )
    return header + "\n" + "\n".join(rows)


def category_rollup_five(recs: dict) -> str:
    """Golden categories of the five zero-recall PRs' TPs vs whether any
    candidate in the same PR carried that category."""
    stats: dict[str, dict[str, int]] = defaultdict(lambda: {"tp": 0, "missed": 0, "cat_absent": 0})
    for pk in ZERO_RECALL_PRS:
        for r in recs[pk]:
            if r["tp_fp"] != "tp":
                continue
            s = stats[r["category"]]
            s["tp"] += 1
            if r["class"] in ("b", "c"):
                s["missed"] += 1
                if not r["golden_category_among_pr_candidates"]:
                    s["cat_absent"] += 1
    header = (
        "| Golden category | Golden TPs (5 PRs) | Missed (b+c) | Missed and no candidate carried the category |"
        "\n| --- | ---: | ---: | ---: |"
    )
    rows = []
    for cat in sorted(stats, key=lambda c: -stats[c]["tp"]):
        s = stats[cat]
        rows.append(f"| {cat} | {s['tp']} | {s['missed']} | {s['cat_absent']} |")
    return header + "\n" + "\n".join(rows)


def missed_category_all25(recs: dict) -> str:
    c = Counter()
    for pk, rows in recs.items():
        for r in rows:
            if r["tp_fp"] == "tp" and r["class"] in ("a", "b", "c", "d"):
                c[r["category"]] += 1
    header = (
        "| Category | Missed golden TPs, all 25 PRs (a+b+c+d) |"
        "\n| --- | ---: |"
    )
    rows = [f"| {cat} | {n} |" for cat, n in c.most_common()]
    return header + "\n" + "\n".join(rows) + f"\n\nTotal missed: {sum(c.values())} of 352."


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--results-json", required=True,
        help="the run's scoring/results.json; supplies the recorded micro "
        "grounded recall quoted in the totals row (quoted, not re-derived)",
    )
    parser.add_argument(
        "--fingerprint", default=str(Path(__file__).resolve().parent / "run-fingerprint.json"),
        help="run-fingerprint.json path (default: this script's directory); "
        "the micro recall and aggregate counts read from --results-json are "
        "validated against this file before the tables are rendered, so an "
        "unrelated run cannot change the totals row",
    )
    args = parser.parse_args()

    fingerprint_path = Path(args.fingerprint)
    if not fingerprint_path.exists():
        raise SystemExit(
            f"no fingerprint file at {fingerprint_path}\n"
            "  --fingerprint must point at the run's run-fingerprint.json "
            "(the default is this script's directory)"
        )
    fingerprint = json.loads(fingerprint_path.read_text())
    run_results = json.loads(Path(args.results_json).read_text())
    run_name = fingerprint.get("run", "unknown-run")

    fp_micro_recall = fingerprint.get("micro_grounded_recall")
    run_micro_recall = run_results["micro"]["overall"]["grounded_recall"]
    if fp_micro_recall is None:
        raise SystemExit(
            "fingerprint missing 'micro_grounded_recall' — cannot validate "
            "the totals row"
        )
    if run_micro_recall != fp_micro_recall:
        raise SystemExit(
            f"results.json micro grounded_recall ({run_micro_recall}) does "
            f"not match the fingerprint ({fp_micro_recall}) for run "
            f"{run_name} — refusing to render totals from an unrelated run"
        )

    fp_aggregates = fingerprint.get("aggregates", {})
    run_aggregates = run_results.get("macro", {}).get("overall", {})
    mapped_aggregates = {
        "pr_count": run_results.get("pr_count"),
        "candidate_count": run_aggregates.get("candidate_count"),
        "novel_tp_count": run_aggregates.get("novel_tp_count"),
        "novel_fp_count": run_aggregates.get("unmatched_fp_count"),
        "golden_tp_count": run_aggregates.get("golden_tp_count"),
        "golden_covered_count": run_aggregates.get("golden_covered_count"),
    }
    for name, want in fp_aggregates.items():
        got = mapped_aggregates.get(name)
        if got != want:
            raise SystemExit(
                f"results.json {name} ({got}) does not match the fingerprint "
                f"({want}) for run {run_name} — refusing to render totals "
                "from an unrelated run"
            )

    recs = json.loads((HERE / "miss-classification.json").read_text())
    cov = json.loads((HERE / "coverage-map.json").read_text())
    changed = json.loads((HERE / "changed_files.json").read_text())
    micro_recall = run_micro_recall

    out: list[str] = []
    out.append("## Per-PR classified tables (the five zero-recall PRs)\n")
    for pk in ZERO_RECALL_PRS:
        counts = Counter(r["class"] for r in recs[pk] if r["tp_fp"] == "tp")
        out.append(f"### {PR_TITLE[pk]}\n")
        out.append(
            f"Classes: {counts['a']} a / {counts['b']} b / {counts['c']} c / {counts['d']} d "
            f"({counts['a'] + counts['b'] + counts['c'] + counts['d']} golden TPs, none matched).\n"
        )
        out.append(per_pr_table(pk, recs[pk]) + "\n")
    out.append("## Coverage map, all 25 PRs\n")
    out.append(coverage_map(cov, changed, micro_recall) + "\n")
    out.append("## Golden-category join, the five zero-recall PRs\n")
    out.append(category_rollup_five(recs) + "\n")
    out.append("## Missed golden TPs by category, all 25 PRs\n")
    out.append(missed_category_all25(recs) + "\n")

    print("\n".join(out))


if __name__ == "__main__":
    main()
