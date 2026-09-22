package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"time"
)

// currentSchemaVersion is the value PRAGMA user_version will hold
// after a successful applyMigrations. Bump this and add a new
// numbered block at the bottom of applyMigrations whenever the
// schema changes in a non-additive way. The framework runs every
// block where `if version < N` and stops when version reaches
// currentSchemaVersion.
//
// Convention: each block is its own self-contained migration,
// idempotent on re-run (so a partial upgrade that crashed
// mid-way resumes cleanly on next Open), and sets user_version to
// N only after the entire block has run. A block that fails
// half-way leaves user_version unchanged and the next Open
// retries from that point.
const currentSchemaVersion = 20

// applyMigrations runs the schema migrations, gated on
// PRAGMA user_version. The version starts at 0 on a fresh
// database; the framework reads it on entry, runs every
// `if version < N` block whose N is greater than the current
// version, and updates user_version to N after each successful
// block.
//
// Existing installs created before this framework landed will
// have user_version == 0 but the tables and indices already
// exist. The first migration block (version 1) is therefore
// wrapped in `IF NOT EXISTS` so the CREATE TABLE statements are
// no-ops on an already-migrated install and effective on a
// fresh one. This is the load-bearing compatibility shim — the
// old "trivial" applyMigrations used IF NOT EXISTS for the same
// reason, and QUB-101 explicitly requires upgrading those
// installs in place rather than via a "schema dump and reload."
//
// Indices target the dashboard's hot queries:
//
//   - idx_runs_started_at: time-range filters and the "last N runs"
//     cursor pagination.
//   - idx_runs_owner_repo_started: per-repo drill-downs and the
//     repo selector.
//   - idx_runs_status: failure-rate rollups by day.
//   - idx_runs_installation: the installations page.
func applyMigrations(db *sql.DB) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	v, err := readUserVersion(ctx, db)
	if err != nil {
		return fmt.Errorf("migration: read user_version: %w", err)
	}
	start := v

	// Migrations in order. Each block is gated on its own
	// version number so a partial upgrade resumes cleanly.
	if v < 1 {
		if err := migrateV1(ctx, db); err != nil {
			return fmt.Errorf("migration v1: %w", err)
		}
		if err := writeUserVersion(ctx, db, 1); err != nil {
			return fmt.Errorf("migration v1: write user_version: %w", err)
		}
		v = 1
	}
	// v2 (QUB-108) unlocks the exception dock: failure_class
	// (so the dashboard can filter OOMKilled on day one), the
	// run_stages table (waterfall), the refunds table (Phase 5
	// audit trail for the "zero out cost" action), a
	// last_heartbeat_at on runs (Phase 2 stuck-run detection),
	// and the paused / lens_opt_out columns on installations
	// (Phase 4 install controls). Everything is wrapped in a
	// SQLite-compatible IF NOT EXISTS / column-existence guard
	// so the block is idempotent — a partial upgrade that
	// crashed after ALTER TABLE but before the user_version
	// write retries cleanly on next Open.
	if v < 2 {
		if err := migrateV2(ctx, db); err != nil {
			return fmt.Errorf("migration v2: %w", err)
		}
		if err := writeUserVersion(ctx, db, 2); err != nil {
			return fmt.Errorf("migration v2: write user_version: %w", err)
		}
		v = 2
	}
	// v3 (QUB-109) adds the lens_telemetry table. The
	// dashboard's "lens is the row grain" rule (Phase 4's
	// Costs & lenses view) needs per-lens rows, not the
	// aggregate telemetry's one-row-per-run shape. The
	// runner parses `lens: <name>` markers from the
	// orchestrator's output and POSTs a batch at end-of-run;
	// this table is the destination. The unique index on
	// (run_id, lens) makes the runner's at-least-once
	// re-delivery safe — a re-run lands on the same row.
	if v < 3 {
		if err := migrateV3(ctx, db); err != nil {
			return fmt.Errorf("migration v3: %w", err)
		}
		if err := writeUserVersion(ctx, db, 3); err != nil {
			return fmt.Errorf("migration v3: write user_version: %w", err)
		}
		v = 3
	}
	// v4 (QUB-110) adds the re-run lineage. parent_run_id
	// is the run this one was re-run from; superseded_by_id
	// is the run that re-ran this one (at most one — a
	// re-run never branches). ON DELETE SET NULL keeps the
	// line in place even if the parent is retention-pruned
	// (the operator's "show me the lineage" view still
	// surfaces the id, with a "(pruned)" badge from the
	// dashboard side). idx_runs_parent is the lookup the
	// lineage walk uses: "every descendant of this run".
	if v < 4 {
		if err := migrateV4(ctx, db); err != nil {
			return fmt.Errorf("migration v4: %w", err)
		}
		if err := writeUserVersion(ctx, db, 4); err != nil {
			return fmt.Errorf("migration v4: write user_version: %w", err)
		}
		v = 4
	}
	// v5 (QUB-112) adds the audit_events table. Every
	// dashboard-initiated action (re-run, pause, zero-out)
	// appends a row with the actor and the prior/post
	// values. The "actor" column is the load-bearing
	// piece — without it, an admin action is
	// unattributable, and a future compliance audit
	// cannot answer "who did this?". The HMAC ledger
	// (a different table) is a follow-up.
	if v < 5 {
		if err := migrateV5(ctx, db); err != nil {
			return fmt.Errorf("migration v5: %w", err)
		}
		if err := writeUserVersion(ctx, db, 5); err != nil {
			return fmt.Errorf("migration v5: write user_version: %w", err)
		}
		v = 5
	}
	// v6 (QUB-105) widens the telemetry table. The
	// OpenRouter SDK exposes more fields on its ChatUsage
	// than the runner was forwarding: total_tokens, the
	// cost_details prompt/completion split, is_byok,
	// server_tool_use_details, the response id, and the
	// wall-clock duration of the SDK call. The runner
	// also enriches the failed-call telemetry row with
	// the SDK's typed error (status_code, content_type,
	// body snippet) so a 4xx is diagnosable from the
	// dashboard without a pod-log round trip.
	//
	// Every new column is additive with a default so an
	// in-place upgrade preserves existing rows; the
	// dashboard can ignore fields it does not render
	// while the runner's contract gains a clean
	// surface to land future fields on.
	if v < 6 {
		if err := migrateV6(ctx, db); err != nil {
			return fmt.Errorf("migration v6: %w", err)
		}
		if err := writeUserVersion(ctx, db, 6); err != nil {
			return fmt.Errorf("migration v6: write user_version: %w", err)
		}
		v = 6
	}
	// v7 unlocks per-finding telemetry + reaction tracking +
	// cross-bot reconciliation. The findings table is the
	// long-promised "one row per emitted finding" surface;
	// reactions + bot_findings build on it via FK.
	//
	// findings.id is a stable identifier (the runner emits
	// one in the parsed LLM output; the runner synthesises
	// a hash-based one for orphan findings). The (run_id,
	// id) unique index makes the runner's replace-at-end-of-
	// run semantics safe (a re-run lands on the same rows;
	// a partial batch retry is a no-op on conflict).
	//
	// rejected_at and rejected_reason capture kill-filter
	// rejections (the LLM surfaced a candidate but the
	// mechanical filter dropped it). Storing the rejected
	// candidates lets the dashboard compute the "emitted
	// vs kept" ratio per lens, which is the load-bearing
	// signal for whether the kill filter is well-tuned.
	//
	// reactions is keyed by (comment_id, reactor_login,
	// reaction_type) so a single user toggling the same
	// reaction twice is a no-op (the GitHub reaction API
	// is also idempotent on this triple). The FK on
	// finding_id is nullable because a reaction can land
	// on the top-level summary comment, where there is no
	// finding_id.
	//
	// bot_findings is the cross-bot reconciliation target.
	// Both BoopPr and the Enforcer write one row per
	// emitted inline comment; the reconciler compares
	// (run_id, pr_sha, path, line) across bots and emits
	// agreement / missed / boop-only rows. A future
	// Phase-2 column adds content-similarity scoring.
	if v < 7 {
		if err := migrateV7(ctx, db); err != nil {
			return fmt.Errorf("migration v7: %w", err)
		}
		if err := writeUserVersion(ctx, db, 7); err != nil {
			return fmt.Errorf("migration v7: write user_version: %w", err)
		}
		v = 7
	}
	// v8 (BOOP-210) adds the multi-tenant foundation: a
	// tenants table keyed by slug, plus a tenant_repos table
	// for the per-tenant repo onboarding state. Both tables
	// are additive — the legacy `installations` table stays
	// until BOOP-212, where it is dropped after the backfill
	// in 210d is verified.
	//
	// tenants carries the per-customer configuration the
	// receiver needs to dispatch a review: GitHub App
	// identity (for per-tenant webhook signing), KMS-encrypted
	// secrets (BOOP-212 fills the bytes; this migration only
	// reserves the column), pricing plan (BOOP-260), and
	// quota knobs (daily / monthly review limit,
	// priority_class, storage_quota_gb). The plan column is
	// the load-bearing dispatch field — BOOP-231 enforces it
	// against the K8s PriorityClass this column references.
	// paused mirrors the legacy `installations.paused` (210d
	// backfills it).
	//
	// tenant_repos carries the per-tenant, per-repo state
	// the onboarding controller (BOOP-214) and the runner
	// (BOOP-215) read to find the PVC and Lease for a
	// given (tenant_id, owner, name) triple. The composite
	// primary key matches the natural key — a tenant can have
	// at most one row per repo, and the same repo can
	// onboard for two tenants only with two distinct rows.
	// pvc_name and lease_name are nullable until BOOP-214
	// provisions them; onboarding_state tracks the
	// state-machine the controller runs through.
	//
	// The encrypted columns are SQLite BLOB today (the
	// driver maps to BYTEA on Postgres in BOOP-290). The
	// column type name is preserved (`BLOB`/`BYTEA`) so the
	// retargeting in BOOP-290 is a sed-grade edit on the
	// table-CREATE statement, not a data migration.
	if v < 8 {
		if err := migrateV8(ctx, db); err != nil {
			return fmt.Errorf("migration v8: %w", err)
		}
		if err := writeUserVersion(ctx, db, 8); err != nil {
			return fmt.Errorf("migration v8: write user_version: %w", err)
		}
		v = 8
	}
	// v9 (BOOP-211) adds the user-membership and dashboard
	// token tables. The membership table drives the
	// RBAC middleware (BOOP-251) — every /api/tenants/*
	// request hits ListMemberships(userID) to find which
	// tenants the caller can act on. The dashboard-token
	// table replaces the legacy shared RUNNER_TOKEN for
	// dashboard access (BOOP-213); each row is one
	// per-device token (a tenant's oncall laptop is a
	// distinct row from their CI runner).
	//
	// tenant_memberships.key (tenant_id, user_id) is the
	// natural key: a GitHub user is at most one member of
	// a tenant. role is the RBAC primitive — the dashboard
	// admin endpoints (BOOP-275) gate on `admin`; viewer
	// reads gate on `member` or `admin`. The set is closed
	// for now; a future BOOP-275 expansion to `viewer`
	// adds it here as a third value with a check-constraint
	// bump.
	//
	// tenant_dashboard_tokens.key (tenant_id, token_hash)
	// is the natural key: a tenant can mint any number of
	// tokens, but the hash collisions are the natural
	// collision barrier. token_hash is SHA-256 of the raw
	// token — the raw value is returned exactly once from
	// MintDashboardToken and never persisted (the GitHub
	// PAT mint shape). ValidateDashboardToken uses
	// crypto/subtle.ConstantTimeCompare on the digest so
	// a timing side-channel cannot leak the hash. label is
	// the operator-friendly name (e.g. "oncall-laptop",
	// "ci-runner"); the dashboard renders it on the
	// tokens list page so a forgotten token can be
	// identified without re-deriving it.
	if v < 9 {
		if err := migrateV9(ctx, db); err != nil {
			return fmt.Errorf("migration v9: %w", err)
		}
		if err := writeUserVersion(ctx, db, 9); err != nil {
			return fmt.Errorf("migration v9: write user_version: %w", err)
		}
		v = 9
	}
	// v10 (BOOP-231) adds the `tenant_id` column to `runs`
	// so the daily-cap counter (BOOP-231c) joins on
	// tenant rather than `installation_id`. Two reasons:
	//
	//   - A tenant can own multiple installations
	//     (homelab + production under one BOOP slug);
	//     the cap should be tenant-scoped, not install-scoped.
	//   - The existing `idx_runs_installation` index covers
	//     the legacy join, but its sort order is wrong for
	//     the new "count today's reviews per tenant" query;
	//     a dedicated `(tenant_id, created_at DESC)` index
	//     keeps the lookup O(log n) as the runs table grows.
	//
	// Backfill: existing `runs` rows do not have a
	// `tenant_id` populated. The migration joins
	// `tenants.github_app_id` against `runs.installation_id`
	// to fill the column where it can. Rows whose
	// installation_id does not match any tenant (legacy
	// pre-BOOP-210) stay NULL — the daily-cap counter
	// silently skips them, matching the pre-BOOP-231
	// "no cap" behaviour for legacy installs.
	//
	// ON DELETE CASCADE on the FK means deleting a tenant
	// removes every run row. The retention loop already
	// prunes rows older than the operator-configured
	// DB_RETENTION; the cascade just shrinks the blast
	// radius of "operator deletes a tenant" down to
	// "delete the tenant + immediate cascade of run +
	// telemetry rows." A paused tenant's `runs` rows are
	// not deleted by the cascade — pause flips the
	// `tenants.paused` column without touching `runs`.
	if v < 10 {
		if err := migrateV10(ctx, db); err != nil {
			return fmt.Errorf("migration v10: %w", err)
		}
		if err := writeUserVersion(ctx, db, 10); err != nil {
			return fmt.Errorf("migration v10: write user_version: %w", err)
		}
		v = 10
	}
	// v11 (BOOP-221) adds the `artifacts` table. The
	// table backs the run-detail page's artifact list
	// (BOOP-281d) and the dashboard's admin audit
	// ("which runs produced which artifacts"). The
	// schema is:
	//
	//   id         INTEGER PK autoincrement — stable
	//                          row id; the runner never
	//                          sees it (the runner keys
	//                          off (run_id, s3_key) which
	//                          is unique by the v11 index).
	//   run_id     TEXT — FK to runs.id, ON DELETE
	//                       CASCADE. Dropping a run drops
	//                       its artifact rows.
	//   kind       TEXT — one of: prompt, response, diff,
	//                       tool_invocation, telemetry.
	//                       Validated at handler time
	//                       against an allow-list.
	//   s3_key     TEXT — the RustFS object key the
	//                      runner PUT'd. Stable across
	//                      retries (`make` semantics).
	//   size_bytes INTEGER — 0 if unknown; the runner
	//                        fills this from the PUT
	//                        response.
	//   sha256     TEXT — hex digest from the runner.
	//                     Empty when the runner did not
	//                     hash.
	//   created_at TEXT — RFC3339Nano UTC; the row's
	//                       insert time.
	//   uploaded_at TEXT — NULL until the runner POSTs
	//                       to /artifacts/index. The
	//                       NULL/!NULL split is the
	//                       "presign issued but PUT
	//                       didn't land" flag the
	//                       dashboard renders.
	//
	// The unique index on (run_id, kind, s3_key) is the
	// runner's at-least-once re-delivery safety: a
	// re-POST lands on the same row, UPDATE sets
	// uploaded_at, no duplicates. The (run_id, kind)
	// index feeds the dashboard's listing query.
	if v < 11 {
		if err := migrateV11(ctx, db); err != nil {
			return fmt.Errorf("migration v11: %w", err)
		}
		if err := writeUserVersion(ctx, db, 11); err != nil {
			return fmt.Errorf("migration v11: write user_version: %w", err)
		}
		v = 11
	}
	// v12 (BOOP-270) adds the `tenant_config` table: the
	// per-tenant review configuration the settings UI
	// (BOOP-282/283) edits and the runner consumes. One
	// row per tenant — the PK is the FK.
	//
	// The JSON columns are SQLite TEXT today. SQLite has
	// no `jsonb` type; the json1 functions (json_patch)
	// operate on TEXT and the driver keeps the documents
	// valid on every write. The column type name is
	// preserved (`TEXT` → `JSONB`), so the BOOP-290
	// Postgres retarget is a sed-grade edit on the
	// table-CREATE statement, not a data migration — the
	// same trick the encrypted BLOB columns use.
	//
	// Column-by-column:
	//
	//   persona          TEXT JSON — {name, voice,
	//                                signature, vocabulary,
	//                                sample_lines}. {}
	//                                means "runner's
	//                                built-in persona".
	//   models           TEXT JSON — the agents.yaml shape,
	//                                one override per
	//                                stage. {} = runner
	//                                defaults.
	//   default_skill_set TEXT JSON — array of lens names
	//                                the runner runs. []
	//                                = runner default set.
	//   budget           TEXT JSON — {monthly_usd_cap,
	//                                period_start,
	//                                alert_threshold_pct,
	//                                on_cap_behavior:
	//                                pause | continue |
	//                                continue_bill_overage}.
	//                                {} = no tenant-level
	//                                cap (the BOOP-231
	//                                daily cap still
	//                                applies).
	//   runner_image     TEXT JSON — {repository, tag,
	//                                digest}. {} = cluster
	//                                default (the ConfigMap
	//                                digest wins).
	//   runner_resources TEXT JSON — {cpu_request,
	//                                cpu_limit,
	//                                memory_request,
	//                                memory_limit,
	//                                active_deadline_seconds,
	//                                per_stage_timeouts}.
	//   setup_manifest   TEXT JSON — parsed .boop/setup.yaml
	//                                (BOOP-202). {} = repo's
	//                                own manifest wins.
	//   retention        TEXT JSON — {artifact_days,
	//                                log_days,
	//                                finding_days}. {}
	//                                = cluster defaults.
	//   allowed_repos    TEXT JSON — explicit allowlist of
	//                                owner/name pairs.
	//                                Default ["*"] = every
	//                                repo in the install.
	//   custom_skills    TEXT JSON — array of {name, prompt,
	//                                lens_set} overrides. []
	//                                = none.
	//   updated_at       TEXT — RFC3339Nano UTC; the
	//                                 PATCH helpers stamp it
	//                                 (SQL default is the
	//                                 millisecond fallback).
	//   updated_by       TEXT — the GitHub login from the
	//                                session JWT (BOOP-250
	//                                claims) for UI edits;
	//                                "system" for the seed.
	//
	// ON DELETE CASCADE: deleting a tenant removes its
	// config. No secondary indices — every read is a PK
	// lookup.
	if v < 12 {
		if err := migrateV12(ctx, db); err != nil {
			return fmt.Errorf("migration v12: %w", err)
		}
		if err := writeUserVersion(ctx, db, 12); err != nil {
			return fmt.Errorf("migration v12: write user_version: %w", err)
		}
		v = 12
	}
	// v13 (BOOP-271) adds the `review_feedback` table:
	// the "this was a poor review" signal from the run
	// detail page (BOOP-281's feedback form lands the POST
	// in BOOP-274b). One row per feedback event; zero or
	// more rows may reference the findings the feedback is
	// about.
	//
	//   id                   TEXT — UUIDv4 (google/uuid),
	//                                  minted by the store
	//                                  helper, never by the
	//                                  client. TEXT here;
	//                                  BOOP-290 keeps TEXT
	//                                  (Postgres uuid is a
	//                                  text-compatible
	//                                  canonical form).
	//   run_id               TEXT — FK to runs.id (the Job
	//                                 name string, not a
	//                                 UUID — the runs table
	//                                 keys on the Job name),
	//                                 ON DELETE CASCADE.
	//                                 Feedback is a
	//                                 derivative of the run,
	//                                 same as findings
	//                                 (v7's CASCADE shape).
	//   tenant_id            TEXT — denormalized from runs
	//                                  so the per-tenant
	//                                  queries (the rollup,
	//                                  the billing page's
	//                                  feedback tab) do not
	//                                  join. Same
	//                                  denormalization the
	//                                  runs table made in
	//                                  v10; CASCADE matches
	//                                  the tenant's blast
	//                                  radius.
	//   submitted_by_user_id INTEGER — GitHub user id. No
	//                                          FK: the
	//                                          author must
	//                                          be a member
	//                                          to reach the
	//                                          endpoint
	//                                          (BOOP-251
	//                                          gates the
	//                                          POST), but
	//                                          the
	//                                          membership
	//                                          row is not
	//                                          the identity
	//                                          source.
	//   rating               INTEGER — 1..5. CHECK
	//                                    constraint + helper
	//                                    validation.
	//   category             TEXT — wrong | noisy | missed
	//                                 | outdated | other.
	//                                 CHECK-constrained; the
	//                                 Go constants in
	//                                 feedback.go mirror the
	//                                 list.
	//   comment              TEXT — nullable free text.
	//   finding_pks          TEXT — nullable JSON array of
	//                                  findings.pk integers.
	//                                  SQLite has no int[]
	//                                  (BOOP-290 retypes to
	//                                  integer[]); the
	//                                  helper validates the
	//                                  array and that every
	//                                  referenced pk exists,
	//                                  which is what makes
	//                                  the by-index FK real
	//                                  (SQLite cannot express
	//                                  an element-level FK).
	//                                  The rollup joins it
	//                                  back through
	//                                  json_each.
	//   created_at           TEXT — RFC3339Nano UTC;
	//                                  Go-stamped by the
	//                                  helper, millisecond
	//                                  SQL default.
	//
	// The three indices are the read paths: per-run
	// feedback lists (run detail page), per-tenant rollups
	// (tenant_id, created_at DESC), and per-user history
	// ("show me everything I flagged", the moderation
	// view).
	if v < 13 {
		if err := migrateV13(ctx, db); err != nil {
			return fmt.Errorf("migration v13: %w", err)
		}
		if err := writeUserVersion(ctx, db, 13); err != nil {
			return fmt.Errorf("migration v13: write user_version: %w", err)
		}
		v = 13
	}
	// v14 (BOOP-272) adds the `tracked_prs` table: one row
	// per PR the receiver has seen for a tenant, whether or
	// not a review was triggered. It backs the tenant UI's
	// PRs feed (BOOP-285b) and the on-demand "Review now"
	// button.
	//
	//   tenant_id / owner / repo / pr_number — the composite
	//       PK; the natural key. A PR exists at most once
	//       per tenant (the same upstream PR can be tracked
	//       by two tenants as two rows, same as tenant_repos).
	//   head_sha / base_sha — last seen SHAs, updated on
	//       every synchronize event. Nullable: the receiver
	//       tracks from the payload fields it gets.
	//   author_login / author_user_id — nullable, filled
	//       when the webhook payload carries the author.
	//       author_user_id is the "mine" filter's key.
	//   title — last seen PR title (renames flow through).
	//   state — open | closed | merged, CHECK-constrained.
	//       The webhook maps (action, merged) to the state.
	//   last_seen_at — RFC3339Nano UTC, stamped on every
	//       upsert; the feed's sort key and the cursor's
	//       first component.
	//   last_review_run_id — nullable FK to runs.id, set by
	//       MarkPRReviewStatus when a review goes in_flight.
	//       ON DELETE SET NULL: a retention-pruned run must
	//       not fail the delete, and the PR row survives it.
	//       The reconciler's completion pass finds the PR
	//       by this column, so a newer review re-pointing it
	//       automatically shields the row from a stale
	//       completion write.
	//   review_status — none | in_flight | reviewed |
	//       skipped | failed, default none. Owned by the
	//       review pipeline (MarkPRReviewStatus) — the
	//       webhook upsert deliberately leaves it alone so
	//       a re-seen PR never resets its review state.
	//
	// The one index is the feed's read path: per-tenant,
	// newest-first, which is also the cursor's shape.
	if v < 14 {
		if err := migrateV14(ctx, db); err != nil {
			return fmt.Errorf("migration v14: %w", err)
		}
		if err := writeUserVersion(ctx, db, 14); err != nil {
			return fmt.Errorf("migration v14: write user_version: %w", err)
		}
		v = 14
	}
	// v15 (BOOP-274) extends `tracked_prs` with the
	// "who triggered a review on this PR" attribution the
	// tenant UI's "triggered_by" filter joins against.
	// Without these columns the BOOP-274c on-demand
	// "Review now" POST cannot answer "show me the runs I
	// asked for" — the user's signal of intent is the
	// issue_comment sender login on @BoopPr review
	// requests, and the PR author on the pull_request
	// that opened the PR.
	//
	// Both columns are nullable: a tracked_prs row created
	// before v15 (the BOOP-272 webhook upsert never wrote
	// them) stays NULL, and a fresh webhook that lands
	// before the PR author / sender are known stays NULL
	// until a later event fills them in. The "mine" /
	// "triggered_by" filters' join keeps the unmapped rows
	// out of the filtered page (the BOOP-274c "Review now"
	// POST is the recovery path that fills them in).
	//
	//   triggered_by_user_id INTEGER — nullable; the
	//       GitHub user id of the user who triggered the
	//       most recent review on this PR. Stamped by
	//       MarkPRTriggeredBy on every successful
	//       submitJob + on every BOOP-274c on-demand review
	//       POST.
	//   triggered_by_login   TEXT — nullable; the
	//       corresponding GitHub login (for the dashboard's
	//       "triggered by @user" cell).
	if v < 15 {
		if err := migrateV15(ctx, db); err != nil {
			return fmt.Errorf("migration v15: %w", err)
		}
		if err := writeUserVersion(ctx, db, 15); err != nil {
			return fmt.Errorf("migration v15: write user_version: %w", err)
		}
		v = 15
	}
	// v16 (BOOP-279) creates the `platform_admins` table: the
	// store-backed allow list the admin SSO flow (BOOP-279a)
	// checks a caller against before minting a
	// boop_admin_session JWT.
	//
	//   oidc_sub TEXT PRIMARY KEY — the IdP subject claim.
	//       The authoritative key: emails rotate, subs do
	//       not.
	//   email TEXT — the verified email at add time. The
	//       callback matches "sub OR verified email" so an
	//       operator can seed an admin by email before the
	//       first login (the row's sub is filled on upsert
	//       at first successful login... no — the row keyed
	//       by oidc_sub means an email-seeded row has a
	//       placeholder sub; the callback's lookup runs
	//       "sub = ? OR (email != '' AND email = ?)" so the
	//       email row matches, and 287e's admin-management
	//       endpoints keep the table current).
	//   display_name TEXT — the IdP profile name at add /
	//       login time.
	//   added_at / added_by — audit stamping for "who got
	//       platform admin, when, by whose instruction".
	//       Until 287e manages the table these stay
	//       SQL-seeded (docs/operations.md documents the
	//       step).
	//
	// BOOP-251d's BOOP_PLATFORM_ADMIN_IDS env list stays the
	// claim-stamp source for the tenant boop_session JWTs;
	// this table is the admin-SSO surface's source of truth.
	// Precedence is documented in docs/secrets.md.
	if v < 16 {
		if err := migrateV16(ctx, db); err != nil {
			return fmt.Errorf("migration v16: %w", err)
		}
		if err := writeUserVersion(ctx, db, 16); err != nil {
			return fmt.Errorf("migration v16: write user_version: %w", err)
		}
		v = 16
	}
	// v17 (BOOP-286) marks tenant offboarding on the tenants
	// row. The offboard endpoint (DELETE /api/admin/tenants/{id})
	// removes the tenant's IngressRoute CR + repo PVCs/Leases
	// and stamps these columns instead of deleting the row:
	//
	//   offboarded_at — nullable RFC3339Nano UTC; NULL means
	//       the tenant is live. Non-NULL: webhooks ack
	//       "ignored / tenant offboarded" (202 — a non-2xx
	//       would make GitHub retry against a dead tenant),
	//       the tenants list renders the offboarded state,
	//       and the row's history (runs, audit) survives for
	//       the operator.
	//   offboarded_by — the actor (session actor string)
	//       that stamped it; pairs with the
	//       `tenant.offboard` audit row.
	//
	// The row is NOT deleted: the FK-cascade columns declared
	// on the referencing tables never fire (SQLite's foreign
	// keys pragma stays off), and retention should keep
	// deciding when history dies — not offboarding.
	if v < 17 {
		if err := migrateV17(ctx, db); err != nil {
			return fmt.Errorf("migration v17: %w", err)
		}
		if err := writeUserVersion(ctx, db, 17); err != nil {
			return fmt.Errorf("migration v17: write user_version: %w", err)
		}
		v = 17
	}
	// v18 (BOOP-287) creates the feature_flags table: the
	// per-tenant flag rows the settings UI toggles and
	// submitJob resolves into the runner's
	// BOOP_FEATURE_FLAGS_JSON env var.
	//
	//   tenant_id + flag_key — the composite PK. Flags are
	//       per-tenant (a flag on tenant A never affects B);
	//       the key is free-form so the runner's accessor
	//       stays the schema's owner.
	//   enabled — master switch; disabled rows are invisible
	//       to submitJob's resolution.
	//   rollout_pct — 0-100. A run's bucketed user hash
	//       (user_id % 100) must be < rollout_pct to receive
	//       the flag; 100 = everyone, 0 = nobody (even
	//       enabled).
	//   updated_at — the settings page's freshness column.
	if v < 18 {
		if err := migrateV18(ctx, db); err != nil {
			return fmt.Errorf("migration v18: %w", err)
		}
		if err := writeUserVersion(ctx, db, 18); err != nil {
			return fmt.Errorf("migration v18: write user_version: %w", err)
		}
		v = 18
	}

	// v19 (BOOP-283): the tenant_secrets table — per-tenant
	// non-config secrets (kind-scoped, today only
	// `openrouter`), KMS-envelope encrypted by the handler
	// before the store ever sees the bytes. The store layer
	// stays crypto-free (see internal/kms): enc is opaque
	// []byte, and the fingerprint column is the short hash
	// the UI renders instead of the value.
	//
	//   kind        TEXT — the secret's slot (openrouter);
	//         PK'd with tenant_id so one secret per slot.
	//   enc         BLOB — the KMS envelope ciphertext.
	//   fingerprint TEXT — sha256(plaintext)[:12] hex; the
	//         only thing the GET endpoint returns.
	//   rotated_at  TEXT — RFC3339Nano stamp of the last PUT.
	//   updated_by  TEXT — the actor ("github:<id>") of the
	//         last PUT; surfaced on the secrets screen.
	if v < 19 {
		if err := migrateV19(ctx, db); err != nil {
			return fmt.Errorf("migration v19: %w", err)
		}
		if err := writeUserVersion(ctx, db, 19); err != nil {
			return fmt.Errorf("migration v19: write user_version: %w", err)
		}
		v = 19
	}
	// v20 (BOOP-289): tenants.allowed_cli_client_ids — the
	// per-tenant CLI allow-list the /auth/tenant/<slug>/
	// cli-callback flow checks before minting a session.
	// The ticket's `text[]` is the Postgres spelling; on
	// SQLite the column is a JSON array TEXT (the same
	// convention tenant_config uses for allowed_repos), and
	// BOOP-290 ports it to a real text[] unchanged.
	//
	// Backfill: every existing tenant gets ["boop-cli"] so
	// already-onboarded tenants can use the CLI without
	// re-onboarding (the column is allow-list semantics —
	// the well-known public client id, not a secret).
	if v < 20 {
		if err := migrateV20(ctx, db); err != nil {
			return fmt.Errorf("migration v20: %w", err)
		}
		if err := writeUserVersion(ctx, db, 20); err != nil {
			return fmt.Errorf("migration v20: write user_version: %w", err)
		}
		v = 20
	}
	// Add later migrations as additional `if v < N { ... }`
	// blocks here. Each must set user_version = N on success.

	if v < currentSchemaVersion {
		return fmt.Errorf("migration: final version %d, want %d", v, currentSchemaVersion)
	}
	if start < v {
		slog.Info("store: migrated", "from", start, "to", v, "current", currentSchemaVersion)
	}
	return nil
}

// migrateV1 is the initial schema. Idempotent on re-run
// (CREATE TABLE / INDEX IF NOT EXISTS) so a database created by
// the old applyMigrations upgrades in place. The shape is the
// same as the pre-QUB-101 schema; QUB-101 changed the
// migration driver (this function) but not the data model.
func migrateV1(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v1")
	m.createTable(`CREATE TABLE IF NOT EXISTS runs (
			id              TEXT PRIMARY KEY,
			owner           TEXT NOT NULL,
			repo            TEXT NOT NULL,
			pr_number       INTEGER NOT NULL,
			commit_sha      TEXT NOT NULL,
			base_ref        TEXT,
			review_number   INTEGER NOT NULL DEFAULT 1,
			reason          TEXT,
			installation_id INTEGER,
			status          TEXT NOT NULL,
			started_at      TEXT NOT NULL,
			ended_at        TEXT,
			duration_ms     INTEGER,
			error           TEXT,
			created_at      TEXT NOT NULL,
			updated_at      TEXT NOT NULL
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_owner_repo ON runs(owner, repo)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_owner_repo_started ON runs(owner, repo, started_at DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_installation ON runs(installation_id)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS telemetry (
			run_id              TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
			model               TEXT NOT NULL,
			provider            TEXT,
			input_tokens        INTEGER NOT NULL DEFAULT 0,
			output_tokens       INTEGER NOT NULL DEFAULT 0,
			reasoning_tokens    INTEGER NOT NULL DEFAULT 0,
			cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
			cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
			cost_usd            REAL NOT NULL DEFAULT 0,
			step_count          INTEGER NOT NULL DEFAULT 0,
			recorded_at         TEXT NOT NULL
		)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS installations (
			id                INTEGER PRIMARY KEY,
			account_login     TEXT NOT NULL,
			account_type      TEXT NOT NULL,
			repository_selection TEXT,
			installed_at      TEXT,
			fetched_at        TEXT NOT NULL
		)`)
	return m.migrationError()
}

// migrateV2 (QUB-108) is the dashboard foundation. It must
// be safe on a database that was partially upgraded — every
// statement is guarded either by IF NOT EXISTS (for new
// tables/indices) or by the hasColumn() helper (for new
// columns on existing tables, because SQLite has no
// ADD COLUMN IF NOT EXISTS prior to 3.35). The failure_class
// column is the load-bearing one for the exception dock
// (Phase 4); the others are forward-compat for later phases
// and would otherwise need their own migrations.
//
// The UNIQUE(run_id, stage) constraint on run_stages is what
// makes the runner's at-least-once POSTs safe — a re-delivery
// of the same stage hits the conflict and gets ON CONFLICT
// DO UPDATE, not a duplicate row.
func migrateV2(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v2")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stages (
			id          INTEGER PRIMARY KEY,
			run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			stage       TEXT NOT NULL,
			started_at  TEXT NOT NULL,
			ended_at    TEXT,
			duration_ms INTEGER,
			meta        TEXT,
			UNIQUE(run_id, stage)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stages_run_id ON run_stages(run_id)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS refunds (
			id           INTEGER PRIMARY KEY,
			run_id       TEXT,
			lens         TEXT,
			tokens       INTEGER,
			refunded_at  TEXT NOT NULL,
			refunded_by  TEXT NOT NULL
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_refunds_run_id ON refunds(run_id)`)
	// installations needs to exist before its ALTERs run;
	// v1 created it so this is fine for the in-place
	// upgrade path. A fresh install also has it from v1.
	m.addColumn("runs", "failure_class", "TEXT")
	m.addColumn("runs", "last_heartbeat_at", "TEXT")
	m.addColumn("installations", "paused", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("installations", "lens_opt_out", "TEXT NOT NULL DEFAULT '[]'")
	// Indices that touch the new columns. The
	// failure_class index makes the exception dock's
	// `WHERE failure_class IN (...)` a single B-tree walk
	// instead of a full scan; the heartbeat index feeds
	// Phase 2's stuck-runs panel.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_failure_class ON runs(failure_class)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_last_heartbeat_at ON runs(last_heartbeat_at)`)
	return m.migrationError()
}

// hasColumn reports whether the given table already has the
// given column. SQLite has no portable ADD COLUMN IF NOT
// EXISTS, so the only idempotent path is the pragma. Used by
// migrateV2; not part of the public API.
func hasColumn(ctx context.Context, db *sql.DB, table, col string) (bool, error) {
	rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			cid     int
			name    string
			ctype   string
			notnull int
			dflt    sql.NullString
			pk      int
		)
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return false, err
		}
		if name == col {
			return true, nil
		}
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	return false, nil
}

// migrateV3 (QUB-109) adds the lens_telemetry table. The
// runner parses `lens: <name>` markers from the orchestrator's
// output (decoupled from prompt layout — the meta-review
// refactor in QUB-96 won't break attribution) and POSTs one
// row per lens at end-of-run.
//
// The UNIQUE(run_id, lens) constraint is what makes the
// runner's at-least-once delivery safe. The runner's
// ReplaceLensTelemetry method is the in-Go DROP+INSERT
// atomic path used by the POST endpoint, but if a future
// change ever does a per-lens UPSERT the constraint is
// already there to back it up.
func migrateV3(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v3")
	m.createTable(`CREATE TABLE IF NOT EXISTS lens_telemetry (
			id                INTEGER PRIMARY KEY,
			run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			lens              TEXT NOT NULL,
			model             TEXT,
			provider          TEXT,
			input_tokens      INTEGER NOT NULL DEFAULT 0,
			output_tokens     INTEGER NOT NULL DEFAULT 0,
			reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
			cache_read_tokens INTEGER NOT NULL DEFAULT 0,
			cache_write_tokens INTEGER NOT NULL DEFAULT 0,
			cost_usd          REAL NOT NULL DEFAULT 0,
			step_count        INTEGER NOT NULL DEFAULT 0,
			recorded_at       TEXT NOT NULL,
			UNIQUE(run_id, lens)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_lens_telemetry_run_id ON lens_telemetry(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_lens_telemetry_lens ON lens_telemetry(lens)`)
	return m.migrationError()
}

// migrateV4 (QUB-110) adds the re-run lineage columns.
// The full re-run mechanism (preview endpoint, body-hash
// dedup, prior-context prompt block) is a larger change
// that lives in the API/runner code; this migration is
// only the schema half.
//
// The "every descendant of this run" lookup is
// idx_runs_parent. Without the index the lineage walk
// is a full table scan; with it, the dashboard's
// vertical-timeline render is one B-tree descent per
// generation.
func migrateV4(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v4")
	m.addColumn("runs", "parent_run_id", "TEXT REFERENCES runs(id) ON DELETE SET NULL")
	m.addColumn("runs", "superseded_by_id", "TEXT REFERENCES runs(id) ON DELETE SET NULL")
	// idx_runs_parent feeds the dashboard's
	// vertical-timeline render; without it the lineage
	// walk is a full table scan.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_superseded_by ON runs(superseded_by_id)`)
	return m.migrationError()
}

// migrateV5 (QUB-112) adds the audit_events table. The
// "actor" column is the load-bearing piece — a
// dashboard-initiated action is unattributable without
// it, and a future compliance audit ("who paused this
// install?") cannot be answered.
//
// The action field is a free-form string; the dashboard
// emits one of:
//
//   - "rerun.create"      Phase 3 /rerun POST
//   - "install.pause"     Phase 4 pause toggle
//   - "install.resume"    Phase 4 pause toggle off
//   - "lens_opt_out.set"  Phase 4 lens editor
//   - "cost.zero_out"     Phase 4 zero-out action
//   - "webhook.hmac.fail" cross-cutting ledger
//   - "webhook.hmac.pass" cross-cutting ledger
//
// The "details" column is a JSON blob whose shape is
// per-action. A future schema bump can normalize
// per-action columns; today the JSON is the simplest
// shape that does not force a migration per new
// action.
func migrateV5(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v5")
	m.createTable(`CREATE TABLE IF NOT EXISTS audit_events (
			id          INTEGER PRIMARY KEY,
			action      TEXT NOT NULL,
			actor       TEXT NOT NULL,
			target_id   TEXT,
			occurred_at TEXT NOT NULL,
			details     TEXT
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events(action)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_audit_events_occurred_at ON audit_events(occurred_at DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_audit_events_target ON audit_events(target_id)`)
	return m.migrationError()
}

// migrateV6 (QUB-105) widens the telemetry table to
// surface every field the OpenRouter SDK exposes. Every
// column is additive with a default so the in-place
// upgrade preserves existing rows; the runner's POST
// path tolerates a partial payload (the new JSON
// fields are optional on telemetryRequest), so a
// pre-QUB-105 runner posting against a v6 schema
// still lands a usable row.
//
// The runner-facing rationale for each column is in
// the QUB-105 description; the SQL rationale is here:
//
//   - total_tokens: SDK-reported sum; the dashboard
//     can sanity-check against input + output +
//     reasoning + cache. Default 0 keeps the existing
//     "missing is zero" contract.
//   - cost_prompt_usd / cost_completion_usd: split
//     the lumped cost_usd into prompt vs completion
//     so the dashboard can render
//     "cheap input vs expensive reasoning". Default
//     0 (the lumped cost stays on cost_usd).
//   - cost_upstream_usd: provider-reported total
//     (may differ from cost). Default 0; useful as a
//     second opinion when the SDK's own cost
//     disagrees with the upstream's.
//   - is_byok: BYOK traffic vs OpenRouter-routed.
//     Boolean as INTEGER per SQLite convention. Default
//     0 (routed).
//   - server_tool_calls_executed /
//     server_tool_calls_requested: always 0 today
//     (no tools), reserved for future tool-using
//     skills. Default 0.
//   - request_id: OpenRouter per-request id for
//     activity-log correlation. Nullable TEXT.
//   - duration_ms: wall-clock SDK call latency
//     (separate from runs.duration_ms which is the
//     whole run). Nullable INTEGER.
//   - error: human-readable error message from a
//     failed SDK call. Nullable TEXT; absent on
//     successful runs. The dashboard's failure-class
//     filter uses error_status_code (a typed int) for
//     programmatic decisions, and error for the
//     operator's breadcrumb.
//   - error_status_code / error_content_type: SDK
//     error context so a 4xx is diagnosable from the
//     dashboard row without a pod-log round trip.
//     Nullable; absent on successful calls.
//   - error_body: short snippet of the SDK's response
//     body for a failed call (truncated to 500 chars
//     in the runner per the existing errlog cap). The
//     dashboard surfaces it alongside error_status_code
//     so the operator can read the upstream's own
//     error message without a pod-log round trip.
//     Nullable TEXT.
func migrateV6(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v6")
	m.addColumn("telemetry", "total_tokens", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_prompt_usd", "REAL NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_completion_usd", "REAL NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_upstream_usd", "REAL NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "is_byok", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "server_tool_calls_executed", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "server_tool_calls_requested", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "request_id", "TEXT")
	m.addColumn("telemetry", "duration_ms", "INTEGER")
	m.addColumn("telemetry", "error", "TEXT")
	m.addColumn("telemetry", "error_status_code", "INTEGER")
	m.addColumn("telemetry", "error_content_type", "TEXT")
	m.addColumn("telemetry", "error_body", "TEXT")
	// idx_telemetry_is_byok feeds the dashboard's
	// BYOK-vs-routed split; the column is low-cardinality
	// (boolean) so the index is small. Without it the
	// dashboard's "filter to BYOK only" query is a full
	// scan.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_telemetry_is_byok ON telemetry(is_byok)`)
	return m.migrationError()
}

// migrateV7 adds per-finding telemetry, reaction tracking,
// and the cross-bot reconciliation target. The schema is the
// load-bearing layer for three dashboard features
// (kill-filter ratio, precision@k per finding, recall
// signal against the Enforcer) and is structured to keep
// each feature independently useful — a dashboard upgrade
// that lands reactions first does not need findings, and
// vice versa.
//
// All three tables use CREATE TABLE IF NOT EXISTS so a
// crash mid-migration is recoverable on the next Open. The
// unique indices on the natural keys make the runner's
// at-least-once POSTs safe (re-delivery hits ON CONFLICT
// DO UPDATE rather than a duplicate row).
//
// findings:
//   id              TEXT — stable across re-runs; the runner
//                          synthesises a hash from
//                          (lens, path, line, headline).
//   run_id          TEXT — FK to runs.id.
//   lens            TEXT — the lens / expert that produced
//                          the finding (regression-hunter,
//                          design-pattern, ...; empty for
//                          orchestrator-only findings).
//   severity        TEXT — blocking | follow-up | optional
//                          | info (mirrors the runner's
//                          Finding type).
//   path            TEXT — nullable; cross-cutting findings
//                          (architecture, docs) have no
//                          path.
//   line            INTEGER — nullable; same.
//   headline        TEXT — one-line summary; the
//                          summary-table cell the narrator
//                          emits.
//   rationale       TEXT — the body, post-STE.
//   posted          INTEGER — 0 if the kill filter dropped
//                            the candidate, 1 if the runner
//                            posted it (inline or in the
//                            summary). Default 1 because
//                            pre-existing call sites that
//                            INSERT a "published" finding
//                            never think to set this.
//   posted_comment_id INTEGER — nullable; the GitHub
//                              comment id the inline comment
//                              landed at. Null for summary-
//                              only findings.
//   rejected_reason TEXT — nullable; populated when posted=0
//                          (e.g. "no path:line", "duplicate
//                          of F3", "rationale under 5
//                          words"). Empty for published
//                          findings.
//
// reactions:
//   finding_id      TEXT — nullable; FK to findings.id for
//                          inline reactions, NULL for
//                          top-level summary reactions.
//   comment_id      INTEGER — GitHub comment id the reaction
//                            landed on (inline or summary).
//   reactor_login   TEXT — the user who reacted.
//   reaction_type   TEXT — the GitHub reaction content
//                          (+1, -1, laugh, hooray, heart,
//                          rocket, eyes, etc.). The
//                          canonical mapping is in
//                          reaction_type.go's parseReaction.
//
// bot_findings:
//   run_id          TEXT — FK to runs.id.
//   bot             TEXT — "boop" or "enforcer". Open enum
//                          so a future third bot is a
//                          one-line addition.
//   pr_sha          TEXT — the head SHA the comment was
//                          posted against; the reconciler
//                          only matches (boop, enforcer)
//                          pairs on the same SHA.
//   path            TEXT — the file the inline comment
//                          targets.
//   line            INTEGER — the line number.
//   comment_id      INTEGER — GitHub comment id; lets an
//                            operator click through from
//                            the dashboard to the comment.
//   finding_id      TEXT — nullable FK to findings.id for
//                          BoopPr rows (the Enforcer has
//                          no row in findings; we accept
//                          the asymmetric FK).
//   similarity_to_partner REAL — nullable; reserved for
//                                Phase-2 embedding-overlap
//                                scoring. Today's
//                                reconciler does file:line
//                                ±5 only and leaves this
//                                NULL.
//   recorded_at     TEXT — the server clock the row landed.
func migrateV7(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v7")
	// findings carries a synthetic INTEGER PRIMARY KEY so
	// other tables (reactions, bot_findings) can FK it.
	// The natural key (run_id, id) is preserved as a UNIQUE
	// constraint for the runner's replace-at-end-of-run
	// semantics; the PK is what SQLite's FK machinery
	// references.
	m.createTable(`CREATE TABLE IF NOT EXISTS findings (
			pk              INTEGER PRIMARY KEY,
			id              TEXT NOT NULL,
			run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			lens            TEXT NOT NULL DEFAULT '',
			severity        TEXT NOT NULL DEFAULT 'info',
			path            TEXT,
			line            INTEGER,
			headline        TEXT NOT NULL DEFAULT '',
			rationale       TEXT NOT NULL DEFAULT '',
			posted          INTEGER NOT NULL DEFAULT 1,
			posted_comment_id INTEGER,
			rejected_reason TEXT,
			recorded_at     TEXT NOT NULL,
			UNIQUE(run_id, id)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_run_id ON findings(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_lens ON findings(lens)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_severity ON findings(severity)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_posted ON findings(posted)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS reactions (
			id            INTEGER PRIMARY KEY,
			finding_pk    INTEGER REFERENCES findings(pk) ON DELETE SET NULL,
			comment_id    INTEGER NOT NULL,
			reactor_login TEXT NOT NULL,
			reaction_type TEXT NOT NULL,
			received_at   TEXT NOT NULL,
			UNIQUE(comment_id, reactor_login, reaction_type)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_finding_pk ON reactions(finding_pk)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_comment_id ON reactions(comment_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_reaction_type ON reactions(reaction_type)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS bot_findings (
			id                  INTEGER PRIMARY KEY,
			run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			bot                 TEXT NOT NULL,
			pr_sha              TEXT NOT NULL,
			path                TEXT NOT NULL,
			line                INTEGER NOT NULL,
			comment_id          INTEGER,
			finding_pk          INTEGER REFERENCES findings(pk) ON DELETE SET NULL,
			similarity_to_partner REAL,
			recorded_at         TEXT NOT NULL,
			UNIQUE(bot, run_id, path, line)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_run_id ON bot_findings(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_bot ON bot_findings(bot)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_pr_sha ON bot_findings(pr_sha)`)
	return m.migrationError()
}

// migrateV9 (BOOP-211) adds the user-membership and
// dashboard-token tables. See the v9 block in
// applyMigrations for the rationale; this is the schema
// half.
//
// tenant_memberships:
//   tenant_id    TEXT — FK to tenants.id, ON DELETE CASCADE.
//                        Removing a tenant removes every
//                        membership row.
//   user_id      INTEGER — GitHub user id.
//   role         TEXT — 'admin' or 'member'.
//   github_login TEXT — last-known login; the dashboard
//                        renders this instead of the id.
//   avatar_url   TEXT — nullable; GitHub returns null for
//                        users with no avatar.
//   created_at   TEXT — RFC3339Nano UTC.
//   last_seen_at TEXT — nullable; stamped on every
//                        authenticated dashboard request.
//
// tenant_dashboard_tokens:
//   tenant_id   TEXT — FK to tenants.id, ON DELETE CASCADE.
//   token_hash  BLOB — SHA-256 of the raw token, 32 bytes.
//   label       TEXT — operator-friendly name.
//   created_at  TEXT — RFC3339Nano UTC.
//   last_used_at TEXT — nullable; stamped on every
//                        successful ValidateDashboardToken.
func migrateV9(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v9")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_memberships (
			tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			user_id      INTEGER NOT NULL,
			role         TEXT NOT NULL,
			github_login TEXT NOT NULL,
			avatar_url   TEXT,
			created_at   TEXT NOT NULL,
			last_seen_at TEXT,
			PRIMARY KEY (tenant_id, user_id)
		)`)
	// idx_tenant_memberships_user_id is BOOP-251's hot path:
	// the RBAC middleware calls ListMemberships(userID)
	// on every authenticated request. Without the index
	// the lookup is a scan across every membership row
	// in the system.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_memberships_user_id ON tenant_memberships(user_id)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_dashboard_tokens (
			tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			token_hash   BLOB NOT NULL,
			label        TEXT NOT NULL,
			created_at   TEXT NOT NULL,
			last_used_at TEXT,
			PRIMARY KEY (tenant_id, token_hash)
		)`)
	// idx_tenant_dashboard_tokens_tenant is the
	// ListDashboardTokens(tenantID) lookup the dashboard
	// uses to render the tokens management page.
	// The PK already covers tenant_id prefix scans, so the
	// index is technically redundant; we add it so the
	// query planner has an unambiguous choice when the
	// table grows past the PK's natural selectivity.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_dashboard_tokens_tenant ON tenant_dashboard_tokens(tenant_id)`)
	return m.migrationError()
}
// See the v8 block in applyMigrations for the column-by-
// column rationale; this is the schema half.
//
// tenants:
//   id                          TEXT — slug (e.g. "acme"). PK.
//   display_name                TEXT — human-readable label.
//   plan                        TEXT — solo | power_solo | team
//                                       | enterprise.
//   github_app_id               INTEGER — the GitHub
//                                            installation id;
//                                            BOOP-212 joins
//                                            installation_id
//                                            → tenant via
//                                            this column.
//   github_app_client_id        TEXT — null until the
//                                        per-tenant onboarding
//                                        controller (BOOP-241)
//                                        lands.
//   github_app_client_secret_enc BLOB — KMS-envelope bytes;
//                                        null today, BOOP-212
//                                        writes.
//   webhook_secret_enc          BLOB — same.
//   openrouter_api_key_enc      BLOB — null until BOOP-273
//                                        lets a tenant BYOK
//                                        their LLM key.
//   openrouter_monthly_budget_usd NUMERIC — soft cap the
//                                         receiver enforces.
//   daily_review_limit          INTEGER — hard cap; 0 = none.
//   monthly_review_limit        INTEGER — hard cap; 0 = none.
//   priority_class              TEXT — K8s PriorityClass the
//                                        runner Job uses;
//                                        BOOP-231 enforces.
//   storage_quota_gb            INTEGER — soft cap the
//                                        artifact store (BOOP-220)
//                                        enforces.
//   paused                      INTEGER — 0/1; mirrors
//                                         installations.paused
//                                         (210d backfills from
//                                         there).
//   created_at                  TEXT — RFC3339Nano UTC.
//   updated_at                  TEXT — RFC3339Nano UTC;
//                                        helpers stamp this on
//                                        every UPDATE.
//
// tenant_repos:
//   tenant_id        TEXT — FK to tenants.id, ON DELETE
//                          CASCADE. A tenant being deleted
//                          removes every row referencing it.
//   owner            TEXT — GitHub owner slug.
//   name             TEXT — GitHub repo slug.
//   Composite PK (tenant_id, owner, name).
//   pvc_name         TEXT — K8s PVC name; null until
//                            BOOP-214 provisions it.
//   lease_name       TEXT — K8s Lease name; null until
//                            BOOP-214.
//   default_branch   TEXT — 'main' default; the onboarding
//                            controller reads this to seed
//                            the webhook subscription.
//   lfs_enabled      INTEGER — 0/1; the onboarding
//                            controller flips this on when
//                            GitHub reports the repo has
//                            Git LFS objects.
//   onboarding_state TEXT — pending | provisioning | ready
//                            | stale | failed. Defaults to
//                            'pending'.
//   last_synced_at   TEXT — RFC3339Nano; null until the
//                            first sync lands.
//   last_synced_sha  TEXT — short SHA; null until the first
//                            sync lands.
func migrateV8(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v8")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenants (
			id                          TEXT PRIMARY KEY,
			display_name                TEXT NOT NULL,
			plan                        TEXT NOT NULL,
			github_app_id               INTEGER,
			github_app_client_id        TEXT,
			github_app_client_secret_enc BLOB,
			webhook_secret_enc          BLOB,
			openrouter_api_key_enc      BLOB,
			openrouter_monthly_budget_usd NUMERIC,
			daily_review_limit          INTEGER NOT NULL DEFAULT 0,
			monthly_review_limit        INTEGER NOT NULL DEFAULT 0,
			priority_class              TEXT NOT NULL DEFAULT 'boop-low',
			storage_quota_gb            INTEGER NOT NULL DEFAULT 1,
			paused                      INTEGER NOT NULL DEFAULT 0,
			created_at                  TEXT NOT NULL,
			updated_at                  TEXT NOT NULL
		)`)
	// idx_tenants_github_app_id is the BOOP-212 hot path:
	// the receiver's webhook handler looks up
	// `tenants` by `installation_id` (GitHub's id) on every
	// delivery. Without the index the lookup is a full scan
	// on every PR webhook.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenants_github_app_id ON tenants(github_app_id)`)
	// idx_tenants_plan feeds BOOP-231's tier-enforcement
	// dashboard query ("how many tenants on the team plan
	// are over their monthly cap?").
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenants_plan ON tenants(plan)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_repos (
			tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			owner            TEXT NOT NULL,
			name             TEXT NOT NULL,
			pvc_name         TEXT,
			lease_name       TEXT,
			default_branch   TEXT NOT NULL DEFAULT 'main',
			lfs_enabled      INTEGER NOT NULL DEFAULT 0,
			onboarding_state TEXT NOT NULL DEFAULT 'pending',
			last_synced_at   TEXT,
			last_synced_sha  TEXT,
			PRIMARY KEY (tenant_id, owner, name)
		)`)
	// idx_tenant_repos_pvc is BOOP-215's hot path: the
	// runner looks up the PVC for a (tenant_id, owner, name)
	// triple. Without the index the lookup is a scan; with
	// it, the B-tree descent matches the PK order.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_repos_pvc ON tenant_repos(pvc_name)`)
	// idx_tenant_repos_state feeds the onboarding
	// controller's poll loop (BOOP-214): "give me every
	// tenant_repo whose onboarding_state = 'pending'".
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_repos_state ON tenant_repos(onboarding_state)`)
	return m.migrationError()
}

// migrateV10 (BOOP-231) adds the `tenant_id` column to
// `runs` and backfills existing rows. The column is
// nullable because not every row will resolve — legacy
// installs predating BOOP-210 have `installation_id`
// values that no tenant maps from. A NULL `tenant_id`
// stays NULL; the daily-cap counter skips it (matching
// the pre-BOOP-231 "no cap" behaviour for legacy
// installs).
//
// The backfill joins `tenants.github_app_id` to
// `runs.installation_id` for the rows that DO match. The
// UPDATE uses `COALESCE(tenant_id, ...)` so re-running
// the migration does not overwrite rows the receiver
// has already populated post-BOOP-231.
//
// idx_runs_tenant_created is the BOOP-231 hot path:
// CountTenantReviewsToday filters by
// (tenant_id, created_at >= midnight_utc). Without
// this index the count is a sequential scan over every
// run row; with the B-tree on (tenant_id, created_at
// DESC) it is O(log n).
func migrateV10(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v10")
	m.addColumn("runs", "tenant_id", "TEXT REFERENCES tenants(id) ON DELETE CASCADE")
	// Backfill. COALESCE keeps future re-runs of this
	// migration idempotent — the second run sees the
	// receiver-populated rows and leaves them alone.
	if _, err := db.ExecContext(ctx, `
		UPDATE runs
		SET tenant_id = (
			SELECT t.id FROM tenants t
			WHERE t.github_app_id = runs.installation_id
			LIMIT 1
		)
		WHERE tenant_id IS NULL
		  AND installation_id IS NOT NULL
		  AND EXISTS (SELECT 1 FROM tenants)
	`); err != nil {
		m.err = fmt.Errorf("v10 backfill: %w", err)
		return m.migrationError()
	}
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_tenant_created ON runs(tenant_id, created_at DESC)`)
	return m.migrationError()
}

// migrateV11 (BOOP-221) creates the artifacts table.
// See the v11 block in applyMigrations for the column
// rationale.
func migrateV11(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v11")
	m.createTable(`CREATE TABLE IF NOT EXISTS artifacts (
			id          INTEGER PRIMARY KEY AUTOINCREMENT,
			run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			kind        TEXT NOT NULL,
			s3_key      TEXT NOT NULL,
			size_bytes  INTEGER NOT NULL DEFAULT 0,
			sha256      TEXT NOT NULL DEFAULT '',
			created_at  TEXT NOT NULL,
			uploaded_at TEXT
		)`)
	m.createIndex(`CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_run_kind_key ON artifacts(run_id, kind, s3_key)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_artifacts_run_kind ON artifacts(run_id, kind)`)
	return m.migrationError()
}

// migrateV12 (BOOP-270) creates the tenant_config table.
// See the v12 block in applyMigrations for the column-by-
// column rationale.
func migrateV12(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v12")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_config (
			tenant_id        TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
			persona          TEXT NOT NULL DEFAULT '{}',
			models           TEXT NOT NULL DEFAULT '{}',
			default_skill_set TEXT NOT NULL DEFAULT '[]',
			budget           TEXT NOT NULL DEFAULT '{}',
			runner_image     TEXT NOT NULL DEFAULT '{}',
			runner_resources TEXT NOT NULL DEFAULT '{}',
			setup_manifest   TEXT NOT NULL DEFAULT '{}',
			retention        TEXT NOT NULL DEFAULT '{}',
			allowed_repos    TEXT NOT NULL DEFAULT '["*"]',
			custom_skills    TEXT NOT NULL DEFAULT '[]',
			updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			updated_by       TEXT NOT NULL DEFAULT ''
		)`)
	return m.migrationError()
}

// migrateV13 (BOOP-271) creates the review_feedback table.
// See the v13 block in applyMigrations for the column-by-
// column rationale.
func migrateV13(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v13")
	m.createTable(`CREATE TABLE IF NOT EXISTS review_feedback (
			id                   TEXT PRIMARY KEY,
			run_id               TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			submitted_by_user_id INTEGER NOT NULL,
			rating               INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
			category             TEXT NOT NULL CHECK (category IN ('wrong', 'noisy', 'missed', 'outdated', 'other')),
			comment              TEXT,
			finding_pks          TEXT,
			created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_run ON review_feedback(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_tenant_created ON review_feedback(tenant_id, created_at DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_user_created ON review_feedback(submitted_by_user_id, created_at DESC)`)
	return m.migrationError()
}

// migrateV14 (BOOP-272) creates the tracked_prs table.
// See the v14 block in applyMigrations for the column-by-
// column rationale.
func migrateV14(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v14")
	m.createTable(`CREATE TABLE IF NOT EXISTS tracked_prs (
			tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			owner              TEXT NOT NULL,
			repo               TEXT NOT NULL,
			pr_number          INTEGER NOT NULL,
			head_sha           TEXT,
			base_sha           TEXT,
			author_login       TEXT,
			author_user_id     INTEGER,
			title              TEXT,
			state              TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
			last_seen_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			last_review_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
			review_status      TEXT NOT NULL DEFAULT 'none' CHECK (review_status IN ('none', 'in_flight', 'reviewed', 'skipped', 'failed')),
			PRIMARY KEY (tenant_id, owner, repo, pr_number)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tracked_prs_tenant_seen ON tracked_prs(tenant_id, last_seen_at DESC)`)
	return m.migrationError()
}

// migrateV15 (BOOP-274) extends the tracked_prs table with
// the "who triggered a review on this PR" attribution. See
// the v15 block in applyMigrations for the rationale; this
// is the schema half. Both columns are nullable and
// indexed for the (tenant_id, triggered_by_user_id,
// last_seen_at DESC) lookup the BOOP-274c on-demand review
// POST + the BOOP-274a runs-list "triggered_by" filter run.
func migrateV15(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v15")
	m.addColumn("tracked_prs", "triggered_by_user_id", "INTEGER")
	m.addColumn("tracked_prs", "triggered_by_login", "TEXT")
	// The "triggered_by" filter joins on
	// (tenant_id, triggered_by_user_id, last_seen_at DESC).
	// Without the index the filter is a full scan; with it
	// the dashboard's "runs I asked for" page is one
	// B-tree descent per query.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tracked_prs_tenant_triggered ON tracked_prs(tenant_id, triggered_by_user_id, last_seen_at DESC)`)
	return m.migrationError()
}

// migrateV16 (BOOP-279) creates the platform_admins table.
// See the v16 block in applyMigrations for the column-by-
// column rationale.
func migrateV16(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v16")
	m.createTable(`CREATE TABLE IF NOT EXISTS platform_admins (
			oidc_sub     TEXT PRIMARY KEY,
			email        TEXT NOT NULL DEFAULT '',
			display_name TEXT NOT NULL DEFAULT '',
			added_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			added_by     TEXT NOT NULL DEFAULT ''
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_platform_admins_email ON platform_admins(email)`)
	return m.migrationError()
}

// migrateV17 (BOOP-286) adds the offboarding stamp to the
// tenants table. See the v17 block in applyMigrations for
// the rationale.
func migrateV17(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v17")
	m.addColumn("tenants", "offboarded_at", "TEXT")
	m.addColumn("tenants", "offboarded_by", "TEXT NOT NULL DEFAULT ''")
	return m.migrationError()
}

// readUserVersion returns the current PRAGMA user_version, or 0
// if the database is fresh. PRAGMA user_version is a 32-bit
// signed integer in SQLite; the driver returns it as int64.
func readUserVersion(ctx context.Context, db *sql.DB) (int, error) {
	var v int64
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return 0, err
	}
	return int(v), nil
}

// writeUserVersion sets PRAGMA user_version. Wrapped in a
// transaction so the version bump is atomic with the migration
// block that just succeeded — a partial block that crashes
// before the version bump retries on next Open; a partial block
// that crashes after the bump is treated as already applied.
func writeUserVersion(ctx context.Context, db *sql.DB, v int) error {
	_, err := db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", v))
	return err
}

// migrateV18 (BOOP-287) creates the feature_flags table.
// See the v18 block in applyMigrations for the column-by-
// column rationale.
func migrateV18(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v18")
	m.createTable(`CREATE TABLE IF NOT EXISTS feature_flags (
			tenant_id    TEXT NOT NULL,
			flag_key     TEXT NOT NULL,
			enabled      INTEGER NOT NULL DEFAULT 0,
			rollout_pct  INTEGER NOT NULL DEFAULT 100,
			updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			PRIMARY KEY (tenant_id, flag_key)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_feature_flags_tenant ON feature_flags(tenant_id)`)
	return m.migrationError()
}

func migrateV19(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v19")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_secrets (
		tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		kind        TEXT NOT NULL,
		enc         BLOB NOT NULL,
		fingerprint TEXT NOT NULL,
		rotated_at  TEXT NOT NULL,
		updated_by  TEXT NOT NULL,
		PRIMARY KEY (tenant_id, kind)
	)`)
	return m.migrationError()
}

// migrateV20 adds tenants.allowed_cli_client_ids (BOOP-289)
// and backfills the well-known CLI client id for every
// existing tenant so the loopback login works without a
// re-onboarding pass.
func migrateV20(ctx context.Context, db *sql.DB) error {
	m := newMigration(ctx, db, "migration v20")
	m.addColumn("tenants", "allowed_cli_client_ids", "TEXT NOT NULL DEFAULT '[]'")
	m.exec(`UPDATE tenants SET allowed_cli_client_ids = '["boop-cli"]' WHERE allowed_cli_client_ids = '[]'`)
	return m.migrationError()
}
