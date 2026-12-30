#!/usr/bin/env python3
"""Exercise the BOOP-398 copy Job with AWS CLI against in-process S3 stubs.

The stubs stand in for the legacy single-drive pods and the EC pool:
each endpoint is its own HTTP server with its own object dict, because the
legacy pods each hold a disjoint subset of the bucket. Manifest facts that
must hold without any server (manual apply only, pinned image, placeholders)
are asserted as text contracts, following test_erasure_pool.py.
"""

import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import unittest
from urllib.parse import parse_qs, unquote, urlparse
from xml.sax.saxutils import escape

BASE = Path(__file__).resolve().parents[1]
JOB = BASE / "migration" / "copy-legacy-to-ec-job.yaml"
SCRIPT = BASE / "migration" / "copy-legacy-to-ec.sh"
BOOTSTRAP = BASE / "bootstrap-bucket-job.yaml"
# Resolved by walking up: in a source checkout this finds the repo root;
# in the Docker test image no ancestor has docs/, and the sentinel path
# simply does not exist, which the runbook tests skip on.
OPERATIONS = next(
    (parent / "docs" / "operations.md" for parent in BASE.parents
     if (parent / "docs" / "operations.md").exists()),
    BASE / "docs" / "operations.md")
BUCKET = "boop-artifacts"
XMLNS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'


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
        # omit_is_truncated models a listing response with no IsTruncated
        # element at all: the script must not read that as a clean last page.
        truncated_xml = "" if self.server.omit_is_truncated else f"<IsTruncated>{str(truncated).lower()}</IsTruncated>"
        body = (f"<ListBucketResult {XMLNS}><Name>{BUCKET}</Name>"
                f"{truncated_xml}{next_token}{contents}"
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
                   {"ETag": '"' + hashlib.md5(body, usedforsecurity=False).hexdigest() + '"'})

    def do_HEAD(self):
        self.server.calls.append(("HEAD", self.path))
        body = self.server.objects.get(self._key())
        if body is None:
            self._send(404)
            return
        self._send(200, b"", "application/octet-stream",
                   {"Content-Length": str(len(body)),
                    "ETag": '"' + hashlib.md5(body, usedforsecurity=False).hexdigest() + '"'})

    def do_PUT(self):
        self.server.calls.append(("PUT", self.path))
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.server.objects[self._key()] = body
        self._send(200, b"", "application/xml",
                   {"ETag": '"' + hashlib.md5(body, usedforsecurity=False).hexdigest() + '"'})


def start_server(objects=None, page_size=1000, fail_get=(), fail_list=False,
                 omit_is_truncated=False):
    server = ThreadingHTTPServer(("127.0.0.1", 0), S3Stub)
    server.objects = dict(objects or {})
    server.page_size = page_size
    server.fail_get = set(fail_get)
    server.fail_list = fail_list
    server.omit_is_truncated = omit_is_truncated
    server.calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def stop_servers(servers):
    for server in servers:
        server.shutdown()
        server.server_close()


def hash_line(key, body):
    # The stdout record shape: `key|sha256|size`, matching the artifacts
    # dump the runbook diffs it against.
    return f"{key}|{hashlib.sha256(body).hexdigest()}|{len(body)}"


class MigrationManifestTest(unittest.TestCase):
    def test_manual_only_and_pinned_like_bootstrap(self):
        text = JOB.read_text(encoding="utf-8")
        script = SCRIPT.read_text(encoding="utf-8")
        self.assertEqual(job_image(JOB), job_image(BOOTSTRAP))
        self.assertIn("serviceAccountName: rustfs-bootstrap\n", text)
        self.assertIn("            - secretRef:\n                name: rustfs-admin\n", text)
        self.assertIn("        app: rustfs\n", text)
        # The script is a sibling file mounted from a manually created
        # ConfigMap, not a YAML literal: shellcheck and the wire tests
        # read the file directly.
        self.assertIn("name: rustfs-migration-copy-script\n", text)
        self.assertIn("mountPath: /scripts\n", text)
        self.assertIn("- /scripts/copy-legacy-to-ec.sh\n", text)
        self.assertNotIn("aws --no-cli-pager", text)
        for placeholder in ("REPLACE_WITH_EC_ENDPOINT", "REPLACE_WITH_LEGACY_POD_0_IP",
                            "REPLACE_WITH_LEGACY_POD_1_IP", "REPLACE_WITH_LEGACY_POD_2_IP"):
            self.assertIn(placeholder, text)
        # One SOURCE_ENDPOINTS list, not a baked SOURCE_ENDPOINT_1..3 triple.
        self.assertIn("name: SOURCE_ENDPOINTS\n", text)
        self.assertNotIn("SOURCE_ENDPOINT_1", text)
        self.assertNotIn("SOURCE_ENDPOINT_1", script)
        for operation in ("list-objects-v2", "head-object", "get-object", "put-object", "sha256sum"):
            self.assertIn(operation, script)
        # Never, so a failed attempt cannot push the previous attempt's
        # stdout lines out of the pod log the runbook exports.
        self.assertIn("restartPolicy: Never\n", text)
        # Not a kustomization resource: ArgoCD must never apply it on its own.
        self.assertNotIn("migration", (BASE / "kustomization.yaml").read_text())
        # This ticket stages the copy only; test_erasure_pool.py pins the
        # live endpoint and legacy selector this change must not flip.

    def test_runbook_names_the_current_contracts(self):
        if not OPERATIONS.exists():
            # The Docker test stage's build context is this directory;
            # docs/operations.md is outside it. Runbook contracts are
            # pinned in a source checkout, manifest/wire tests in-image.
            raise unittest.SkipTest("docs/operations.md not in the test image")
        runbook = OPERATIONS.read_text(encoding="utf-8")
        section = runbook[runbook.index("### RustFS legacy-to-EC migration (BOOP-398)"):]
        # The migration pod borrows app=rustfs; the source-IP listing
        # must exclude it by its component label.
        self.assertIn("!app.kubernetes.io/component", section)
        # Step 4 is the delta copy, not a second full copy.
        self.assertIn("copy-delta.log", section)
        self.assertNotIn("copy-full-2.log", section)
        # Exit 2 (preflight, nothing copied) is part of the documented
        # contract next to the exit-1 failure list.
        self.assertIn("exit 2", section)
        # The sweep size-checks size_bytes = 0 rows instead of skipping
        # the compare for them.
        self.assertIn('[ "$head_size" != "$size" ]', section)
        self.assertNotIn('[ "$size" != 0 ]', section)

    def test_script_default_leaves_headroom_below_scratch_size_limit(self):
        job_text = JOB.read_text()
        script_text = SCRIPT.read_text()
        size_limit = re.search(r"sizeLimit:\s*(\d+)([KMG]i?)", job_text)
        default = re.search(r"MAX_OBJECT_SIZE=\$\{MAX_OBJECT_SIZE:-(\d+)\}", script_text)
        self.assertIsNotNone(size_limit, "scratch emptyDir sizeLimit must be declared")
        self.assertIsNotNone(default, "script must declare a byte default for MAX_OBJECT_SIZE")
        units = {"K": 1024, "M": 1024 ** 2, "G": 1024 ** 3}
        limit_bytes = int(size_limit.group(1)) * units[size_limit.group(2)[0]]
        self.assertEqual(limit_bytes, 2 * 1024 ** 3)
        self.assertLess(int(default.group(1)), limit_bytes,
                        "per-object gate must leave headroom for files sharing /tmp")
        # Every preflight guard exits 2; a malformed size knob must too.
        self.assertIn("MAX_OBJECT_SIZE must be a positive integer", script_text)


class MigrationCopyWireTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ("aws", "jq", "sha256sum"):
            if not shutil.which(tool):
                raise RuntimeError(f"{tool} is required for the wire tests")

    def run_migration(self, sources, dest, fail_get_by_source=None,
                      fail_list_by_source=(), omit_truncated_by_source=(),
                      dest_endpoint_from_source=None, endpoint_overrides=None,
                      max_object_size=None):
        """sources: one object dict per legacy pod; dest: object dict.

        fail_get_by_source maps a 0-based source index to the keys whose
        GET fails on that source. It must be that dict shape: any other
        shape raises here instead of silently injecting no fault.
        """
        if fail_get_by_source is None:
            fail_get_by_source = {}
        self.assertIsInstance(fail_get_by_source, dict)
        self.assertIsInstance(fail_list_by_source, (list, tuple, set))
        self.assertIsInstance(omit_truncated_by_source, (list, tuple, set))
        servers = [start_server(objects=source,
                                page_size=2 if index == 0 else 1000,
                                fail_get=fail_get_by_source.get(index, ()),
                                fail_list=index in fail_list_by_source,
                                omit_is_truncated=index in omit_truncated_by_source)
                   for index, source in enumerate(sources)]
        dest_server = start_server(objects=dest)
        servers.append(dest_server)
        source_urls = [f"http://127.0.0.1:{server.server_port}" for server in servers[:-1]]
        endpoints = {
            "SOURCE_ENDPOINTS": " ".join(source_urls),
            "DEST_ENDPOINT": f"http://127.0.0.1:{dest_server.server_port}",
        }
        if dest_endpoint_from_source is not None:
            endpoints["DEST_ENDPOINT"] = source_urls[dest_endpoint_from_source]
        endpoints.update(endpoint_overrides or {})
        if max_object_size is not None:
            endpoints["MAX_OBJECT_SIZE"] = str(max_object_size)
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
                result = subprocess.run(["/bin/sh", str(SCRIPT)], env=env,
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
            fail_get_by_source={0: ("a-bad",)},
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [hash_line("b-good", good)])
        self.assertIn("FAIL key=a-bad", result.stderr)
        self.assertEqual(dest.objects, {"b-good": good})

    def test_fail_get_wrong_shape_is_rejected_not_ignored(self):
        with self.assertRaises(AssertionError):
            self.run_migration(sources=[{}], dest={}, fail_get_by_source=("a-bad",))

    def test_list_failure_is_listed_and_other_sources_still_copied(self):
        good = b"from-second-source"
        result, dest, _servers = self.run_migration(
            sources=[{"a-lost": b"lost-bytes"}, {"b-good": good}],
            dest={},
            fail_list_by_source=(0,),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [hash_line("b-good", good)])
        self.assertIn("FAIL source=source-0", result.stderr)
        self.assertIn("list-objects-v2 failed", result.stderr)
        self.assertEqual(dest.objects, {"b-good": good})

    def test_missing_istruncated_is_failure_not_clean_end_of_listing(self):
        result, dest, _servers = self.run_migration(
            sources=[{"a-copy": b"one", "b-copy": b"two", "c-never": b"three"}, {}],
            dest={},
            omit_truncated_by_source=(0,),
        )
        # Page 1 copies, then the flag-less response fails this source
        # instead of ending it cleanly; page 2 is never reached.
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("FAIL source=source-0", result.stderr)
        self.assertIn("IsTruncated is missing", result.stderr)
        self.assertEqual(dest.objects, {"a-copy": b"one", "b-copy": b"two"})

    def test_dest_equal_to_source_fails_preflight_before_any_s3_call(self):
        result, _dest, servers = self.run_migration(
            sources=[{"a-copy": b"bytes"}, {}, {}],
            dest={},
            dest_endpoint_from_source=0,
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("must differ from every SOURCE_ENDPOINTS entry", result.stderr)
        for server in servers:
            self.assertEqual(server.calls, [])

    def test_placeholder_endpoint_fails_before_any_s3_call(self):
        result, _dest, servers = self.run_migration(
            sources=[{}, {}, {}],
            dest={},
            # The guard keys on the REPLACE_WITH_ substring and exits before
            # any call, so the value never needs to be a dialable URL.
            endpoint_overrides={"SOURCE_ENDPOINTS": "REPLACE_WITH_LEGACY_POD_1_IP"},
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("placeholder", result.stderr)
        for server in servers:
            self.assertEqual(server.calls, [])

    def test_oversized_object_is_rejected_with_fail_line_and_other_objects_still_copy(self):
        # Use MAX_OBJECT_SIZE=100 so a 200-byte object triggers the size gate
        # without allocating a multi-gigabyte test fixture.  The production
        # default (2080374784) leaves headroom below the 2 GiB scratch limit.
        max_object_size = 100
        small = b"small-content"
        oversized = b"x" * 200  # 200 > MAX_OBJECT_SIZE
        boundary = b"y" * max_object_size  # exactly at the limit
        result, dest, servers = self.run_migration(
            sources=[{"a-oversized": oversized, "b-small": small, "c-boundary": boundary}, {}, {}],
            dest={},
            max_object_size=max_object_size,
        )
        self.assertNotEqual(result.returncode, 0)
        # The oversized and at-limit objects must appear in FAIL output,
        # not silently evict the pod.
        self.assertIn("FAIL key=a-oversized", result.stderr)
        self.assertIn("FAIL key=c-boundary", result.stderr)
        self.assertIn("exceeds scratch limit", result.stderr)
        # Gate must run before get-object: no download or upload of rejected keys.
        rejected = {"a-oversized", "c-boundary"}
        downloads = [call for server in servers for call in server.calls
                     if call[0] in ("GET", "PUT") and "list-type=2" not in call[1]]
        for method, path in downloads:
            key = unquote(urlparse(path).path).split("/", 2)[-1]
            self.assertNotIn(key, rejected, "size gate must reject before get-object")
        # The normal object is copied despite the oversized object's failure.
        self.assertEqual(result.stdout.splitlines(), [hash_line("b-small", small)])
        self.assertEqual(dest.objects, {"b-small": small})

    def test_non_numeric_max_object_size_fails_preflight(self):
        # An empty env var takes the documented default; every other
        # malformed value must fail preflight instead of disabling the gate.
        for bad in ("2Gi", "0", "-1", "abc", "1.5", "  "):
            with self.subTest(bad=bad):
                result, _dest, servers = self.run_migration(
                    sources=[{"a": b"small"}], dest={}, max_object_size=bad)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("MAX_OBJECT_SIZE must be a positive integer", result.stderr)
                for server in servers:
                    self.assertEqual(server.calls, [])


class MigrationSweepWireTest(unittest.TestCase):
    """Run the runbook's step-5 sweep shell against a stub EC endpoint."""

    @classmethod
    def setUpClass(cls):
        for tool in ("aws", "sha256sum"):
            if not shutil.which(tool):
                raise RuntimeError(f"{tool} is required for the sweep test")

    def test_size_zero_rows_are_size_checked(self):
        if not OPERATIONS.exists():
            raise unittest.SkipTest("docs/operations.md not in the test image")
        empty_sha = hashlib.sha256(b"").hexdigest()
        one_sha = hashlib.sha256(b"x").hexdigest()
        dest = start_server(objects={"empty-ok": b"", "empty-bad": b"x",
                                     "hashless": b"data"})
        try:
            runbook = OPERATIONS.read_text(encoding="utf-8")
            blocks = re.findall(r"```sh\n(.*?)```", runbook, re.S)
            sweep = next(block for block in blocks if "boop-398-check" in block)
            sweep = re.sub(r"^endpoint=.*$", f"endpoint=http://127.0.0.1:{dest.server_port}",
                           sweep, count=1, flags=re.M)
            rows = [
                # size 0 matching an empty EC object, hash matches: checked.
                f"empty-ok|{empty_sha}|0",
                # Dump says size 0 with the correct hash of the 1-byte EC
                # object: only the size gate can fail this row.
                f"empty-bad|{one_sha}|0",
                # No hash: unverifiable by hash, still size-checked.
                "hashless||4",
            ]
            with tempfile.TemporaryDirectory() as workdir:
                Path(workdir, "artifacts-dump.txt").write_text("\n".join(rows) + "\n")
                env = os.environ.copy()
                env.update({
                    "HOME": workdir,
                    "RUSTFS_ACCESS_KEY": "localtest",
                    "RUSTFS_SECRET_KEY": "localtest",
                    "AWS_EC2_METADATA_DISABLED": "true",
                    "AWS_MAX_ATTEMPTS": "1",
                    "NO_PROXY": "127.0.0.1,localhost",
                    "no_proxy": "127.0.0.1,localhost",
                })
                result = subprocess.run(["/bin/sh", "-c", sweep], env=env, cwd=workdir,
                                        text=True, capture_output=True, check=False, timeout=120)
        finally:
            stop_servers([dest])
        self.assertIn("SIZE empty-bad head=1 dump=0", result.stdout + result.stderr)
        self.assertIn("checked=2 unverifiable=1 failures=1", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
