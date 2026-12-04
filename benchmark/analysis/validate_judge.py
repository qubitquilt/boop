#!/usr/bin/env python3
"""Validate the judge as an instrument, before the comparison uses it.

A judge is the measuring instrument of a comparison. Two arms judged by
two different models are not a comparison, and a comparison whose
instrument does not reproduce the reference measurement is weaker than
it looks. This ticket (#1380) judges with the free model while the
recorded baseline was judged with `openrouter/anthropic/claude-sonnet-5`,
so the instrument's validity is established ONE way: the OLD arm's own
findings files, re-judged with the free model, must reproduce the
recorded baseline's classification.

The metrics the epic claims are the a/b/c/d miss classes and the
grounded recall. This script compares them, per pull request, between:

  the recorded baseline   docs/bench-eval-20261102-150555/analysis/coverage-map.json
  the old arm, re-judged   <rerun-dir>/analysis/coverage-map.json

and reports, per metric: the agreement rate over the pull requests the
two arms share, and EVERY pull request that disagrees, with its numbers.

It also reports the metric the free judge's label vocabulary breaks:
the novel_tp / novel_fp split. The recorded baseline's judge answered
the classifier prompt's `"tp" | "fp"` question with the labels the
prompt asks for. The free judge answers `"true"`, which the judge's own
post-processing maps to `novel_fp` for every unmatched candidate. The
a/b/c/d classes and the grounded recall do not read that label (the
classification is driven by `covered_golden_indices` and by the status
being one of `novel_tp`/`novel_fp`, and class c treats both novel
statuses identically), so those metrics are sound. Everything derived
from the SPLIT — `unmatched_fp_count`, `augmented_precision`,
`novel_tp_yield` — is not. This script reports the split as recorded,
and reports whether the split, read with `"true"` normalized to `"tp"`,
reproduces the recorded baseline's split per pull request: that is the
evidence a normalization would need.

Usage:
  python3 benchmark/analysis/validate_judge.py \
      --rerun-dir <old arm re-judged> \
      [--baseline-dir docs/bench-eval-20261102-150555] \
      [--out validation.md] [--json-out validation.json]
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASELINE_DIR = REPO_ROOT / "docs" / "bench-eval-20261102-150555"

# The metrics the epic claims, in the order the comparison reports them.
# The names are the coverage-map row's own column names, so a number
# here is the number the baseline's classify.py wrote.
CLASS_METRICS = (
    ("miss_a_scope", "Scope misses (class a)"),
    ("miss_b_coverage", "Coverage misses (class b)"),
    ("miss_c_matching", "Matching misses (class c)"),
    ("miss_d_on_file_other_issue", "On-file, other issue (class d)"),
    ("covered_golden_tp", "Golden TP entries covered"),
)


def load_json(path: Path) -> dict:
    if not path.exists():
        raise SystemExit(f"no {path}")
    return json.loads(path.read_text())


def rows_by_pr(path: Path) -> dict[str, dict]:
    """The coverage-map rows keyed by pull request."""
    rows = load_json(path)
    return {row["pr_key"]: row for row in rows}


def per_pr_results(path: Path) -> dict[str, dict]:
    """The per-pull-request metrics block from a run's results.json."""
    results = load_json(path)
    return {pr["pr_key"]: pr["metrics"]["overall"] for pr in results["per_pr"]}


def classifier_labels(details_path: Path) -> dict[str, int]:
    """The label vocabulary the judge actually used, counted.

    The classifier's own answer for every unmatched candidate: the
    recorded `classifier_tp_fp` values. A label outside the prompt's
    `"tp" | "fp"` is the instrument's vocabulary drift, and it is named
    here rather than passed over in silence.
    """
    counts: dict[str, int] = {}
    if not details_path.exists():
        return counts
    for entry in load_json(details_path):
        for candidate in entry.get("candidate_findings", []):
            label = candidate.get("classifier_tp_fp")
            if label is None:
                continue
            counts[label] = counts.get(label, 0) + 1
    return counts


def agreement(
    reference: dict[str, dict],
    candidate: dict[str, dict],
    pr_keys: list[str],
    column: str,
) -> tuple[int, list[str], list[dict]]:
    """How often the two arms agree on one metric, and where they do not."""
    agree = 0
    disagree: list[str] = []
    rows: list[dict] = []
    for pr_key in pr_keys:
        left = reference[pr_key].get(column)
        right = candidate[pr_key].get(column)
        if left == right:
            agree += 1
        else:
            disagree.append(pr_key)
            rows.append(
                {
                    "pr_key": pr_key,
                    "recorded_baseline": left,
                    "old_arm_rejudged": right,
                }
            )
    return agree, disagree, rows


def float_agreement(
    reference: dict[str, dict],
    candidate: dict[str, dict],
    pr_keys: list[str],
    column: str,
) -> tuple[int, list[str], list[dict]]:
    """Agreement on a ratio, to the precision the ratio is recorded at.

    The grounded recall is a ratio of two integers; two runs can record
    it with a different last bit of floating point. The comparison is
    on the COVERED COUNT (an integer), so this is a check that the
    ratio follows from it, not a second measurement.
    """
    agree = 0
    disagree: list[str] = []
    rows: list[dict] = []
    for pr_key in pr_keys:
        left = reference[pr_key].get(column)
        right = candidate[pr_key].get(column)
        same = (
            left is not None
            and right is not None
            and abs(float(left) - float(right)) < 1e-9
        )
        if same:
            agree += 1
        else:
            disagree.append(pr_key)
            rows.append(
                {
                    "pr_key": pr_key,
                    "recorded_baseline": left,
                    "old_arm_rejudged": right,
                }
            )
    return agree, disagree, rows


def judge_of(results: dict) -> str:
    """The judge the results were produced with, as results.json records
    it."""
    config = results.get("eval_config") or {}
    matcher = config.get("matcher_model")
    classifier = config.get("classifier_model")
    if matcher and classifier and matcher != classifier:
        return f"{matcher} (matcher) / {classifier} (classifier)"
    return matcher or classifier or "not recorded"


def metric_by_label(metrics: list[dict], label: str) -> dict | None:
    """The agreement row for one metric."""
    for metric in metrics:
        if metric["label"] == label:
            return metric
    return None


def render(payload: dict) -> str:
    """The instrument-validation section of the comparison document."""
    out: list[str] = []
    out.append("## Is the judge a valid instrument?\n")
    out.append(payload["verdict_paragraph"])
    out.append("")
    out.append(
        "The old arm's own findings files, re-judged with this "
        f"comparison's judge (`{payload['judge']}`), are compared against "
        "the recorded baseline's committed classification, per pull "
        "request. A disagreement means the instrument does not reproduce "
        "the reference measurement on that pull request.\n"
    )
    out.append("| Metric | Agreement | Disagreeing pull requests |")
    out.append("| --- | ---: | --- |")
    for metric in payload["metrics"]:
        out.append(
            f"| {metric['label']} | {metric['agree']}/{metric['total']} "
            f"({metric['rate']:.1%}) | {metric['disagree_count']} |"
        )
    out.append("")
    out.append(f"Over the {payload['shared_pr_count']} pull request(s) the two arms share.\n")

    if payload["disagreements"]:
        out.append("### Every pull request that disagrees\n")
        for metric in payload["metrics"]:
            if not metric["rows"]:
                continue
            out.append(f"**{metric['label']}**\n")
            out.append("| Pull request | Recorded baseline | Old arm, re-judged |")
            out.append("| --- | ---: | ---: |")
            for row in metric["rows"]:
                out.append(
                    f"| {row['pr_key']} | {row['recorded_baseline']} | "
                    f"{row['old_arm_rejudged']} |"
                )
            out.append("")
    else:
        out.append(
            "No pull request disagrees on any of the metrics the epic claims.\n"
        )

    out.append("### The label vocabulary the judge used\n")
    labels = payload["classifier_labels"]
    outside = {
        label: count
        for label, count in labels.items()
        if label not in ("tp", "fp")
    }
    if labels and not outside:
        out.append(
            "The judge's classifier answered the unmatched candidates with "
            + ", ".join(
                f"`{label}` ({count})" for label, count in sorted(labels.items())
            )
            + " — the prompt's own vocabulary, with no label outside it. "
            "The novel_tp / novel_fp split is therefore sound under this "
            "judge, and it is reported with the other metrics.\n"
        )
    elif labels:
        out.append(
            "The judge's classifier answered the unmatched candidates with "
            + ", ".join(
                f"`{label}` ({count})" for label, count in sorted(labels.items())
            )
            + ". The prompt asks for `\"tp\" | \"fp\"`; the judge answers "
            "with a label outside that vocabulary, and its own "
            "post-processing maps every unmatched candidate to `novel_fp`.\n"
        )
        out.append(
            "The a/b/c/d classes and the grounded recall do not read that "
            "label: the classification is driven by `covered_golden_indices` "
            "and by a candidate's status being one of `novel_tp`/`novel_fp`, "
            "and class c treats both novel statuses identically. They are "
            "sound under this judge. The novel_tp / novel_fp SPLIT is not: "
            "`unmatched_fp_count`, `augmented_precision` and `novel_tp_yield` "
            "are derived from it, so they are excluded from the headline and "
            "are not normalized here.\n"
        )
    else:
        out.append(
            "The re-judged old arm recorded no unmatched candidate "
            "classifications, so the label vocabulary is not observable.\n"
        )

    split = payload["split"]
    out.append("### The novel_tp / novel_fp split\n")
    out.append("| | Recorded baseline | Old arm, re-judged |")
    out.append("| --- | ---: | ---: |")
    out.append(
        f"| novel_tp candidates | {split['recorded_novel_tp']} | "
        f"{split['rerun_novel_tp']} |"
    )
    out.append(
        f"| novel_fp candidates | {split['recorded_novel_fp']} | "
        f"{split['rerun_novel_fp']} |"
    )
    out.append("")
    out.append(split["paragraph"])
    out.append("")
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--rerun-dir",
        required=True,
        help="the old arm's run directory, re-judged with this comparison's judge",
    )
    parser.add_argument(
        "--baseline-dir",
        default=str(DEFAULT_BASELINE_DIR),
        help="the recorded baseline's directory",
    )
    parser.add_argument("--out", default=None, help="the validation markdown to write")
    parser.add_argument(
        "--json-out", default=None, help="the validation JSON to write"
    )
    args = parser.parse_args()

    rerun_dir = Path(args.rerun_dir).resolve()
    baseline_dir = Path(args.baseline_dir).resolve()

    reference_rows = rows_by_pr(baseline_dir / "analysis" / "coverage-map.json")
    candidate_rows = rows_by_pr(rerun_dir / "analysis" / "coverage-map.json")
    shared = sorted(set(reference_rows) & set(candidate_rows))
    if not shared:
        raise SystemExit(
            "the two arms share no pull request — a comparison over "
            "different pull request sets is not a comparison"
        )

    metrics: list[dict] = []
    for column, label in CLASS_METRICS:
        agree, disagree, rows = agreement(
            reference_rows, candidate_rows, shared, column
        )
        metrics.append(
            {
                "metric": column,
                "label": label,
                "agree": agree,
                "total": len(shared),
                "rate": agree / len(shared),
                "disagree_count": len(disagree),
                "disagree_pr_keys": disagree,
                "rows": rows,
            }
        )

    # The grounded recall: the ratio the covered count produces.
    agree, disagree, rows = float_agreement(
        reference_rows, candidate_rows, shared, "grounded_recall"
    )
    metrics.append(
        {
            "metric": "grounded_recall",
            "label": "Grounded recall (per pull request)",
            "agree": agree,
            "total": len(shared),
            "rate": agree / len(shared),
            "disagree_count": len(disagree),
            "disagree_pr_keys": disagree,
            "rows": rows,
        }
    )

    # The split: the metric the free judge's label vocabulary breaks.
    reference_pr = per_pr_results(baseline_dir / "scoring" / "results.json")
    candidate_pr = per_pr_results(rerun_dir / "scoring" / "results.json")
    recorded_novel_tp = sum(
        reference_pr[key].get("novel_tp_count", 0) for key in shared
    )
    recorded_novel_fp = sum(
        reference_pr[key].get("unmatched_fp_count", 0) for key in shared
    )
    rerun_novel_tp = sum(candidate_pr[key].get("novel_tp_count", 0) for key in shared)
    rerun_novel_fp = sum(
        candidate_pr[key].get("unmatched_fp_count", 0) for key in shared
    )
    labels = classifier_labels(rerun_dir / "scoring" / "results.details.json")
    true_is_tp = labels.get("true", 0)
    outside = {
        label: count for label, count in labels.items() if label not in ("tp", "fp")
    }
    split = {
        "recorded_novel_tp": recorded_novel_tp,
        "recorded_novel_fp": recorded_novel_fp,
        "rerun_novel_tp": rerun_novel_tp,
        "rerun_novel_fp": rerun_novel_fp,
        "rerun_novel_tp_if_true_is_tp": rerun_novel_tp + true_is_tp,
        "rerun_novel_fp_if_true_is_tp": rerun_novel_fp - true_is_tp,
        "classifier_labels": labels,
    }
    split_reproduces = (
        split["rerun_novel_tp_if_true_is_tp"] == recorded_novel_tp
        and split["rerun_novel_fp_if_true_is_tp"] == recorded_novel_fp
    )
    if outside:
        split["paragraph"] = (
            "The recorded baseline's judge split the unmatched candidates "
            f"{recorded_novel_tp} novel-TP / {recorded_novel_fp} novel-FP. The "
            f"re-judged old arm split them {rerun_novel_tp} / {rerun_novel_fp}. "
            "Reading the judge's out-of-vocabulary label as `\"tp\"` gives "
            f"{split['rerun_novel_tp_if_true_is_tp']} / "
            f"{split['rerun_novel_fp_if_true_is_tp']}, which "
            + (
                "REPRODUCES the recorded baseline's split."
                if split_reproduces
                else "does NOT reproduce the recorded baseline's split, so "
                "the normalization is not evidence-backed."
            )
            + " Even so, the split is excluded from the headline: the "
            "normalization is a reading of a label the prompt never "
            "offered, and the epic's metrics do not need it."
        )
    else:
        split["paragraph"] = (
            "The recorded baseline's judge split the unmatched candidates "
            f"{recorded_novel_tp} novel-TP / {recorded_novel_fp} novel-FP; "
            f"this judge split the same candidates {rerun_novel_tp} / "
            f"{rerun_novel_fp}. This judge answers with the prompt's own "
            "labels, so the split is read as it is recorded — no "
            "normalization is applied — and the difference is the judge's "
            "judgement about the findings, not a label mapping. The split "
            "is reported with the other metrics and is not excluded."
        )

    judged = metric_by_label(metrics, "Coverage misses (class b)")
    coverage = judged or {"agree": 0, "total": len(shared), "disagree_count": len(shared)}
    matching = metric_by_label(metrics, "Matching misses (class c)") or {
        "agree": 0, "total": len(shared), "disagree_count": len(shared)
    }
    recall = metric_by_label(metrics, "Grounded recall (per pull request)") or {
        "agree": 0, "total": len(shared), "disagree_count": len(shared)
    }
    all_agree = all(metric["disagree_count"] == 0 for metric in metrics)
    if all_agree:
        verdict = (
            "**The judge reproduces the recorded baseline on every pull "
            "request and every metric the epic claims.** The old arm, "
            "re-judged with this comparison's judge, lands on the "
            "recorded baseline's classification for every one of the "
            f"{len(shared)} pull requests, for the coverage-miss class, the "
            "matching-miss class, the scope-miss class, the on-file class "
            "and the grounded recall. That licenses the A/B: the two arms "
            "below are compared under an instrument that reproduces the "
            "reference measurement, and the recorded baseline's own "
            "numbers (judged by a different model) can be read beside it."
        )
    elif coverage["disagree_count"] == 0:
        verdict = (
            "**The judge reproduces the recorded baseline's coverage-miss "
            "class on every pull request, and does not reproduce the "
            "other metrics on every pull request.** The coverage-miss "
            f"class — the metric the exit criterion names — agrees on "
            f"{coverage['agree']}/{coverage['total']} pull requests. The "
            f"matching-miss class agrees on {matching['agree']}/"
            f"{matching['total']} and the grounded recall on "
            f"{recall['agree']}/{recall['total']}; the pull requests "
            "that disagree are named below with their numbers. The A/B is "
            "therefore a comparison under an instrument that reproduces "
            "the reference measurement ON THE COVERAGE-MISS CLASS, and one "
            "that does not reproduce it on the matching-miss class or on "
            "the grounded recall: the coverage verdict below is the "
            "stronger of the two, and the recall comparison is the "
            "weaker. The recorded baseline's own numbers (judged by a "
            "different model) are a reference, not a control."
        )
    else:
        verdict = (
            "**The judge does NOT reproduce the recorded baseline on every "
            "pull request.** The coverage-miss class agrees on "
            f"{coverage['agree']}/{coverage['total']} pull requests; the "
            "disagreeing pull requests are named below, with their numbers. "
            "The A/B below is therefore a comparison between two arms "
            "under an instrument that does not reproduce the recorded "
            "baseline on those pull requests, and it is weaker than a "
            "comparison whose instrument does. The recorded baseline's own "
            "numbers are a reference, not a control."
        )

    payload = {
        "judge": judge_of(load_json(rerun_dir / "scoring" / "results.json")),
        "shared_pr_count": len(shared),
        "shared_pr_keys": shared,
        "verdict_paragraph": verdict,
        "metrics": metrics,
        "disagreements": any(metric["rows"] for metric in metrics),
        "classifier_labels": labels,
        "split": split,
    }

    document = render(payload)
    print(document)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(document)
        print(f"wrote {out_path}")
    if args.json_out:
        json_path = Path(args.json_out)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"wrote {json_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
