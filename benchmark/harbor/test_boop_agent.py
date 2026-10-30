"""Wiring tests for BoopReviewAgent — no Docker daemon needed.

Run with the runtime's Python (the harbor package must be importable):

    "$(uv tool dir)/reviewbench-harbor/bin/python" \
        benchmark/harbor/test_boop_agent.py

or with the tool environment on PATH (`python3 benchmark/harbor/test_boop_agent.py`).
They record the env/exec calls the agent would issue against a stub
environment, so the adapter-exec wiring (the RB_* overlay, the isolation
guard, the findings validation) is pinned without spending anything.
The payload build runs once if the tarball is absent (the same host-side
step `harbor run` performs at preflight); with a payload present the
suite completes in milliseconds.
"""

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from harbor.environments.base import ExecResult

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from benchmark.harbor.boop_agent import (  # noqa: E402
    ADAPTER_REL_PATH,
    SANDBOX_ROOT,
    BoopReviewAgent,
)


class RecordingEnvironment:
    """A BaseEnvironment stand-in that records calls, returns canned results."""

    def __init__(self, results):
        self.results = list(results)
        self.calls = []

    async def upload_file(self, source_path, target_path):
        self.calls.append(("upload_file", str(source_path), target_path))

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        self.calls.append(("exec", command, env, timeout_sec))
        return ExecResult(**self.results.pop(0))


def _make_agent(logs_dir: Path, **kwargs) -> BoopReviewAgent:
    return BoopReviewAgent(logs_dir=logs_dir, **kwargs)


class PreflightTest(unittest.TestCase):
    def test_requires_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"OPENROUTER_API_KEY": ""}, clear=False):
                del os.environ["OPENROUTER_API_KEY"]
                with self.assertRaises(ValueError):
                    BoopReviewAgent.preflight(
                        kwargs={},
                        env={},
                    )

    def test_passes_with_key_and_payload(self) -> None:
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "sk-test"}, clear=False):
            BoopReviewAgent.preflight(kwargs={}, env={})  # payload built or present

    def test_options_defaults_and_overrides(self) -> None:
        parsed = BoopReviewAgent.parse_options({}, {})
        self.assertIsNone(parsed.wall_clock_ms)
        parsed = BoopReviewAgent.parse_options({"wall_clock_ms": 600000}, {})
        self.assertEqual(parsed.wall_clock_ms, 600000)

    def test_options_env_fallbacks(self) -> None:
        parsed = BoopReviewAgent.parse_options(
            {},
            env={
                "BOOP_HARBOR_RUNNER_DIR": "/tmp/x",
                "BOOP_HARBOR_PAYLOAD_DIR": "/tmp/p",
                "BOOP_HARBOR_WALL_CLOCK_MS": "600000",
            },
        )
        self.assertEqual(parsed.runner_dir, "/tmp/x")
        self.assertEqual(parsed.payload_dir, "/tmp/p")
        self.assertEqual(parsed.wall_clock_ms, 600000)
        self.assertEqual(
            BoopReviewAgent._payload_path(parsed), Path("/tmp/p/payload.tar.gz")
        )

    def test_options_explicit_kwargs_win(self) -> None:
        parsed = BoopReviewAgent.parse_options(
            {"runner_dir": "/explicit"},
            env={"BOOP_HARBOR_RUNNER_DIR": "/tmp/env"},
        )
        self.assertEqual(parsed.runner_dir, "/explicit")


class WiringTest(unittest.TestCase):
    """The exec sequence, command shapes and env overlay the agent issues."""

    def setUp(self) -> None:
        self._env_patch = patch.dict(
            os.environ, {"OPENROUTER_API_KEY": "sk-wiring"}, clear=False
        )
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def _run_phases(self, tmp: Path) -> RecordingEnvironment:
        agent = _make_agent(logs_dir=tmp, model_name="minimax/minimax-m2")
        env = RecordingEnvironment(
            [
                {"stdout": "v26.12.0\nrtk trust: ok\n", "return_code": 0},
                {"stdout": "isolation guard passed", "return_code": 0},
                {"stdout": "", "return_code": 0},
                {"stdout": "findings ok: 2 finding(s)\n", "return_code": 0},
            ]
        )
        asyncio.run(agent.setup(env))
        asyncio.run(agent.run("instruction", env, None))
        return env

    def test_setup_uploads_and_provisions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = self._run_phases(Path(tmp))
            payload = BoopReviewAgent._payload_path(agent_options())
            self.assertTrue(any(
                c[0] == "upload_file" and c[1] == str(payload)
                for c in env.calls
            ))
            setup_cmd = env.calls[1][1]
            self.assertIn("mkdir -p /work/boop-runtime /work/out", setup_cmd)
            self.assertIn("tar -xzf /tmp/boop-payload.tar.gz", setup_cmd)
            self.assertIn("sandbox-provision.sh", setup_cmd)

    def test_run_execs_the_adapter_with_the_contract_overlay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = self._run_phases(Path(tmp))
            isolation_cmd = env.calls[2][1]
            self.assertIn("/tests", isolation_cmd)
            self.assertIn("RB_HARBOR_JUDGE_KEY", isolation_cmd)
            run_cmd, run_env, run_timeout = env.calls[3][1:]
            self.assertEqual(
                run_cmd, f"{SANDBOX_ROOT}/bin/node {SANDBOX_ROOT}/{ADAPTER_REL_PATH}"
            )
            self.assertEqual(run_env["BOOP_CONFIG_SRC"], SANDBOX_ROOT)
            self.assertEqual(run_env["RB_CONFIG_MODEL"], "minimax/minimax-m2")
            self.assertEqual(
                run_env["RB_CONFIG_OPENROUTER_API_KEY"],
                "sk-wiring",
            )
            self.assertEqual(run_env["LD_LIBRARY_PATH"], f"{SANDBOX_ROOT}/lib")
            self.assertNotIn("RB_HARBOR_JUDGE_KEY", run_env)
            self.assertNotIn("ANTHROPIC_API_KEY", run_env)
            self.assertGreater(run_timeout, 0)

    def test_run_validates_the_findings_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = self._run_phases(Path(tmp))
            validate_cmd = env.calls[4][1]
            self.assertIn("findings.json", validate_cmd)
            self.assertIn("RB_HEAD", validate_cmd)
            self.assertIn("RB_BASE", validate_cmd)

    def test_model_matrix_slug_passthrough(self) -> None:
        """BOOP-459's pin: Harbor's `-m` reaches the adapter as
        RB_CONFIG_MODEL untouched — OpenRouter ids pass through byte for
        byte; the wrapper invents neither prefix nor default."""
        slugs = [
            "minimax/minimax-m2",
            "anthropic/claude-opus-5",
            "openai/gpt-5.2",
            "vendor/model:with-special.chars",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for slug in slugs:
                agent = _make_agent(Path(tmp), model_name=slug)
                env = RecordingEnvironment(
                    [
                        {"stdout": "isolation guard passed", "return_code": 0},
                        {"stdout": "", "return_code": 0},
                        {"stdout": "findings ok: 1 finding(s)\n", "return_code": 0},
                    ]
                )
                asyncio.run(agent.run("instruction", env, None))
                adapter_env = env.calls[1][2]
                self.assertEqual(
                    adapter_env["RB_CONFIG_MODEL"],
                    slug,
                    f"-m {slug} must pass through unchanged",
                )
                # No invented alternate key: RB_CONFIG_MODEL is the only
                # model seam the wrapper sets.
                self.assertNotIn("RB_CONFIG_OPENROUTER_MODEL", adapter_env)


def agent_options():
    """Parse the default options so the payload path is resolved the same
    way setup() does."""
    return BoopReviewAgent.parse_options({}, {})


if __name__ == "__main__":
    unittest.main()
