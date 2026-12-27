#!/usr/bin/env python3
"""Exercise the BOOP-398 copy Job with AWS CLI against in-process S3 stubs.

The stubs stand in for the three legacy single-drive pods and the EC pool:
each endpoint is its own HTTP server with its own object dict, because the
legacy pods each hold a disjoint subset of the bucket. Manifest facts that
must hold without any server (manual apply only, pinned image, placeholders)
are asserted as text contracts, following test_erasure_pool.py.
"""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import textwrap
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import unittest
from urllib.parse import parse_qs, unquote, urlparse
from xml.sax.saxutils import escape

BASE = Path(__file__).resolve().parents[1]
JOB = BASE / "migration" / "copy-legacy-to-ec-job.yaml"
BOOTSTRAP = BASE / "bootstrap-bucket-job.yaml"
BUCKET = "boop-artifacts"
XMLNS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'


def job_script():
    text = JOB.read_text(encoding="utf-8")
    start = text.index("            - |\n") + len("            - |\n")
    end = text.index("          securityContext:\n", start)
    return textwrap.dedent(text[start:end])


def job_image(path):
    return next(line.strip().split("image: ", 1)[1]
                for line in path.read_text().splitlines() if line.strip().startswith("image: "))


class S3Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body=b"", content_type="application/xml", extra=None):
        extra = extra or {}
        self.send_response(status)
        if body:
            self.send_header("Content-Type", content_type)
        if "Content-Length" not in extra:
            self.send_header("Content-Length", str(len(body)))
        for name, value in extra.items():
            self.send_header(name, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _key(self):
        # Path style: /<bucket>/<key...>; the key itself may contain slashes.
        parts = unquote(urlparse(self.path).path).split("/", 2)
        return parts[2] if len(parts) > 2 else None

    def _list(self, query):
        self.server.calls.append(("GET", self.path))
        if self.server.fail_list:
            self._send(500, b"<Error><Code>InternalError</Code></Error>")
            return
        token = parse_qs(query).get("continuation-token", [""])[0]
        offset = int(token) if token else 0
        keys = sorted(self.server.objects)
        page = keys[offset:offset + self.server.page_size]
        truncated = offset + self.server.page_size < len(keys)
        contents = "".join(
            f"<Contents><Key>{escape(key)}</Key><Size>{len(self.server.objects[key])}</Size></Contents>"
            for key in page)
        next_token = f"<NextContinuationToken>{offset + self.server.page_size}</NextContinuationToken>" if truncated else ""
        body = (f"<ListBucketResult {XMLNS}><Name>{BUCKET}</Name>"
                f"<IsTruncated>{str(truncated).lower()}</IsTruncated>{next_token}{contents}"
                "</ListBucketResult>").encode()
        self._send(200, body)

    def do_GET(self):
        query = urlparse(self.path).query
        if "list-type=2" in query:
            self._list(query)
            return
        self.server.calls.append(("GET", self.path))
        key = self._key()
        if key in self.server.fail_get:
            self._send(500, b"<Error><Code>InternalError</Code></Error>")
            return
        body = self.server.objects.get(key)
        if body is None:
            self._send(404, b"<Error><Code>NoSuchKey</Code></Error>")
            return
        self._send(200, body, "application/octet-stream",
                   {"ETag": '"' + hashlib.md5(body).hexdigest() + '"'})

    def do_HEAD(self):
        self.server.calls.append(("HEAD", self.path))
        body = self.server.objects.get(self._key())
        if body is None:
            self._send(404)
            return
        self._send(200, b"", "application/octet-stream",
                   {"Content-Length": str(len(body)),
                    "ETag": '"' + hashlib.md5(body).hexdigest() + '"'})

    def do_PUT(self):
        self.server.calls.append(("PUT", self.path))
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.server.objects[self._key()] = body
        self._send(200, b"", "application/xml",
                   {"ETag": '"' + hashlib.md5(body).hexdigest() + '"'})


def start_server(objects=None, page_size=1000, fail_get=(), fail_list=False):
    server = ThreadingHTTPServer(("127.0.0.1", 0), S3Stub)
    server.objects = dict(objects or {})
    server.page_size = page_size
    server.fail_get = set(fail_get)
    server.fail_list = fail_list
    server.calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def stop_servers(servers):
    for server in servers:
        server.shutdown()
        server.server_close()


def hash_line(key, body):
    return f"{key} {len(body)} {hashlib.sha256(body).hexdigest()}"


class MigrationManifestTest(unittest.TestCase):
    def test_manual_only_and_pinned_like_bootstrap(self):
        text = JOB.read_text(encoding="utf-8")
        self.assertEqual(job_image(JOB), job_image(BOOTSTRAP))
        self.assertIn("serviceAccountName: rustfs-bootstrap\n", text)
        self.assertIn("            - secretRef:\n                name: rustfs-admin\n", text)
        self.assertIn("        app: rustfs\n", text)
        for placeholder in ("REPLACE_WITH_EC_ENDPOINT", "REPLACE_WITH_LEGACY_POD_0_IP",
                            "REPLACE_WITH_LEGACY_POD_1_IP", "REPLACE_WITH_LEGACY_POD_2_IP"):
            self.assertIn(placeholder, text)
        for operation in ("list-objects-v2", "head-object", "get-object", "put-object", "sha256sum"):
            self.assertIn(operation, text)
        # Not a kustomization resource: ArgoCD must never apply it on its own.
        self.assertNotIn("migration", (BASE / "kustomization.yaml").read_text())
        # This ticket stages the copy only; test_erasure_pool.py pins the
        # live endpoint and legacy selector this change must not flip.


class MigrationCopyWireTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ("aws", "jq", "sha256sum"):
            if not shutil.which(tool):
                raise RuntimeError(f"{tool} is required for the wire tests")

    def run_migration(self, sources, dest, fail_get=(), endpoint_overrides=None):
        """sources: three object dicts (one per legacy pod); dest: object dict."""
        servers = [start_server(objects=source,
                                page_size=2 if index == 0 else 1000,
                                fail_get=fail_get.get(index, ()) if isinstance(fail_get, dict) else ())
                   for index, source in enumerate(sources)]
        dest_server = start_server(objects=dest)
        servers.append(dest_server)
        endpoints = {}
        for index, server in enumerate(servers[:3], start=1):
            endpoints[f"SOURCE_ENDPOINT_{index}"] = f"http://127.0.0.1:{server.server_port}"
        endpoints["DEST_ENDPOINT"] = f"http://127.0.0.1:{dest_server.server_port}"
        endpoints.update(endpoint_overrides or {})
        try:
            with tempfile.TemporaryDirectory() as home:
                env = os.environ.copy()
                env.update({
                    "HOME": home,
                    "RUSTFS_ACCESS_KEY": "localtest",
                    "RUSTFS_SECRET_KEY": "localtest",
                    "BUCKET_NAME": BUCKET,
                    "AWS_EC2_METADATA_DISABLED": "true",
                    "AWS_MAX_ATTEMPTS": "1",
                    "NO_PROXY": "127.0.0.1,localhost",
                    "no_proxy": "127.0.0.1,localhost",
                })
                env.update(endpoints)
                result = subprocess.run(["/bin/sh", "-c", job_script()], env=env,
                                        text=True, capture_output=True, check=False, timeout=120)
            return result, dest_server, servers
        finally:
            stop_servers(servers)

    def test_pagination_copy_skip_and_recopy(self):
        copied = b"copied-bytes"
        kept_source = b"aaaa"
        kept_dest = b"XXXX"  # same size, different bytes: size-skip must not overwrite
        stale_source = b"correct-size-content"
        second_pod = b"from-second-pod"
        result, dest, servers = self.run_migration(
            sources=[
                {"a-copy": copied, "b-keep": kept_source, "c-stale": stale_source},
                {"d-copy": second_pod},
                {},
            ],
            dest={"b-keep": kept_dest, "c-stale": b"bad"},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            hash_line("a-copy", copied),
            hash_line("c-stale", stale_source),
            hash_line("d-copy", second_pod),
        ])
        self.assertEqual(dest.objects, {
            "a-copy": copied, "b-keep": kept_dest, "c-stale": stale_source, "d-copy": second_pod})
        self.assertIn("SKIP b-keep", result.stderr)
        list_calls = [call for call in servers[0].calls if "list-type=2" in call[1]]
        self.assertEqual(len(list_calls), 2)  # three keys at page size 2: one continuation

    def test_get_failure_is_listed_and_copied_objects_still_reported(self):
        good = b"good-bytes"
        result, dest, _servers = self.run_migration(
            sources=[{"a-bad": b"bad-bytes!", "b-good": good}, {}, {}],
            dest={},
            fail_get={0: ("a-bad",)},
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [hash_line("b-good", good)])
        self.assertIn("FAIL a-bad", result.stderr)
        self.assertEqual(dest.objects, {"b-good": good})

    def test_placeholder_endpoint_fails_before_any_s3_call(self):
        result, _dest, servers = self.run_migration(
            sources=[{}, {}, {}],
            dest={},
            # The guard keys on the REPLACE_WITH_ substring and exits before
            # any call, so the value never needs to be a dialable URL.
            endpoint_overrides={"SOURCE_ENDPOINT_2": "REPLACE_WITH_LEGACY_POD_1_IP"},
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("placeholder", result.stderr)
        for server in servers:
            self.assertEqual(server.calls, [])


if __name__ == "__main__":
    unittest.main()
