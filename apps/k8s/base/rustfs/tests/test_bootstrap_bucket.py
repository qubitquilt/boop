#!/usr/bin/env python3
"""Offline contract tests for the script embedded in the RustFS Job."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest


JOB = Path(__file__).resolve().parents[1] / "bootstrap-bucket-job.yaml"
FAKE_AWS = r'''#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
operation = args[args.index("s3api") + 1]
with open(os.environ["CALLS"], "a", encoding="utf-8") as calls:
    calls.write(json.dumps({"operation": operation, "args": args,
                            "access": os.environ.get("AWS_ACCESS_KEY_ID"),
                            "secret": os.environ.get("AWS_SECRET_ACCESS_KEY"),
                            "region": os.environ.get("AWS_DEFAULT_REGION")}) + "\n")
if operation == "head-bucket":
    result = os.environ.get("HEAD_RESULT", "exists")
    if result == "missing":
        print("aws: [ERROR]: An error occurred (404) when calling the HeadBucket operation: Not Found", file=sys.stderr)
        sys.exit(254)
    if result == "missing-named":
        print("An error occurred (NoSuchBucket) when calling the HeadBucket operation: Not Found", file=sys.stderr)
        sys.exit(254)
    if result == "denied":
        print("An error occurred (403) when calling the HeadBucket operation: Forbidden", file=sys.stderr)
        sys.exit(254)
    if result == "transport":
        print("Could not connect to the endpoint URL: http://test:9000", file=sys.stderr)
        sys.exit(255)
if operation == os.environ.get("FAIL_OPERATION"):
    print("mock failure", file=sys.stderr)
    sys.exit(254)
if operation == "list-buckets":
    print(os.environ.get("BUCKET_LIST", ""))
if operation == "get-object-lock-configuration":
    print(os.environ.get("LOCK_RESULT", "True"))
'''


def job_script():
    text = JOB.read_text(encoding="utf-8")
    start = text.index("            - |\n") + len("            - |\n")
    end = text.index("          securityContext:\n", start)
    return textwrap.dedent(text[start:end])


class BootstrapBucketTest(unittest.TestCase):
    def run_job_env(self, **overrides):
        allowed = {"HEAD_RESULT", "LOCK_RESULT", "BUCKET_LIST", "FAIL_OPERATION", "RETENTION_DAYS"}
        unknown = overrides.keys() - allowed
        if unknown:
            raise ValueError(f"unknown test overrides: {sorted(unknown)}")
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            aws = path / "aws"
            aws.write_text(FAKE_AWS, encoding="utf-8")
            aws.chmod(0o755)
            calls = path / "calls"
            env = os.environ.copy()
            env.update({
                "PATH": f"{temp}{os.pathsep}{env['PATH']}",
                "CALLS": str(calls),
                "RUSTFS_ENDPOINT": "http://rustfs.test:9000",
                "RUSTFS_ACCESS_KEY": "test-access",
                "RUSTFS_SECRET_KEY": "test-secret",
                "BUCKET_NAME": "boop-artifacts",
                "RETENTION_DAYS": "90",
            })
            env.update(overrides)
            result = subprocess.run(["/bin/sh", "-c", job_script()], env=env,
                                    text=True, capture_output=True, check=False)
            invocations = [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []
            return result, invocations

    def test_ci_image_matches_job_pin(self):
        job_image = next(line.strip().split("image: ", 1)[1]
                         for line in JOB.read_text().splitlines() if line.strip().startswith("image: "))
        dockerfile = Path(__file__).with_name("Dockerfile").read_text()
        test_image = next(line.split()[1] for line in dockerfile.splitlines() if line.startswith("FROM "))
        self.assertEqual(test_image, job_image)
        self.assertIn("@sha256:", test_image)

    def test_unknown_override_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "LOCK_RESULTS"):
            self.run_job_env(LOCK_RESULTS="False")

    def test_missing_bucket_is_created_locked_and_verified(self):
        for missing in ("missing", "missing-named"):
            with self.subTest(missing=missing):
                result, calls = self.run_job_env(HEAD_RESULT=missing)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([c["operation"] for c in calls], [
                    "head-bucket", "list-buckets", "create-bucket", "put-object-lock-configuration",
                    "get-object-lock-configuration"])
                self.assertIn("--object-lock-enabled-for-bucket", calls[2]["args"])
                args = calls[3]["args"]
                policy = json.loads(args[args.index("--object-lock-configuration") + 1])
                self.assertEqual(policy, {"ObjectLockEnabled": "Enabled", "Rule": {
                    "DefaultRetention": {"Mode": "COMPLIANCE", "Days": 90}}})
                for call in calls:
                    self.assertEqual(call["access"], "test-access")
                    self.assertEqual(call["secret"], "test-secret")
                    self.assertEqual(call["region"], "us-east-1")
                    self.assertIn("http://rustfs.test:9000", call["args"])

    def test_existing_bucket_is_read_only(self):
        result, calls = self.run_job_env()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c["operation"] for c in calls], ["head-bucket", "get-object-lock-configuration"])

    def test_false_query_result_fails_without_writes(self):
        for value in ("False", "None", ""):
            with self.subTest(value=value):
                result, calls = self.run_job_env(LOCK_RESULT=value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([c["operation"] for c in calls], ["head-bucket", "get-object-lock-configuration"])

    def test_lookup_failures_do_not_create(self):
        for value in ("denied", "transport"):
            with self.subTest(value=value):
                result, calls = self.run_job_env(HEAD_RESULT=value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([c["operation"] for c in calls], ["head-bucket"])

    def test_inaccessible_listed_bucket_never_creates(self):
        result, calls = self.run_job_env(HEAD_RESULT="missing", BUCKET_LIST="other\tboop-artifacts\tthird")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([c["operation"] for c in calls], ["head-bucket", "list-buckets"])

    def test_failed_bucket_list_never_creates(self):
        result, calls = self.run_job_env(HEAD_RESULT="missing", FAIL_OPERATION="list-buckets")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([c["operation"] for c in calls], ["head-bucket", "list-buckets"])

    def test_read_failure_fails_closed(self):
        result, calls = self.run_job_env(FAIL_OPERATION="get-object-lock-configuration")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([c["operation"] for c in calls], ["head-bucket", "get-object-lock-configuration"])

    def test_partial_create_or_policy_write_fails(self):
        for operation, expected in (("create-bucket", ["head-bucket", "list-buckets", "create-bucket"]),
                                    ("put-object-lock-configuration", ["head-bucket", "list-buckets", "create-bucket", "put-object-lock-configuration"])):
            with self.subTest(operation=operation):
                result, calls = self.run_job_env(HEAD_RESULT="missing", FAIL_OPERATION=operation)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([c["operation"] for c in calls], expected)

    def test_retention_boundaries_are_accepted(self):
        for value in ("1", "3650"):
            with self.subTest(value=value):
                result, calls = self.run_job_env(RETENTION_DAYS=value)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([c["operation"] for c in calls], ["head-bucket", "get-object-lock-configuration"])

    def test_bad_retention_never_calls_aws(self):
        for value in ("", "0", "090", "-1", "abc", "3651", "999999999999999999999"):
            with self.subTest(value=value):
                result, calls = self.run_job_env(RETENTION_DAYS=value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [])

    def test_new_bucket_verification_failure_is_not_success(self):
        result, calls = self.run_job_env(HEAD_RESULT="missing", LOCK_RESULT="False")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls[-1]["operation"], "get-object-lock-configuration")


if __name__ == "__main__":
    unittest.main()
