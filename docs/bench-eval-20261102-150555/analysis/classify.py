#!/usr/bin/env python3
"""Join ReviewBench golden findings to the run's candidates and classify
every golden miss.

Classes (per golden TP finding that the run did not match):
  a  scope miss      - the golden file is NOT in the PR's changed-file set
                       (derived with `git diff --name-only base...head`; the
                       same range the runner's scope stage reviews)
  b  coverage miss   - the file IS changed, but no candidate targets the file
                       (a candidate targeting only the same directory is
                       recorded in the row's note and "nearest" column)
  c  matching miss   - an unmatched candidate (novel_tp / novel_fp) targets
                       the same file; the issue may or may not be the same
  d  on-file, other  - the file IS changed and carries a candidate, but every
     issue             candidate on it matched a DIFFERENT golden entry
  matched            - a candidate was judged to cover this golden finding
                       (index in some candidate's covered_golden_indices)

Inputs: the run artifacts (--run-dir: scoring/results.json,
scoring/results.details.json, findings/*.json), the ReviewBench golden
directory (--golden-dir), and changed_files.json produced by
fetch_changed_files.py (in --analysis-dir).

Evidence integrity lives in two modules shared with make_tables.py:
evidence_guard.py holds the loaders and the run-input checks (fingerprint
schema, results.json aggregates, candidate statuses, covered entries,
changed_files.json identity); derived_evidence.py holds the derived-evidence
checks (coverage-map totals and row schema, miss-classification class
counts). The run fingerprint (--fingerprint-file, defaulting to the
run-fingerprint.json beside this script) records the run's quoted
aggregates, the micro grounded recall, and the sha256 of the
changed_files.json this analysis was derived from. The recorded values are
checked against the inputs — results.json aggregates, per-PR covered-entry
metrics, candidate statuses (every status must be one of matched_tp /
matched_fp / novel_tp / novel_fp, and the status partition must reconcile
with candidate_count), the changed_files.json PR-key set, and its sha256 —
and ANY mismatch exits non-zero BEFORE anything is written: these scripts
produce the committed evidence, so a changed or partially-regenerated input
must fail the run rather than overwrite the outputs with plausible-looking
data. To analyze a different run, pass that run's own fingerprint file.

Writes, next to this script:
  miss-classification.json - one record per golden finding, all 25 PRs
  coverage-map.json        - per-PR rollup for the 25-PR coverage map

Usage:
  python3 classify.py --golden-dir <ReviewBench>/golden
                      [--run-dir DIR] [--analysis-dir DIR]
                      [--fingerprint-file FILE]

--run-dir defaults to this script's grandparent (the bench-eval directory,
which holds scoring/ and findings/ once the artifacts land beside this note)
and errors with directions when they are not there.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import derived_evidence
import evidence_guard


def resolve_run_dir(path: str | None) -> Path:
    """The run-artifacts directory: --run-dir, or the script's grandparent
    (where the artifacts land beside this note)."""
    run_dir = Path(path) if path else Path(__file__).resolve().parent.parent
    if not (run_dir / "scoring" / "results.json").exists():
        raise SystemExit(
            f"no scoring/results.json under {run_dir}\n"
            "  --run-dir must point at the run-artifacts directory (the one "
            "holding scoring/ and findings/); the default is this script's "
            "grandparent, correct once the artifacts land beside this note"
        )
    return run_dir


def parent_dir(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def lines_overlap(a_start, a_end, b_start, b_end) -> bool:
    if None in (a_start, b_start):
        return False
    a_end = a_end if a_end is not None else a_start
    b_end = b_end if b_end is not None else b_start
    return a_start <= b_end and b_start <= a_end


def related_to_changed(golden_file: str, changed: list[str]) -> str | None:
    """Cheap relatedness note for scope misses: same directory or same
    basename as a changed file."""
    same_dir = [
        f for f in changed if parent_dir(f) == parent_dir(golden_file)
    ]
    if same_dir:
        return f"same directory as changed {same_dir[0]}"
    name = golden_file.rsplit("/", 1)[-1]
    same_name = [f for f in changed if f.rsplit("/", 1)[-1] == name]
    if same_name:
        return f"same basename as changed {same_name[0]}"
    return None


def classify_pr(pr_key: str, golden_doc: dict, candidates: list[dict],
                changed: list[str]) -> list[dict]:
    changed_set = set(changed)
    tp_indices = {
        i for i, g in enumerate(golden_doc["findings"]) if g.get("tp_fp") == "tp"
    }
    covered = set()
    for c in candidates:
        covered.update(c.get("covered_golden_indices") or [])

    cand_same_file: dict[int, list[dict]] = {}
    cand_same_dir: dict[int, list[dict]] = {}
    g_dir = {i: parent_dir(g["file"]) for i, g in enumerate(golden_doc["findings"])}
    for c in candidates:
        for i, g in enumerate(golden_doc["findings"]):
            if c["file"] == g["file"]:
                cand_same_file.setdefault(i, []).append(c)
            elif parent_dir(c["file"]) == g_dir[i]:
                cand_same_dir.setdefault(i, []).append(c)

    records = []
    for i, g in enumerate(golden_doc["findings"]):
        gf, cat, sev = g["file"], g.get("category"), g.get("severity")
        in_scope = gf in changed_set
        cands_file = cand_same_file.get(i, [])
        cands_dir = cand_same_dir.get(i, [])
        pr_cand_cats = sorted({c.get("result_category") for c in candidates})

        if i in covered:
            cls = "matched"
            covering = [
                n for n, c in enumerate(candidates)
                if i in (c.get("covered_golden_indices") or [])
            ]
            note = f"covered by candidate #{covering[0]}" if covering else ""
        elif not in_scope:
            cls = "a"
            note = related_to_changed(gf, changed) or ""
        elif any(c.get("status") in ("novel_tp", "novel_fp") for c in cands_file):
            cls = "c"
            note = ""
        elif cands_file:
            cls = "d"
            note = ""
        elif cands_dir:
            cls = "b"
            note = f"no candidate on the file; nearest candidate(s) in {g_dir[i]}/"
        else:
            cls = "b"
            note = ""

        records.append({
            "golden_index": i,
            "file": gf,
            "start_line": g.get("start_line"),
            "end_line": g.get("end_line"),
            "category": cat,
            "severity": sev,
            "tp_fp": g.get("tp_fp"),
            "scope": g.get("scope"),
            "message": g.get("message"),
            "class": cls,
            "note": note,
            "in_changed_set": in_scope,
            "candidates_same_file": [
                {
                    "candidate_index": candidates.index(c),
                    "file": c["file"],
                    "lines": [c.get("start_line"), c.get("end_line")],
                    "lines_overlap": lines_overlap(
                        c.get("start_line"), c.get("end_line"),
                        g.get("start_line"), g.get("end_line"),
                    ),
                    "status": c.get("status"),
                    "category": c.get("result_category"),
                    "message": c.get("message"),
                }
                for c in cands_file
            ],
            "candidates_same_dir": [
                {
                    "file": c["file"],
                    "status": c.get("status"),
                    "category": c.get("result_category"),
                    "message": c.get("message"),
                }
                for c in cands_dir
            ],
            "golden_category_among_pr_candidates": cat in pr_cand_cats,
            "candidate_categories_in_pr": pr_cand_cats,
        })
    return records


def build_coverage_row(
    pr_key: str, records: list[dict], candidates: list[dict],
    recorded_metrics: dict,
) -> dict:
    """The coverage-map row schema for one PR. Only this function decides
    what a row holds: recorded values come from recorded_metrics, golden
    counts come from the classification records, and candidate counts come
    from the candidate findings — every derived field names its source in
    the signature. The class columns are composed from
    derived_evidence.CLASS_TO_COVERAGE_COLUMN, so the class-to-column
    pairing is declared once."""
    class_counts = {key: 0 for key in derived_evidence.CLASS_TO_COVERAGE_COLUMN}
    for record in records:
        if record["tp_fp"] == "tp":
            class_counts[record["class"]] += 1
    golden_fp_entries = sum(1 for record in records if record["tp_fp"] == "fp")
    matched_fp_count = sum(
        1 for candidate in candidates if candidate.get("status") == "matched_fp"
    )
    row = {
        "pr_key": pr_key,
        "golden_tp": recorded_metrics["golden_tp_count"],
        "golden_fp_entries": golden_fp_entries,
        "candidates": recorded_metrics["candidate_count"],
        "matched_tp": recorded_metrics["matched_tp_count"],
        "matched_fp": matched_fp_count,
        "novel_tp": recorded_metrics["novel_tp_count"],
        # novel-FP candidates; results.json records the value as
        # unmatched_fp_count.
        "unmatched_fp": recorded_metrics["unmatched_fp_count"],
        "grounded_recall": recorded_metrics["grounded_recall"],
    }
    for class_key, column in derived_evidence.CLASS_TO_COVERAGE_COLUMN.items():
        row[column] = class_counts[class_key]
    if set(row) != set(derived_evidence.COVERAGE_ROW_COLUMNS):
        # Schema drift between the producer and its declaration is a
        # programming error, not a run-input error: raise a catchable
        # exception rather than SystemExit.
        raise RuntimeError(
            "build_coverage_row produced a row whose columns do not match "
            "derived_evidence.COVERAGE_ROW_COLUMNS — the row schema and its "
            "declaration have drifted; update them together"
        )
    return row


def classify_all_prs(
    results: dict, details: dict, changed: dict, golden_dir: Path,
    fingerprint: dict,
) -> tuple[dict[str, list[dict]], list[dict], list[str]]:
    """Per-PR reconciliation and classification: candidate statuses,
    golden-file TP counts, covered entries, the a/b/c/d classification, and
    the coverage rows. Returns (records by PR, coverage rows, failures)."""
    all_records: dict[str, list[dict]] = {}
    coverage_rows: list[dict] = []
    failures: list[str] = []
    sum_covered_tp_entries = 0
    for pr in results["per_pr"]:
        pr_key = pr["pr_key"]
        recorded_metrics = pr["metrics"]["overall"]

        # Candidate status partition: every candidate must carry one of the
        # four judged statuses, and the partition must reconcile with the
        # recorded counts before anything downstream is trusted.
        failures.extend(
            evidence_guard.check_candidate_statuses(
                pr_key, details[pr_key], recorded_metrics
            )
        )

        golden_doc = json.loads((golden_dir / f"{pr_key}.json").read_text())
        golden_tps = [
            finding
            for finding in golden_doc["findings"]
            if finding.get("tp_fp") == "tp"
        ]
        if len(golden_tps) != recorded_metrics["golden_tp_count"]:
            failures.append(
                f"{pr_key}: golden file has {len(golden_tps)} TPs, "
                f"results.json says {recorded_metrics['golden_tp_count']}"
            )

        # The covered-entry metric that drives the classification: matched
        # candidates (any label) and the golden TP entries they cover must
        # both reconcile with the recorded per-PR block.
        failures.extend(
            evidence_guard.check_covered_entries(
                pr_key, details[pr_key], golden_doc["findings"], recorded_metrics
            )
        )
        sum_covered_tp_entries += evidence_guard.covered_golden_tp_count(
            details[pr_key], golden_doc["findings"]
        )

        records = classify_pr(
            pr_key, golden_doc, details[pr_key], changed[pr_key]
        )
        all_records[pr_key] = records
        coverage_rows.append(
            build_coverage_row(pr_key, records, details[pr_key], recorded_metrics)
        )

    if sum_covered_tp_entries != fingerprint["aggregates"]["golden_covered_count"]:
        failures.append(
            f"golden TP entries covered across PRs: {sum_covered_tp_entries}, "
            f"results.json says "
            f"{fingerprint['aggregates']['golden_covered_count']}"
        )
    return all_records, coverage_rows, failures


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--fingerprint-file",
        default=str(Path(__file__).resolve().parent / "run-fingerprint.json"),
        help="run-fingerprint.json path (default: this script's directory, "
        "the fingerprint of run 20261102-150555; pass another run's "
        "fingerprint file to analyze that run instead)",
    )
    parser.add_argument(
        "--golden-dir", required=True,
        help="ReviewBench golden/ directory (external checkout; required)",
    )
    parser.add_argument(
        "--run-dir", default=None,
        help="run-artifacts directory (default: this script's grandparent)",
    )
    parser.add_argument(
        "--analysis-dir", default=str(Path(__file__).resolve().parent),
        help="directory holding changed_files.json; outputs land here too",
    )
    args = parser.parse_args()

    run_dir = resolve_run_dir(args.run_dir)
    analysis = Path(args.analysis_dir)
    fingerprint = evidence_guard.load_fingerprint(Path(args.fingerprint_file))

    results = json.loads((run_dir / "scoring" / "results.json").read_text())
    details = {
        detail_entry["pr_key"]: detail_entry["candidate_findings"]
        for detail_entry in json.loads(
            (run_dir / "scoring" / "results.details.json").read_text()
        )
    }
    golden_dir = Path(args.golden_dir)

    # One read of changed_files.json: the guard checks the hash and PR keys
    # of exactly the snapshot object the classifier consumes.
    changed_files_snapshot = evidence_guard.load_changed_files(
        analysis / "changed_files.json"
    )

    failures: list[str] = []
    # Run identity: results.json aggregates must be the fingerprinted run's.
    failures.extend(evidence_guard.check_aggregates(results, fingerprint))
    # changed_files.json decides every scope classification (class a vs
    # b/c/d), so it is pinned to the fingerprint by sha256 and its PR-key
    # set must equal the run's.
    failures.extend(
        evidence_guard.check_changed_files(changed_files_snapshot, results, fingerprint)
    )

    all_records, coverage_rows, classification_failures = classify_all_prs(
        results, details, changed_files_snapshot.data, golden_dir, fingerprint
    )
    failures.extend(classification_failures)

    if failures:
        for failure in failures:
            print(f"MISMATCH: {failure}", file=sys.stderr)
        print(
            f"{len(failures)} check(s) failed; nothing written",
            file=sys.stderr,
        )
        return 1

    (analysis / "miss-classification.json").write_text(
        json.dumps(all_records, indent=2) + "\n"
    )
    (analysis / "coverage-map.json").write_text(
        json.dumps(coverage_rows, indent=2) + "\n"
    )
    print(
        f"wrote miss-classification.json "
        f"({sum(len(v) for v in all_records.values())} golden findings "
        "classified)"
    )
    print(f"wrote coverage-map.json ({len(coverage_rows)} PRs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
