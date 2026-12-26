"""Tests for tools/receiver-test (#1014). Run with:

    python3 -m unittest discover -s tools -p 'test_*.py'

No database is needed: the unreachable-DSN cases use a port that was
bound and immediately released, and the lock cases use a temp lock
file. A skipped case here would be a broken test, not a pass.
"""

import importlib.machinery
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SHIM = HERE / "receiver-test"
REPO = HERE.parent

loader = importlib.machinery.SourceFileLoader("receiver_test_shim", str(SHIM))
spec = importlib.util.spec_from_loader("receiver_test_shim", loader)
shim = importlib.util.module_from_spec(spec)
loader.exec_module(shim)


def closed_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def run_shim(args, env_extra=None, cwd=None):
    env = dict(os.environ)
    env.pop("BOOP_TEST_DATABASE_URL", None)
    env.pop("BOOP_RECEIVER_TEST_LOCK_FILE", None)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(SHIM)] + args,
        capture_output=True,
        text=True,
        env=env,
        cwd=str(cwd or REPO),
    )


def result_line(stdout):
    lines = [line for line in stdout.splitlines() if line.startswith("RECEIVER_TEST_RESULT ")]
    assert len(lines) == 1, stdout
    return json.loads(lines[0].removeprefix("RECEIVER_TEST_RESULT "))


class PreflightTest(unittest.TestCase):
    def test_dead_dsn_never_runs_child_and_leaks_no_credentials(self):
        port = closed_port()
        with tempfile.TemporaryDirectory() as tmp:
            marker = os.path.join(tmp, "child-ran")
            proc = run_shim(
                [sys.executable, "-c", "open(%r, 'w').write('ran')" % marker],
                env_extra={
                    "BOOP_TEST_DATABASE_URL": (
                        "postgres://boop:distinctive-password-1014@127.0.0.1:%d/boop?sslmode=disable" % port
                    )
                },
            )
            self.assertFalse(os.path.exists(marker))
        self.assertEqual(proc.returncode, 125)
        report = result_line(proc.stdout)
        self.assertEqual(report["database_unreachable"], "127.0.0.1:%d" % port)
        self.assertIn("127.0.0.1:%d" % port, report["wrapper_error"])
        self.assertIsNone(report["child_exit_code"])
        self.assertIsNone(report["execution_seconds"])
        self.assertNotIn("distinctive-password-1014", proc.stdout + proc.stderr)

    def test_keyword_dsn_names_host_port_without_password(self):
        port = closed_port()
        dsn = "host=127.0.0.1 port=%d user=boop password=distinctive-password-1014 dbname=boop" % port
        endpoint, error = shim.preflight(dsn)
        self.assertEqual(endpoint, "127.0.0.1:%d" % port)
        self.assertIn("127.0.0.1:%d" % port, error)
        self.assertNotIn("distinctive-password-1014", error)

    def test_unparseable_dsn_is_a_wrapper_error_without_the_dsn(self):
        endpoint, error = shim.preflight("nobody:distinctive-password-1014@nowhere")
        self.assertIsNone(endpoint)
        self.assertNotIn("distinctive-password-1014", error)


class PassthroughTest(unittest.TestCase):
    def test_child_exit_code_and_output_preserved(self):
        proc = run_shim([sys.executable, "-c", "import sys; sys.stdout.write('probe'); sys.exit(7)"])
        self.assertEqual(proc.returncode, 7)
        self.assertIn("probe", proc.stdout.splitlines())
        report = result_line(proc.stdout)
        self.assertEqual(report["child_exit_code"], 7)
        self.assertIsNone(report["child_signal"])
        self.assertIsNone(report["wrapper_error"])
        self.assertGreaterEqual(report["queue_wait_seconds"], 0)
        self.assertGreaterEqual(report["execution_seconds"], 0)

    def test_signalled_child_exits_128_plus_signal(self):
        proc = run_shim([
            sys.executable,
            "-c",
            "import os, signal; signal.signal(signal.SIGINT, signal.SIG_DFL); os.kill(os.getpid(), signal.SIGINT)",
        ])
        self.assertEqual(proc.returncode, 130)
        report = result_line(proc.stdout)
        self.assertEqual(report["child_signal"], 2)
        self.assertIsNone(report["child_exit_code"])
        self.assertIsNone(report["wrapper_error"])

    def test_missing_executable_is_a_wrapper_error(self):
        proc = run_shim(["/dev/null/not-executable"])
        self.assertNotEqual(proc.returncode, 0)
        report = result_line(proc.stdout)
        self.assertIsInstance(report["wrapper_error"], str)
        self.assertTrue(report["wrapper_error"])
        self.assertIsNone(report["execution_seconds"])

    def test_no_command_is_a_wrapper_error(self):
        proc = run_shim([])
        self.assertNotEqual(proc.returncode, 0)
        self.assertTrue(result_line(proc.stdout)["wrapper_error"])

    def test_unset_database_url_notes_skipped_preflight_on_stderr(self):
        proc = run_shim([sys.executable, "-c", "pass"])
        self.assertEqual(proc.returncode, 0)
        self.assertIn("BOOP_TEST_DATABASE_URL unset", proc.stderr)
        self.assertIn("preflight skipped", proc.stderr)
        self.assertIsNone(result_line(proc.stdout)["wrapper_error"])

    def test_reachable_database_url_runs_child_without_skip_note(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen(1)
        port = sock.getsockname()[1]
        try:
            proc = run_shim(
                [sys.executable, "-c", "pass"],
                env_extra={
                    "BOOP_TEST_DATABASE_URL": (
                        "postgres://boop@127.0.0.1:%d/boop?sslmode=disable" % port
                    )
                },
            )
        finally:
            sock.close()
        self.assertEqual(proc.returncode, 0)
        self.assertNotIn("preflight skipped", proc.stderr)


class LockTest(unittest.TestCase):
    def test_second_caller_waits_for_the_holder(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = os.path.join(tmp, "test.lock")
            env = {"BOOP_RECEIVER_TEST_LOCK_FILE": lock}
            code = "import time; time.sleep(0.6)"
            first = subprocess.Popen(
                [sys.executable, str(SHIM), sys.executable, "-c", code],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env={**os.environ, **env},
                cwd=str(REPO),
            )
            time.sleep(0.15)
            second = run_shim([sys.executable, "-c", "pass"], env_extra=env)
            first_out, _ = first.communicate()
        self.assertEqual(first.returncode, 0)
        self.assertEqual(second.returncode, 0)
        report = result_line(second.stdout)
        self.assertGreaterEqual(report["queue_wait_seconds"], 0.25)
        self.assertIsNone(result_line(first_out)["wrapper_error"])


    def test_queued_waiter_stops_on_sigterm_without_running_child(self):
        import signal

        with tempfile.TemporaryDirectory() as tmp:
            lock = os.path.join(tmp, "test.lock")
            env = {**os.environ, "BOOP_RECEIVER_TEST_LOCK_FILE": lock}
            env.pop("BOOP_TEST_DATABASE_URL", None)
            holder = subprocess.Popen(
                [sys.executable, str(SHIM), sys.executable, "-c", "import time; time.sleep(1.5)"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, cwd=str(REPO),
            )
            time.sleep(0.2)
            marker = os.path.join(tmp, "waiter-ran")
            waiter = subprocess.Popen(
                [sys.executable, str(SHIM), sys.executable, "-c", "open(%r, 'w').write('ran')" % marker],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, cwd=str(REPO),
            )
            time.sleep(0.2)
            waiter.send_signal(signal.SIGTERM)
            try:
                waiter.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                waiter.kill()
                holder.kill()
                self.fail("queued waiter ignored SIGTERM")
            self.assertFalse(os.path.exists(marker))
            holder.communicate(timeout=5)


class AdjustChildTest(unittest.TestCase):
    def test_go_test_package_from_repo_root_runs_in_receiver(self):
        argv, cwd = shim.adjust_child(["go", "test", "./internal/store/", "-run", "TestBOOP372"], REPO)
        self.assertEqual(cwd, REPO / "apps" / "receiver")

    def test_go_test_package_from_receiver_stays(self):
        receiver = REPO / "apps" / "receiver"
        argv, cwd = shim.adjust_child(["go", "test", "./internal/store/"], receiver)
        self.assertEqual(cwd, receiver)

    def test_make_from_outside_runs_at_repo_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            argv, cwd = shim.adjust_child(["make", "-C", "apps/receiver", "test"], Path(tmp))
            self.assertEqual(cwd, REPO)

    def test_unrelated_command_unchanged(self):
        argv = [sys.executable, "-c", "pass"]
        new_argv, cwd = shim.adjust_child(argv, REPO)
        self.assertEqual(new_argv, argv)
        self.assertEqual(cwd, REPO)


if __name__ == "__main__":
    unittest.main()
