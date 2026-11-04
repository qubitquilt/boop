#!/usr/bin/env python3
"""Exercise the Job with AWS CLI against an in-process S3 stub, never RustFS."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import os
import shutil
import subprocess
import threading
import unittest
from xml.etree import ElementTree

from test_bootstrap_bucket import job_script


class S3Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.server.calls.append(("HEAD", self.path, None))
        self.send_response(self.server.head_status)
        self.end_headers()

    def do_PUT(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        lock_header = self.headers.get("x-amz-bucket-object-lock-enabled")
        self.server.calls.append(("PUT", self.path, (lock_header, body)))
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        self.server.calls.append(("GET", self.path, None))
        if self.path.split("?")[0] == "/":
            if self.server.list_status != 200:
                self.send_response(self.server.list_status)
                self.end_headers()
                return
            entries = "".join(f"<Bucket><Name>{name}</Name></Bucket>" for name in self.server.bucket_names)
            body = ("<ListAllMyBucketsResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">"
                    f"<Buckets>{entries}</Buckets></ListAllMyBucketsResult>").encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/xml")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        enabled = "" if self.server.enabled is None else f"<ObjectLockEnabled>{self.server.enabled}</ObjectLockEnabled>"
        years = "" if self.server.years is None else f"<Years>{self.server.years}</Years>"
        body = ("<ObjectLockConfiguration xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">"
                f"{enabled}<Rule><DefaultRetention>"
                f"<Mode>{self.server.mode}</Mode><Days>{self.server.days}</Days>{years}"
                "</DefaultRetention></Rule></ObjectLockConfiguration>").encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/xml")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class AWSCLIWireTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("aws"):
            raise RuntimeError("AWS CLI is required for the wire tests")

    def run_job_stub(self, head_status=200, mode="COMPLIANCE", days=90, bucket_names=(), list_status=200,
                     enabled="Enabled", years=None):
        server = HTTPServer(("127.0.0.1", 0), S3Stub)
        server.calls = []
        server.head_status = head_status
        server.mode = mode
        server.days = days
        server.bucket_names = bucket_names
        server.list_status = list_status
        server.enabled = enabled
        server.years = years
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = os.environ.copy()
        env.update({
            "RUSTFS_ENDPOINT": f"http://127.0.0.1:{server.server_port}",
            "RUSTFS_ACCESS_KEY": "localtest",
            "RUSTFS_SECRET_KEY": "localtest",
            "BUCKET_NAME": "boop-artifacts",
            "RETENTION_DAYS": "90",
            "AWS_EC2_METADATA_DISABLED": "true",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        })
        try:
            result = subprocess.run(["/bin/sh", "-c", job_script()], env=env,
                                    text=True, capture_output=True, check=False, timeout=30)
            return result, server.calls
        finally:
            server.shutdown()
            thread.join()
            server.server_close()

    def test_create_and_verify_with_real_cli(self):
        result, calls = self.run_job_stub(head_status=404)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([(method, path.split("?")[0]) for method, path, _ in calls], [
            ("HEAD", "/boop-artifacts"), ("GET", "/"), ("PUT", "/boop-artifacts"),
            ("PUT", "/boop-artifacts"), ("GET", "/boop-artifacts")])
        self.assertEqual(calls[2][2][0], "true")
        self.assertIn("object-lock", calls[3][1])
        xml = ElementTree.fromstring(calls[3][2][1])
        values = {element.tag.split("}")[-1]: element.text for element in xml.iter()}
        self.assertEqual(values["ObjectLockEnabled"], "Enabled")
        self.assertEqual(values["Mode"], "COMPLIANCE")
        self.assertEqual(values["Days"], "90")

    def test_existing_policy_is_verified_without_writes(self):
        result, calls = self.run_job_stub()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])

    def test_wrong_policy_fails_without_writes(self):
        for mode, days in (("GOVERNANCE", 90), ("COMPLIANCE", 89), ("COMPLIANCE", 100)):
            with self.subTest(mode=mode, days=days):
                result, calls = self.run_job_stub(mode=mode, days=days)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])

    def test_missing_or_disabled_lock_fails_without_writes(self):
        for enabled in (None, "Disabled"):
            with self.subTest(enabled=enabled):
                result, calls = self.run_job_stub(enabled=enabled)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])

    def test_unexpected_years_fails_without_writes(self):
        # Deliberately malformed policy: Days matches, but Years must be absent.
        result, calls = self.run_job_stub(years=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])

    def test_denied_lookup_does_not_create(self):
        result, calls = self.run_job_stub(head_status=403)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call[0] for call in calls], ["HEAD"])

    def test_listed_bucket_after_404_does_not_create(self):
        result, calls = self.run_job_stub(head_status=404, bucket_names=("other", "boop-artifacts"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])

    def test_denied_list_after_404_does_not_create(self):
        result, calls = self.run_job_stub(head_status=404, list_status=403)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([call[0] for call in calls], ["HEAD", "GET"])


if __name__ == "__main__":
    unittest.main()
