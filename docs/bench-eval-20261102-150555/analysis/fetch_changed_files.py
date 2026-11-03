#!/usr/bin/env python3
"""Fetch base+head for each run PR into scratch bare clones and record the
changed-file set (three-dot diff) per PR.

Read-only inputs:
- the run's scoring/results.json (to list the 25 PRs)
- the ReviewBench checkout's corpus/manifest.json (base/head SHAs)

Writes (in this analysis directory):
- changed_files.json  { pr_key: [changed file paths] }

Scratch clones live at $SCRATCH_DIR (default
/Users/michaelruelas/code/review-bench/repos-scratch/<owner>_<repo>), cloned
blobless (commits+trees, no blobs) from the review-bench mirror
https://github.com/review-bench/<owner>_<repo>.git, falling back to the
upstream repository when the mirror lacks a required commit. Re-runnable:
existing clones are reused and only missing commits are fetched.

Usage:
  python3 fetch_changed_files.py [--run-dir DIR] [--golden-dir DIR] [--out DIR]
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

DEFAULT_RUN_DIR = (
    "/Users/michaelruelas/.local/share/opencode/worktree/"
    "dbcc922a14b2bc41e2523ede94b81057aa7300e7/gentle-chipmunk/docs/"
    "bench-eval-20261102-150555"
)
DEFAULT_GOLDEN_DIR = "/Users/michaelruelas/code/review-bench/ReviewBench/corpus"
DEFAULT_SCRATCH = "/Users/michaelruelas/code/review-bench/repos-scratch"


def run_git(*args: str, cwd: str | None = None) -> str:
    result = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result.stdout.strip()


def has_commit(git_dir: str, sha: str) -> bool:
    result = subprocess.run(
        ["git", "--git-dir", git_dir, "cat-file", "-e", f"{sha}^{{commit}}"],
        capture_output=True,
        text=True,
        check=False,
    )
    return result.returncode == 0


def ensure_clone(nwo: str, scratch: Path) -> str:
    """Return the git-dir path for nwo, cloning from the mirror if needed."""
    git_dir = str(scratch / nwo.replace("/", "_"))
    if not Path(git_dir).exists():
        mirror = f"https://github.com/review-bench/{nwo.replace('/', '_')}.git"
        print(f"  cloning {mirror}")
        subprocess.run(
            [
                "git",
                "clone",
                "--bare",
                "--quiet",
                "--filter=blob:none",
                mirror,
                git_dir,
            ],
            capture_output=True,
            text=True,
            check=True,
        )
    return git_dir


def fetch_commit(git_dir: str, nwo: str, sha: str, scratch: Path) -> None:
    """Fetch a missing commit: mirror first, then upstream."""
    upstream = f"https://github.com/{nwo}.git"
    for source in (f"https://github.com/review-bench/{nwo.replace('/', '_')}.git", upstream):
        print(f"  fetching {sha[:8]} from {source}")
        result = subprocess.run(
            ["git", "--git-dir", git_dir, "fetch", "--quiet", source, sha],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0 and has_commit(git_dir, sha):
            return
    raise RuntimeError(f"neither mirror nor upstream provided {sha} for {nwo}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", default=DEFAULT_RUN_DIR)
    parser.add_argument("--golden-dir", default=DEFAULT_GOLDEN_DIR)
    parser.add_argument("--scratch", default=DEFAULT_SCRATCH)
    parser.add_argument("--out", default=None, help="output dir (default: script dir)")
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    out_dir = Path(args.out) if args.out else Path(__file__).resolve().parent
    scratch = Path(args.scratch)
    scratch.mkdir(parents=True, exist_ok=True)

    results = json.loads((run_dir / "scoring" / "results.json").read_text())
    manifest = {
        f"{e['nwo']}#{e['pr_number']}": e
        for e in json.loads((Path(args.golden_dir) / "manifest.json").read_text())
    }

    changed: dict[str, list[str]] = {}
    for pr in results["per_pr"]:
        pr_key = pr["pr_key"]
        # pr_key form: <owner>_<repo>_<n>-<head8>; recover nwo+number via the
        # findings file, which records the repo URL and pr number.
        findings = json.loads((run_dir / "findings" / f"{pr_key}.json").read_text())
        repo_url = findings["pr"]["repo"].removesuffix(".git")
        nwo = repo_url.rsplit("github.com/", 1)[1]
        number = findings["pr"]["pr_number"]
        entry = manifest[f"{nwo}#{number}"]
        base, head = entry["base"], entry["head"]
        print(f"{pr_key}: {nwo}#{number} {base[:8]}..{head[:8]}")

        git_dir = ensure_clone(nwo, scratch)
        for sha in (base, head):
            if not has_commit(git_dir, sha):
                fetch_commit(git_dir, nwo, sha, scratch)

        files = run_git(
            "--git-dir", git_dir, "diff", "--name-only", f"{base}...{head}"
        ).splitlines()
        changed[pr_key] = sorted(files)
        print(f"  {len(files)} changed files")

    out_path = out_dir / "changed_files.json"
    out_path.write_text(json.dumps(changed, indent=2, sort_keys=True) + "\n")
    print(f"wrote {out_path} ({len(changed)} PRs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
