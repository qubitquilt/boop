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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import derived_evidence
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


def missed_category_all25(records: dict, golden_tp_count: int, pr_count: int) -> str:
    missed_by_category: Counter = Counter()
    for pr_records in records.values():
        for record in pr_records:
            if record["tp_fp"] == "tp" and record["class"] in ("a", "b", "c", "d"):
                missed_by_category[record["category"]] += 1
    # The pull-request count is the run's own, so a run over a different
    # number of pull requests does not claim a corpus of 25.
    prs = "PR" if pr_count == 1 else "PRs"
    header = (
        f"| Category | Missed golden TPs, all {pr_count} {prs} (a+b+c+d) |"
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


_EVIDENCE_TOKEN = object()


class RenderableEvidence:
    """Evidence that has passed the full integrity gate.

    The constructor requires a module-private token, so a hand-built bundle
    cannot reach render_tables: only load_validated_evidence() can create
    one. The public accessors are the supported surface; the underscore
    attributes are not.

    Lasting shape: no tuple semantics — no unpacking, no equality — and the
    repr is fingerprint-free by design.
    """

    __slots__ = (
        "_classification_records",
        "_coverage_rows",
        "_changed_files_snapshot",
        "_fingerprint",
    )

    def __init__(
        self, *, token, classification_records: dict, coverage_rows: list[dict],
        changed_files_snapshot: evidence_guard.ChangedFiles, fingerprint: dict,
    ):
        if token is not _EVIDENCE_TOKEN:
            raise RuntimeError(
                "RenderableEvidence is constructed only by "
                "load_validated_evidence(); a hand-built bundle carries no "
                "validation guarantee"
            )
        self._classification_records = classification_records
        self._coverage_rows = coverage_rows
        self._changed_files_snapshot = changed_files_snapshot
        self._fingerprint = fingerprint

    def __repr__(self) -> str:
        # Deliberately fingerprint-free: the accessors are the surface. A
        # half-built object must still repr cleanly, so the failure that put
        # it there is not buried under a KeyError from repr itself.
        try:
            detail = (
                f"pr_count={self.pr_count}, "
                f"golden_tp_count={self.golden_tp_count}, "
                f"micro_recall={self.micro_recall:.3f}, "
                f"coverage_rows={len(self._coverage_rows)}, "
                f"classification_prs={len(self._classification_records)}"
            )
        except (AttributeError, KeyError, TypeError):
            return "RenderableEvidence(<partially constructed>)"
        return f"RenderableEvidence({detail})"

    @property
    def classification_records(self) -> dict:
        return self._classification_records

    @property
    def coverage_rows(self) -> list[dict]:
        return self._coverage_rows

    @property
    def changed_files_snapshot(self) -> evidence_guard.ChangedFiles:
        return self._changed_files_snapshot

    @property
    def pr_count(self) -> int:
        return self._fingerprint["aggregates"]["pr_count"]

    @property
    def golden_tp_count(self) -> int:
        return self._fingerprint["aggregates"]["golden_tp_count"]

    @property
    def micro_recall(self) -> float:
        # The recorded recall: check_micro_recall established that
        # results.json's value equals this fingerprint value before the
        # bundle was constructed.
        return self._fingerprint["micro_grounded_recall"]


def load_validated_evidence(
    results_path: Path, derived_dir: Path, fingerprint_path: Path
) -> RenderableEvidence:
    """Load and gate every input the renderer needs. Returns the bundle only
    when every check passes; otherwise reports the collected failures and
    exits non-zero with nothing rendered."""
    fingerprint = evidence_guard.load_fingerprint(fingerprint_path)
    results = json.loads(results_path.read_text())

    # Run identity: results.json must be the fingerprinted run's, in
    # aggregates and in the micro recall the totals row quotes.
    integrity_failures = evidence_guard.check_aggregates(results, fingerprint)
    integrity_failures.extend(evidence_guard.check_micro_recall(results, fingerprint))

    # The rendered evidence must belong to the same run. The run-input
    # checks live in evidence_guard, the derived-evidence checks in
    # derived_evidence (one implementation each, shared by both scripts):
    # changed_files.json pinned by sha256, the coverage-map totals bound to
    # the fingerprint, and the miss-classification class counts bound to
    # the coverage rows they render beside.
    changed_files_snapshot = evidence_guard.load_changed_files(
        derived_dir / "changed_files.json"
    )
    integrity_failures.extend(
        evidence_guard.check_changed_files(changed_files_snapshot, results, fingerprint)
    )

    coverage_path = derived_dir / "coverage-map.json"
    if not coverage_path.exists():
        raise SystemExit(
            f"no {coverage_path}\n  run classify.py first (it writes "
            "coverage-map.json and miss-classification.json into "
            "--analysis-dir)"
        )
    coverage_rows = json.loads(coverage_path.read_text())
    integrity_failures.extend(
        derived_evidence.check_coverage_map(coverage_rows, fingerprint)
    )

    classification_path = derived_dir / "miss-classification.json"
    if not classification_path.exists():
        raise SystemExit(
            f"no {classification_path}\n  run classify.py first (it writes "
            "coverage-map.json and miss-classification.json into "
            "--analysis-dir)"
        )
    classification_records = json.loads(classification_path.read_text())
    integrity_failures.extend(
        derived_evidence.check_classification_records(
            classification_records, coverage_rows, fingerprint
        )
    )

    if integrity_failures:
        for failure in integrity_failures:
            print(f"MISMATCH: {failure}", file=sys.stderr)
        print(
            f"{len(integrity_failures)} integrity check(s) failed; nothing "
            "rendered",
            file=sys.stderr,
        )
        raise SystemExit(1)

    return RenderableEvidence(
        token=_EVIDENCE_TOKEN,
        classification_records=classification_records,
        coverage_rows=coverage_rows,
        changed_files_snapshot=changed_files_snapshot,
        fingerprint=fingerprint,
    )


def render_tables(evidence: RenderableEvidence) -> str:
    """Assemble the markdown tables from validated evidence. Rendering only:
    it never loads or checks a file, and it takes nothing but a
    RenderableEvidence — a value that exists only after the full gate — so a
    new table or column cannot bypass the integrity checks."""
    classification_records = evidence.classification_records
    coverage_rows = evidence.coverage_rows
    changed_files = evidence.changed_files_snapshot.data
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
        coverage_map(coverage_rows, changed_files, evidence.micro_recall, evidence.pr_count)
        + "\n"
    )
    out.append("## Golden-category join, the five zero-recall PRs\n")
    out.append(category_rollup_five(classification_records) + "\n")
    out.append("## Missed golden TPs by category, all 25 PRs\n")
    out.append(
        missed_category_all25(
            classification_records, evidence.golden_tp_count, evidence.pr_count
        )
        + "\n"
    )
    return "\n".join(out)


def render_corpus_tables(evidence: RenderableEvidence) -> str:
    """The corpus-wide tables only: the coverage map and the missed-by-category
    rollup. No per-PR table, so no SAME_ISSUE_CALLS lookup runs — the
    per-row same-issue judgments are HUMAN calls about a specific run's
    rows, and a run that has not had them written down must not be
    rendered as if it had.

    The `full` scope above is unchanged: it is the baseline's own output,
    spliced into GOLDEN-MISS-ANALYSIS.md verbatim.
    """
    out: list[str] = []
    out.append("## Coverage map\n")
    out.append(
        coverage_map(
            evidence.coverage_rows,
            evidence.changed_files_snapshot.data,
            evidence.micro_recall,
            evidence.pr_count,
        )
        + "\n"
    )
    out.append("## Missed golden TPs by category\n")
    out.append(
        missed_category_all25(
            evidence.classification_records,
            evidence.golden_tp_count,
            evidence.pr_count,
        )
        + "\n"
    )
    return "\n".join(out)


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
    parser.add_argument(
        "--scope",
        choices=("full", "corpus"),
        default="full",
        help="which tables to render: 'full' (default) is this baseline's "
        "own output — the per-PR classified tables plus the corpus-wide "
        "ones; 'corpus' renders the corpus-wide tables only, for a run "
        "whose per-PR same-issue judgments have not been written down "
        "(the per-PR tables need a human call per class-c row)",
    )
    args = parser.parse_args()

    evidence = load_validated_evidence(
        Path(args.results_json),
        Path(args.analysis_dir),
        Path(args.fingerprint_file),
    )
    if args.scope == "corpus":
        print(render_corpus_tables(evidence))
        return
    print(render_tables(evidence))


if __name__ == "__main__":
    main()
