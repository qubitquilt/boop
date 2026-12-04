#!/usr/bin/env python3
"""Build a run's evidence-integrity fingerprint from that run's own artifacts.

The baseline's analysis (docs/bench-eval-20261102-150555/analysis/) checks
every input against a `run-fingerprint.json` before it writes or renders
anything: the recorded aggregates, the micro grounded recall, and the
sha256 of the `changed_files.json` the analysis derives from. The
fingerprint describes exactly ONE run, so analyzing a different run means
passing that run's own fingerprint file — a fingerprint of the baseline
run would refuse the new run's numbers, which is the guard working.

This script writes that fingerprint for a run, using the baseline's own
`evidence_guard` module so the schema is the baseline's schema and not a
second, drifting copy of it:

  run                       the run id this fingerprint describes
  aggregates                the eight aggregate counts, QUOTED from the
                            run's scoring/results.json (never re-derived)
  micro_grounded_recall     the recorded micro grounded recall
  changed_files_sha256      sha256 of the changed_files.json the analysis
                            will derive from

Usage:
  python3 benchmark/analysis/build_fingerprint.py --run-dir <run> \
      --analysis-dir <dir> [--run-id <id>] [--baseline-dir <dir>]

--run-dir is the run-artifacts directory (the one holding scoring/ and
findings/). --analysis-dir is the directory holding changed_files.json;
the fingerprint lands beside it. --baseline-dir names the recorded
baseline's directory, whose analysis/ holds the evidence_guard module
this script reuses (default: docs/bench-eval-20261102-150555).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASELINE_DIR = REPO_ROOT / "docs" / "bench-eval-20261102-150555"


def load_evidence_guard(baseline_dir: Path):
    """Import the baseline's evidence_guard module.

    The module lives in the baseline's analysis/ directory, and its
    loaders/checks are the ones that decide whether a run's evidence is
    trustworthy. Reusing the module (rather than reimplementing its
    checks) is what keeps a second run's fingerprint the same shape as
    the baseline's.
    """
    analysis_dir = baseline_dir / "analysis"
    if not (analysis_dir / "evidence_guard.py").exists():
        raise SystemExit(
            f"no evidence_guard.py under {analysis_dir}\n"
            "  --baseline-dir must point at the recorded baseline's "
            "directory (the one holding analysis/)"
        )
    sys.path.insert(0, str(analysis_dir))
    import evidence_guard  # noqa: PLC0415 - a path-dependent import

    return evidence_guard


def build_fingerprint(
    run_dir: Path, analysis_dir: Path, run_id: str, evidence_guard
) -> dict:
    """The fingerprint for one run: its quoted aggregates, its recorded
    micro recall, and the hash of the changed_files.json beside it."""
    results_path = run_dir / "scoring" / "results.json"
    if not results_path.exists():
        raise SystemExit(
            f"no scoring/results.json under {run_dir}\n"
            "  --run-dir must point at the run-artifacts directory (the "
            "one holding scoring/ and findings/)"
        )
    changed_path = analysis_dir / "changed_files.json"
    if not changed_path.exists():
        raise SystemExit(
            f"no {changed_path}\n"
            "  run the baseline's fetch_changed_files.py first (it writes "
            "changed_files.json into the analysis directory)"
        )
    results = json.loads(results_path.read_text())
    return {
        "run": run_id,
        "comment": (
            f"Evidence-integrity fingerprint for run {run_id}, built by "
            "benchmark/analysis/build_fingerprint.py. Every aggregate "
            "value below is QUOTED from that run's scoring/results.json "
            "(never re-derived), and changed_files_sha256 pins the exact "
            "changed_files.json this analysis derives from."
        ),
        "aggregates": evidence_guard.recorded_aggregates(results),
        "micro_grounded_recall": evidence_guard.recorded_micro_recall(results),
        "changed_files_sha256": evidence_guard.sha256_of(changed_path),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True, help="the run-artifacts directory")
    parser.add_argument(
        "--analysis-dir",
        required=True,
        help="the directory holding changed_files.json; the fingerprint lands here",
    )
    parser.add_argument(
        "--run-id",
        default=None,
        help="the run id the fingerprint describes (default: the run "
        "directory's name)",
    )
    parser.add_argument(
        "--baseline-dir",
        default=str(DEFAULT_BASELINE_DIR),
        help="the recorded baseline's directory, whose analysis/ holds the "
        "evidence_guard module this script reuses",
    )
    args = parser.parse_args()

    run_dir = Path(args.run_dir).resolve()
    analysis_dir = Path(args.analysis_dir).resolve()
    baseline_dir = Path(args.baseline_dir).resolve()
    evidence_guard = load_evidence_guard(baseline_dir)

    run_id = args.run_id or run_dir.name
    fingerprint = build_fingerprint(run_dir, analysis_dir, run_id, evidence_guard)
    analysis_dir.mkdir(parents=True, exist_ok=True)
    out_path = analysis_dir / "run-fingerprint.json"
    out_path.write_text(json.dumps(fingerprint, indent=2) + "\n")
    print(f"wrote {out_path}")
    print(
        f"run {fingerprint['run']}: "
        f"{fingerprint['aggregates']['pr_count']} PR(s), "
        f"{fingerprint['aggregates']['golden_tp_count']} golden TP(s), "
        f"micro grounded recall {fingerprint['micro_grounded_recall']:.6f}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
