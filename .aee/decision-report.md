# boop: configuration whose absence stops the work that uses it

196 variables decided by the decision model (typesafe/jev-1.14), $0.0059.

The answerer was chosen by the labelled set.

## Required (33)

| Variable | Probability | Files | The baseline said |
| --- | --- | --- | --- |
| `BOOP_SESSION_JWT_SECRET` | 0.97 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/webhook/admin_settings.go, apps/web-tenant/src/middleware.ts, .github/scripts/test-ci-docs-claims-guard.sh, apps/receiver/internal/auth/session.go, apps/receiver/internal/webhook/handler.go, apps/receiver/cmd/receiver/boop566_test.go, apps/receiver/internal/webhook/admin_settings_test.go | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:338) |
| `BOOP_JOB_TOKEN_SECRET` | 0.96 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/webhook/admin_settings.go, .github/scripts/test-ci-docs-claims-guard.sh, apps/receiver/internal/auth/session.go, apps/receiver/internal/webhook/handler.go, apps/receiver/cmd/receiver/boop566_test.go, apps/receiver/internal/webhook/jobtoken_test.go | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:327) |
| `RB_OUT` | 0.96 | apps/runner/scripts/bench-local.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/bench-findings.ts, apps/runner/src/replay-adapter.ts, apps/runner/scripts/bench-local.test.ts, apps/runner/src/bench-adapter.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:186) |
| `RB_PR_NUMBER` | 0.95 | apps/runner/scripts/bench-local.ts, apps/runner/src/bench-adapter.ts, apps/runner/scripts/bench-local.test.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/bench-findings.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:181) |
| `RB_NWO` | 0.94 | apps/runner/scripts/bench-local.ts, apps/runner/src/bench-adapter.ts, apps/runner/scripts/bench-local.test.ts, apps/runner/src/bench-adapter.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:187) |
| `RB_HEAD` | 0.94 | apps/runner/scripts/bench-local.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/bench-findings.ts, apps/runner/src/replay-adapter.ts, apps/runner/scripts/bench-local.test.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/bench-findings.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:179) |
| `RB_BASE` | 0.92 | apps/runner/scripts/bench-local.ts, apps/runner/src/bench-adapter.ts, apps/runner/scripts/bench-local.test.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/bench-findings.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:176) |
| `BOOP_RETRO_RUN_ID` | 0.91 | apps/runner/src/lib/retro/run.ts, apps/receiver/internal/webhook/retro_job.go, apps/receiver/internal/webhook/retro_job_test.go, apps/runner/src/index.test.ts, apps/runner/src/lib/llm/host-lifecycle.test.ts, apps/runner/src/lib/retro/run.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/lib/retro/run.ts:52) |
| `BOOP_CONFIG_SRC` | 0.87 | apps/runner/scripts/bench-local.ts, apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/runner/scripts/review.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/scripts/bench-local.test.ts | 0.95, the process refuses to continue without it (apps/runner/scripts/local-run.ts:136) |
| `OPENROUTER_API_KEY` | 0.84 | apps/runner/scripts/bench-local.ts, apps/runner/scripts/local-run.ts, apps/runner/scripts/retro-offline.ts, apps/runner/scripts/review-all.ts, apps/runner/scripts/review.ts, apps/runner/scripts/status.ts, apps/runner/src/index.ts, apps/runner/src/lib/retro/run.ts, apps/runner/src/local-cli/doctor.ts, e2e-codecept/codecept.conf.js, apps/receiver/cmd/receiver/main.go, apps/receiver/internal/webhook/handler.go, apps/receiver/internal/webhook/jobbuilder.go | 0.95, the process refuses to continue without it (apps/runner/scripts/bench-local.ts:719) |
| `RB_REPLAY_DIR` | 0.83 | apps/runner/src/replay-adapter.ts, apps/runner/scripts/bench-local.ts, apps/runner/scripts/bench-local.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/replay-adapter.ts:24) |
| `BOOP_REPO_DIR` | 0.83 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/runner/scripts/review.ts, apps/runner/src/lib/ci_artifact.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/lib/walkthrough_verify.ts, apps/runner/src/lib/workflow_test_helpers.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/index.test.ts, apps/runner/src/lib/config.test.ts | 0.95, the process refuses to continue without it (apps/runner/scripts/local-run.ts:157) |
| `WEBHOOK_SECRET` | 0.80 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/webhook/admin_settings.go, apps/receiver/internal/webhook/handler.go, apps/receiver/internal/webhook/installation.go, apps/receiver/cmd/receiver/boop566_test.go, apps/receiver/cmd/receiver/main_test.go | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:317) |
| `RUSTFS_ACCESS_KEY` | 0.80 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/artifacts/client.go, apps/k8s/base/rustfs/tests/test_bootstrap_aws_cli.py, apps/k8s/base/rustfs/tests/test_bootstrap_bucket.py | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_API_KEY_PATH` | 0.79 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/handler.go, apps/receiver/internal/webhook/jobbuilder.go, apps/receiver/internal/webhook/retro_job.go, apps/receiver/internal/webhook/submit.go, apps/runner/scripts/review.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/lib/workflow_macro_stages.ts, apps/runner/src/bench-adapter.test.ts, apps/receiver/internal/webhook/boop294_test.go | 0.95, the process refuses to continue without it (apps/runner/scripts/local-run.ts:87) |
| `RUSTFS_SECRET_KEY` | 0.75 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/artifacts/client.go, apps/k8s/base/rustfs/tests/test_bootstrap_aws_cli.py, apps/k8s/base/rustfs/tests/test_bootstrap_bucket.py | 0.50, read without a visible guard or fallback |
| `BOOP_TENANT_ID` | 0.71 | apps/cli/internal/config/config.go, apps/runner/src/index.ts, apps/receiver/internal/webhook/onboarding.go, apps/runner/src/lib/init_mode.ts, apps/runner/src/lib/prompt_inputs.ts, apps/cli/cmd/boop/session_test.go, apps/receiver/internal/webhook/onboarding_test.go, apps/runner/src/index.test.ts, apps/runner/src/lib/init_mode.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/lib/init_mode.ts:105) |
| `BOOP_PROVIDER_KEY_PATH` | 0.71 | apps/runner/src/lib/llm/profile.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/receiver/internal/webhook/retro_job.go, apps/runner/src/lib/prompt_inputs.ts, apps/receiver/internal/webhook/handler_test.go, apps/runner/src/lib/retro/run.test.ts, apps/runner/src/lib/workflow-handshake-provider.test.ts | 0.95, the process refuses to continue without it (apps/runner/src/lib/llm/profile.ts:91) |
| `BOOP_RUNNER_NODE_SELECTOR` | 0.70 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/webhook/isolation.go, apps/receiver/cmd/receiver/boop566_test.go | 0.50, read without a visible guard or fallback |
| `BOOP_DATABASE_URL` | 0.67 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/store/store_db.go, apps/receiver/internal/webhook/handler.go | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_TRANSIT_ADDR` | 0.67 | apps/receiver/internal/kms/transit.go, apps/receiver/internal/kms/transit_test.go | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_TRANSIT_MOUNT` | 0.65 | apps/receiver/internal/kms/transit.go | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_TRANSIT_KEY` | 0.61 | apps/receiver/internal/kms/transit.go, apps/receiver/internal/kms/transit_test.go | 0.50, read without a visible guard or fallback |
| `BOOP_ADMIN_UI_URL` | 0.53 | apps/receiver/cmd/receiver/main.go, apps/receiver/internal/auth/admin.go, apps/receiver/internal/auth/oauth.go, apps/receiver/internal/auth/admin_test.go | 0.50, read without a visible guard or fallback |
| `TOKENADE_INDEX_DB` | 0.52 | apps/runner/src/lib/workflow_macro_stages.ts, apps/runner/src/lib/freeze.ts, apps/runner/src/lib/tokenade_cli.ts, apps/runner/src/lib/tokenade_index.ts, apps/runner/src/lib/tokenade_index.test.ts, apps/runner/src/lib/freeze.test.ts | 0.50, read without a visible guard or fallback |

8 more are named like the ones the continuous integration system sets, and a script refuses to run without them:

| Variable | Probability | Files |
| --- | --- | --- |
| `GITHUB_APP_PRIVATE_KEY` | 0.96 | apps/receiver/cmd/receiver/main.go, apps/runner/src/lib/tokenade_index.test.ts, apps/receiver/cmd/receiver/boop566_test.go, apps/receiver/internal/webhook/boop564_test.go, apps/receiver/internal/webhook/handler_test.go, apps/receiver/internal/webhook/onboarding_test.go, apps/receiver/internal/webhook/retro_job_test.go |
| `JOB_IMAGE` | 0.89 | apps/receiver/cmd/receiver/main.go, .github/scripts/check-image-pins.sh, .github/scripts/test-check-image-pins.sh, apps/receiver/internal/webhook/jobs.go, apps/receiver/internal/webhook/submit.go, apps/runner/scripts/gvisor-compat.ts, apps/receiver/internal/webhook/boop395_test.go, apps/receiver/internal/webhook/handler_test.go |
| `PR_REPO` | 0.89 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/receiver/internal/webhook/onboarding.go, apps/runner/scripts/review.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/lib/workflow_test_helpers.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/lib/config.test.ts, apps/receiver/internal/webhook/onboarding_test.go, apps/runner/src/index.test.ts |
| `PR_BASE_REF` | 0.89 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/github/client.go, apps/receiver/internal/webhook/jobbuilder.go, apps/receiver/internal/webhook/onboarding.go, apps/runner/scripts/repo-cache.ts, apps/runner/scripts/review.ts, apps/runner/src/index.ts, apps/runner/src/lib/checkpoint.ts, apps/runner/src/lib/diff_scope.ts |
| `PR_HEAD_SHA` | 0.82 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/runner/scripts/review.ts, apps/runner/src/lib/autofix_ship.ts, apps/runner/src/lib/checkpoint.ts, apps/runner/src/lib/diff_scope.ts, apps/runner/src/lib/git.ts, apps/runner/src/lib/pr_narrative.ts, apps/runner/src/lib/prompt_inputs.ts |
| `PR_OWNER` | 0.82 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/receiver/internal/webhook/onboarding.go, apps/runner/scripts/review.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/lib/workflow_test_helpers.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/lib/config.test.ts, apps/receiver/internal/webhook/onboarding_test.go, apps/runner/src/index.test.ts |
| `GITHUB_APP_ID` | 0.79 | apps/receiver/cmd/receiver/main.go, apps/runner/scripts/review.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/bench-adapter.test.ts, apps/receiver/cmd/receiver/boop566_test.go, apps/receiver/internal/webhook/boop564_test.go, apps/receiver/internal/webhook/handler_test.go, apps/receiver/internal/webhook/onboarding_test.go |
| `PR_NUMBER` | 0.73 | apps/runner/scripts/local-run.ts, apps/runner/src/bench-adapter.ts, apps/runner/src/lib/config.ts, apps/receiver/internal/webhook/jobbuilder.go, apps/runner/scripts/review.ts, apps/runner/src/lib/prompt_inputs.ts, apps/runner/src/lib/workflow_test_helpers.ts, apps/runner/src/bench-adapter.test.ts, apps/runner/src/lib/config.test.ts, apps/receiver/internal/webhook/onboarding_test.go, apps/runner/src/index.test.ts, apps/runner/src/lib/freeze.test.ts, apps/runner/src/lib/persona_inline.test.ts |

## Optional

| Variable | Probability | The baseline said |
| --- | --- | --- |
| `BOOP_GITHUB_TOKEN_PATH` | 0.47 | 0.50, read without a visible guard or fallback |
| `BOOP_LOCAL_INSTALLATION_TOKEN` | 0.42 | 0.95, the process refuses to continue without it (apps/runner/scripts/review.ts:806) |
| `BOOP_LEARNINGS_FILE` | 0.41 | 0.50, read without a visible guard or fallback |
| `OPENROUTER_MODEL` | 0.39 | 0.50, read without a visible guard or fallback |
| `BOOP_GITHUB_APP_PRIVATE_KEY_PATH` | 0.39 | 0.50, read without a visible guard or fallback |
| `BOOP_DASHBOARD_URL` | 0.39 | 0.95, the process refuses to continue without it (apps/runner/src/lib/init_mode.ts:251) |
| `BOOP_PLATFORM_ADMIN_IDS` | 0.37 | 0.50, read without a visible guard or fallback |
| `GITHUB_APP_INSTALLATION_ID` | 0.37 | 0.50, read without a visible guard or fallback |
| `BOOP_RUNNER_ISOLATION` | 0.35 | 0.10, every read compares against a literal |
| `RUSTFS_ENDPOINT` | 0.35 | 0.05, every read falls back to a default |
| `BOOP_OPENROUTER_API_KEY` | 0.34 | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_TRANSIT_TOKEN_PATH` | 0.34 | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_PROVIDER` | 0.33 | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:485) |
| `KUBECONFIG` | 0.32 | 0.50, read without a visible guard or fallback |
| `PR_TITLE` | 0.30 | 0.50, read without a visible guard or fallback |
| `BOT_LOGIN` | 0.29 | 0.50, read without a visible guard or fallback |
| `BOOP_STEP_CAP` | 0.29 | 0.50, read without a visible guard or fallback |
| `BOOP_INIT_MODE` | 0.28 | 0.90, the code refuses to continue without it (apps/runner/src/lib/config.ts:491) |
| `BOOP_PROVIDER_CONFIG_PATH` | 0.28 | 0.90, the code refuses to continue without it (apps/runner/src/lib/llm/profile.ts:80) |
| `BOOP_KMS_BACKFILL` | 0.27 | 0.10, every read compares against a literal |
| `BOOP_KMS_TRANSIT_TOKEN` | 0.27 | 0.50, read without a visible guard or fallback |
| `BOOP_DASHBOARD_TOKEN` | 0.27 | 0.50, read without a visible guard or fallback |
| `BOOP_DECISION_MODEL` | 0.27 | 0.50, read without a visible guard or fallback |
| `BOOP_KEEP_LEGACY_WEBHOOK_SECRET` | 0.26 | 0.10, every read compares against a literal |
| `BOOP_FEATURE_FLAGS_JSON` | 0.26 | 0.50, read without a visible guard or fallback |
| `BOOP_AUTOFIX_MAX_LINES` | 0.26 | 0.50, read without a visible guard or fallback |
| `E2E_GUARD_PORTS` | 0.26 | 0.95, the process refuses to continue without it (e2e-codecept/guard-ports.mjs:33) |
| `BOOP_ADMIN_SESSION_JWT_SECRET` | 0.25 | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:377) |
| `RUNNER_TOKEN` | 0.25 | 0.50, read without a visible guard or fallback |
| `BOOP_PR_META_DIR` | 0.25 | 0.50, read without a visible guard or fallback |
| `BOOP_RULES_DIR` | 0.24 | 0.50, read without a visible guard or fallback |
| `PUBLIC_API_URL` | 0.24 | 0.50, read without a visible guard or fallback |
| `RUSTFS_PUBLIC_ENDPOINT` | 0.24 | 0.50, read without a visible guard or fallback |
| `RB_CONFIG_MODEL` | 0.24 | 0.50, read without a visible guard or fallback |
| `BOOP_BENCH_WALL_CLOCK_MS` | 0.24 | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:214) |
| `BOOP_JOB_NAME` | 0.24 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRO_MODE` | 0.24 | 0.95, the process refuses to continue without it (apps/runner/src/lib/retro/run.ts:54) |
| `BOOP_REACTION_COMMENT_ID` | 0.24 | 0.50, read without a visible guard or fallback |
| `BOOP_SKILLS_JSON` | 0.24 | 0.50, read without a visible guard or fallback |
| `BOOP_PLATFORM_OAUTH_CLIENT_ID` | 0.23 | 0.95, the process refuses to continue without it (apps/receiver/cmd/receiver/main.go:383) |
| `BOOP_PLATFORM_OAUTH_CLIENT_SECRET` | 0.23 | 0.90, the code refuses to continue without it (apps/receiver/cmd/receiver/main.go:383) |
| `BOOP_HOMELAB_INSTALLATION_ID` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_REPO_CACHE` | 0.23 | 0.10, every read compares against a literal |
| `BOOP_LOCAL_REVIEW` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_INSTALLATION_TOKEN` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_REVIEW_ID` | 0.23 | 0.50, read without a visible guard or fallback |
| `GIT_CONFIG_NOSYSTEM` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_LLM_BASE_URL` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_LLM_PROTOCOL` | 0.23 | 0.50, read without a visible guard or fallback |
| `BOOP_API_URL` | 0.22 | 0.50, read without a visible guard or fallback |
| `BOOP_USE_KEYCHAIN` | 0.22 | 0.10, every read compares against a literal |
| `BOOP_WEBHOOK_HOST` | 0.22 | 0.50, read without a visible guard or fallback |
| `RB_PR_JSON` | 0.22 | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:534) |
| `PR_BODY` | 0.22 | 0.50, read without a visible guard or fallback |
| `BOOP_AUTOFIX_MAX_ITERATIONS` | 0.22 | 0.50, read without a visible guard or fallback |
| `BOOP_KMS_TRANSIT_CA_FILE` | 0.21 | 0.50, read without a visible guard or fallback |
| `RB_AGENT` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_BENCH_KEY_PATH` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_STATUS_COMMENT_ID` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_BOT_LOGIN` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_RUN_URL` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_PR_URL` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_STE_MAX_DRIFT` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_JOB_DEADLINE_SECS` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_PERSONA_SLUG` | 0.21 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRO_STRATUM` | 0.21 | 0.50, read without a visible guard or fallback |
| `LOG_LEVEL` | 0.20 | 0.50, read without a visible guard or fallback |
| `TENANT_PVC_STORAGE_CLASS` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_CI_ARTIFACT_PATH` | 0.20 | 0.50, read without a visible guard or fallback |
| `OPENROUTER_APP_CATEGORIES` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_GITHUB_BASE_URL` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_HOMELAB_TENANT_ID` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRO_SHA` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_TENANT_REPO` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_REPO_MOUNT_PATH` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_STE_MAX_ITERATIONS` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_AUTOFIX_DEADLINE_MS` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_PERSONA_ADDENDUM_JSON` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_SKILLS_TIER_MIN` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_PR_TYPE_EXPERTS_JSON` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_DECISION_MIN_CONFIDENCE` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENCODE_LOCATION` | 0.20 | 0.50, read without a visible guard or fallback |
| `BOOP_RUNNER_RUNTIME_CLASS` | 0.19 | 0.50, read without a visible guard or fallback |
| `OPENROUTER_APP_TITLE` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_LLM_PROVIDER` | 0.19 | 0.95, the process refuses to continue without it (apps/runner/src/lib/llm/provider.ts:32) |
| `RB_REPO` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_TOOLS_ENABLED` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_DISPATCH_SNAPSHOT_PATH` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_RUNNER_CALL_TIMEOUT_MS` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRO_REPO` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRO_PR` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_CHECKPOINT_ENABLED` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRIGGER_STAGE` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_AUTOFIX_MAX_FILES` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_WORKFLOW_DIGEST` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_MODEL_FALLBACKS` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_VERIFICATION_SCRATCH_DIR` | 0.19 | 0.50, read without a visible guard or fallback |
| `BOOP_RECEIVER_URL` | 0.19 | 0.05, every read falls back to a default |
| `E2E_DECISION_MODE` | 0.19 | 0.05, every read falls back to a default |
| `BOOP_SESSION_FILE` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_ORCHESTRATOR_DBOS` | 0.18 | 0.10, every read compares against a literal |
| `OPENROUTER_HTTP_REFERER` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_SMOKE` | 0.18 | 0.10, every read compares against a literal |
| `BOOP_BACKFILL_PR_FINDINGS` | 0.18 | 0.10, every read compares against a literal |
| `BACKUP_DIR` | 0.18 | 0.05, every read falls back to a default |
| `BOOP_BENCH_EMISSION` | 0.18 | 0.95, the process refuses to continue without it (apps/runner/src/bench-adapter.ts:165) |
| `BOOP_HOME` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_WALKTHROUGH_TIMEOUT_MS` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_CACHE_CAP_MB` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_REVIEW_MAX_DEPTH` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_PARENT_RUN_ID` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_RETRIGGER_SCOPE` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_DECISIONS_ENABLED` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_CHUNK_TIME_BUDGET_MS` | 0.18 | 0.50, read without a visible guard or fallback |
| `BOOP_HOMELAB_DISPLAY_NAME` | 0.17 | 0.05, every read falls back to a default |
| `BOOP_DEBUG` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_REVIEW_NUMBER` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_STREAMS_DIR` | 0.17 | 0.50, read without a visible guard or fallback |
| `PR_PREVIOUS_HEAD_SHA` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_VALIDATE_ENABLED` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_META_REVIEW_PASSES` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_WORKFLOW_DEFINITION_PATH` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_MAX_OUTPUT_TOKENS` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_RETRY_WINDOW_MS` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_PERSONA_JSON` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_MODELS_JSON` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_CUSTOM_SKILLS_JSON` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_PROVIDER_QUANTIZATIONS` | 0.17 | 0.50, read without a visible guard or fallback |
| `GIT_CONFIG_GLOBAL` | 0.17 | 0.50, read without a visible guard or fallback |
| `BOOP_MODEL_ROUTING_JSON` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_HOMELAB_PRIORITY_CLASS` | 0.16 | 0.05, every read falls back to a default |
| `BOOP_EXPERT_TIMEOUT_MS` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_WORKDIR` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_CHUNK_MAX_LINES` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_CHUNK_MAX_CHUNKS` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_STE_LINT_ENABLED` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_SKILL_QUOTA` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_DEFAULT_SKILL_SET_JSON` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_PROVIDER_ORDER` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_REVIEW_EXCLUDE` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_CONFIG_DIR` | 0.16 | 0.50, read without a visible guard or fallback |
| `BOOP_API_PROXY_URL` | 0.16 | 0.05, every read falls back to a default |
| `TARGET_NAMESPACE` | 0.15 | 0.05, every read falls back to a default |
| `BOOP_LFS_SKIP_SMUDGE` | 0.15 | 0.10, every read compares against a literal |
| `BOOP_RETRO_OWNER` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_ADVERSARY_ENABLED` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_CHUNK_MAX_FILES` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_PROFILE` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_SENDER_LOGIN` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_SKIP_SKILL` | 0.15 | 0.50, read without a visible guard or fallback |
| `CWD` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENROUTER_PROVIDER_SORT` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_REVIEW_INCLUDE` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_SELECT_MAX_LINES` | 0.15 | 0.50, read without a visible guard or fallback |
| `BOOP_OPENCODE_DB` | 0.15 | 0.50, read without a visible guard or fallback |
| `RUSTFS_BUCKET` | 0.14 | 0.05, every read falls back to a default |
| `MIRROR_ORG` | 0.14 | 0.05, every read falls back to a default |
| `BOOP_HOMELAB_PLAN` | 0.13 | 0.05, every read falls back to a default |
| `BOOP_OPENROUTER_PROVIDER_ONLY` | 0.13 | 0.50, read without a visible guard or fallback |
| `PORT` | 0.12 | 0.05, every read falls back to a default |
| `BOOP_OPENROUTER_PROVIDER_IGNORE` | 0.12 | 0.50, read without a visible guard or fallback |
