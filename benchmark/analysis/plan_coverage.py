#!/usr/bin/env python3
"""Report, per pull request, whether the review ran the plan or fell back.

The plan pipeline is fail-open by design (BOOP-1377): a plan that
cannot be built, or one that leaves a changed range unassigned, falls
back to the chunk partition and the skill dispatch, and the summary says
so. A fallback review is NOT a plan review — it is the old shape wearing
the new run's name. A comparison that counted a fallback as a plan run
would measure the panel and call it the plan.

So the comparison needs to know, per pull request, which arm it is.
That fact is in the RUN LOG, not in the artifacts: the plan stage logs
one of two lines per review.

  plan ran     "every changed range belongs to exactly one packet"
  plan fell back  "no plan; the review falls back to the chunk partition"

This script reads the run log, reports the per-pull-request verdict and
the reason for each fallback, and writes it as an artifact next to the
run's other artifacts. The comparison reads that artifact and prints it.

Usage:
  python3 benchmark/analysis/plan_coverage.py --run-log <log> \
      [--findings-dir <the run's findings>] [--out plan-coverage.json]
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

PLAN_LINE = "every changed range belongs to exactly one packet"
FALLBACK_LINE = "no plan; the review falls back to the chunk partition"

# The stages that can record the plan-or-fallback verdict. The plan
# stage records it when the partition is incomplete; the survey stage
# records it when the survey named no contract card, and then there is
# no plan stage line at all. Reading only the plan stage would drop
# those pull requests from the report, and a pull request that fell
# back must never read as a pull request that ran the plan.
VERDICT_STAGES = ("survey", "assign", "plan")

# The findings key is <nwo>_<pr>-<head8>; the log's pull request field
# is <nwo>#<pr>. The key's own fields recover the pull request.
KEY_PATTERN = re.compile(r"^(?P<nwo>.+?)_(?P<pr>\d+)-[0-9a-f]{8}$")


def parse_log(path: Path) -> dict[str, dict]:
    """The plan verdict per pull request, read from the run log."""
    verdicts: dict[str, dict] = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("stage") not in VERDICT_STAGES:
            continue
        message = entry.get("msg") or ""
        if message != PLAN_LINE and message != FALLBACK_LINE:
            continue
        pr = entry.get("pr")
        if not pr:
            continue
        verdict = {
            "pr": pr,
            "ran_plan": message == PLAN_LINE,
            "reason": entry.get("reason") or "",
            "packets": entry.get("packets"),
            "changed_ranges": entry.get("changed_ranges"),
            "assigned_ranges": entry.get("assigned_ranges"),
            "fallback_stage": entry.get("stage"),
        }
        # The last verdict for a pull request wins: a review that logged
        # a fallback and then a plan ran the plan.
        verdicts[pr] = verdict
    return verdicts


def attach_keys(verdicts: dict[str, dict], findings_dir: Path | None) -> None:
    """Name the findings key of every pull request, when the findings
    directory is known: the key carries the owner, the repository and
    the pull request number, so a reviewer can open the file the verdict
    is about.

    The key's owner/repository separator is an underscore and the run
    log's is a slash, so the two are matched on the underscore form."""
    if findings_dir is None or not findings_dir.is_dir():
        return
    by_nwo_number: dict[tuple[str, str], str] = {}
    for path in sorted(findings_dir.glob("*.json")):
        match = KEY_PATTERN.match(path.stem)
        if not match:
            continue
        by_nwo_number[(match.group("nwo"), match.group("pr"))] = path.stem
    for pr, verdict in verdicts.items():
        nwo, _, number = pr.rpartition("#")
        key = by_nwo_number.get((nwo.replace("/", "_"), number))
        if key is not None:
            verdict["pr_key"] = key


def render(payload: dict) -> str:
    """The plan-coverage table."""
    out: list[str] = []
    out.append("## Did the review run the plan?\n")
    out.append(
        "The plan pipeline is fail-open: a plan that cannot be built, or "
        "one that leaves a changed range unassigned, falls back to the "
        "chunk partition and the skill dispatch. A fallback review is the "
        "old shape, not the plan, so it is counted as such.\n"
    )
    out.append("| Pull request | Arm | Packets | Changed ranges | Assigned | Reason |")
    out.append("| --- | --- | ---: | ---: | ---: | --- |")
    for row in payload["pull_requests"]:
        arm = "plan" if row["ran_plan"] else "fallback (chunk partition + skill dispatch)"
        reason = row["reason"] or ""
        out.append(
            f"| {row['pr']} | {arm} | {row['packets'] if row['packets'] is not None else '—'} "
            f"| {row['changed_ranges'] if row['changed_ranges'] is not None else '—'} "
            f"| {row['assigned_ranges'] if row['assigned_ranges'] is not None else '—'} "
            f"| {reason or '—'} |"
        )
    out.append("")
    out.append(
        f"{payload['plan_ran']} of {payload['pull_request_count']} pull "
        f"request(s) ran the plan; {payload['fell_back']} fell back.\n"
    )
    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-log", required=True, help="the run's log")
    parser.add_argument(
        "--findings-dir",
        default=None,
        help="the run's findings directory, so each verdict names its file",
    )
    parser.add_argument("--out", default=None, help="the plan-coverage JSON to write")
    parser.add_argument("--markdown", default=None, help="the plan-coverage markdown to write")
    args = parser.parse_args()

    verdicts = parse_log(Path(args.run_log))
    attach_keys(verdicts, Path(args.findings_dir) if args.findings_dir else None)
    rows = [verdicts[key] for key in sorted(verdicts)]
    payload = {
        "pull_requests": rows,
        "pull_request_count": len(rows),
        "plan_ran": sum(1 for row in rows if row["ran_plan"]),
        "fell_back": sum(1 for row in rows if not row["ran_plan"]),
    }
    document = render(payload)
    print(document)
    if args.markdown:
        out_path = Path(args.markdown)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(document)
        print(f"wrote {out_path}")
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"wrote {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
