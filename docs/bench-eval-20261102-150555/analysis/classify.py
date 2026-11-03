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

Evidence integrity: the run fingerprint (--fingerprint, defaulting to the
run-fingerprint.json beside this script) records the run's quoted aggregates,
the micro grounded recall, and the sha256 of the changed_files.json this
analysis was derived from. The recorded values are checked against the
inputs — results.json aggregates, per-PR covered-entry metrics, candidate
statuses (every status must be one of matched_tp / matched_fp / novel_tp /
novel_fp, and the status partition must reconcile with candidate_count),
the changed_files.json PR-key set, and its sha256 — and ANY mismatch exits
non-zero BEFORE anything is written: these scripts produce the committed
evidence, so a changed or partially-regenerated input must fail the run
rather than overwrite the outputs with plausible-looking data. To analyze a
different run, pass that run's own fingerprint file.

Writes, next to this script:
  miss-classification.json - one record per golden finding, all 25 PRs
  coverage-map.json        - per-PR rollup for the 25-PR coverage map

Usage:
  python3 classify.py --golden-dir <ReviewBench>/golden
                      [--run-dir DIR] [--analysis-dir DIR] [--fingerprint FILE]

--run-dir defaults to this script's grandparent (the bench-eval directory,
which holds scoring/ and findings/ once the artifacts land beside this note)
and errors with directions when they are not there.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

EXPECTED_FINGERPRINT_KEY = "aggregates"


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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--fingerprint", default=str(Path(__file__).resolve().parent / "run-fingerprint.json"),
        help="run-fingerprint.json path (default: this script's directory, "
        "the fingerprint of run 20261102-150555; pass another run's "
        "fingerprint to analyze that run instead)",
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
    changed_path = analysis / "changed_files.json"
    if not changed_path.exists():
        raise SystemExit(
            f"no {changed_path}\n  run fetch_changed_files.py first (it writes "
            "changed_files.json into --analysis-dir)"
        )
    changed = json.loads(changed_path.read_text())

    fingerprint_path = Path(args.fingerprint)
    if not fingerprint_path.exists():
        raise SystemExit(
            f"no fingerprint file at {fingerprint_path}\n"
            "  --fingerprint must point at the run's run-fingerprint.json "
            "(the default is this script's directory)"
        )
    fingerprint = json.loads(fingerprint_path.read_text())

    results = json.loads((run_dir / "scoring" / "results.json").read_text())
    details = {
        d["pr_key"]: d["candidate_findings"]
        for d in json.loads(
            (run_dir / "scoring" / "results.details.json").read_text()
        )
    }
    golden_dir = Path(args.golden_dir)

    failures: list[str] = []

    # Fingerprint of the run under analysis (quoted, not re-derived).
    agg = results["macro"]["overall"]
    got = {
        "pr_count": results["pr_count"],
        "candidate_count": agg["candidate_count"],
        "novel_tp_count": agg["novel_tp_count"],
        "novel_fp_count": agg["unmatched_fp_count"],
        "golden_tp_count": agg["golden_tp_count"],
        "golden_covered_count": agg["golden_covered_count"],
    }
    run_name = fingerprint.get("run", "unknown-run")
    fp_aggregates = fingerprint.get("aggregates", {})
    for name, want in fp_aggregates.items():
        if got[name] != want:
            failures.append(
                f"recorded {name} = {got[name]}, fingerprint ({run_name}) says {want} — "
                "these outputs describe the fingerprinted run; a different "
                "input must not overwrite them"
            )

    # F3: Validate changed_files.json integrity against the fingerprint.
    actual_sha256 = hashlib.sha256(changed_path.read_bytes()).hexdigest()
    expected_sha256 = fingerprint.get("changed_files_sha256")
    if expected_sha256 is None:
        failures.append(
            "fingerprint missing 'changed_files_sha256' — cannot verify that "
            "changed_files.json is the one this analysis was built from"
        )
    elif actual_sha256 != expected_sha256:
        failures.append(
            f"changed_files.json sha256 mismatch: {actual_sha256} != "
            f"recorded {expected_sha256} — the diff inputs changed since "
            "the committed analysis was derived"
        )
    # F3: Key set must match the PR keys recorded in the run results.
    results_pr_keys = {pr["pr_key"] for pr in results["per_pr"]}
    changed_pr_keys = set(changed.keys())
    if results_pr_keys != changed_pr_keys:
        missing = sorted(results_pr_keys - changed_pr_keys)
        extra = sorted(changed_pr_keys - results_pr_keys)
        failures.append(
            f"changed_files.json PR keys do not match results.json "
            f"(missing: {missing or 'none'}, extra: {extra or 'none'})"
        )

    # F2: Validate per-PR candidate statuses and partition integrity.
    valid_statuses = {"matched_tp", "matched_fp", "novel_tp", "novel_fp"}
    for pr in results["per_pr"]:
        pr_key = pr["pr_key"]
        m = pr["metrics"]["overall"]
        pr_candidates = details.get(pr_key, [])

        for idx, c in enumerate(pr_candidates):
            status = c.get("status")
            if status not in valid_statuses:
                failures.append(
                    f"{pr_key}: candidate #{idx} has invalid status "
                    f"{status!r} — expected one of {sorted(valid_statuses)}"
                )

        matched_count = sum(
            1 for c in pr_candidates if c.get("status") in ("matched_tp", "matched_fp")
        )
        novel_tp_count = sum(1 for c in pr_candidates if c.get("status") == "novel_tp")
        novel_fp_count = sum(1 for c in pr_candidates if c.get("status") == "novel_fp")
        partition_total = matched_count + novel_tp_count + novel_fp_count
        recorded_total = m.get("candidate_count")
        if partition_total != recorded_total:
            failures.append(
                f"{pr_key}: partition check failed — matched ({matched_count}) + "
                f"novel_tp ({novel_tp_count}) + novel_fp ({novel_fp_count}) = "
                f"{partition_total}, but recorded candidate_count is "
                f"{recorded_total}"
            )
        # Internal novel counts check: the candidate-level counts must match
        # the per-PR recorded metrics.
        if m.get("novel_tp_count") is not None and novel_tp_count != m.get("novel_tp_count"):
            failures.append(
                f"{pr_key}: novel_tp candidates ({novel_tp_count}) != recorded "
                f"novel_tp_count ({m['novel_tp_count']})"
            )
        if m.get("unmatched_fp_count") is not None and novel_fp_count != m.get("unmatched_fp_count"):
            failures.append(
                f"{pr_key}: novel_fp candidates ({novel_fp_count}) != recorded "
                f"unmatched_fp_count ({m['unmatched_fp_count']})"
            )

    all_records: dict[str, list[dict]] = {}
    coverage: list[dict] = []
    sum_covered_tp = 0
    for pr in results["per_pr"]:
        pr_key = pr["pr_key"]
        m = pr["metrics"]["overall"]
        golden_doc = json.loads((golden_dir / f"{pr_key}.json").read_text())
        golden_tps = [g for g in golden_doc["findings"] if g.get("tp_fp") == "tp"]
        golden_fps = [g for g in golden_doc["findings"] if g.get("tp_fp") == "fp"]
        if len(golden_tps) != m["golden_tp_count"]:
            failures.append(
                f"{pr_key}: golden file has {len(golden_tps)} TPs, "
                f"results.json says {m['golden_tp_count']}"
            )

        # The covered-entry metric that drives the classification: matched
        # candidates (any label) and the golden TP entries they cover must
        # both reconcile with the recorded per-PR block. A matched candidate
        # may cover two golden TP entries; matched_fp candidates cover only
        # golden FP entries, which never count toward golden_covered_count.
        matched_cands = [
            c for c in details[pr_key] if str(c.get("status", "")).startswith("matched")
        ]
        covered_tp = {
            i
            for c in matched_cands
            for i in (c.get("covered_golden_indices") or [])
            if i in {
                j for j, g in enumerate(golden_doc["findings"])
                if g.get("tp_fp") == "tp"
            }
        }
        if len(matched_cands) != m["matched_count"]:
            failures.append(
                f"{pr_key}: {len(matched_cands)} matched candidates, "
                f"results.json says matched_count {m['matched_count']}"
            )
        if sum(1 for c in matched_cands if c.get("status") == "matched_tp") != m["matched_tp_count"]:
            failures.append(
                f"{pr_key}: matched_tp candidates != recorded "
                f"matched_tp_count {m['matched_tp_count']}"
            )
        if len(covered_tp) != m["golden_covered_count"]:
            failures.append(
                f"{pr_key}: {len(covered_tp)} golden TP entries covered by "
                f"matched candidates, results.json says golden_covered_count "
                f"{m['golden_covered_count']}"
            )
        sum_covered_tp += len(covered_tp)

        records = classify_pr(
            pr_key, golden_doc, details[pr_key], changed[pr_key]
        )
        all_records[pr_key] = records

        counts = {k: 0 for k in ("matched", "a", "b", "c", "d")}
        for r in records:
            if r["tp_fp"] == "tp":
                counts[r["class"]] += 1
        # matched_fp per PR is not in the per-PR overall block; read details.
        matched_fp = sum(
            1 for c in details[pr_key] if c.get("status") == "matched_fp"
        )
        coverage.append({
            "pr_key": pr_key,
            "golden_tp": m["golden_tp_count"],
            "golden_fp_entries": len(golden_fps),
            "candidates": m["candidate_count"],
            "matched_tp": m["matched_tp_count"],
            "matched_fp": matched_fp,
            "novel_tp": m["novel_tp_count"],
            "unmatched_fp": m["unmatched_fp_count"],
            "grounded_recall": m["grounded_recall"],
            "miss_a_scope": counts["a"],
            "miss_b_coverage": counts["b"],
            "miss_c_matching": counts["c"],
            "miss_d_on_file_other_issue": counts["d"],
            "matched": counts["matched"],
        })

    if sum_covered_tp != agg["golden_covered_count"]:
        failures.append(
            f"golden TP entries covered across PRs: {sum_covered_tp}, "
            f"results.json says {agg['golden_covered_count']}"
        )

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
        json.dumps(coverage, indent=2) + "\n"
    )
    print(
        f"wrote miss-classification.json "
        f"({sum(len(v) for v in all_records.values())} golden findings "
        "classified)"
    )
    print("wrote coverage-map.json (25 PRs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
