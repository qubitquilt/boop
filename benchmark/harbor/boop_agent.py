"""The Harbor agent that runs Boop's bench adapter unchanged.

ReviewBench's frozen task packages (``review-bench/reviewbench-public@v1``)
build each reviewer sandbox from an environment Dockerfile that stamps the
bench adapter's RB_* contract -- RB_NWO, RB_PR_NUMBER, RB_BASE, RB_HEAD,
RB_AGENT, RB_DIFF, RB_PR_JSON, RB_OUT -- onto the node:22-bookworm-slim
image, with the frozen PR checked out at /work/repo and the PR metadata at
/work/pr. This module is the thin Boop side of that contract. It is NOT a
pipeline change: ``apps/runner/src/bench-adapter.ts`` is consumed as-is,
compiled, and executed inside the sandbox.

What the agent does per trial:

- setup: uploads the prebuilt bench payload (``payload.tar.gz``, built once
  on the host by ``build-payload.sh``) into the sandbox and extracts it to
  /work/boop-runtime. The payload is needed because the sandbox's network
  policy is the dataset's frozen allowlist, which cannot reach package
  registries -- provisioning happens host-side, not inside the sandbox.
- run: a credential guard (the judge key must never reach the reviewer),
  then one exec of the adapter with the contract env:
  RB_CONFIG_MODEL mapped from Harbor's ``-m``, the OpenRouter key staged as
  RB_CONFIG_OPENROUTER_API_KEY (the adapter itself moves it to a 0400 file
  and scrubs it from the pipeline env), BOOP_CONFIG_SRC pointed at the
  payload's skill catalog, and a wall-clock bound that trips cleanly before
  the harness kill.
- validation: the findings file must exist, parse, and carry the PR identity
  the task stamped. A failed exec raises -- the trial is failed loudly, and
  the plugin's verifier scores nothing from a failed reviewer.

Run it with::

    harbor run -d review-bench/reviewbench-public@v1 \\
      -a benchmark.harbor.boop_agent:BoopReviewAgent \\
      -m "<openrouter model slug>" \\
      -e docker \\
      --plugin reviewbench_harbor.reviewbench_plugin:ReviewBenchPlugin \\
      --ak runner_dir=/path/to/this/repo \\
      -n 1 -l 1 -k 1 --job-name <name> --yes

``runner_dir`` (or the BOOP_HARBOR_RUNNER_DIR env) is only needed when the
agent is imported from outside a Boop checkout -- the default resolves the
repo root from this file's location. See benchmark/harbor/README.md for the
full runbook and benchmark/harbor/INTEGRATION.md for the readiness note.

Credentials: the OpenRouter key is read from the host shell env
(OPENROUTER_API_KEY) and injected into the reviewer exec only. The judge key
(RB_HARBOR_JUDGE_KEY) is read by the plugin and mapped into the separate
verifier as ANTHROPIC_API_KEY; this agent never touches it, and run() fails
the trial if either judge-side variable appears in the reviewer sandbox.
"""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path
from typing import Annotated, Mapping

from pydantic import Field

from harbor.agents.base import BaseAgent
from harbor.agents.options import AgentOptions, Env
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

# The payload lives under benchmark/harbor/payload/ (gitignored). The
# runtime inside it is a pinned node 26 x86-64 binary plus the compiled
# runner dist -- see build-payload.sh for the pins, which must stay in
# lockstep with apps/runner/Dockerfile's ARGs.
PAYLOAD_DIR_NAME = "payload"
PAYLOAD_FILE_NAME = "payload.tar.gz"
SANDBOX_ROOT = "/work/boop-runtime"
ADAPTER_REL_PATH = "dist/bench-adapter.js"
FINDINGS_PATH = "/work/out/findings.json"

# The adapter's own hard deadline (BOOP_BENCH_WALL_CLOCK_MS). The frozen
# task's [agent] timeout is 900s; the default here leaves 60s of margin so
# the adapter's clean "wall-clock bound exhausted" exit beats the harness
# kill instead of losing the run to it. The adapter additionally fails the
# PR non-zero when the bound trips -- same contract outcome, but named in
# the log.
DEFAULT_WALL_CLOCK_MS = 14 * 60 * 1000


class BoopOptions(AgentOptions):
    """Operator-facing knobs. Env fallbacks keep the smoke script terse."""

    runner_dir: Annotated[
        str | None,
        Env("BOOP_HARBOR_RUNNER_DIR", fallback="BOOP_HARBOR_RUNNER_DIR"),
    ] = Field(
        default=None,
        description=(
            "Host path to the Boop repository checkout. Defaults to the "
            "checkout this module file lives in."
        ),
    )
    payload_dir: Annotated[
        str | None,
        Env("BOOP_HARBOR_PAYLOAD_DIR", fallback="BOOP_HARBOR_PAYLOAD_DIR"),
    ] = Field(
        default=None,
        description=(
            "Host directory holding the prebuilt payload.tar.gz. Defaults "
            "to <runner_dir>/benchmark/harbor/payload."
        ),
    )
    wall_clock_ms: Annotated[
        int | None,
        Env("BOOP_HARBOR_WALL_CLOCK_MS", fallback="BOOP_HARBOR_WALL_CLOCK_MS"),
    ] = Field(
        default=None,
        description=(
            "The adapter's wall-clock budget (BOOP_BENCH_WALL_CLOCK_MS). "
            "Defaults to 840000 ms -- 60s under the frozen task's 900s "
            "agent timeout, so the adapter's clean deadline exit wins."
        ),
    )


def _first_line(text: str | None, limit: int = 400) -> str:
    """A short, newline-flattened tail of output for error messages."""
    if not text:
        return ""
    flat = " ".join(text.split())
    return flat[-limit:]


class BoopReviewAgent(BaseAgent):
    """Runs the Boop bench adapter inside the frozen ReviewBench sandbox."""

    options_model = BoopOptions
    options: BoopOptions

    @staticmethod
    def name() -> str:
        return "boop-review"

    def version(self) -> str:
        return "1.0.0"

    # -- host-side helpers -----------------------------------------------------

    @staticmethod
    def _repo_root(options: BoopOptions) -> Path:
        if options.runner_dir:
            return Path(options.runner_dir).resolve()
        # benchmark/harbor/boop_agent.py -> repo root.
        return Path(__file__).resolve().parents[2]

    @staticmethod
    def _payload_dir(options: BoopOptions) -> Path:
        if options.payload_dir:
            return Path(options.payload_dir).resolve()
        return BoopReviewAgent._repo_root(options) / "benchmark" / "harbor" / PAYLOAD_DIR_NAME

    @staticmethod
    def _payload_path(options: BoopOptions) -> Path:
        return BoopReviewAgent._payload_dir(options) / PAYLOAD_FILE_NAME

    @classmethod
    def _ensure_payload(cls, options: BoopOptions) -> Path:
        """Build the payload if it is absent.

        preflight() calls this once per job, so a build happens at most once
        per job start; setup() then fails loudly if the artifact is somehow
        missing. The scriptlet itself is the single builder -- the agent
        never assembles the payload by hand.
        """
        payload = cls._payload_path(options)
        if payload.is_file():
            return payload
        script = cls._repo_root(options) / "benchmark" / "harbor" / "build-payload.sh"
        if not script.is_file():
            raise RuntimeError(
                f"bench payload {payload} is missing and {script} was not found; "
                "run build-payload.sh from a Boop checkout"
            )
        logging.getLogger(__name__).info("building bench payload: %s", script)
        proc = subprocess.run(
            ["bash", str(script)],
            capture_output=True,
            text=True,
            timeout=900,
        )
        if proc.returncode != 0 or not payload.is_file():
            raise RuntimeError(
                f"build-payload.sh failed (exit {proc.returncode}): "
                f"{_first_line(proc.stdout)} {_first_line(proc.stderr)}"
            )
        return payload

    @classmethod
    def preflight(cls, kwargs: dict, env: Mapping[str, str]) -> None:
        """Fail the job before any trial is queued or any key is spent.

        super().preflight validates the declared options. Beyond that: the
        OpenRouter key must be exported in the harbor shell (the reviewer's
        credential travels only to the adapter exec, never into the sandbox's
        ambient environment), and the payload must exist or be buildable --
        both before any spend. The judge key is NOT checked here
        deliberately: Harbor maps it into the verifier only.
        """
        super().preflight(kwargs, env)
        options = cls.parse_options(kwargs, env)
        if not options:
            raise ValueError("BoopReviewAgent requires its options model")
        if not (env.get("OPENROUTER_API_KEY") or os.environ.get("OPENROUTER_API_KEY")):
            raise ValueError(
                "OPENROUTER_API_KEY is not set in the harbor shell or via "
                "--ae; the bench adapter reads it from a staged 0400 file "
                "inside the sandbox"
            )
        cls._ensure_payload(options)

    # -- sandbox-side phases -----------------------------------------------------

    async def setup(self, environment: BaseEnvironment) -> None:
        """Upload and extract the payload; prove the sandbox can run it."""
        payload = self._ensure_payload(self.options)
        await environment.upload_file(payload, "/tmp/boop-payload.tar.gz")
        result = await environment.exec(
            command=(
                f"mkdir -p {SANDBOX_ROOT} /work/out"
                " && tar -xzf /tmp/boop-payload.tar.gz -C /work/boop-runtime"
                " && rm /tmp/boop-payload.tar.gz"
                f" && {SANDBOX_ROOT}/sandbox-provision.sh"
            ),
            timeout_sec=600,
        )
        if result.return_code != 0:
            raise RuntimeError(
                f"payload setup failed: {_first_line(result.stderr or result.stdout)}"
            )
        node_version = _first_line(result.stdout)
        (self.logs_dir / "payload.log").write_text(
            f"payload: {payload}\n{result.stdout or ''}"
        )
        self.logger.info("payload provisioned in sandbox: %s", node_version)

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        """Guard credentials, run the adapter, validate the findings file."""
        await self._assert_isolation(environment)
        wall_clock_ms = self.options.wall_clock_ms or DEFAULT_WALL_CLOCK_MS
        env = self._adapter_env(wall_clock_ms)
        result = await environment.exec(
            command=f"{SANDBOX_ROOT}/bin/node {SANDBOX_ROOT}/{ADAPTER_REL_PATH}",
            env=env,
            timeout_sec=wall_clock_ms // 1000 + 180,
        )
        (self.logs_dir / "bench-adapter.log").write_text(
            f"exit={result.return_code}\n--- stdout ---\n{result.stdout or ''}\n"
            f"--- stderr ---\n{result.stderr or ''}\n"
        )
        if result.return_code != 0:
            raise RuntimeError(
                f"bench-adapter failed (exit {result.return_code}): "
                f"{_first_line(result.stderr) or _first_line(result.stdout)}"
            )
        summary = await self._validate_findings(environment)
        (self.logs_dir / "findings.log").write_text(summary)
        self.logger.info(
            "boop-review adapter run complete: %s", _first_line(summary, 120)
        )

    def _adapter_env(self, wall_clock_ms: int) -> dict[str, str]:
        """The env overlay the adapter exec receives.

        The RB_* contract itself is stamped by the task image; this overlay
        adds only what the adapter reads that the image cannot know: the
        model slug from Harbor's -m, the operator's key (the adapter moves
        it to a 0400 file and deletes it from the pipeline env), the skill
        catalog location, and the wall-clock bound.
        """
        env = {
            "BOOP_CONFIG_SRC": SANDBOX_ROOT,
            "BOOP_BENCH_WALL_CLOCK_MS": str(wall_clock_ms),
            # libatomic.so.1 travels with the payload (node 26 links it; the
            # frozen base image does not ship it).
            "LD_LIBRARY_PATH": f"{SANDBOX_ROOT}/lib",
        }
        if self.model_name:
            env["RB_CONFIG_MODEL"] = self.model_name
        key = self._get_env("OPENROUTER_API_KEY")
        if not key:
            raise RuntimeError(
                "OPENROUTER_API_KEY disappeared from the agent env since "
                "preflight; refusing a doomed trial"
            )
        env["RB_CONFIG_OPENROUTER_API_KEY"] = key
        return env

    async def _assert_isolation(self, environment: BaseEnvironment) -> None:
        """Refuse to run if judge-side secrets reached the reviewer sandbox.

        Mirrors the runtime's smoke agent: the verifier's env (RB_HARBOR_JUDGE_KEY,
        ANTHROPIC_API_KEY) must not appear in the reviewer, and verifier assets
        must not be visible. A failure here is a harness bug, not a bad review.
        """
        result = await environment.exec(
            command=(
                "test ! -e /tests || { echo 'verifier assets visible'; exit 1; }; "
                "test ! -e /solution || { echo 'oracle assets visible'; exit 1; }; "
                "test -z \"$RB_HARBOR_JUDGE_KEY\" || { echo 'judge host key leaked'; exit 1; }; "
                "test -z \"$RB_HARBOR_JUDGE_TOKEN\" || { echo 'judge token leaked'; exit 1; }; "
                "test -z \"$ANTHROPIC_API_KEY\" || { echo 'judge phase key leaked'; exit 1; }; "
                "echo 'isolation guard passed'"
            ),
            timeout_sec=60,
        )
        if result.return_code != 0:
            raise RuntimeError(
                f"isolation guard failed: {_first_line(result.stdout)}"
            )

    async def _validate_findings(self, environment: BaseEnvironment) -> str:
        """The findings file must exist, parse, and carry the stamped identity."""
        result = await environment.exec(
            command=(
                "python3 - <<'PY'\n"
                "import json, os, pathlib\n"
                "path = pathlib.Path('/work/out/findings.json')\n"
                "assert path.exists(), 'findings file missing'\n"
                "data = json.loads(path.read_text())\n"
                "assert isinstance(data.get('findings'), list), 'findings is not a list'\n"
                "pr = data.get('pr') or {}\n"
                "assert pr.get('head') == os.environ['RB_HEAD'], 'findings head mismatch'\n"
                "assert pr.get('base') == os.environ['RB_BASE'], 'findings base mismatch'\n"
                "assert str(pr.get('pr_number')) == os.environ['RB_PR_NUMBER'], "
                "'findings pr number mismatch'\n"
                f"print('findings ok:', len(data['findings']), 'finding(s)')\n"
                "PY"
            ),
            timeout_sec=60,
        )
        if result.return_code != 0:
            raise RuntimeError(
                f"findings validation failed: {_first_line(result.stderr)}"
            )
        return result.stdout or ""
