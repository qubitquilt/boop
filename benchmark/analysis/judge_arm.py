#!/usr/bin/env python3
"""Judge one arm's findings with one judge model.

The judge is the measuring instrument of a comparison (#1380), so the
comparison's first job is to run it over BOTH arms with the SAME model.
This script drives the ReviewBench judge (`npm run judge`) over one
arm's findings directory and writes the judge's output into that arm's
run directory, where the baseline's own analysis expects to find it:

  <run-dir>/scoring/results.json         the judge's scores
  <run-dir>/scoring/results.details.json  the judge's per-finding detail

WHAT IT RUNS, AND WHY IT IS A SEPARATE SCRIPT

The judge lives in a ReviewBench checkout outside this repository, so
the command is fixed here once: the provider, the model, the candidate
directory, the output path, the repository checkout the matcher reads
the code from, and the concurrency. Two arms judged by two commands
that differ by hand are not two arms under one judge, so the command
is one command.

The model id is the PROVIDER'S model id (`openrouter/free`), not a
provider-qualified one: the judge's registry resolves
`<provider>/<model id>` and OpenRouter's free router is `openrouter/free`.

The credential is read from the environment (`OPENROUTER_API_KEY`),
never from a file and never from the command line. This script passes
the caller's environment through, so the key never appears in an argv,
in a log line, or in a file.

Usage:
  python3 benchmark/analysis/judge_arm.py \
      --findings-dir <arm's findings> \
      --run-dir <the arm's run directory> \
      --reviewbench <ReviewBench checkout> \
      --provider openrouter --model openrouter/free \
      [--concurrency 1] [--repo-dir <dir>] [--agent-dir <dir>]

--run-dir is where the judge's output lands. It is created if missing.
--repo-dir is the directory the judge checks the pull requests out
into; it defaults to <reviewbench>/.reviewbench-repos, beside the
checkout, so two runs on one machine share the clone cache instead of
re-cloning every repository.
--agent-dir is the judge's agent directory (PI_CODING_AGENT_DIR); it
defaults to <reviewbench>/.judge. The registry that reads it holds no
credential: the key comes from the environment.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


def build_command(
    findings_dir: Path,
    provider: str,
    model: str,
    output: Path,
    repo_dir: Path,
    concurrency: int,
    no_strict: bool = False,
) -> list[str]:
    """The judge invocation: one fixed command, two arms."""
    command = [
        "npm",
        "run",
        "judge",
        "--",
        "--candidate",
        str(findings_dir),
        "--provider",
        provider,
        "--model",
        model,
        "--output",
        str(output),
        "--repo-dir",
        str(repo_dir),
        "--concurrency",
        str(concurrency),
    ]
    if no_strict:
        command.append("--no-strict")
    return command


def checkpointed_pr_count(path: Path) -> int:
    """How many pull requests the judge's checkpoint holds.

    The checkpoint is the judge's own record of the pull requests it
    scored, so it is what tells a re-run that the failures are the only
    ones left. A missing or unreadable checkpoint counts as zero."""
    if not path.exists():
        return 0
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError:
        return 0
    completed = data.get("completed")
    if not isinstance(completed, dict):
        return 0
    return len(completed)


def expected_pr_count(findings_dir: Path) -> int:
    """How many pull requests the judge should score for these findings.

    The findings file's name is the pull request key, so the pull
    requests are the distinct owner/repository and pull request number
    pairs the files carry."""
    keys: set[tuple[str, str]] = set()
    for path in sorted(findings_dir.glob("*.json")):
        nwo, _, number = path.stem.rpartition("_")
        keys.add((nwo, number.split("-", 1)[0]))
    return len(keys)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--findings-dir",
        required=True,
        help="the arm's findings directory (one JSON file per pull request)",
    )
    parser.add_argument(
        "--run-dir",
        required=True,
        help="the arm's run directory; the judge's output lands in "
        "<run-dir>/scoring/",
    )
    parser.add_argument(
        "--reviewbench",
        required=True,
        help="the ReviewBench checkout that holds the judge and the golden set",
    )
    parser.add_argument("--provider", default="openrouter", help="the judge's provider")
    parser.add_argument(
        "--model",
        default="openrouter/free",
        help="the judge's model id — the provider's model id, not a "
        "provider-qualified one",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=1,
        help="the judge's per-run concurrency (default 1: the judge is slow "
        "under concurrent load)",
    )
    parser.add_argument(
        "--repo-dir",
        default=None,
        help="the directory the judge checks the pull requests out into "
        "(default <reviewbench>/.reviewbench-repos)",
    )
    parser.add_argument(
        "--agent-dir",
        default=None,
        help="the judge's agent directory (default <reviewbench>/.judge)",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=5,
        help="how many times the judge may be re-run for the pull requests it "
        "failed on (default 5). The judge checkpoints every pull request it "
        "scores, so a re-run retries only the failures. The loop stops when "
        "the judge succeeds, or when a re-run scores no new pull request — "
        "a failure that is not transient",
    )
    parser.add_argument(
        "--no-strict",
        action="store_true",
        help="let the judge write its results even when a pull request "
        "errored. The judge scores one pull request per model call and "
        "refuses to write a partial leaderboard by default; a model that "
        "answers with a malformed response fails that pull request and "
        "no other. With this switch the pull requests that DID score are "
        "written and the ones that did not are missing from the results — "
        "the comparison then runs over the pull requests both arms share, "
        "and the report names the ones that are missing",
    )
    args = parser.parse_args()

    findings_dir = Path(args.findings_dir).resolve()
    if not findings_dir.is_dir():
        raise SystemExit(f"no findings directory at {findings_dir}")

    reviewbench = Path(args.reviewbench).resolve()
    if not (reviewbench / "package.json").exists():
        raise SystemExit(
            f"no ReviewBench checkout at {reviewbench}\n"
            "  --reviewbench must point at the checkout that holds the judge "
            "(package.json with a 'judge' script) and the golden set"
        )

    run_dir = Path(args.run_dir).resolve()
    scoring = run_dir / "scoring"
    scoring.mkdir(parents=True, exist_ok=True)
    output = scoring / "results.json"

    repo_dir = (
        Path(args.repo_dir).resolve()
        if args.repo_dir
        else reviewbench / ".reviewbench-repos"
    )
    repo_dir.mkdir(parents=True, exist_ok=True)

    agent_dir = (
        Path(args.agent_dir).resolve() if args.agent_dir else reviewbench / ".judge"
    )
    agent_dir.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "PI_CODING_AGENT_DIR": str(agent_dir)}
    if not env.get("OPENROUTER_API_KEY"):
        raise SystemExit(
            "OPENROUTER_API_KEY is not set\n"
            "  the judge reads the credential from the environment; export it "
            "before running this script"
        )

    command = build_command(
        findings_dir, args.provider, args.model, output, repo_dir,
        args.concurrency, no_strict=args.no_strict,
    )
    print(f"[judge] provider {args.provider}, model {args.model}")
    print(f"[judge] candidate {findings_dir}")
    print(f"[judge] output   {output}")
    if args.no_strict:
        print(
            "[judge] --no-strict: the judge will write the pull requests it "
            "scored even if one pull request errored"
        )

    # The judge scores a pull request in one model call, and a model that
    # answers with a malformed response fails that pull request and no
    # other: the judge refuses to write a partial leaderboard. Its own
    # checkpoint keeps every pull request it scored, so re-running the
    # judge retries exactly the failures. The loop stops when the judge
    # succeeds, when it scores no new pull request (the failure is not
    # transient), or when the retry budget is spent.
    checkpoint = output.with_suffix(".checkpoint.json")
    expected = expected_pr_count(findings_dir)
    scored = -1
    for attempt in range(1, max(1, args.retries) + 1):
        result = subprocess.run(command, cwd=reviewbench, env=env, check=False)
        current = checkpointed_pr_count(checkpoint)
        if result.returncode == 0 and current >= expected:
            break
        print(
            f"[judge] attempt {attempt} exited {result.returncode}; "
            f"{current}/{expected} pull request(s) scored so far",
            file=sys.stderr,
        )
        if current <= scored:
            print(
                "[judge] the re-run scored no new pull request — the failure "
                "is not transient; stopping",
                file=sys.stderr,
            )
            break
        scored = current
    else:
        print(
            "[judge] the retry budget is spent — the judge's output is "
            "incomplete; nothing downstream may treat it as a full run",
            file=sys.stderr,
        )
        return 1

    if not output.exists():
        print(
            "[judge] no results file was written — the judge's output is "
            "incomplete; nothing downstream may treat it as a full run",
            file=sys.stderr,
        )
        return 1

    sidecar = output.with_suffix(".details.json")
    print(f"[judge] wrote {output}")
    if sidecar.exists():
        print(f"[judge] wrote {sidecar}")
    else:
        print(f"[judge] no sidecar at {sidecar}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
