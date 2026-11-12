#!/usr/bin/env python3
"""Pin the pool's manifest facts without YAML libraries or Kubernetes access."""

import hashlib
from pathlib import Path
import re
import unittest


BASE = Path(__file__).resolve().parents[1]


class ErasurePoolTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pool = (BASE / "erasure-pool.yaml").read_text().split("---\n")[1]
        cls.services = (BASE / "erasure-pool.yaml").read_text().split("---\n")[2:]
        cls.legacy = (BASE / "statefulset.yaml").read_text()

    def test_four_pods_share_one_four_drive_pool(self):
        self.assertIn("  replicas: 4\n", self.pool)
        volumes = re.search(r'            - name: RUSTFS_VOLUMES\n              value: "(.+)"\n', self.pool).group(1)
        self.assertEqual(volumes, "http://rustfs-ec-{0...3}.rustfs-ec-headless.rustfs.svc.cluster.local:9000/data")
        endpoints = [volumes.replace("{0...3}", str(i)) for i in range(4)]
        self.assertEqual(len(set(endpoints)), 4)
        for i, endpoint in enumerate(endpoints):
            self.assertEqual(endpoint, f"http://rustfs-ec-{i}.rustfs-ec-headless.rustfs.svc.cluster.local:9000/data")  # NOSONAR: the manifest's deliberate in-cluster HTTP endpoint
        self.assertIn('            - name: RUSTFS_STORAGE_CLASS_STANDARD\n              value: "EC:2"\n', self.pool)
        self.assertIn("          args:\n            - server\n          securityContext:\n", self.pool)
        self.assertNotIn("            - /data\n", self.pool)

    def test_peers_can_discover_each_other_before_readiness(self):
        self.assertIn("  podManagementPolicy: Parallel\n", self.pool)
        self.assertIn("  serviceName: rustfs-ec-headless\n", self.pool)
        headless, client = self.services
        self.assertIn("  name: rustfs-ec-headless\n", headless)
        self.assertIn("  clusterIP: None\n", headless)
        self.assertIn("  publishNotReadyAddresses: true\n", headless)
        self.assertIn("  name: rustfs-ec\n", client)
        self.assertNotIn("clusterIP: None", client)
        for service in self.services:
            self.assertIn("  selector:\n    app: rustfs-ec\n", service)
            self.assertIn("    - name: api\n      port: 9000\n      targetPort: api\n", service)
        self.assertIn("  selector:\n    matchLabels:\n      app: rustfs-ec\n", self.pool)
        self.assertIn("    metadata:\n      labels:\n        app: rustfs-ec\n", self.pool)
        self.assertIn("              path: /health/ready\n", self.pool)
        self.assertIn("  - erasure-pool.yaml\n", (BASE / "kustomization.yaml").read_text())

    def test_fresh_claims_image_and_security_match_legacy(self):
        self.assertIn("  name: rustfs-ec\n", self.pool)
        self.assertIn("  volumeClaimTemplates:\n    - metadata:\n        name: data\n", self.pool)
        self.assertIn("          - ReadWriteOnce\n", self.pool)
        self.assertIn("            storage: 500Gi\n", self.pool)
        self.assertNotIn("claimName:", self.pool)
        for document in (self.pool, self.legacy):
            self.assertIn("          image: rustfs/rustfs:1.0.0\n", document)
        # Compare complete pod and container security blocks, not selected flags.
        for pattern in (r"^      securityContext:\n(?:        .*\n)+",
                        r"^          securityContext:\n(?:            .*\n)+"):
            expected = re.search(pattern, self.legacy, re.MULTILINE).group(0)
            actual = re.search(pattern, self.pool, re.MULTILINE).group(0)
            self.assertEqual(actual, expected)
        self.assertIn('            - name: RUSTFS_OBS_LOG_DIRECTORY\n              value: ""\n', self.pool)

    def test_legacy_statefulset_and_service_remain_byte_identical(self):
        # BOOP-397 must not alter either legacy resource, including its claims.
        self.assertEqual(hashlib.sha256((BASE / "statefulset.yaml").read_bytes()).hexdigest(),
                         "33982426c08683779878e9b816949627d167f1327d8660900f2bda8891f1bee4")
        self.assertIn("  selector:\n    app: rustfs\n", self.legacy)
        self.assertNotIn("rustfs-ec", self.legacy)
        self.assertIn("  replicas: 3\n", self.legacy)
        self.assertNotIn("RUSTFS_VOLUMES", self.legacy)

    def test_namespace_local_and_dev_tools_paths_remain_allowed(self):
        policies = (BASE / "network-policy.yaml").read_text()
        self.assertIn("  podSelector:\n    matchExpressions:\n      - key: app\n        operator: In\n        values:\n          - rustfs\n          - rustfs-ec\n", policies)
        self.assertIn("    - to:\n        - podSelector: {}\n      ports:\n        - protocol: TCP\n          port: 9000\n", policies)
        self.assertIn("    - from:\n        - podSelector: {}\n      ports:\n        - protocol: TCP\n          port: 9000\n", policies)
        self.assertIn("              kubernetes.io/metadata.name: dev-tools\n      ports:\n        - protocol: TCP\n          port: 9000\n", policies)
        self.assertIn("              kubernetes.io/metadata.name: cloudflare-tunnel-ingress-controller\n", policies)
        for protocol in ("UDP", "TCP"):
            self.assertIn(f"        - protocol: {protocol}\n          port: 53\n", policies)
        self.assertIn("  name: default-deny-all\n", policies)
        self.assertIn("  podSelector: {}\n", policies)

    def test_bootstrap_targets_pool_but_live_config_does_not(self):
        job = (BASE / "bootstrap-bucket-job.yaml").read_text()
        self.assertIn('            - name: RUSTFS_ENDPOINT\n              value: "http://rustfs-ec.rustfs.svc.cluster.local:9000"\n', job)
        for key in ("BOOP_RUSTFS_BUCKET", "BOOP_RUSTFS_BUCKET_RETENTION_DAYS"):
            self.assertIn(f"                  key: {key}\n", job)
        self.assertIn("            - secretRef:\n                name: rustfs-admin\n", job)
        config = (BASE / "configmap.yaml").read_text()
        self.assertIn('  BOOP_RUSTFS_ENDPOINT: "http://rustfs.rustfs.svc.cluster.local:9000"\n', config)
        self.assertIn('  BOOP_RUSTFS_BUCKET: "boop-artifacts"\n', config)
        self.assertIn('  BOOP_RUSTFS_BUCKET_RETENTION_DAYS: "90"\n', config)


if __name__ == "__main__":
    unittest.main()
