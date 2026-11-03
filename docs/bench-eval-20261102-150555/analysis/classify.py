#!/usr/bin/env python3
"""Join ReviewBench golden findings to the run's candidates and classify
every golden miss.

Classes (per golden TP finding that the run did not match):
  a  scope miss      - the golden file is NOT in the PR's changed-file set
                       (derived with `git diff --name-only base...head`; the
                       same range the runner's scope stage reviews)
  b  coverage miss   - the file IS changed, but no candidate targets the file
                       or its directory
  c  matching miss   - an unmatched candidate (novel_tp / novel_fp) targets
                       the same file; the issue may or may not be the same
  d  on-file, other  - the file IS changed and carries a candidate, but every
     issue             candidate on it matched a DIFFERENT golden finding
  matched            - a candidate was judged to cover this golden finding
                       (index in some candidate's covered_golden_indices)

Read-only inputs: the run artifacts (--run-dir: scoring/results.json,
scoring/results.details.json, findings/*.json), the ReviewBench golden
directory (--golden-dir), and changed_files.json produced by
fetch_changed_files.py.

Writes, next to this script:
  miss-classification.json - one record per golden TP, all 25 PRs
  coverage-map.json        - per-PR rollup for the 25-PR coverage map

Usage:
  python3 classify.py [--run-dir DIR] [--golden-dir DIR] [--analysis-dir DIR]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

DEFAULT_RUN_DIR = (
    "/Users/michaelruelas/.local/share/opencode/worktree/"
    "dbcc922a14b2bc41e2523ede94b81057aa7300e7/gentle-chipmunk/docs/"
    "bench-eval-20261102-150555"
)
DEFAULT_GOLDEN_DIR = "/Users/michaelruelas/code/review-bench/ReviewBench/golden"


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
    base = golden_file.rsplit("/", 1)[-1]
    same_name = [f for f in changed if f.rsplit("/", 1)[-1] == base]
    if same_name:
        return f"same basename as changed {same_name[0]}"
    return None


def classify_pr(pr_key: str, golden_doc: dict, candidates: list[dict],
                changed: list[str]) -> list[dict]:
    changed_set = set(changed)
    covered = set()
    for c in candidates:
        covered.update(c.get("covered_golden_indices") or [])

    cand_same_file: dict[int, list[dict]] = {}
    cand_same_dir: dict[int, list[dict]] = {}
    g_dir = {}
    for i, g in enumerate(golden_doc["findings"]):
        g_dir[i] = parent_dir(g["file"])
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
        cand_cats = sorted({c.get("result_category") for c in cands_file + cands_dir})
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

        # category lens: did any candidate in this PR carry the golden category?
        pr_cand_cats = sorted({c.get("result_category") for c in candidates})
        records.append({
            "golden_index": i,
            "file": gf,
            "start_line": g.get("start_line"),
            "end_line": g.get("end_line"),
            "category": cat,
            "severity": sev,
            "tp_fp": g.get("tp_fp"),
            "message": g.get("message"),
            "class": cls,
            "note": note,
            "in_changed_set": in_scope,
            "candidates_same_file": [
                {
                    "n": candidates.index(c),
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
    parser.add_argument("--run-dir", default=DEFAULT_RUN_DIR)
    parser.add_argument("--golden-dir", default=DEFAULT_GOLDEN_DIR)
    parser.add_argument(
        "--analysis-dir", default=str(Path(__file__).resolve().parent)
    )
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    analysis = Path(args.analysis_dir)

    results = json.loads((run_dir / "scoring" / "results.json").read_text())
    details = {
        d["pr_key"]: d["candidate_findings"]
        for d in json.loads(
            (run_dir / "scoring" / "results.details.json").read_text()
        )
    }
    changed = json.loads((analysis / "changed_files.json").read_text())

    agg = results["macro"]["overall"]
    checks = {
        "pr_count": (results["pr_count"], 25),
        "candidates": (agg["candidate_count"], 75),
        "novel_tp": (agg["novel_tp_count"], 20),
        "novel_fp": (agg["unmatched_fp_count"], 4),
        "golden_tp": (agg["golden_tp_count"], 352),
    }
    for name, (got, want) in checks.items():
        status = "ok" if got == want else f"MISMATCH (want {want})"
        print(f"cross-check {name}: {got} {status}", file=sys.stderr)

    all_records: dict[str, list[dict]] = {}
    coverage: list[dict] = []
    for pr in results["per_pr"]:
        pr_key = pr["pr_key"]
        m = pr["metrics"]["overall"]
        golden_doc = json.loads((Path(args.golden_dir) / f"{pr_key}.json").read_text())
        golden_tps = [g for g in golden_doc["findings"] if g.get("tp_fp") == "tp"]
        golden_fps = [g for g in golden_doc["findings"] if g.get("tp_fp") == "fp"]
        assert len(golden_tps) == m["golden_tp_count"], (
            f"{pr_key}: golden file has {len(golden_tps)} TPs, results.json says "
            f"{m['golden_tp_count']}"
        )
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

    (analysis / "miss-classification.json").write_text(
        json.dumps(all_records, indent=2) + "\n"
    )
    (analysis / "coverage-map.json").write_text(
        json.dumps(coverage, indent=2) + "\n"
    )
    print(f"wrote miss-classification.json ({sum(len(v) for v in all_records.values())} golden findings classified)")
    print("wrote coverage-map.json (25 PRs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
