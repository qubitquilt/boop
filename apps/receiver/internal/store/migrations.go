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
const currentSchemaVersion = 84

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
		if err := applyBlock(ctx, db, 1, "migrateV1", migrateV1); err != nil {
			return fmt.Errorf("migration 1: %w", err)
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
		if err := applyBlock(ctx, db, 2, "migrateV2", migrateV2); err != nil {
			return fmt.Errorf("migration 2: %w", err)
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
		if err := applyBlock(ctx, db, 3, "migrateV3", migrateV3); err != nil {
			return fmt.Errorf("migration 3: %w", err)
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
		if err := applyBlock(ctx, db, 4, "migrateV4", migrateV4); err != nil {
			return fmt.Errorf("migration 4: %w", err)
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
		if err := applyBlock(ctx, db, 5, "migrateV5", migrateV5); err != nil {
			return fmt.Errorf("migration 5: %w", err)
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
		if err := applyBlock(ctx, db, 6, "migrateV6", migrateV6); err != nil {
			return fmt.Errorf("migration 6: %w", err)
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
		if err := applyBlock(ctx, db, 7, "migrateV7", migrateV7); err != nil {
			return fmt.Errorf("migration 7: %w", err)
		}
		v = 7
	}
	// v8 (BOOP-10) adds the multi-tenant foundation: a
	// tenants table keyed by slug, plus a tenant_repos table
	// for the per-tenant repo onboarding state. Both tables
	// are additive — the legacy `installations` table stays
	// until BOOP-12, where it is dropped after the backfill
	// in 210d is verified.
	//
	// tenants carries the per-customer configuration the
	// receiver needs to dispatch a review: GitHub App
	// identity (for per-tenant webhook signing), KMS-encrypted
	// secrets (BOOP-12 fills the bytes; this migration only
	// reserves the column), pricing plan (BOOP-26), and
	// quota knobs (daily / monthly review limit,
	// priority_class, storage_quota_gb). The plan column is
	// the load-bearing dispatch field — BOOP-21 enforces it
	// against the K8s PriorityClass this column references.
	// paused mirrors the legacy `installations.paused` (210d
	// backfills it).
	//
	// tenant_repos carries the per-tenant, per-repo state
	// the onboarding controller (BOOP-14) and the runner
	// (BOOP-15) read to find the PVC and Lease for a
	// given (tenant_id, owner, name) triple. The composite
	// primary key matches the natural key — a tenant can have
	// at most one row per repo, and the same repo can
	// onboard for two tenants only with two distinct rows.
	// pvc_name and lease_name are nullable until BOOP-14
	// provisions them; onboarding_state tracks the
	// state-machine the controller runs through.
	//
	// The encrypted columns are SQLite BYTEA today (the
	// driver maps to BYTEA on Postgres in BOOP-47). The
	// column type name is preserved (`BYTEA`/`BYTEA`) so the
	// retargeting in BOOP-47 is a sed-grade edit on the
	// table-CREATE statement, not a data migration.
	if v < 8 {
		if err := applyBlock(ctx, db, 8, "migrateV8", migrateV8); err != nil {
			return fmt.Errorf("migration 8: %w", err)
		}
		v = 8
	}
	// v9 (BOOP-11) adds the user-membership and dashboard
	// token tables. The membership table drives the
	// RBAC middleware (BOOP-25) — every /api/tenants/*
	// request hits ListMemberships(userID) to find which
	// tenants the caller can act on. The dashboard-token
	// table replaces the legacy shared RUNNER_TOKEN for
	// dashboard access (BOOP-13); each row is one
	// per-device token (a tenant's oncall laptop is a
	// distinct row from their CI runner).
	//
	// tenant_memberships.key (tenant_id, user_id) is the
	// natural key: a GitHub user is at most one member of
	// a tenant. role is the RBAC primitive — the dashboard
	// admin endpoints (BOOP-32) gate on `admin`; viewer
	// reads gate on `member` or `admin`. The set is closed
	// for now; a future BOOP-32 expansion to `viewer`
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
		if err := applyBlock(ctx, db, 9, "migrateV9", migrateV9); err != nil {
			return fmt.Errorf("migration 9: %w", err)
		}
		v = 9
	}
	// v10 (BOOP-21) adds the `tenant_id` column to `runs`
	// so the daily-cap counter (BOOP-21) joins on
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
	// pre-BOOP-10) stay NULL — the daily-cap counter
	// silently skips them, matching the pre-BOOP-21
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
		if err := applyBlock(ctx, db, 10, "migrateV10", migrateV10); err != nil {
			return fmt.Errorf("migration 10: %w", err)
		}
		v = 10
	}
	// v11 (BOOP-18) adds the `artifacts` table. The
	// table backs the run-detail page's artifact list
	// (BOOP-38) and the dashboard's admin audit
	// ("which runs produced which artifacts"). The
	// schema is:
	//
	//   id         BIGINT PK autoincrement — stable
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
	//   size_bytes BIGINT — 0 if unknown; the runner
	//                        fills this from the PUT
	//                        response.
	//   sha256     TEXT — hex digest from the runner.
	//                     Empty when the runner did not
	//                     hash.
	//   created_at TIMESTAMPTZ — RFC3339Nano UTC; the row's
	//                       insert time.
	//   uploaded_at TIMESTAMPTZ — NULL until the runner POSTs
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
		if err := applyBlock(ctx, db, 11, "migrateV11", migrateV11); err != nil {
			return fmt.Errorf("migration 11: %w", err)
		}
		v = 11
	}
	// v12 (BOOP-27) adds the `tenant_config` table: the
	// per-tenant review configuration the settings UI
	// (BOOP-39/BOOP-40) edits and the runner consumes. One
	// row per tenant — the PK is the FK.
	//
	// The JSON columns are SQLite TEXT today. SQLite has
	// no `jsonb` type; the json1 functions (json_patch)
	// operate on TEXT and the driver keeps the documents
	// valid on every write. The column type name is
	// preserved (`TEXT` → `JSONB`), so the BOOP-47
	// Postgres retarget is a sed-grade edit on the
	// table-CREATE statement, not a data migration — the
	// same trick the encrypted BYTEA columns use.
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
	//                                cap (the BOOP-21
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
	//                                (BOOP-8). {} = repo's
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
	//   updated_at TIMESTAMPTZ — RFC3339Nano UTC; the
	//                                 PATCH helpers stamp it
	//                                 (SQL default is the
	//                                 millisecond fallback).
	//   updated_by       TEXT — the GitHub login from the
	//                                session JWT (BOOP-24
	//                                claims) for UI edits;
	//                                "system" for the seed.
	//
	// ON DELETE CASCADE: deleting a tenant removes its
	// config. No secondary indices — every read is a PK
	// lookup.
	if v < 12 {
		if err := applyBlock(ctx, db, 12, "migrateV12", migrateV12); err != nil {
			return fmt.Errorf("migration 12: %w", err)
		}
		v = 12
	}
	// v13 (BOOP-28) adds the `review_feedback` table:
	// the "this was a poor review" signal from the run
	// detail page (BOOP-38's feedback form lands the POST
	// in BOOP-31). One row per feedback event; zero or
	// more rows may reference the findings the feedback is
	// about.
	//
	//   id                   TEXT — UUIDv4 (google/uuid),
	//                                  minted by the store
	//                                  helper, never by the
	//                                  client. TEXT here;
	//                                  BOOP-47 keeps TEXT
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
	//   submitted_by_user_id BIGINT — GitHub user id. No
	//                                          FK: the
	//                                          author must
	//                                          be a member
	//                                          to reach the
	//                                          endpoint
	//                                          (BOOP-25
	//                                          gates the
	//                                          POST), but
	//                                          the
	//                                          membership
	//                                          row is not
	//                                          the identity
	//                                          source.
	//   rating               BIGINT — 1..5. CHECK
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
	//                                  (BOOP-47 retypes to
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
	//   created_at TIMESTAMPTZ — RFC3339Nano UTC;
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
		if err := applyBlock(ctx, db, 13, "migrateV13", migrateV13); err != nil {
			return fmt.Errorf("migration 13: %w", err)
		}
		v = 13
	}
	// v14 (BOOP-29) adds the `tracked_prs` table: one row
	// per PR the receiver has seen for a tenant, whether or
	// not a review was triggered. It backs the tenant UI's
	// PRs feed (BOOP-42) and the on-demand "Review now"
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
		if err := applyBlock(ctx, db, 14, "migrateV14", migrateV14); err != nil {
			return fmt.Errorf("migration 14: %w", err)
		}
		v = 14
	}
	// v15 (BOOP-31) extends `tracked_prs` with the
	// "who triggered a review on this PR" attribution the
	// tenant UI's "triggered_by" filter joins against.
	// Without these columns the BOOP-31 on-demand
	// "Review now" POST cannot answer "show me the runs I
	// asked for" — the user's signal of intent is the
	// issue_comment sender login on @BoopPr review
	// requests, and the PR author on the pull_request
	// that opened the PR.
	//
	// Both columns are nullable: a tracked_prs row created
	// before v15 (the BOOP-29 webhook upsert never wrote
	// them) stays NULL, and a fresh webhook that lands
	// before the PR author / sender are known stays NULL
	// until a later event fills them in. The "mine" /
	// "triggered_by" filters' join keeps the unmapped rows
	// out of the filtered page (the BOOP-31 "Review now"
	// POST is the recovery path that fills them in).
	//
	//   triggered_by_user_id BIGINT — nullable; the
	//       GitHub user id of the user who triggered the
	//       most recent review on this PR. Stamped by
	//       MarkPRTriggeredBy on every successful
	//       submitJob + on every BOOP-31 on-demand review
	//       POST.
	//   triggered_by_login   TEXT — nullable; the
	//       corresponding GitHub login (for the dashboard's
	//       "triggered by @user" cell).
	if v < 15 {
		if err := applyBlock(ctx, db, 15, "migrateV15", migrateV15); err != nil {
			return fmt.Errorf("migration 15: %w", err)
		}
		v = 15
	}
	// v16 (BOOP-36) creates the `platform_admins` table: the
	// store-backed allow list the admin SSO flow (BOOP-36)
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
	// BOOP-25's BOOP_PLATFORM_ADMIN_IDS env list stays the
	// claim-stamp source for the tenant boop_session JWTs;
	// this table is the admin-SSO surface's source of truth.
	// Precedence is documented in docs/secrets.md.
	if v < 16 {
		if err := applyBlock(ctx, db, 16, "migrateV16", migrateV16); err != nil {
			return fmt.Errorf("migration 16: %w", err)
		}
		v = 16
	}
	// v17 (BOOP-43) marks tenant offboarding on the tenants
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
		if err := applyBlock(ctx, db, 17, "migrateV17", migrateV17); err != nil {
			return fmt.Errorf("migration 17: %w", err)
		}
		v = 17
	}
	// v18 (BOOP-44) creates the feature_flags table: the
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
		if err := applyBlock(ctx, db, 18, "migrateV18", migrateV18); err != nil {
			return fmt.Errorf("migration 18: %w", err)
		}
		v = 18
	}

	// v19 (BOOP-40): the tenant_secrets table — per-tenant
	// non-config secrets (kind-scoped, today only
	// `openrouter`), KMS-envelope encrypted by the handler
	// before the store ever sees the bytes. The store layer
	// stays crypto-free (see internal/kms): enc is opaque
	// []byte, and the fingerprint column is the short hash
	// the UI renders instead of the value.
	//
	//   kind        TEXT — the secret's slot (openrouter);
	//         PK'd with tenant_id so one secret per slot.
	//   enc         BYTEA — the KMS envelope ciphertext.
	//   fingerprint TEXT — sha256(plaintext)[:12] hex; the
	//         only thing the GET endpoint returns.
	//   rotated_at TIMESTAMPTZ — RFC3339Nano stamp of the last PUT.
	//   updated_by  TEXT — the actor ("github:<id>") of the
	//         last PUT; surfaced on the secrets screen.
	if v < 19 {
		if err := applyBlock(ctx, db, 19, "migrateV19", migrateV19); err != nil {
			return fmt.Errorf("migration 19: %w", err)
		}
		v = 19
	}
	// v20 (BOOP-46): tenants.allowed_cli_client_ids — the
	// per-tenant CLI allow-list the /auth/tenant/<slug>/
	// cli-callback flow checks before minting a session.
	// The ticket's `text[]` is the Postgres spelling; on
	// SQLite the column is a JSON array TEXT (the same
	// convention tenant_config uses for allowed_repos), and
	// BOOP-47 ports it to a real text[] unchanged.
	//
	// Backfill: every existing tenant gets ["boop-cli"] so
	// already-onboarded tenants can use the CLI without
	// re-onboarding (the column is allow-list semantics —
	// the well-known public client id, not a secret).
	if v < 20 {
		if err := applyBlock(ctx, db, 20, "migrateV20", migrateV20); err != nil {
			return fmt.Errorf("migration 20: %w", err)
		}
		v = 20
	}
	// v21 (BOOP-48): persona ownership moves to the DB.
	// personas carries the platform-authored voices (body
	// JSONB with addendum_slots + hard/soft rules; tier_min
	// pre-gates 292's full ladder); tenant_config gains
	// persona_id (nullable, resolver falls back to direct)
	// and persona_addendum (JSONB, RFC-7396-validated object,
	// GIN-indexed for the admin keyword search, notes capped
	// at 2kB by CHECK). The data migration folds every
	// legacy persona blob into persona_addendum.notes so
	// tenant-side customization survives the cutover.
	if v < 21 {
		if err := applyBlock(ctx, db, 21, "migrateV21", migrateV21); err != nil {
			return fmt.Errorf("migration 21: %w", err)
		}
		v = 21
	}
	// v22 (BOOP-49): the skills table — the catalog moves
	// from code to the DB (D0's re-scope: seeded from the
	// generated skill index, not a hand-written fixture) —
	// plus tier_skill_quotas, the per-tier dispatch ceiling
	// (3/5/8/12) that turns the pricing ladder into a
	// feature. Review caps stay with BOOP-10/BOOP-21; this
	// table owns only the skills-per-review ceiling.
	if v < 22 {
		if err := applyBlock(ctx, db, 22, "migrateV22", migrateV22); err != nil {
			return fmt.Errorf("migration 22: %w", err)
		}
		v = 22
	}
	// v23 (BOOP-96): the prior-findings classification becomes a column, and
	// rejected findings learn which stage killed them.
	//
	// prior_findings is the recall-and-action half of review effectiveness.
	// The runner's classifyPriorFindings computed it and threw it away —
	// it reached prior-findings.json in the LOCAL bundle only, so a
	// retrospective in production could not see it at all.
	//
	// finding_id is deliberately NOT a FK to findings.id. It names a
	// finding from a *prior* run, which may itself have been pruned; a FK
	// would make the write fail on any retention edge. ON DELETE CASCADE
	// from runs gives the 365-day retention sweep these rows for free.
	//
	// findings.reject_stage is the join key the free-text rejected_reason
	// never was: `posted=false` conflates kill-filter, validator, and
	// re-gate deaths, and the only discriminator was a prose prefix.
	// rejected_reason STAYS — a retrospective quotes it verbatim.
	if v < 23 {
		if err := applyBlock(ctx, db, 23, "migrateV23", migrateV23); err != nil {
			return fmt.Errorf("migration 23: %w", err)
		}
		v = 23
	}
	// v24 (BOOP-97): the validator's per-finding verdict and reason.
	//
	// Without these, "the validator confirmed this finding, and here is
	// why" and "the validator was unavailable, so everything was confirmed
	// by default" are the same row. The second case is MORE common than it
	// looks: any validator failure returns every finding confirmed with the
	// fallback reason (validate.ts:162), and nothing in the data recorded
	// that the confirmation was earned.
	//
	// validator_verdict is the enum a retrospective filters on, so it does
	// not have to parse prose to find the fail-forward cases.
	if v < 24 {
		if err := applyBlock(ctx, db, 24, "migrateV24", migrateV24); err != nil {
			return fmt.Errorf("migration 24: %w", err)
		}
		v = 24
	}
	// v25–v27 (BOOP-98): the retrospective tables. retrospectives is the unit
	// of dispatch (one row per analysed run), retrospective_observations is
	// what the analyzer produced, and retro_themes is the rollup that turns
	// 41 prose reports into one countable claim.
	//
	// All three carry CHECK constraints on their closed vocabularies. They
	// are the schema's only defence against a bad stratum or severity
	// silently poisoning the rollup, which is why they live here rather
	// than only in Go.
	if v < 25 {
		if err := applyBlock(ctx, db, 25, "migrateV25", migrateV25); err != nil {
			return fmt.Errorf("migration 25: %w", err)
		}
		v = 25
	}
	if v < 26 {
		if err := applyBlock(ctx, db, 26, "migrateV26", migrateV26); err != nil {
			return fmt.Errorf("migration 26: %w", err)
		}
		v = 26
	}
	if v < 27 {
		if err := applyBlock(ctx, db, 27, "migrateV27", migrateV27); err != nil {
			return fmt.Errorf("migration 27: %w", err)
		}
		v = 27
	}
	// v28 (BOOP-119) promotes `tracked_prs` to `prs` and widens
	// it. The table was already keyed by PR, already survived
	// PruneRuns (which deletes only from `runs`), and was
	// referenced by nothing outside the receiver, so promoting
	// the existing table is narrower than adding a second one
	// beside it.
	//
	// The rename is catalog-only in Postgres: no table rewrite,
	// no lock beyond the catalog, every row preserved. It is
	// still a rename rather than a new table because the
	// alternative duplicates an entity that already works.
	//
	//   body / draft / mergeable / mergeable_state /
	//   additions / deletions / changed_files / commits /
	//   review_comments / labels / requested_reviewers /
	//   author_association — the GitHub facts a PR detail
	//       header reads, which `tracked_prs` did not carry.
	//   merged_at / closed_at — the lifecycle timestamps
	//       `state` alone cannot order.
	//   github_updated_at — the upstream `updated_at`, so the
	//       tenant can tell "stale row" from "unchanged PR".
	//   first_reviewed_at — when Boop first reviewed the PR,
	//       stamped by the review pipeline (BOOP-123/BOOP-124),
	//       which is why it is not derived from `runs` here.
	//
	// Every new column is nullable with no default: they are
	// populated by a GitHub fetch (BOOP-122), so NULL means
	// "not fetched yet" and a default would claim a value
	// nobody observed.
	if v < 28 {
		if err := applyBlock(ctx, db, 28, "migrateV28", migrateV28); err != nil {
			return fmt.Errorf("migration 28: %w", err)
		}
		v = 28
	}
	// v29 (BOOP-120) creates the two PR-scoped tables that are
	// NOT cascaded from `runs`: pr_findings and pr_summaries.
	// `findings` is per-run with ON DELETE CASCADE, so the whole
	// history of a long-lived PR evaporates at the 365-day
	// sweep; these two tables carry the PR's finding lifecycle
	// and its run summaries past that sweep instead.
	//
	//   pr_findings — one row per (PR, fingerprint). The
	//       fingerprint is the candidate match key; BOOP-123's
	//       classifier verdict is what moves `state`. Columns:
	//       the finding facts as last reported, the state
	//       machine (open | resolved | not-verifiable), the
	//       first/last-seen and resolution anchors (run ids,
	//       deliberately NOT FKs — retention prunes runs, and
	//       an FK would turn that into a write failure, the
	//       same reason prior_findings.finding_id has none),
	//       and the GitHub thread-resolution bookkeeping
	//       consumed by BOOP-125.
	//   pr_summaries — one row per run that produced a
	//       structured summary, PK run_id. Content columns are
	//       the artifact's parsed shape; s3_key points at the
	//       full artifact. run_id is deliberately not a FK for
	//       the same retention reason.
	//
	// Both composite-FK to `prs` with ON DELETE CASCADE: a PR
	// row only disappears when its tenant is offboarded, and
	// offboarding must take the PR-scoped rows with it rather
	// than be blocked by them.
	if v < 29 {
		if err := applyBlock(ctx, db, 29, "migrateV29", migrateV29); err != nil {
			return fmt.Errorf("migration 29: %w", err)
		}
		v = 29
	}
	// v30 (BOOP-121) links runs to prs: the composite FK over
	// the four key columns runs already carries, plus the index
	// the EnsurePR lookup and the PR's run history read.
	//
	// The FK is added NOT VALID and never validated. A
	// composite FK defaults to MATCH SIMPLE: if any referencing
	// column is NULL the constraint is satisfied without
	// checking, and runs.tenant_id is NULL for the legacy
	// single-tenant tail — so VALIDATE would pass on exactly
	// the rows it cannot check while holding a long migration
	// transaction. Unvalidated still enforces every new insert
	// and update, which is the entire requirement; the legacy
	// tail is covered by RepairMissingPRs in the retention tick
	// (BOOP-120), not by validation.
	//
	// No ON DELETE clause (NO ACTION, the default): a prs row
	// referenced by a live run must not be deletable, and the
	// one path that deletes prs rows — tenant offboarding,
	// which cascades both runs and prs from tenants — was
	// verified empirically to process the whole cascade tree
	// before the NO ACTION checks fire, in both FK creation
	// orders. CASCADE here would be wrong: PruneRuns deletes
	// only runs, and a prs row must survive every prune.
	if v < 30 {
		if err := applyBlock(ctx, db, 30, "migrateV30", migrateV30); err != nil {
			return fmt.Errorf("migration 30: %w", err)
		}
		v = 30
	}
	// v31 (BOOP-134) creates `run_stats`, the per-run
	// analysis-conditions row the runner POSTs at end-of-run.
	// Renumbered after the landed PR-entity migrations
	// (BOOP-119..121); see the v31 block below.
	if v < 31 {
		if err := applyBlock(ctx, db, 31, "migrateV31", migrateV31); err != nil {
			return fmt.Errorf("migration 31: %w", err)
		}
		v = 31
	}
	// v32 (BOOP-143) adds the cancel-request columns. The
	// cancel handler records the request; the reconciler owns
	// the status transition. Renumbered after the landed
	// PR-entity migrations; see the v32 block below.
	if v < 32 {
		if err := applyBlock(ctx, db, 32, "migrateV32", migrateV32); err != nil {
			return fmt.Errorf("migration 32: %w", err)
		}
		v = 32
	}
	// v33 (BOOP-49): the pr_type_experts table — the PR-type →
	// default-skill-pool map moves from the runner's static
	// PR_TYPE_DEFAULT_POOLS to a seeded, admin-overridable store
	// table. Seeded at boot from the embedded fixture
	// (SeedPRTypeExperts, ON CONFLICT DO NOTHING); threaded to the
	// Job as BOOP_PR_TYPE_EXPERTS_JSON so the classifier's
	// per-type fallback is DB-driven.
	if v < 33 {
		if err := applyBlock(ctx, db, 33, "migrateV33", migrateV33); err != nil {
			return fmt.Errorf("migration 33: %w", err)
		}
		v = 33
	}
	// v34 (BOOP-341) normalizes tenant_config.custom_skills to
	// the v2 lens entry shape ({name, prompt} + optional
	// model/temperature, unknown keys rejected, prompt required).
	// The validator tightens with it, and a PATCH replaces the
	// whole array (RFC 7396 on an array target), so a stored row
	// holding an entry the new validator rejects would lock that
	// tenant out of every later edit. Normalizing first means the
	// stricter rules apply to writes only. See the v34 block below.
	//
	// v35 (BOOP-299): the repo_learnings table — the durable,
	// repo-scoped knowledge document the runner reads at the top
	// of a review (as a heading TOC, never the body) and rewrites
	// in place during the end-of-run reflection turn. One row per
	// (tenant, owner, repo); it outlives every PR, so unlike
	// pr_findings it FKs to tenants rather than to prs.
	//
	// `revision` is the optimistic-concurrency token, not a
	// counter for its own sake: two reviews of the same repo can
	// finish their reflection turns concurrently, and without it
	// the slower write silently discards the faster one's
	// curation. UpsertRepoLearnings takes the revision the runner
	// read and 409s on a mismatch, so the loser keeps the winner's
	// document instead of overwriting it.
	if v < 34 {
		if err := applyBlock(ctx, db, 34, "migrateV34", migrateV34); err != nil {
			return fmt.Errorf("migration 34: %w", err)
		}
		v = 34
	}
	// v35 (BOOP-299): repo_learnings. See the v35 block above for the
	// table's rationale. Landed after BOOP-341's v34, so the numbering
	// moved rather than the content.
	if v < 35 {
		if err := applyBlock(ctx, db, 35, "migrateV35", migrateV35); err != nil {
			return fmt.Errorf("migration 35: %w", err)
		}
		v = 35
	}
	// v36 (BOOP-354) adds feature_flag_repo_overrides: a repo
	// may carry its own flag decision that OVERRIDES the
	// tenant-wide feature_flags row for that repo. A separate
	// table keeps the additive migration honest — the tenant
	// row and its primary key are untouched, and "no row at
	// repo scope" (inherit) stays distinct from "row present
	// but disabled" (explicit off) without a nullable key that
	// a unique constraint cannot dedupe. See the v36 block below.
	if v < 36 {
		if err := applyBlock(ctx, db, 36, "migrateV36", migrateV36); err != nil {
			return fmt.Errorf("migration 36: %w", err)
		}
		v = 36
	}
	// v37 (BOOP-301) adds pr_findings.finding_key: the line-independent
	// identity (lens | path | normalized snippet). Additive by design —
	// landed rows keep their v1 fingerprint, the new column is nullable,
	// and a live report that matches a legacy row backfills it lazily.
	// See the v37 block below.
	if v < 37 {
		if err := applyBlock(ctx, db, 37, "migrateV37", migrateV37); err != nil {
			return fmt.Errorf("migration 37: %w", err)
		}
		v = 37
	}
	// v38 (BOOP-317) records the adversary pass's verdict and reason on
	// the per-run findings row, so a retrospective can filter the second
	// opinion instead of parsing rationale prose. Additive and nullable;
	// rows from older runners keep NULL.
	if v < 38 {
		if err := applyBlock(ctx, db, 38, "migrateV38", migrateV38); err != nil {
			return fmt.Errorf("migration 38: %w", err)
		}
		v = 38
	}
	// v39 (BOOP-324) creates the mined_rules table: rules
	// extracted from applied fixes across a tenant's repositories.
	// One row per rule, tenant-scoped, so a rule mined in repo A
	// can be applied in repo B. The rule body is the markdown
	// the runner injects as a lens; source_prs is the JSON array
	// of PRs the rule was derived from; confidence is the
	// miner's self-reported score (0.0-1.0). A rule with
	// approved=false is a candidate awaiting human review
	// (BOOP-324 decision: mined rules require approval).
	if v < 39 {
		if err := applyBlock(ctx, db, 39, "migrateV39", migrateV39); err != nil {
			return fmt.Errorf("migration 39: %w", err)
		}
		v = 39
	}
	// v40 (BOOP-325) creates the relevance_provenance table: the
	// "team accepted/rejected before" signal. One row per
	// (tenant, finding_key) recording the team's prior verdict on
	// a semantically identical finding. The finding_key is the
	// line-independent identity from BOOP-301 (lens | path |
	// normalized snippet). verdict is 'accepted' | 'rejected' |
	// 'revised'; the finding_facts JSON stores the headline and
	// rationale at decision time so a future reviewer can see what
	// the team saw. This table is the substrate for the
	// "previously addressed" nudge in the validator and the
	// addressed-detection learning loop (BOOP-318).
	if v < 40 {
		if err := applyBlock(ctx, db, 40, "migrateV40", migrateV40); err != nil {
			return fmt.Errorf("migration 40: %w", err)
		}
		v = 40
	}
	// v41 (BOOP-326) creates the risk_areas table: locations in
	// the codebase where merged bugs were patched. One row per
	// (tenant, owner, repo, path, line_range) recording that a
	// bug was fixed here. The fixing_pr is the PR that landed the
	// fix; bug_kind is a closed vocabulary (memory-safety,
	// concurrency, linkage, logic, security, performance, other)
	// matching the protected-subject veto in BOOP-310. severity_at_fix
	// is the finding severity that triggered the fix (blocking |
	// follow-up | optional | info). This table feeds the "risk
	// area" lens the runner can dispatch when a new change touches
	// a known bug location.
	if v < 41 {
		if err := applyBlock(ctx, db, 41, "migrateV41", migrateV41); err != nil {
			return fmt.Errorf("migration 41: %w", err)
		}
		v = 41
	}
	// v42 (BOOP-329) adds the review_depth column to run_stats:
	// the depth tier the run was reviewed at (base | plus | apex).
	// NULL means the runner never reported one — every run before
	// BOOP-329, and any run whose stats POST failed. Absence is
	// information, so there is no backfill and no default: the
	// pricing surfaces read NULL as "this run predates the depth
	// ladder".
	if v < 42 {
		if err := applyBlock(ctx, db, 42, "migrateV42", migrateV42); err != nil {
			return fmt.Errorf("migration 42: %w", err)
		}
		v = 42
	}
	// BOOP-370: the durable workflow stage state. The GitHub
	// status comment carries the passed-stage list in a hidden
	// marker, but a status-comment PATCH is best-effort: a pod
	// death between two PATCHes loses the state of the stages
	// that already passed. This table is the source of truth the
	// runner reads back on resume.
	if v < 43 {
		if err := applyBlock(ctx, db, 43, "migrateV43", migrateV43); err != nil {
			return fmt.Errorf("migration 43: %w", err)
		}
		v = 43
	}
	// BOOP-370: the durable state has to record a stage that is
	// still in flight, because the retry budget belongs to a stage
	// that has not passed yet.
	if v < 44 {
		if err := applyBlock(ctx, db, 44, "migrateV44", migrateV44); err != nil {
			return fmt.Errorf("migration 44: %w", err)
		}
		v = 44
	}
	// BOOP-372: the stage becomes an observable entity.
	if v < 45 {
		if err := applyBlock(ctx, db, 45, "migrateV45", migrateV45); err != nil {
			return fmt.Errorf("migration 45: %w", err)
		}
		v = 45

	}
	// v46 (BOOP-303) adds pr_pending_reviews: the coalesced mid-run
	// push. A synchronize that arrives while a review Job is active
	// records the newest head SHA here instead of starting a second
	// Job; the terminal path consumes it once, after the in-flight
	// run exits. One row per PR, so a burst of pushes collapses to
	// the last SHA. See the v46 block below.
	if v < 46 {
		if err := applyBlock(ctx, db, 46, "migrateV46", migrateV46); err != nil {
			return fmt.Errorf("migration 46: %w", err)
		}
		v = 46
	}
	// v47 (BOOP-318) adds the addressed-detection counters to
	// pr_findings. A re-review that classifies a finding as fixed bumps
	// addressed_count; still-open bumps ignored_count. The aggregate is per
	// (tenant, lens): a type the team repeatedly leaves unaddressed is
	// deprioritized in later reviews, unless hard_category marks it as
	// security / crash / data-loss. Existing rows start at zero; the
	// migration backfills hard_category for rows the current predicate
	// already recognizes, and the next classifications fill the counters.
	// See the v47 block below.
	if v < 47 {
		if err := applyBlock(ctx, db, 47, "migrateV47", migrateV47); err != nil {
			return fmt.Errorf("migration 47: %w", err)
		}
		v = 47
	}
	// BOOP-431: preserve the verbatim snippet for re-review anchoring.
	// Existing rows remain NULL; the one-way finding key cannot recover it.
	if v < 48 {
		if err := applyBlock(ctx, db, 48, "migrateV48", migrateV48); err != nil {
			return fmt.Errorf("migration 48: %w", err)
		}
		v = 48
	}
	// BOOP-439: retain the runner's prospective non-issue stamp.
	if v < 49 {
		if err := applyBlock(ctx, db, 49, "migrateV49", migrateV49); err != nil {
			return fmt.Errorf("migration 49: %w", err)
		}
		v = 49
	}
	// v50 gives a provisioning row an age. The init Job is discarded
	// by its TTLSecondsAfterFinished an hour after it finishes, so
	// "no init Job exists" is not on its own evidence that onboarding
	// failed — and the row's state alone cannot tell a slow onboarding
	// from a wedged one. The reconciler compares this timestamp
	// against its grace. See the v50 block below.
	if v < 50 {
		if err := applyBlock(ctx, db, 50, "migrateV50", migrateV50); err != nil {
			return fmt.Errorf("migration 50: %w", err)
		}
		v = 50
	}
	// BOOP-468: the docs pool now leads with the doc-accuracy lens.
	// The seed is insert-only (`ON CONFLICT (pr_type) DO NOTHING`), so a
	// database seeded before the lens landed keeps the pre-fix pool and
	// docs PRs stay on the code-style fallback — the exact symptom the
	// bench run surfaced. This migration rewrites that one row only
	// while it still byte-matches the old seed, so a pool an operator
	// PATCHed by hand is left alone.
	if v < 51 {
		if err := applyBlock(ctx, db, 51, "migrateV51", migrateV51); err != nil {
			return fmt.Errorf("migration 51: %w", err)
		}
		v = 51
	}
	// BOOP-442: a retrospective whose Job submission failed is retryable.
	// The sampler wrote the row before it called K8s, so a transient KMS or
	// store failure left a `failed` row that UNIQUE (run_id) then skipped on
	// every later tick. submit_attempts carries the retry budget and
	// retry_after marks a failure the receiver can retry; both are written
	// before the side effect, so a crash cannot hand the row a fresh budget.
	// Existing rows keep attempts = 0 and retry_after NULL, which means
	// nothing that failed before this migration is retried.
	if v < 52 {
		if err := applyBlock(ctx, db, 52, "migrateV52", migrateV52); err != nil {
			return fmt.Errorf("migration 52: %w", err)
		}
		v = 52
	}
	// v53 stores metadata-only execution events, ordered within each run.
	if v < 53 {
		if err := applyBlock(ctx, db, 53, "migrateV53", migrateV53); err != nil {
			return fmt.Errorf("migration 53: %w", err)
		}
		v = 53
	}
	// BOOP-469: the performance lens joins the feature, refactor and
	// infra pools. The seed is insert-only (`ON CONFLICT (pr_type) DO
	// NOTHING`), so a database seeded before the lens keeps the old
	// pools and those types' fallback panels stay on the old lenses.
	// This migration rewrites the three rows only while they still
	// byte-match the old seed, so an operator-patched pool is left
	// alone.
	if v < 54 {
		if err := applyBlock(ctx, db, 54, "migrateV54", migrateV54); err != nil {
			return fmt.Errorf("migration 54: %w", err)
		}
		v = 54
	}
	// Tenant-owned model provider profiles (review + classification).
	// Secrets are KMS-sealed; the table carries only the ciphertext and
	// a fingerprint, the same posture as tenant_secrets. The KMS
	// backfill and the noop boot check cover api_key_enc (see
	// internal/kms/backfill.go).
	if v < 55 {
		if err := applyBlock(ctx, db, 55, "migrateV55", migrateV55); err != nil {
			return fmt.Errorf("migration 55: %w", err)
		}
		v = 55
	}
	// #1003: content-addressed review inputs. The freeze boundary records
	// one canonical input manifest and one resolved-configuration manifest
	// per run, each identified by its SHA-256 and carrying the read-back
	// verification result. The same migration adds the model-call and
	// tool-call ledgers, whose rows keep an explicit missing-bytes flag so
	// a failed artifact upload is never mistaken for a recorded call.
	if v < 56 {
		if err := applyBlock(ctx, db, 56, "migrateV56", migrateV56); err != nil {
			return fmt.Errorf("migration 56: %w", err)
		}
		v = 56
	}
	// #1005: immutable review attempts and append-only stage events. An
	// attempt pins the input, configuration and code digests a pipeline
	// execution is allowed to resume. The stage events are the append-only
	// record; run_stage_state is their projection, so BOOP-370's read path
	// keeps its shape and BOOP-373's attempt counts still travel with it.
	if v < 57 {
		if err := applyBlock(ctx, db, 57, "migrateV57", migrateV57); err != nil {
			return fmt.Errorf("migration 57: %w", err)
		}
		v = 57
	}
	// #1006: compare live review attempts on the same frozen inputs. An
	// attempt now names its source attempt and the provider/model that
	// executed it. The attempt-findings table snapshots a finished
	// attempt's findings before the findings table is replaced by the
	// next attempt, and run_attempt_comparisons stores the runner's
	// per-finding A/B report.
	if v < 58 {
		if err := applyBlock(ctx, db, 58, "migrateV58", migrateV58); err != nil {
			return fmt.Errorf("migration 58: %w", err)
		}
		v = 58
	}
	// #1007: the blob-retention ledger. One row per indexed artifact,
	// independent of `runs` so the sweep can still find a locked object
	// after the run row is pruned, and a tombstone is what remains after
	// the object is deleted.
	if v < 59 {
		if err := applyBlock(ctx, db, 59, "migrateV59", migrateV59); err != nil {
			return fmt.Errorf("migration 59: %w", err)
		}
		v = 59
	}
	// #1007 review: v59 is already applied on databases that ran the
	// earlier build of this branch. The retry columns and the reordered
	// due index belong in a new block so those installations upgrade
	// instead of hitting undefined-column errors. `migrateV59` keeps its
	// original shape; never edit a landed block.
	if v < 60 {
		if err := applyBlock(ctx, db, 60, "migrateV60", migrateV60); err != nil {
			return fmt.Errorf("migration 60: %w", err)
		}
		v = 60
	}
	// BOOP-532: the frozen-input digests are indexed, so a run can be
	// found by its inputs. A content address is a lookup key, and a
	// lookup key without an index is a table scan.
	if v < 61 {
		if err := applyBlock(ctx, db, 61, "migrateV61", migrateV61); err != nil {
			return fmt.Errorf("migration 61: %w", err)
		}
		v = 61
	}
	// BOOP-538: the runner profiles. The profile schema and one
	// profile, without waiting for the credential questions.
	if v < 62 {
		if err := applyBlock(ctx, db, 62, "migrateV62", migrateV62); err != nil {
			return fmt.Errorf("migration 62: %w", err)
		}
		v = 62
	}
	// BOOP-522: the run identity's columns. The workflow id, the
	// facet and the attempt number.
	if v < 63 {
		if err := applyBlock(ctx, db, 63, "migrateV63", migrateV63); err != nil {
			return fmt.Errorf("migration 63: %w", err)
		}
		v = 63
	}
	// BOOP-536: the webhook event log.
	if v < 64 {
		if err := applyBlock(ctx, db, 64, "migrateV64", migrateV64); err != nil {
			return fmt.Errorf("migration 64: %w", err)
		}
		v = 64
	}
	// BOOP-553: the themes.
	if v < 65 {
		if err := applyBlock(ctx, db, 65, "migrateV65", migrateV65); err != nil {
			return fmt.Errorf("migration 65: %w", err)
		}
		v = 65
	}
	// BOOP-539 with BOOP-547: the queued run's feed position.
	if v < 66 {
		if err := applyBlock(ctx, db, 66, "migrateV66", migrateV66); err != nil {
			return fmt.Errorf("migration 66: %w", err)
		}
		v = 66
	}
	// BOOP-564 / BOOP-565: the profiles carry narrowed installation
	// token permissions, and the autofix profile exists. The review
	// row is rewritten from the placeholder 'full' scope to the
	// narrow set; an operator who already tuned the row is left
	// alone. The review-autofix row is additive.
	if v < 67 {
		if err := applyBlock(ctx, db, 67, "migrateV67", migrateV67); err != nil {
			return fmt.Errorf("migration 67: %w", err)
		}
		v = 67
	}
	// BOOP-559: the run names the subject it is about. The pull
	// request becomes one possible anchor rather than the only one,
	// so pr_number becomes nullable. Additive and defaulted: every
	// existing row reads as a PR anchor.
	if v < 68 {
		if err := applyBlock(ctx, db, 68, "migrateV68", migrateV68); err != nil {
			return fmt.Errorf("migration 68: %w", err)
		}
		v = 68
	}
	// BOOP-1369: the concern bundles. The catalog's bundles (a named
	// group of skills that answer one question kind) are seeded into
	// the receiver's bundle tables from the generated bundle seed.
	// Additive: two new tables, no existing row is touched.
	if v < 69 {
		if err := applyBlock(ctx, db, 69, "migrateV69", migrateV69); err != nil {
			return fmt.Errorf("migration 69: %w", err)
		}
		v = 69
	}
	// BOOP-1370: the tier ceiling counts packets, not skills. The
	// stored column is renamed in place; the ladder's numbers are
	// unchanged, so no row is rewritten.
	if v < 70 {
		if err := applyBlock(ctx, db, 70, "migrateV70", migrateV70); err != nil {
			return fmt.Errorf("migration 70: %w", err)
		}
		v = 70
	}
	// BOOP-551: the per-tenant concurrency budget. The column is
	// additive and defaults to 0, which reads as "use the plan's
	// default", so no existing tenant changes behaviour.
	if v < 71 {
		if err := applyBlock(ctx, db, 71, "migrateV71", migrateV71); err != nil {
			return fmt.Errorf("migration 71: %w", err)
		}
		v = 71
	}
	// #1367: stack vector stamp, staleness tracking, and ancestor-delta
	// queueing for stacked PR reviews. Additive with defaults so existing
	// rows read as non-stacked and non-stale.
	if v < 72 {
		if err := applyBlock(ctx, db, 72, "migrateV72", migrateV72); err != nil {
			return fmt.Errorf("migration 72: %w", err)
		}
		v = 72
	}
	// BOOP-562 (#1072): the routing table mapping GitHub webhook event
	// types to runner profiles, seeded with platform defaults derived
	// from the receiver's canonical event switch.
	if v < 73 {
		if err := applyBlock(ctx, db, 73, "migrateV73", migrateV73); err != nil {
			return fmt.Errorf("migration 73: %w", err)
		}
		v = 73
	}
	// BOOP-534 (#1044): two-dimension PR review verdicts keyed by
	// (run_id, attempt). Captures ticket-completion and
	// code-correctness outcomes, scores, thresholds, missing reasons,
	// and the frozen linked GitHub issue digest.
	if v < 74 {
		if err := applyBlock(ctx, db, 74, "migrateV74", migrateV74); err != nil {
			return fmt.Errorf("migration 74: %w", err)
		}
		v = 74
	}
	// BOOP-560 (#1070): first-class tickets and append-only adoption history.
	if v < 75 {
		if err := applyBlock(ctx, db, 75, "migrateV75", migrateV75); err != nil {
			return fmt.Errorf("migration 75: %w", err)
		}
		v = 75
	}
	// BOOP-561 (#1071): typed link graph edges between tickets, pull requests,
	// commits, and review runs.
	if v < 76 {
		if err := applyBlock(ctx, db, 76, "migrateV76", migrateV76); err != nil {
			return fmt.Errorf("migration 76: %w", err)
		}
		v = 76
	}
	// BOOP-571 (#1081): seed the triage runner profile, enable the untouched
	// platform default issues -> triage routing row, and create
	// ticket_triage_verdicts for durable machine-readable triage outcomes.
	if v < 77 {
		if err := applyBlock(ctx, db, 77, "migrateV77", migrateV77); err != nil {
			return fmt.Errorf("migration 77: %w", err)
		}
		v = 77
	}
	// BOOP-551 (#1061): initiatives, goals, and per-goal acceptance criteria.
	if v < 78 {
		if err := applyBlock(ctx, db, 78, "migrateV78", migrateV78); err != nil {
			return fmt.Errorf("migration 78: %w", err)
		}
		v = 78
	}
	// BOOP-572 (#1082): seed the planning runner profile and create plans
	// and plan_items for durable theme-grouped development plans.
	if v < 79 {
		if err := applyBlock(ctx, db, 79, "migrateV79", migrateV79); err != nil {
			return fmt.Errorf("migration 79: %w", err)
		}
		v = 79
	}
	// BOOP-573 (#1083): seed the coding runner profile, add the per-plan
	// coding cost cap and accumulated coding cost to plans, and extend the
	// edges vocabularies with the plan_item node type and the
	// plan_item_has_pr kind.
	if v < 80 {
		if err := applyBlock(ctx, db, 80, "migrateV80", migrateV80); err != nil {
			return fmt.Errorf("migration 80: %w", err)
		}
		v = 80
	}
	// BOOP-574 (#1084): seed the coding foreman profile, add the plan
	// approval recording and the halted plan status, and add the merge
	// records table (the receiver half of BOOP-556).
	if v < 81 {
		if err := applyBlock(ctx, db, 81, "migrateV81", migrateV81); err != nil {
			return fmt.Errorf("migration 81: %w", err)
		}
		v = 81
	}
	// BOOP-575 (#1085): seed the learning runner profile, create the
	// knowledge entries table, and route push events to learning.
	if v < 82 {
		if err := applyBlock(ctx, db, 82, "migrateV82", migrateV82); err != nil {
			return fmt.Errorf("migration 82: %w", err)
		}
		v = 82
	}
	// #461: the flat no-seat ladder. Adds the per-tenant
	// price override (the solo grandfather lock) and remaps
	// plan values; see migrateV83.
	if v < 83 {
		if err := applyBlock(ctx, db, 83, "migrateV83", migrateV83); err != nil {
			return fmt.Errorf("migration 83: %w", err)
		}
		v = 83
	}
	// #464: the stored BYOK/platform billing choice; see
	// migrateV84.
	if v < 84 {
		if err := applyBlock(ctx, db, 84, "migrateV84", migrateV84); err != nil {
			return fmt.Errorf("migration 84: %w", err)
		}
		v = 84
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
func migrateV1(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v1")
	m.createTable(`CREATE TABLE IF NOT EXISTS runs (
			id              TEXT PRIMARY KEY,
			owner           TEXT NOT NULL,
			repo            TEXT NOT NULL,
			pr_number       BIGINT NOT NULL,
			commit_sha      TEXT NOT NULL,
			base_ref        TEXT,
			review_number   BIGINT NOT NULL DEFAULT 1,
			reason          TEXT,
			installation_id BIGINT,
			status          TEXT NOT NULL,
			started_at TIMESTAMPTZ NOT NULL,
			ended_at TIMESTAMPTZ,
			duration_ms     BIGINT,
			error           TEXT,
			created_at TIMESTAMPTZ NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL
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
			input_tokens        BIGINT NOT NULL DEFAULT 0,
			output_tokens       BIGINT NOT NULL DEFAULT 0,
			reasoning_tokens    BIGINT NOT NULL DEFAULT 0,
			cache_read_tokens   BIGINT NOT NULL DEFAULT 0,
			cache_write_tokens  BIGINT NOT NULL DEFAULT 0,
			cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0,
			step_count          BIGINT NOT NULL DEFAULT 0,
			recorded_at TIMESTAMPTZ NOT NULL
		)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS installations (
			id                BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			account_login     TEXT NOT NULL,
			account_type      TEXT NOT NULL,
			repository_selection TEXT,
			installed_at TIMESTAMPTZ,
			fetched_at TIMESTAMPTZ NOT NULL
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
func migrateV2(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v2")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stages (
			id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			stage       TEXT NOT NULL,
			started_at TIMESTAMPTZ NOT NULL,
			ended_at TIMESTAMPTZ,
			duration_ms BIGINT,
			meta        TEXT,
			UNIQUE(run_id, stage)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stages_run_id ON run_stages(run_id)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS refunds (
			id           BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			run_id       TEXT,
			lens         TEXT,
			tokens       BIGINT,
			refunded_at TIMESTAMPTZ NOT NULL,
			refunded_by  TEXT NOT NULL
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_refunds_run_id ON refunds(run_id)`)
	// installations needs to exist before its ALTERs run;
	// v1 created it so this is fine for the in-place
	// upgrade path. A fresh install also has it from v1.
	m.addColumn("runs", "failure_class", "TEXT")
	m.addColumn("runs", "last_heartbeat_at", "TEXT")
	m.addColumn("installations", "paused", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("installations", "lens_opt_out", "JSONB NOT NULL DEFAULT '[]'::jsonb")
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
// given column. Postgres has no portable ADD COLUMN IF NOT
// EXISTS in the database/sql path, so the idempotent path
// stays a catalog check — information_schema replaces
// SQLite's PRAGMA table_info (BOOP-47). Works against the
// pool or the migration transaction.
func hasColumn(ctx context.Context, db execer, table, col string) (bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT COUNT(*) FROM information_schema.columns
		 WHERE table_schema = current_schema()
		   AND table_name  = $1
		   AND column_name = $2`, table, col)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return false, rows.Err()
	}
	var n int
	if err := rows.Scan(&n); err != nil {
		return false, err
	}
	return n > 0, rows.Err()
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
func migrateV3(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v3")
	m.createTable(`CREATE TABLE IF NOT EXISTS lens_telemetry (
			id                BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			lens              TEXT NOT NULL,
			model             TEXT,
			provider          TEXT,
			input_tokens      BIGINT NOT NULL DEFAULT 0,
			output_tokens     BIGINT NOT NULL DEFAULT 0,
			reasoning_tokens  BIGINT NOT NULL DEFAULT 0,
			cache_read_tokens BIGINT NOT NULL DEFAULT 0,
			cache_write_tokens BIGINT NOT NULL DEFAULT 0,
			cost_usd          DOUBLE PRECISION NOT NULL DEFAULT 0,
			step_count        BIGINT NOT NULL DEFAULT 0,
			recorded_at TIMESTAMPTZ NOT NULL,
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
func migrateV4(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v4")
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
func migrateV5(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v5")
	m.createTable(`CREATE TABLE IF NOT EXISTS audit_events (
			id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			action      TEXT NOT NULL,
			actor       TEXT NOT NULL,
			target_id   TEXT,
			occurred_at TIMESTAMPTZ NOT NULL,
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
//     Boolean as BIGINT per SQLite convention. Default
//     0 (routed).
//   - server_tool_calls_executed /
//     server_tool_calls_requested: always 0 today
//     (no tools), reserved for future tool-using
//     skills. Default 0.
//   - request_id: OpenRouter per-request id for
//     activity-log correlation. Nullable TEXT.
//   - duration_ms: wall-clock SDK call latency
//     (separate from runs.duration_ms which is the
//     whole run). Nullable BIGINT.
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
func migrateV6(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v6")
	m.addColumn("telemetry", "total_tokens", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_prompt_usd", "DOUBLE PRECISION NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_completion_usd", "DOUBLE PRECISION NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "cost_upstream_usd", "DOUBLE PRECISION NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "is_byok", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "server_tool_calls_executed", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "server_tool_calls_requested", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("telemetry", "request_id", "TEXT")
	m.addColumn("telemetry", "duration_ms", "BIGINT")
	m.addColumn("telemetry", "error", "TEXT")
	m.addColumn("telemetry", "error_status_code", "BIGINT")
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
//
//	id              TEXT — stable across re-runs; the runner
//	                       synthesises a hash from
//	                       (lens, path, line, headline).
//	run_id          TEXT — FK to runs.id.
//	lens            TEXT — the lens / expert that produced
//	                       the finding (regression-hunter,
//	                       design-pattern, ...; empty for
//	                       orchestrator-only findings).
//	severity        TEXT — blocking | follow-up | optional
//	                       | info (mirrors the runner's
//	                       Finding type).
//	path            TEXT — nullable; cross-cutting findings
//	                       (architecture, docs) have no
//	                       path.
//	line            BIGINT — nullable; same.
//	headline        TEXT — one-line summary; the
//	                       summary-table cell the narrator
//	                       emits.
//	rationale       TEXT — the body, post-STE.
//	posted          BIGINT — 0 if the kill filter dropped
//	                         the candidate, 1 if the runner
//	                         posted it (inline or in the
//	                         summary). Default 1 because
//	                         pre-existing call sites that
//	                         INSERT a "published" finding
//	                         never think to set this.
//	posted_comment_id BIGINT — nullable; the GitHub
//	                           comment id the inline comment
//	                           landed at. Null for summary-
//	                           only findings.
//	rejected_reason TEXT — nullable; populated when posted=0
//	                       (e.g. "no path:line", "duplicate
//	                       of F3", "rationale under 5
//	                       words"). Empty for published
//	                       findings.
//
// reactions:
//
//	finding_id      TEXT — nullable; FK to findings.id for
//	                       inline reactions, NULL for
//	                       top-level summary reactions.
//	comment_id      BIGINT — GitHub comment id the reaction
//	                         landed on (inline or summary).
//	reactor_login   TEXT — the user who reacted.
//	reaction_type   TEXT — the GitHub reaction content
//	                       (+1, -1, laugh, hooray, heart,
//	                       rocket, eyes, etc.). The
//	                       canonical mapping is in
//	                       reaction_type.go's parseReaction.
//
// bot_findings:
//
//	run_id          TEXT — FK to runs.id.
//	bot             TEXT — "boop" or "enforcer". Open enum
//	                       so a future third bot is a
//	                       one-line addition.
//	pr_sha          TEXT — the head SHA the comment was
//	                       posted against; the reconciler
//	                       only matches (boop, enforcer)
//	                       pairs on the same SHA.
//	path            TEXT — the file the inline comment
//	                       targets.
//	line            BIGINT — the line number.
//	comment_id      BIGINT — GitHub comment id; lets an
//	                         operator click through from
//	                         the dashboard to the comment.
//	finding_id      TEXT — nullable FK to findings.id for
//	                       BoopPr rows (the Enforcer has
//	                       no row in findings; we accept
//	                       the asymmetric FK).
//	similarity_to_partner DOUBLE PRECISION — nullable; reserved for
//	                             Phase-2 embedding-overlap
//	                             scoring. Today's
//	                             reconciler does file:line
//	                             ±5 only and leaves this
//	                             NULL.
//	recorded_at TIMESTAMPTZ — the server clock the row landed.
func migrateV7(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v7")
	// findings carries a synthetic BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY so
	// other tables (reactions, bot_findings) can FK it.
	// The natural key (run_id, id) is preserved as a UNIQUE
	// constraint for the runner's replace-at-end-of-run
	// semantics; the PK is what SQLite's FK machinery
	// references.
	m.createTable(`CREATE TABLE IF NOT EXISTS findings (
			pk              BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			id              TEXT NOT NULL,
			run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			lens            TEXT NOT NULL DEFAULT '',
			severity        TEXT NOT NULL DEFAULT 'info',
			path            TEXT,
			line            BIGINT,
			headline        TEXT NOT NULL DEFAULT '',
			rationale       TEXT NOT NULL DEFAULT '',
			posted          BIGINT NOT NULL DEFAULT 1,
			posted_comment_id BIGINT,
			rejected_reason TEXT,
			recorded_at TIMESTAMPTZ NOT NULL,
			UNIQUE(run_id, id)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_run_id ON findings(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_lens ON findings(lens)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_severity ON findings(severity)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_findings_posted ON findings(posted)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS reactions (
			id            BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			finding_pk    BIGINT REFERENCES findings(pk) ON DELETE SET NULL,
			comment_id    BIGINT NOT NULL,
			reactor_login TEXT NOT NULL,
			reaction_type TEXT NOT NULL,
			received_at TIMESTAMPTZ NOT NULL,
			UNIQUE(comment_id, reactor_login, reaction_type)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_finding_pk ON reactions(finding_pk)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_comment_id ON reactions(comment_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_reactions_reaction_type ON reactions(reaction_type)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS bot_findings (
			id                  BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			bot                 TEXT NOT NULL,
			pr_sha              TEXT NOT NULL,
			path                TEXT NOT NULL,
			line                BIGINT NOT NULL,
			comment_id          BIGINT,
			finding_pk          BIGINT REFERENCES findings(pk) ON DELETE SET NULL,
			similarity_to_partner DOUBLE PRECISION,
			recorded_at TIMESTAMPTZ NOT NULL,
			UNIQUE(bot, run_id, path, line)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_run_id ON bot_findings(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_bot ON bot_findings(bot)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_bot_findings_pr_sha ON bot_findings(pr_sha)`)
	return m.migrationError()
}

// migrateV9 (BOOP-11) adds the user-membership and
// dashboard-token tables. See the v9 block in
// applyMigrations for the rationale; this is the schema
// half.
//
// tenant_memberships:
//
//	tenant_id    TEXT — FK to tenants.id, ON DELETE CASCADE.
//	                     Removing a tenant removes every
//	                     membership row.
//	user_id      BIGINT — GitHub user id.
//	role         TEXT — 'admin' or 'member'.
//	github_login TEXT — last-known login; the dashboard
//	                     renders this instead of the id.
//	avatar_url   TEXT — nullable; GitHub returns null for
//	                     users with no avatar.
//	created_at TIMESTAMPTZ — RFC3339Nano UTC.
//	last_seen_at TIMESTAMPTZ — nullable; stamped on every
//	                     authenticated dashboard request.
//
// tenant_dashboard_tokens:
//
//	tenant_id   TEXT — FK to tenants.id, ON DELETE CASCADE.
//	token_hash  BYTEA — SHA-256 of the raw token, 32 bytes.
//	label       TEXT — operator-friendly name.
//	created_at TIMESTAMPTZ — RFC3339Nano UTC.
//	last_used_at TIMESTAMPTZ — nullable; stamped on every
//	                     successful ValidateDashboardToken.
func migrateV9(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v9")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_memberships (
			tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			user_id      BIGINT NOT NULL,
			role         TEXT NOT NULL,
			github_login TEXT NOT NULL,
			avatar_url   TEXT,
			created_at TIMESTAMPTZ NOT NULL,
			last_seen_at TIMESTAMPTZ,
			PRIMARY KEY (tenant_id, user_id)
		)`)
	// idx_tenant_memberships_user_id is BOOP-25's hot path:
	// the RBAC middleware calls ListMemberships(userID)
	// on every authenticated request. Without the index
	// the lookup is a scan across every membership row
	// in the system.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_memberships_user_id ON tenant_memberships(user_id)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_dashboard_tokens (
			tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			token_hash   BYTEA NOT NULL,
			label        TEXT NOT NULL,
			created_at TIMESTAMPTZ NOT NULL,
			last_used_at TIMESTAMPTZ,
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
//
//	id                          TEXT — slug (e.g. "acme"). PK.
//	display_name                TEXT — human-readable label.
//	plan                        TEXT — solo | power_solo | team
//	                                    | enterprise.
//	github_app_id               BIGINT — the GitHub
//	                                         installation id;
//	                                         BOOP-12 joins
//	                                         installation_id
//	                                         → tenant via
//	                                         this column.
//	github_app_client_id        TEXT — null until the
//	                                     per-tenant onboarding
//	                                     controller (BOOP-23)
//	                                     lands.
//	github_app_client_secret_enc BYTEA — KMS-envelope bytes;
//	                                     null today, BOOP-12
//	                                     writes.
//	webhook_secret_enc          BYTEA — same.
//	openrouter_api_key_enc      BYTEA — null until BOOP-30
//	                                     lets a tenant BYOK
//	                                     their LLM key.
//	openrouter_monthly_budget_usd NUMERIC — soft cap the
//	                                      receiver enforces.
//	daily_review_limit          BIGINT — hard cap; 0 = none.
//	monthly_review_limit        BIGINT — hard cap; 0 = none.
//	priority_class              TEXT — K8s PriorityClass the
//	                                     runner Job uses;
//	                                     BOOP-21 enforces.
//	storage_quota_gb            BIGINT — soft cap the
//	                                     artifact store (BOOP-17)
//	                                     enforces.
//	paused                      BIGINT — 0/1; mirrors
//	                                      installations.paused
//	                                      (210d backfills from
//	                                      there).
//	created_at TIMESTAMPTZ — RFC3339Nano UTC.
//	updated_at TIMESTAMPTZ — RFC3339Nano UTC;
//	                                     helpers stamp this on
//	                                     every UPDATE.
//
// tenant_repos:
//
//	tenant_id        TEXT — FK to tenants.id, ON DELETE
//	                       CASCADE. A tenant being deleted
//	                       removes every row referencing it.
//	owner            TEXT — GitHub owner slug.
//	name             TEXT — GitHub repo slug.
//	Composite PK (tenant_id, owner, name).
//	pvc_name         TEXT — K8s PVC name; null until
//	                         BOOP-14 provisions it.
//	lease_name       TEXT — K8s Lease name; null until
//	                         BOOP-14.
//	default_branch   TEXT — 'main' default; the onboarding
//	                         controller reads this to seed
//	                         the webhook subscription.
//	lfs_enabled      BIGINT — 0/1; the onboarding
//	                         controller flips this on when
//	                         GitHub reports the repo has
//	                         Git LFS objects.
//	onboarding_state TEXT — pending | provisioning | ready
//	                         | stale | failed. Defaults to
//	                         'pending'.
//	last_synced_at TIMESTAMPTZ — RFC3339Nano; null until the
//	                         first sync lands.
//	last_synced_sha  TEXT — short SHA; null until the first
//	                         sync lands.
func migrateV8(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v8")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenants (
			id                          TEXT PRIMARY KEY,
			display_name                TEXT NOT NULL,
			plan                        TEXT NOT NULL,
			github_app_id               BIGINT,
			github_app_client_id        TEXT,
			github_app_client_secret_enc BYTEA,
			webhook_secret_enc          BYTEA,
			openrouter_api_key_enc      BYTEA,
			openrouter_monthly_budget_usd NUMERIC,
			daily_review_limit          BIGINT NOT NULL DEFAULT 0,
			monthly_review_limit        BIGINT NOT NULL DEFAULT 0,
			priority_class              TEXT NOT NULL DEFAULT 'boop-low',
			storage_quota_gb            BIGINT NOT NULL DEFAULT 1,
			paused                      BIGINT NOT NULL DEFAULT 0,
			created_at TIMESTAMPTZ NOT NULL,
			updated_at TIMESTAMPTZ NOT NULL
		)`)
	// idx_tenants_github_app_id is the BOOP-12 hot path:
	// the receiver's webhook handler looks up
	// `tenants` by `installation_id` (GitHub's id) on every
	// delivery. Without the index the lookup is a full scan
	// on every PR webhook.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenants_github_app_id ON tenants(github_app_id)`)
	// idx_tenants_plan feeds BOOP-21's tier-enforcement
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
			lfs_enabled      BIGINT NOT NULL DEFAULT 0,
			onboarding_state TEXT NOT NULL DEFAULT 'pending',
			last_synced_at TIMESTAMPTZ,
			last_synced_sha  TEXT,
			PRIMARY KEY (tenant_id, owner, name)
		)`)
	// idx_tenant_repos_pvc is BOOP-15's hot path: the
	// runner looks up the PVC for a (tenant_id, owner, name)
	// triple. Without the index the lookup is a scan; with
	// it, the B-tree descent matches the PK order.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_repos_pvc ON tenant_repos(pvc_name)`)
	// idx_tenant_repos_state feeds the onboarding
	// controller's poll loop (BOOP-14): "give me every
	// tenant_repo whose onboarding_state = 'pending'".
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_repos_state ON tenant_repos(onboarding_state)`)
	return m.migrationError()
}

// migrateV10 (BOOP-21) adds the `tenant_id` column to
// `runs` and backfills existing rows. The column is
// nullable because not every row will resolve — legacy
// installs predating BOOP-10 have `installation_id`
// values that no tenant maps from. A NULL `tenant_id`
// stays NULL; the daily-cap counter skips it (matching
// the pre-BOOP-21 "no cap" behaviour for legacy
// installs).
//
// The backfill joins `tenants.github_app_id` to
// `runs.installation_id` for the rows that DO match. The
// UPDATE uses `COALESCE(tenant_id, ...)` so re-running
// the migration does not overwrite rows the receiver
// has already populated post-BOOP-21.
//
// idx_runs_tenant_created is the BOOP-21 hot path:
// CountTenantReviewsToday filters by
// (tenant_id, created_at >= midnight_utc). Without
// this index the count is a sequential scan over every
// run row; with the B-tree on (tenant_id, created_at
// DESC) it is O(log n).
func migrateV10(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v10")
	m.addColumn("runs", "tenant_id", "TEXT REFERENCES tenants(id) ON DELETE CASCADE")
	// Backfill. COALESCE keeps future re-runs of this
	// migration idempotent — the second run sees the
	// receiver-populated rows and leaves them alone.
	if _, err := tx.ExecContext(ctx, `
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

// migrateV11 (BOOP-18) creates the artifacts table.
// See the v11 block in applyMigrations for the column
// rationale.
func migrateV11(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v11")
	m.createTable(`CREATE TABLE IF NOT EXISTS artifacts (
			id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
			run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			kind        TEXT NOT NULL,
			s3_key      TEXT NOT NULL,
			size_bytes  BIGINT NOT NULL DEFAULT 0,
			sha256      TEXT NOT NULL DEFAULT '',
			created_at TIMESTAMPTZ NOT NULL,
			uploaded_at TIMESTAMPTZ
		)`)
	m.createIndex(`CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_run_kind_key ON artifacts(run_id, kind, s3_key)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_artifacts_run_kind ON artifacts(run_id, kind)`)
	return m.migrationError()
}

// migrateV12 (BOOP-27) creates the tenant_config table.
// See the v12 block in applyMigrations for the column-by-
// column rationale.
func migrateV12(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v12")
	// jsonb_merge_patch implements RFC 7396 merge-patch —
	// the exact semantics SQLite's json_patch provided for
	// the tenant config merge (BOOP-47). Postgres has no
	// built-in recursive merge-patch (|| is a shallow
	// merge), so the function is defined here, next to the
	// table it serves: null deletes the key, objects merge
	// recursively, everything else replaces.
	m.exec(`CREATE OR REPLACE FUNCTION jsonb_merge_patch(target jsonb, patch jsonb)
		RETURNS jsonb
		LANGUAGE plpgsql
		IMMUTABLE
		AS $fn$
		DECLARE
			k text;
			tv jsonb;
			pv jsonb;
			result jsonb;
		BEGIN
			IF patch IS NULL THEN
				RETURN NULL;
			END IF;
			IF jsonb_typeof(patch) <> 'object' OR target IS NULL OR jsonb_typeof(target) <> 'object' THEN
				RETURN patch;
			END IF;
			result := target;
			FOR k, pv IN SELECT key, value FROM jsonb_each(patch) LOOP
				IF pv = 'null'::jsonb THEN
					result := result - k;
				ELSIF jsonb_typeof(pv) = 'object' THEN
					tv := result -> k;
					IF tv IS NULL OR jsonb_typeof(tv) <> 'object' THEN
						tv := '{}'::jsonb;
					END IF;
					result := jsonb_set(result, ARRAY[k], jsonb_merge_patch(tv, pv));
				ELSE
					result := jsonb_set(result, ARRAY[k], pv);
				END IF;
			END LOOP;
			RETURN result;
		END;
		$fn$;`)
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_config (
			tenant_id        TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
			persona          JSONB NOT NULL DEFAULT '{}'::jsonb,
			models           JSONB NOT NULL DEFAULT '{}'::jsonb,
			default_skill_set JSONB NOT NULL DEFAULT '[]'::jsonb,
			budget           JSONB NOT NULL DEFAULT '{}'::jsonb,
			runner_image     JSONB NOT NULL DEFAULT '{}'::jsonb,
			runner_resources JSONB NOT NULL DEFAULT '{}'::jsonb,
			setup_manifest   JSONB NOT NULL DEFAULT '{}'::jsonb,
			retention        JSONB NOT NULL DEFAULT '{}'::jsonb,
			allowed_repos    JSONB NOT NULL DEFAULT '["*"]'::jsonb,
			custom_skills    JSONB NOT NULL DEFAULT '[]'::jsonb,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_by       TEXT NOT NULL DEFAULT ''
		)`)
	return m.migrationError()
}

// migrateV13 (BOOP-28) creates the review_feedback table.
// See the v13 block in applyMigrations for the column-by-
// column rationale.
func migrateV13(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v13")
	m.createTable(`CREATE TABLE IF NOT EXISTS review_feedback (
			id                   TEXT PRIMARY KEY,
			run_id               TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
			tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			submitted_by_user_id BIGINT NOT NULL,
			rating               BIGINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
			category             TEXT NOT NULL CHECK (category IN ('wrong', 'noisy', 'missed', 'outdated', 'other')),
			comment              TEXT,
			finding_pks          JSONB,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_run ON review_feedback(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_tenant_created ON review_feedback(tenant_id, created_at DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_user_created ON review_feedback(submitted_by_user_id, created_at DESC)`)
	// BOOP-47: GIN on the JSONB feedback columns — the
	// finding-level rollups unpack finding_pks per row.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_review_feedback_pks ON review_feedback USING gin(finding_pks)`)
	return m.migrationError()
}

// migrateV14 (BOOP-29) creates the tracked_prs table.
// See the v14 block in applyMigrations for the column-by-
// column rationale.
func migrateV14(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v14")
	m.createTable(`CREATE TABLE IF NOT EXISTS tracked_prs (
			tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			owner              TEXT NOT NULL,
			repo               TEXT NOT NULL,
			pr_number          BIGINT NOT NULL,
			head_sha           TEXT,
			base_sha           TEXT,
			author_login       TEXT,
			author_user_id     BIGINT,
			title              TEXT,
			state              TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
			last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			last_review_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
			review_status      TEXT NOT NULL DEFAULT 'none' CHECK (review_status IN ('none', 'in_flight', 'reviewed', 'skipped', 'failed')),
			PRIMARY KEY (tenant_id, owner, repo, pr_number)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tracked_prs_tenant_seen ON tracked_prs(tenant_id, last_seen_at DESC)`)
	return m.migrationError()
}

// migrateV15 (BOOP-31) extends the tracked_prs table with
// the "who triggered a review on this PR" attribution. See
// the v15 block in applyMigrations for the rationale; this
// is the schema half. Both columns are nullable and
// indexed for the (tenant_id, triggered_by_user_id,
// last_seen_at DESC) lookup the BOOP-31 on-demand review
// POST + the BOOP-31 runs-list "triggered_by" filter run.
func migrateV15(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v15")
	m.addColumn("tracked_prs", "triggered_by_user_id", "BIGINT")
	m.addColumn("tracked_prs", "triggered_by_login", "TEXT")
	// The "triggered_by" filter joins on
	// (tenant_id, triggered_by_user_id, last_seen_at DESC).
	// Without the index the filter is a full scan; with it
	// the dashboard's "runs I asked for" page is one
	// B-tree descent per query.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tracked_prs_tenant_triggered ON tracked_prs(tenant_id, triggered_by_user_id, last_seen_at DESC)`)
	return m.migrationError()
}

// migrateV16 (BOOP-36) creates the platform_admins table.
// See the v16 block in applyMigrations for the column-by-
// column rationale.
func migrateV16(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v16")
	m.createTable(`CREATE TABLE IF NOT EXISTS platform_admins (
			oidc_sub     TEXT PRIMARY KEY,
			email        TEXT NOT NULL DEFAULT '',
			display_name TEXT NOT NULL DEFAULT '',
			added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			added_by     TEXT NOT NULL DEFAULT ''
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_platform_admins_email ON platform_admins(email)`)
	return m.migrationError()
}

// migrateV17 (BOOP-43) adds the offboarding stamp to the
// tenants table. See the v17 block in applyMigrations for
// the rationale.
func migrateV17(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v17")
	m.addColumn("tenants", "offboarded_at", "TEXT")
	m.addColumn("tenants", "offboarded_by", "TEXT NOT NULL DEFAULT ''")
	return m.migrationError()
}

// readUserVersion returns the current PRAGMA user_version, or 0
// if the database is fresh. PRAGMA user_version is a 32-bit
// signed integer in SQLite; the driver returns it as int64.
// applyBlock runs one migration step inside its own
// transaction (290j). The pg_advisory_xact_lock serializes
// two receivers racing at startup; the lock auto-releases
// at commit. The double-check inside the lock keeps a
// second process from re-applying a version the first one
// just committed (readUserVersion ran outside the lock).
func applyBlock(ctx context.Context, db *sql.DB, version int, name string, fn func(context.Context, *sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, migrationAdvisoryLockKey); err != nil {
		return fmt.Errorf("advisory lock: %w", err)
	}
	var applied int
	if err := tx.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(version), 0) FROM `+migrationHistoryTable).Scan(&applied); err != nil {
		return fmt.Errorf("re-read version: %w", err)
	}
	if applied >= version {
		return nil // another process got there first
	}
	if err := fn(ctx, tx); err != nil {
		return err
	}
	if err := writeUserVersion(ctx, tx, version, name); err != nil {
		return fmt.Errorf("record version: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// migrationHistoryTable is the Postgres replacement for
// SQLite's PRAGMA user_version (290j): one row per applied
// migration with the version, name, and timestamp. The
// advisory lock below guards concurrent runners; the table
// itself is the durable record.
const migrationHistoryTable = "schema_migrations"

// migrationAdvisoryLockKey is the bigint key for
// pg_advisory_xact_lock. Any stable 63-bit constant works —
// two receivers racing at startup serialize on it; the lock
// auto-releases at transaction commit.
const migrationAdvisoryLockKey int64 = 0x626f6f706d696700 // "boopmig"

func readUserVersion(ctx context.Context, db *sql.DB) (int, error) {
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS `+migrationHistoryTable+` (
			version    BIGINT PRIMARY KEY,
			name       TEXT NOT NULL DEFAULT '',
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`); err != nil {
		return 0, fmt.Errorf("ensure %s: %w", migrationHistoryTable, err)
	}
	var v sql.NullInt64
	if err := db.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(version), 0) FROM `+migrationHistoryTable).Scan(&v); err != nil {
		return 0, err
	}
	return int(v.Int64), nil
}

// writeUserVersion records the migration in
// schema_migrations inside the advisory-locked transaction.
// Atomicity contract (carried over from the PRAGMA runner):
// the version row lands in the same transaction as the
// migration block, so a crashed block retries cleanly and a
// crash after the bump is treated as already applied. The
// caller (applyMigrations) opens the transaction; here we
// only write within it.
func writeUserVersion(ctx context.Context, tx *sql.Tx, v int, name string) error {
	_, err := tx.ExecContext(ctx,
		`INSERT INTO `+migrationHistoryTable+` (version, name) VALUES ($1, $2)
		 ON CONFLICT (version) DO NOTHING`, v, name)
	return err
}

// migrateV18 (BOOP-44) creates the feature_flags table.
// See the v18 block in applyMigrations for the column-by-
// column rationale.
func migrateV18(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v18")
	m.createTable(`CREATE TABLE IF NOT EXISTS feature_flags (
			tenant_id    TEXT NOT NULL,
			flag_key     TEXT NOT NULL,
			enabled      BIGINT NOT NULL DEFAULT 0,
			rollout_pct  BIGINT NOT NULL DEFAULT 100,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (tenant_id, flag_key)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_feature_flags_tenant ON feature_flags(tenant_id)`)
	return m.migrationError()
}

func migrateV19(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v19")
	m.createTable(`CREATE TABLE IF NOT EXISTS tenant_secrets (
		tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		kind        TEXT NOT NULL,
		enc         BYTEA NOT NULL,
		fingerprint TEXT NOT NULL,
		rotated_at TIMESTAMPTZ NOT NULL,
		updated_by  TEXT NOT NULL,
		PRIMARY KEY (tenant_id, kind)
	)`)
	return m.migrationError()
}

// migrateV20 adds tenants.allowed_cli_client_ids (BOOP-46)
// and backfills the well-known CLI client id for every
// existing tenant so the loopback login works without a
// re-onboarding pass.
func migrateV20(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v20")
	m.addColumn("tenants", "allowed_cli_client_ids", "JSONB NOT NULL DEFAULT '[]'::jsonb")
	m.exec(`UPDATE tenants SET allowed_cli_client_ids = '["boop-cli"]'::jsonb WHERE allowed_cli_client_ids = '[]'::jsonb`)
	return m.migrationError()
}

func migrateV21(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v21")
	m.createTable(`CREATE TABLE IF NOT EXISTS personas (
			id           TEXT PRIMARY KEY,
			display_name TEXT NOT NULL,
			description  TEXT NOT NULL DEFAULT '',
			body         JSONB NOT NULL,
			tier_min     TEXT NOT NULL DEFAULT 'solo',
			created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
		)`)
	m.addColumn("tenant_config", "persona_id", "TEXT REFERENCES personas(id)")
	m.addColumn("tenant_config", "persona_addendum", "JSONB")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tenant_config_addendum ON tenant_config USING gin(persona_addendum)`)
	// persona_addendum must be null or a JSON object; notes
	// inside it is capped at 2000 chars (291i's 2kB cap,
	// enforced at the data layer so a raw API bypass cannot
	// smuggle an essay past the Zod-shaped validators).
	m.exec(`ALTER TABLE tenant_config DROP CONSTRAINT IF EXISTS tenant_config_addendum_object`)
	m.exec(`ALTER TABLE tenant_config ADD CONSTRAINT tenant_config_addendum_object
		CHECK (persona_addendum IS NULL OR jsonb_typeof(persona_addendum) = 'object')`)
	m.exec(`ALTER TABLE tenant_config DROP CONSTRAINT IF EXISTS tenant_config_addendum_notes_cap`)
	m.exec(`ALTER TABLE tenant_config ADD CONSTRAINT tenant_config_addendum_notes_cap
		CHECK (persona_addendum IS NULL OR COALESCE(jsonb_typeof(persona_addendum->'notes'), 'null') = 'null' OR length(persona_addendum->>'notes') <= 2000)`)
	// Data migration (291c): legacy persona blobs land in
	// persona_addendum.notes as JSON-encoded text; persona_id
	// stays NULL so the resolver falls back to 'direct'.
	// Idempotent via the persona_id IS NULL guard.
	m.exec(`UPDATE tenant_config
		SET persona_addendum = jsonb_build_object('notes', persona::text)
		WHERE persona_id IS NULL AND persona IS NOT NULL AND persona <> 'null'::jsonb`)
	return m.migrationError()
}

func migrateV22(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v22")
	m.createTable(`CREATE TABLE IF NOT EXISTS skills (
			name                TEXT PRIMARY KEY,
			display_name        TEXT NOT NULL DEFAULT '',
			description         TEXT NOT NULL DEFAULT '',
			bucket              TEXT NOT NULL DEFAULT 'pattern',
			effort              INTEGER NOT NULL DEFAULT 1,
			file                TEXT NOT NULL DEFAULT '',
			prompt_template     JSONB NOT NULL,
			model_default       TEXT NOT NULL DEFAULT '',
			temperature_default NUMERIC(3,2) NOT NULL DEFAULT 0.2,
			tier_min            TEXT NOT NULL DEFAULT 'solo',
			max_concurrency     INTEGER NOT NULL DEFAULT 4,
			enabled             INTEGER NOT NULL DEFAULT 1,
			created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_skills_tier_min ON skills(tier_min)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS tier_skill_quotas (
			tier                  TEXT PRIMARY KEY,
			max_skills_per_review INTEGER NOT NULL,
			description           TEXT NOT NULL DEFAULT ''
		)`)
	// The quota ladder the ticket names (292b). ON CONFLICT
	// DO NOTHING keeps an operator-tuned ceiling across
	// re-migrations.
	m.exec(`INSERT INTO tier_skill_quotas (tier, max_skills_per_review, description) VALUES
			('solo', 3, 'the starter ceiling'),
			('power_solo', 5, 'the homelab rung'),
			('team', 8, 'multi-team depth'),
			('enterprise', 12, 'the full catalog per review')
		ON CONFLICT (tier) DO NOTHING`)
	return m.migrationError()
}

// migrateV23 (BOOP-96) adds the prior_findings table and
// findings.reject_stage. See the v23 block in RunMigrations for why
// finding_id is not a FK.
func migrateV23(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v23")
	m.createTable(`CREATE TABLE IF NOT EXISTS prior_findings (
		id         BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		finding_id TEXT NOT NULL,
		status     TEXT NOT NULL CHECK (status IN ('fixed','still-open','not-verifiable')),
		rationale  TEXT,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE (run_id, finding_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_prior_findings_run ON prior_findings(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_prior_findings_finding ON prior_findings(finding_id)`)
	// The status rollup the sampler's prior_still_open stratum reads
	// (BOOP-99: `fixed = 0 AND still_open >= 1`). Without it that stratum
	// scans every prior_findings row on every tick.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_prior_findings_status ON prior_findings(run_id, status)`)
	// Nullable, no CHECK: a runner predating this ticket sends only
	// rejected_reason, and the store derives the tag from its prefix.
	m.addColumn("findings", "reject_stage", "TEXT")
	return m.migrationError()
}

// migrateV24 (BOOP-97) adds the validator's verdict + reason to findings.
// The CHECK on validator_verdict mirrors review_feedback.category: the store
// drops an unknown string rather than coercing it, and the DB is the last
// line of defence against a bad value reaching the rollup.
//
// The CHECK permits NULL and ” so a runner predating the field writes
// nothing rather than a placeholder.
func migrateV24(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v24")
	m.addColumn("findings", "validator_reason", "TEXT")
	m.addColumn("findings", "validator_verdict",
		`TEXT CHECK (validator_verdict IS NULL OR validator_verdict = '' OR validator_verdict IN ('confirmed','rejected','revised','unavailable'))`)
	return m.migrationError()
}

// migrateV25 (BOOP-98) creates `retrospectives` — one row per analysed run.
//
// UNIQUE (run_id) is load-bearing in two places. It makes a re-analysis an
// update rather than a second row, and it is the arbiter when two samplers
// pick the same run concurrently: the loser learns it lost from the conflict
// rather than from a second query.
func migrateV25(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v25")
	m.createTable(`CREATE TABLE IF NOT EXISTS retrospectives (
		id                TEXT PRIMARY KEY,
		run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		stratum           TEXT NOT NULL CHECK (stratum IN
		                      ('baseline','negative_reaction','low_feedback',
		                       'prior_still_open','run_failed')),
		window_seed       TEXT NOT NULL,
		status            TEXT NOT NULL DEFAULT 'pending'
		                  CHECK (status IN ('pending','running','succeeded','failed','skipped')),
		error             TEXT,
		-- Snapshotted from the reviewed run at dispatch time, not joined
		-- live: the run row is pruned at 365d, and an aggregate query must
		-- not change its answer under a retention sweep.
		reviewed_owner    TEXT NOT NULL,
		reviewed_repo     TEXT NOT NULL,
		reviewed_pr       BIGINT NOT NULL,
		reviewed_sha      TEXT NOT NULL,
		-- Effectiveness counters, promoted to columns so the admin rollup
		-- sorts and filters without opening JSONB.
		findings_total    BIGINT NOT NULL DEFAULT 0,
		true_positives    BIGINT NOT NULL DEFAULT 0,
		false_positives   BIGINT NOT NULL DEFAULT 0,
		severity_mismatch BIGINT NOT NULL DEFAULT 0,
		observations_count BIGINT NOT NULL DEFAULT 0,
		-- The retrospective's own cost, never the reviewed run's.
		retro_cost_usd    DOUBLE PRECISION NOT NULL DEFAULT 0,
		retro_input_tokens  BIGINT NOT NULL DEFAULT 0,
		retro_output_tokens BIGINT NOT NULL DEFAULT 0,
		retro_duration_ms BIGINT,
		model             TEXT,
		started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		ended_at   TIMESTAMPTZ,
		UNIQUE (run_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retrospectives_run ON retrospectives(run_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retrospectives_stratum ON retrospectives(stratum, status)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retrospectives_window ON retrospectives(window_seed)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retrospectives_tenant ON retrospectives(tenant_id, started_at DESC)`)
	// BOOP-105: the analyzer's free-form per-stage notes. Persisted because
	// two things need them: the admin detail view shows them, and the scope
	// alarm reads notes.scope_violations rather than keeping a second
	// counter in step with prose a human reads on the console.
	m.addColumn("retrospectives", "notes", "JSONB NOT NULL DEFAULT '{}'::jsonb")
	return m.migrationError()
}

// migrateV26 (BOOP-98) creates `retrospective_observations`.
//
// `evidence` is JSONB because it is an array of strings the analyzer
// appends to. No GIN index: nothing queries inside the array, and an unused
// GIN index is write cost on every observation.
//
// `signature` is deliberately free-text with no CHECK. BOOP-95's exit
// criterion that ≤15 distinct signatures appear across a corpus is a
// rubric-tuning signal, not a schema constraint — a closed enum would make
// a genuinely new observation mode a migration.
func migrateV26(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v26")
	m.createTable(`CREATE TABLE IF NOT EXISTS retrospective_observations (
		id               BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		retrospective_id TEXT NOT NULL REFERENCES retrospectives(id) ON DELETE CASCADE,
		run_id           TEXT NOT NULL,
		subsystem        TEXT NOT NULL CHECK (subsystem IN
		                 ('kill_filter','validate','narrate','experts','classify',
		                  'prompts','skills','artifacts','ste_lint','scheduling')),
		signature        TEXT NOT NULL,
		severity         TEXT NOT NULL CHECK (severity IN ('low','medium','high')),
		claim            TEXT NOT NULL,
		evidence         JSONB NOT NULL DEFAULT '[]'::jsonb,
		suggested_change TEXT NOT NULL,
		finding_id       TEXT,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_ro_retro ON retrospective_observations(retrospective_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_ro_signature ON retrospective_observations(signature)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_ro_subsystem ON retrospective_observations(subsystem)`)
	return m.migrationError()
}

// migrateV27 (BOOP-98) creates `retro_themes`, the rollup.
//
// PRIMARY KEY (signature, subsystem) rather than signature alone: two
// subsystems can legitimately reach the same conclusion ("no evidence" in
// the kill filter and "no evidence" in the validator are different fixes),
// and collapsing them loses the routing information that is the point of
// tagging.
func migrateV27(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v27")
	m.createTable(`CREATE TABLE IF NOT EXISTS retro_themes (
		signature  TEXT NOT NULL,
		subsystem  TEXT NOT NULL,
		first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
		occurrences   BIGINT NOT NULL DEFAULT 1,
		distinct_runs BIGINT NOT NULL DEFAULT 1,
		runs_high     BIGINT NOT NULL DEFAULT 0,
		runs_medium   BIGINT NOT NULL DEFAULT 0,
		runs_low      BIGINT NOT NULL DEFAULT 0,
		-- Both severity samples are retained: the low one is often the more
		-- precise reading of the same pattern.
		sample_change_low  TEXT,
		sample_change_high TEXT,
		sample_claim       TEXT,
		sample_run_id      TEXT,
		PRIMARY KEY (signature, subsystem)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retro_themes_count ON retro_themes(occurrences DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_retro_themes_subsystem ON retro_themes(subsystem, occurrences DESC)`)
	return m.migrationError()
}

// migrateV28 (BOOP-119) renames tracked_prs to prs and adds
// the GitHub width the PR detail view needs. See the v28
// block in applyMigrations for the column rationale.
//
// The rename is not guarded by IF NOT EXISTS because Postgres
// has no such clause for it: `ALTER TABLE ... RENAME TO` on an
// absent table is an error, so the guard is a catalog check
// (hasTable). The block is transactional and applyBlock records
// the version only on commit, so a rename that fails half-way
// leaves nothing half-renamed and the next Open retries.
func migrateV28(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v28")

	oldExists, err := hasTable(ctx, tx, "tracked_prs")
	if err != nil {
		return fmt.Errorf("migration v28: check tracked_prs: %w", err)
	}
	if oldExists {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE tracked_prs RENAME TO prs`); err != nil {
			return fmt.Errorf("migration v28: rename tracked_prs to prs: %w", err)
		}
	}
	// The two BOOP-29/BOOP-31 indexes keep their old names through a
	// table rename in Postgres, which would leave the schema
	// describing a table that does not exist. Both renames are
	// conditional for the same reason as the table's: a fresh
	// database reaches v28 with the indexes already created, and
	// a database that crashed mid-block retries.
	for _, idx := range []struct{ old, new string }{
		{"idx_tracked_prs_tenant_seen", "idx_prs_tenant_seen"},
		{"idx_tracked_prs_tenant_triggered", "idx_prs_tenant_triggered"},
	} {
		if err := renameIndex(ctx, tx, idx.old, idx.new); err != nil {
			return fmt.Errorf("migration v28: %w", err)
		}
	}

	// GitHub PR facts the detail header reads. All nullable with
	// no default: BOOP-122 populates them from a fetch, and a
	// default would assert a value nobody observed.
	m.addColumn("prs", "body", "TEXT")
	m.addColumn("prs", "draft", "BOOLEAN")
	m.addColumn("prs", "mergeable", "TEXT")
	m.addColumn("prs", "mergeable_state", "TEXT")
	m.addColumn("prs", "additions", "INTEGER")
	m.addColumn("prs", "deletions", "INTEGER")
	m.addColumn("prs", "changed_files", "INTEGER")
	m.addColumn("prs", "commits", "INTEGER")
	m.addColumn("prs", "review_comments", "INTEGER")
	m.addColumn("prs", "labels", "JSONB")
	m.addColumn("prs", "requested_reviewers", "JSONB")
	m.addColumn("prs", "author_association", "TEXT")
	m.addColumn("prs", "merged_at", "TIMESTAMPTZ")
	m.addColumn("prs", "closed_at", "TIMESTAMPTZ")
	m.addColumn("prs", "github_updated_at", "TIMESTAMPTZ")
	m.addColumn("prs", "first_reviewed_at", "TIMESTAMPTZ")
	return m.migrationError()
}

// migrateV29 (BOOP-120) creates pr_findings + pr_summaries,
// the PR-scoped tables that outlive run retention. See the v29
// block in applyMigrations for the column rationale.
//
// pr_findings carries NO FK on any *_run_id column: retention
// prunes runs, and an FK would turn a routine prune into a
// write failure — the same reason prior_findings.finding_id
// has none. The run anchors are provenance, not integrity.
func migrateV29(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v29")
	m.createTable(`CREATE TABLE IF NOT EXISTS pr_findings (
			tenant_id            TEXT NOT NULL,
			owner                TEXT NOT NULL,
			repo                 TEXT NOT NULL,
			pr_number            BIGINT NOT NULL,
			fingerprint          TEXT NOT NULL,
			lens                 TEXT NOT NULL DEFAULT '',
			severity             TEXT NOT NULL DEFAULT 'info',
			path                 TEXT,
			line                 BIGINT,
			headline             TEXT NOT NULL DEFAULT '',
			rationale            TEXT NOT NULL DEFAULT '',
			state                TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'not-verifiable')),
			first_seen_run_id    TEXT,
			first_seen_at        TIMESTAMPTZ,
			last_seen_run_id     TEXT,
			last_seen_at         TIMESTAMPTZ,
			resolved_run_id      TEXT,
			resolved_at          TIMESTAMPTZ,
			github_thread_node_id TEXT,
			github_resolved_at   TIMESTAMPTZ,
			resolve_attempts     BIGINT NOT NULL DEFAULT 0,
			posted_comment_id    BIGINT,
			PRIMARY KEY (tenant_id, owner, repo, pr_number, fingerprint),
			FOREIGN KEY (tenant_id, owner, repo, pr_number) REFERENCES prs (tenant_id, owner, repo, pr_number) ON DELETE CASCADE
		)`)
	// The detail view reads a PR's findings by state; the
	// partial index keeps the open set (the one the re-review
	// flow and the thread resolver walk) on its own B-tree.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_findings_state ON pr_findings(tenant_id, owner, repo, pr_number, state)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_findings_open ON pr_findings(tenant_id, owner, repo, pr_number) WHERE state = 'open'`)
	m.createTable(`CREATE TABLE IF NOT EXISTS pr_summaries (
			run_id                 TEXT PRIMARY KEY,
			tenant_id              TEXT NOT NULL,
			owner                  TEXT NOT NULL,
			repo                   TEXT NOT NULL,
			pr_number              BIGINT NOT NULL,
			head_sha               TEXT,
			verdict                TEXT,
			classification         TEXT,
			narrative              TEXT,
			lenses                 JSONB,
			findings_by_severity   JSONB,
			files_touched          JSONB,
			coverage_gaps          JSONB,
			failed_experts         JSONB,
			s3_key                 TEXT,
			created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
			FOREIGN KEY (tenant_id, owner, repo, pr_number) REFERENCES prs (tenant_id, owner, repo, pr_number) ON DELETE CASCADE
		)`)
	// LatestPRSummary is a newest-per-PR read.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_summaries_pr ON pr_summaries(tenant_id, owner, repo, pr_number, created_at DESC)`)
	return m.migrationError()
}

// migrateV30 (BOOP-121) links runs to prs. See the v30 block
// in applyMigrations for the NOT VALID / never-validate /
// NO ACTION reasoning.
//
// The ADD CONSTRAINT is guarded by a catalog check rather than
// being unconditional: the version-rewind tests re-run later
// migrations against a schema that already has the constraint,
// and the framework's contract is that every block is
// idempotent on re-run.
func migrateV30(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v30")
	// The PR's run history read and the EnsurePR existence
	// probe share one index: per-PR, newest-first.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_pr ON runs(tenant_id, owner, repo, pr_number, started_at DESC)`)
	has, err := hasConstraint(ctx, tx, "runs", "runs_pr_fkey")
	if err != nil {
		return fmt.Errorf("migration v30: check runs_pr_fkey: %w", err)
	}
	// NOT VALID: no validation scan, enforcement begins with
	// the next write. ensurePR (called inside UpsertRun and
	// CreateRerun's transactions) is what keeps new writes
	// satisfiable, and RepairMissingPRs covers the rows the
	// constraint deliberately does not check.
	if !has {
		if _, err := tx.ExecContext(ctx, `
		ALTER TABLE runs ADD CONSTRAINT runs_pr_fkey FOREIGN KEY
			(tenant_id, owner, repo, pr_number)
			REFERENCES prs (tenant_id, owner, repo, pr_number)
			NOT VALID
	`); err != nil {
			return fmt.Errorf("migration v30: add runs_pr_fkey: %w", err)
		}
	}
	return m.migrationError()
}

// hasConstraint reports whether the given constraint exists on
// the given table in the current schema — the catalog guard
// that makes an ADD CONSTRAINT idempotent, the sibling of
// hasColumn / hasTable.
func hasConstraint(ctx context.Context, db execer, table, constraint string) (bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT COUNT(*) FROM information_schema.table_constraints
		 WHERE table_schema = current_schema()
		   AND table_name  = $1
		   AND constraint_name = $2`, table, constraint)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return false, rows.Err()
	}
	var n int
	if err := rows.Scan(&n); err != nil {
		return false, err
	}
	return n > 0, rows.Err()
}

// hasTable reports whether the given table exists in the
// current schema. Postgres has no portable RENAME IF EXISTS,
// so the guard is a catalog check, the sibling of hasColumn.
func hasTable(ctx context.Context, db execer, table string) (bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT COUNT(*) FROM information_schema.tables
		 WHERE table_schema = current_schema()
		   AND table_name  = $1`, table)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return false, rows.Err()
	}
	var n int
	if err := rows.Scan(&n); err != nil {
		return false, err
	}
	return n > 0, rows.Err()
}

// renameIndex renames an index when it is still under its old
// name, matching the table rename's idempotency contract. A
// no-op when the index is already renamed or never existed (the
// v14/v15 blocks are IF NOT EXISTS, so both are possible on a
// database that was partially upgraded).
func renameIndex(ctx context.Context, db execer, oldName, newName string) error {
	has, err := indexExists(ctx, db, oldName)
	if err != nil {
		return fmt.Errorf("check index %s: %w", oldName, err)
	}
	if !has {
		return nil
	}
	// Both names cannot be the target: a leftover index under
	// the new name is left alone rather than dropped, so this
	// never destroys a definition.
	if has, err := indexExists(ctx, db, newName); err != nil {
		return fmt.Errorf("check index %s: %w", newName, err)
	} else if has {
		return nil
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf(`ALTER INDEX %s RENAME TO %s`, oldName, newName)); err != nil {
		return fmt.Errorf("rename index %s to %s: %w", oldName, newName, err)
	}
	return nil
}

// indexExists reports whether the given index exists in the
// current schema.
func indexExists(ctx context.Context, db execer, name string) (bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT COUNT(*) FROM pg_indexes
		 WHERE schemaname = current_schema() AND indexname = $1`, name)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return false, rows.Err()
	}
	var n int
	if err := rows.Scan(&n); err != nil {
		return false, err
	}
	return n > 0, rows.Err()
}

// migrateV31 (BOOP-134) creates `run_stats`, the per-run
// analysis-conditions row the runner POSTs at end-of-run
// (repo size, diff shape, codegraph index shape). One row per
// run, keyed one-to-one; NULL means the runner never reported
// the figure (every run before BOOP-134, and any run whose
// stats POST failed) — absence is information, so there is no
// backfill and no zero-default beyond the codegraph flag's
// schema default. Renumbered to v31 after the landed
// PR-entity migrations.
func migrateV31(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v31")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stats (
		run_id            TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
		repo_size_bytes   BIGINT,
		file_count        BIGINT,
		diff_files        BIGINT,
		diff_insertions   BIGINT,
		diff_deletions    BIGINT,
		codegraph_initialized BOOLEAN NOT NULL DEFAULT FALSE,
		codegraph_files   BIGINT,
		codegraph_nodes   BIGINT,
		codegraph_edges   BIGINT,
		codegraph_db_bytes BIGINT,
		codegraph_index_ms BIGINT,
		codegraph_error   TEXT,
		recorded_at       TIMESTAMPTZ NOT NULL
	)`)
	return m.migrationError()
}

// migrateV32 (BOOP-143) adds the cancel-request columns. The
// cancel handler records the request (who + when); the
// reconciler owns the status transition, so a direct
// status write from the handler — which would race the
// terminal classifier — never happens. Renumbered to v32
// after the landed PR-entity migrations.
func migrateV32(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v32")
	m.addColumn("runs", "cancel_requested_at", "TIMESTAMPTZ")
	m.addColumn("runs", "cancel_requested_by", "TEXT")
	return m.migrationError()
}

// migrateV33 (BOOP-49) creates `pr_type_experts`: the PR-type
// → default-skill-pool map the runner's classifier used to carry
// as a static TS map (PR_TYPE_DEFAULT_POOLS). Moving it to the
// DB makes the per-type dispatch pool admin-overridable and
// threads it to the Job as BOOP_PR_TYPE_EXPERTS_JSON. The
// defaults are seeded from the embedded fixture at boot
// (SeedPRTypeExperts, ON CONFLICT DO NOTHING), so an
// operator-tuned pool survives a re-seed.
func migrateV33(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v33")
	m.createTable(`CREATE TABLE IF NOT EXISTS pr_type_experts (
		pr_type     TEXT PRIMARY KEY,
		skill_names JSONB NOT NULL DEFAULT '[]'::jsonb,
		updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
	)`)
	return m.migrationError()
}

// migrateV34 (BOOP-341) normalizes `tenant_config.custom_skills`
// to the v2 custom-lens entry shape before the validator starts
// enforcing it.
//
// Three conversions, each chosen to preserve what the runner
// actually dispatched rather than what the old validator let
// through:
//
//  1. Entries with a missing/blank `prompt` are dropped. The old
//     validateCustomSkills required only `name`, so such an entry
//     saved with a 200 — and parseCustomSkillsDoc has always
//     skipped it, so the lens never ran. Keeping it would only
//     preserve a lens that never dispatched.
//  2. Duplicate names collapse to the LAST occurrence, matching
//     parseCustomSkillsDoc's last-wins map build. Grouping on the
//     trimmed name (not the raw one) means "perf" and "perf " are
//     one lens after this, which is what the runner's trim-then-
//     key step already produced.
//  3. Every surviving entry is rebuilt as exactly {name, prompt}.
//     That drops `skill_set` (accepted and stored since BOOP-30,
//     read by nothing on any surface) and any other key the old
//     no-unknown-keys gate let through, so the rebuilt document
//     passes the strict v2 validator.
//
// model/temperature are new in v2, so there is nothing to
// preserve and nothing to decide about them here.
func migrateV34(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v34")
	m.exec(`UPDATE tenant_config tc
		SET custom_skills = COALESCE((
			SELECT jsonb_agg(
				jsonb_build_object('name', g.name, 'prompt', g.v->>'prompt')
				ORDER BY g.last_ord)
			FROM (
				SELECT btrim(e.v->>'name') AS name,
				       MAX(e.ord) AS last_ord,
				       (array_agg(e.v ORDER BY e.ord DESC))[1] AS v
				FROM jsonb_array_elements(tc.custom_skills)
				     WITH ORDINALITY AS e(v, ord)
				WHERE jsonb_typeof(e.v) = 'object'
				  AND btrim(COALESCE(e.v->>'name', '')) <> ''
				  AND btrim(COALESCE(e.v->>'prompt', '')) <> ''
				GROUP BY btrim(e.v->>'name')
			) AS g
		), '[]'::jsonb)
		WHERE jsonb_typeof(tc.custom_skills) = 'array'`)
	return m.migrationError()
}

// migrateV35 (BOOP-299) creates `repo_learnings`: the rolling
// markdown document that carries what BoopPr has learned about a
// repository across reviews. See the v35 block in applyMigrations
// for the revision rationale.
//
// The FK is to tenants, not to tenant_repos: a tenant onboarded
// before BOOP-214 has no tenant_repos row, and the learnings
// document must survive a repo being un-onboarded so the knowledge
// is there when it comes back. updated_run_id carries NO FK for
// the reason pr_findings carries none — retention prunes runs,
// and an FK would turn a routine prune into a write failure. The
// run anchor is provenance, not integrity.
func migrateV35(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v35")
	m.createTable(`CREATE TABLE IF NOT EXISTS repo_learnings (
		tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		owner          TEXT NOT NULL,
		repo           TEXT NOT NULL,
		body           TEXT NOT NULL DEFAULT '',
		revision       BIGINT NOT NULL DEFAULT 0,
		updated_run_id TEXT,
		created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (tenant_id, owner, repo)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_repo_learnings_updated ON repo_learnings(tenant_id, updated_at DESC)`)
	return m.migrationError()
}

// migrateV36 (BOOP-354) creates feature_flag_repo_overrides.
// See the v36 block in applyMigrations for the rationale.
func migrateV36(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v36")
	m.createTable(`CREATE TABLE IF NOT EXISTS feature_flag_repo_overrides (
			tenant_id      TEXT NOT NULL,
			repo_full_name TEXT NOT NULL,
			flag_key       TEXT NOT NULL,
			enabled        BIGINT NOT NULL DEFAULT 0,
			rollout_pct    BIGINT NOT NULL DEFAULT 100,
			updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (tenant_id, repo_full_name, flag_key)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_feature_flag_repo_overrides_tenant ON feature_flag_repo_overrides(tenant_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_feature_flag_repo_overrides_repo ON feature_flag_repo_overrides(tenant_id, repo_full_name)`)
	return m.migrationError()
}

// migrateV37 (BOOP-301) adds pr_findings.finding_key, the
// line-independent identity: sha256 over
// (lens | path | normalized snippet), prefixed `k2:`. Nullable because
// every landed row predates the runner sending a snippet; a live
// report that matches a legacy row's v1 fingerprint backfills it in
// place. The partial index keeps the key lookup off the v1 PK.
func migrateV37(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v37")
	m.addColumn("pr_findings", "finding_key", "TEXT")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_findings_key ON pr_findings(tenant_id, owner, repo, pr_number, finding_key) WHERE finding_key IS NOT NULL`)
	return m.migrationError()
}

// migrateV38 (BOOP-317) adds the adversary pass's verdict and reason to
// the per-run findings row. Nullable: a finding the pass kept (or a run
// whose pass was disabled) has no opinion to record, and "no opinion"
// must stay distinct from "agreed".
func migrateV38(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v38")
	m.addColumn("findings", "adversary_verdict", "TEXT")
	m.addColumn("findings", "adversary_reason", "TEXT")
	return m.migrationError()
}

// migrateV39 (BOOP-324) creates the mined_rules table: rules
// extracted from applied fixes across a tenant's repositories.
// One row per rule, tenant-scoped, so a rule mined in repo A
// can be applied in repo B. The rule_body is the markdown the
// runner injects as a lens; source_prs is the JSON array of PR
// numbers the rule was derived from; confidence is the miner's
// self-reported score (0.0-1.0). A rule with approved=false is
// a candidate awaiting human review (BOOP-324 decision: mined
// rules require approval).
func migrateV39(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v39")
	m.createTable(`CREATE TABLE IF NOT EXISTS mined_rules (
		id              BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		rule_body       TEXT NOT NULL,
		source_prs      JSONB NOT NULL DEFAULT '[]'::jsonb,
		confidence      DOUBLE PRECISION NOT NULL DEFAULT 0,
		approved        BIGINT NOT NULL DEFAULT 0,
		approved_by     TEXT,
		approved_at     TIMESTAMPTZ,
		created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_mined_rules_tenant ON mined_rules(tenant_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_mined_rules_approved ON mined_rules(tenant_id, approved) WHERE approved = 1`)
	return m.migrationError()
}

// migrateV40 (BOOP-325) creates the relevance_provenance table:
// the "team accepted/rejected before" signal. One row per
// (tenant, finding_key) recording the team's prior verdict on
// a semantically identical finding. The finding_key is the
// line-independent identity from BOOP-301 (lens | path |
// normalized snippet). verdict is 'accepted' | 'rejected' |
// 'revised'; the finding_facts JSON stores the headline and
// rationale at decision time so a future reviewer can see what
// the team saw. This table is the substrate for the
// "previously addressed" nudge in the validator and the
// addressed-detection learning loop (BOOP-318).
func migrateV40(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v40")
	m.createTable(`CREATE TABLE IF NOT EXISTS relevance_provenance (
		tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		finding_key   TEXT NOT NULL,
		verdict       TEXT NOT NULL CHECK (verdict IN ('accepted', 'rejected', 'revised')),
		finding_facts JSONB NOT NULL DEFAULT '{}'::jsonb,
		decided_by    TEXT NOT NULL,
		decided_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (tenant_id, finding_key)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_relevance_provenance_tenant ON relevance_provenance(tenant_id)`)
	return m.migrationError()
}

// migrateV41 (BOOP-326) creates the risk_areas table: locations in
// the codebase where merged bugs were patched. One row per
// (tenant, owner, repo, path, line_start, line_end) recording
// that a bug was fixed here. The fixing_pr is the PR that
// landed the fix; bug_kind is a closed vocabulary matching the
// protected-subject veto in BOOP-310. severity_at_fix is the
// finding severity that triggered the fix. This table feeds the
// "risk area" lens the runner can dispatch when a new change
// touches a known bug location.
func migrateV41(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v41")
	m.createTable(`CREATE TABLE IF NOT EXISTS risk_areas (
		tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		owner           TEXT NOT NULL,
		repo            TEXT NOT NULL,
		path            TEXT NOT NULL,
		line_start      BIGINT NOT NULL,
		line_end        BIGINT NOT NULL,
		fixing_pr       TEXT NOT NULL,
		bug_kind        TEXT NOT NULL CHECK (bug_kind IN ('memory-safety', 'concurrency', 'linkage', 'logic', 'security', 'performance', 'other')),
		severity_at_fix TEXT NOT NULL CHECK (severity_at_fix IN ('blocking', 'follow-up', 'optional', 'info')),
		created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (tenant_id, owner, repo, path, line_start, line_end)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_risk_areas_tenant ON risk_areas(tenant_id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_risk_areas_repo ON risk_areas(tenant_id, owner, repo)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_risk_areas_path ON risk_areas(tenant_id, owner, repo, path)`)
	return m.migrationError()
}

// migrateV42 (BOOP-329) adds the review_depth column to run_stats:
// the depth tier the run was reviewed at (base | plus | apex).
// The runner picks the depth from the size and risk of the change
// set and reports it at end-of-run; the column makes the tier a
// fact about the run, which is what the pricing ladder reads.
//
// NULL means the runner never reported one — every run before
// BOOP-329, and any run whose stats POST failed. Absence is
// information: there is no backfill and no default.
func migrateV42(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v42")
	m.addColumn("run_stats", "review_depth", "TEXT")
	return m.migrationError()
}

// migrateV43 (BOOP-370) creates the run_stage_state table: the
// durable record of which workflow stages a run has passed.
//
// The runner used to keep that state only in the GitHub status
// comment, in a hidden `<!-- boop-state: ... -->` marker. A
// status-comment PATCH is best-effort — the runner swallows its
// failures — so a pod death between two PATCHes loses the state of
// the stages that already passed, and the next pod repeats work the
// run already paid for. This table is the source of truth the runner
// reads back on resume; the status comment stays the user-visible
// mirror.
//
// scope is empty for a macro stage and names the macro stage for a
// sub-stage, so a row maps one-to-one onto the marker's
// {passed, sub} shape. status is the stage's outcome ('passed' or
// 'failed'). attempts carries the stage's retry budget, so a pod
// death between two attempts cannot reset it (BOOP-373).
func migrateV43(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v43")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stage_state (
		run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		scope      TEXT NOT NULL DEFAULT '',
		stage      TEXT NOT NULL,
		status     TEXT NOT NULL DEFAULT 'passed'
		           CONSTRAINT run_stage_state_status_check CHECK (status IN ('passed', 'failed')),
		attempts   INTEGER NOT NULL DEFAULT 0,
		updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (run_id, scope, stage)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stage_state_run ON run_stage_state(run_id)`)
	return m.migrationError()
}

// migrateV44 (BOOP-370) widens the stage state's status vocabulary.
//
// The status column said "passed" or "failed", which is right for a
// stage that finished. A stage that is still in flight has spent
// part of its retry budget, and that budget is the thing BOOP-373
// reads — so the state has to be able to carry a count for a stage
// that has not passed yet. "running" is that third answer.
//
// The constraint is replaced rather than widened in place: Postgres
// has no ALTER CONSTRAINT for a CHECK, so the old one is dropped and
// the new one is added under the same name. The name is explicit in
// migration v43 so the drop cannot miss.
func migrateV44(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v44")
	m.exec(`ALTER TABLE run_stage_state DROP CONSTRAINT IF EXISTS run_stage_state_status_check`)
	m.exec(`ALTER TABLE run_stage_state ADD CONSTRAINT run_stage_state_status_check CHECK (status IN ('passed', 'failed', 'running'))`)
	return m.migrationError()
}

// migrateV45 (BOOP-372) makes a stage an observable entity.
//
// Three things change:
//
//   - run_stages learns the stage's scope (the macro stage a
//     sub-stage lives in), its outcome, and the attempt count it
//     spent. The unique key becomes (run_id, scope, stage): a
//     sub-stage and a macro stage may share a name without
//     colliding.
//   - run_stage_artifacts links the artifacts a stage produced to
//     that stage. The artifacts themselves stay where they are
//     (the artifacts table, with the object in the bucket); this
//     table says which stage each one belongs to.
//   - lens_telemetry learns the stage a lens row belongs to, so the
//     spend can be read per stage and not only per run.
//
// The constraint names are explicit so the drops cannot miss, and
// the old unique constraints are dropped before the new ones are
// added: Postgres has no ALTER CONSTRAINT for a UNIQUE.
func migrateV45(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v45")
	m.exec(`ALTER TABLE run_stages ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT ''`)
	m.exec(`ALTER TABLE run_stages ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'unknown'`)
	m.exec(`ALTER TABLE run_stages ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`)
	m.exec(`ALTER TABLE run_stages DROP CONSTRAINT IF EXISTS run_stages_run_id_stage_key`)
	m.exec(`ALTER TABLE run_stages DROP CONSTRAINT IF EXISTS run_stages_run_id_scope_stage_key`)
	m.exec(`ALTER TABLE run_stages ADD CONSTRAINT run_stages_run_id_scope_stage_key UNIQUE(run_id, scope, stage)`)
	m.exec(`ALTER TABLE run_stages DROP CONSTRAINT IF EXISTS run_stages_status_check`)
	m.exec(`ALTER TABLE run_stages ADD CONSTRAINT run_stages_status_check CHECK (status IN ('unknown', 'running', 'passed', 'failed', 'retrying'))`)
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stage_artifacts (
		id         BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		scope      TEXT NOT NULL DEFAULT '',
		stage      TEXT NOT NULL,
		kind       TEXT NOT NULL,
		s3_key     TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE(run_id, scope, stage, kind, s3_key)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stage_artifacts_run ON run_stage_artifacts(run_id)`)
	m.exec(`ALTER TABLE lens_telemetry ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT ''`)
	m.exec(`ALTER TABLE lens_telemetry DROP CONSTRAINT IF EXISTS lens_telemetry_run_id_lens_key`)
	m.exec(`ALTER TABLE lens_telemetry DROP CONSTRAINT IF EXISTS lens_telemetry_run_id_lens_stage_key`)
	m.exec(`ALTER TABLE lens_telemetry ADD CONSTRAINT lens_telemetry_run_id_lens_stage_key UNIQUE(run_id, lens, stage)`)
	return m.migrationError()
}

// migrateV46 (BOOP-303) adds pr_pending_reviews: the coalesced
// mid-run push. The receiver records the NEWEST head SHA for a PR
// while a review Job is still active, then dispatches exactly one
// follow-up after that Job exits. The PK is (owner, repo, pr_number)
// rather than the Job name because a burst of pushes is one pending
// review, not a queue. tenant_id is provenance for the follow-up
// submit; installation_id is needed to mint the Job env without a
// second webhook delivery.
func migrateV46(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v46")
	m.createTable(`CREATE TABLE IF NOT EXISTS pr_pending_reviews (
		tenant_id       TEXT NOT NULL DEFAULT '',
		owner           TEXT NOT NULL,
		repo            TEXT NOT NULL,
		pr_number       BIGINT NOT NULL,
		head_sha        TEXT NOT NULL,
		base_ref        TEXT NOT NULL,
		installation_id BIGINT NOT NULL,
		requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (owner, repo, pr_number)
	)`)
	return m.migrationError()
}

// hardFindingTextSQL is the SQL mirror of hardFindingText
// (addressed_detection.go): the same alternatives, wrapped in Postgres
// word boundaries (\y), so a backfilled legacy row is classified
// exactly the way the Go predicate classifies a new one. It carries
// the text pattern only — the full gate is hardCategoryBackfillSQL
// below, severity and lens arms included.
//
// Evolution policy, decided on review #2 of PR #683: while v47 is
// unlanded, the two spellings move together —
// TestBOOP318_HardCategoryBackfillMatchesTheGoPredicate fails on any
// drift, and an edit here rides the same commit as the Go edit. Once
// v47 has landed this const is frozen like the rest of the migration:
// a later hardFindingText change does NOT edit it. The next predicate
// change adds a migration that re-classifies rows under the current
// predicate, built on a new const pairing, and moves this test's pin
// to that pairing. The mirror test failing after a landed predicate
// change is the signal to write that migration — not a reason to edit
// a landed migration or to drop the pin.
const hardFindingTextSQL = `\y(security|vulnerab\w*|injection|xss|csrf|ssrf|secret|credential|memory leak|use-after-free|double free|nil pointer|null pointer|npe|panic|data loss|race condition)\y`

// hardCategoryBackfillSQL is the one-time backfill migrateV47 runs.
// It is a const rather than inline SQL so the mirror test can execute
// the very statement the migration runs.
const hardCategoryBackfillSQL = `
	UPDATE pr_findings SET hard_category = true
	WHERE hard_category = false AND (
		LOWER(severity) = 'blocking'
		OR LOWER(lens) IN (
			'security', 'unhandled-failures', 'error-categorization',
			'recovery-resilience', 'threading-cancellation', 'silent-fallbacks'
		)
		OR headline ~* '` + hardFindingTextSQL + `'
		OR rationale ~* '` + hardFindingTextSQL + `'
	)`

// migrateV47 (BOOP-318) adds the addressed-detection counters to
// pr_findings. A re-review that classifies a finding as fixed bumps
// addressed_count; still-open bumps ignored_count. The aggregate is per
// (tenant, lens): a type the team repeatedly leaves unaddressed is
// deprioritized in later reviews, unless hard_category marks it as
// security / crash / data-loss. Existing rows start at zero; the
// migration backfills hard_category for rows the current predicate
// already recognizes, and the next classifications fill the counters.
func migrateV47(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v47")
	m.addColumn("pr_findings", "addressed_count", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("pr_findings", "ignored_count", "BIGINT NOT NULL DEFAULT 0")
	m.addColumn("pr_findings", "hard_category", "BOOLEAN NOT NULL DEFAULT false")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_findings_tenant_lens ON pr_findings(tenant_id, lens)`)
	if err := m.migrationError(); err != nil {
		return err
	}
	// Backfill legacy rows. The column defaults to false, so without
	// this pass a security row that predates BOOP-318 would start
	// feeding the suppression aggregate. The predicate is the SQL
	// snapshot of IsHardFindingCategory at the moment this migration
	// landed; later predicate changes apply to new rows through the
	// upsert, and the conflict clause never rescinds a true. The
	// snapshot's evolution policy lives on hardFindingTextSQL above:
	// frozen at landing, superseded by a new migration, never edited.
	if _, err := tx.ExecContext(ctx, hardCategoryBackfillSQL); err != nil {
		return fmt.Errorf("migration v47: backfill hard_category: %w", err)
	}
	return nil
}

// migrateV48 (BOOP-431) keeps the verbatim snippet on PR-scoped rows.
// Previously recorded rows have no recoverable snippet and remain NULL.
func migrateV48(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v48")
	m.addColumn("pr_findings", "snippet", "TEXT")
	return m.migrationError()
}

// migrateV49 keeps the kind stamp on per-run findings. Older rows remain NULL.
func migrateV49(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v49")
	m.addColumn("findings", "kind", "TEXT")
	return m.migrationError()
}

// migrateV50 records when a tenant_repo entered "provisioning".
//
// Before this column, a row whose init Job never completed looked
// exactly like one whose init Job was still running: both read
// "provisioning", both rendered as an in-flight badge, and the only
// way to learn the difference was `kubectl get jobs` — after which
// the Job was usually already gone, deleted by its one-hour TTL.
//
// Rows already sitting in "provisioning" are backfilled to now() so
// the reconciler can classify them too. That is safe for a genuinely
// in-flight onboarding: the reconciler only applies the age to a row
// with NO init Job in the namespace, and a healthy attempt always has
// one. Guessing here is what turns a 19-day-old wedged row into an
// honest "failed" instead of an eternal spinner.
func migrateV50(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v50")
	m.addColumn("tenant_repos", "provisioning_since", "TIMESTAMPTZ")
	m.exec(`UPDATE tenant_repos SET provisioning_since = now() WHERE onboarding_state = 'provisioning' AND provisioning_since IS NULL`)
	return m.migrationError()
}

// docsPoolOldSeedV51 is the pool the `docs` row holds on any database
// seeded before BOOP-468 landed. The guard in migrateV51 rewrites the
// row only while it still holds this exact value, so a pool an operator
// PATCHed by hand keeps its edit (SeedPRTypeExperts' deliberate
// no-clobber guarantee, pinned by the store test).
const docsPoolOldSeedV51 = `["naming-clarity","clarity-patterns","magic-values"]`

// docsPoolNewSeedV51 is the docs pool after BOOP-468: doc-accuracy leads
// it, clarity-patterns drops out of the docs-type default (it stays in
// the catalog and reachable via other pools/complexity dispatch).
const docsPoolNewSeedV51 = `["doc-accuracy","naming-clarity","magic-values"]`

// migrateV51 (BOOP-468) re-binds the seeded `docs` PR-type pool to the
// doc-accuracy lens on databases that predate the lens.
//
// The runtime source of truth for docs dispatch is the table row:
// PRTypeExpertsJSON threads it to the Job as
// BOOP_PR_TYPE_EXPERTS_JSON, and the runner prefers it over the static
// map. Because SeedPRTypeExperts re-seeds with `ON CONFLICT (pr_type) DO
// NOTHING`, a row seeded before this PR is never refreshed — it keeps
// ["naming-clarity","clarity-patterns","magic-values"], and docs PRs on
// the classifier-fallback path keep dispatching code-style lenses. That
// is the BOOP-468 symptom surviving in production while the catalog
// tests read green.
//
// The UPDATE is scoped to the exact old seed, so a row an operator edited
// no longer matches and is left alone; a re-run finds no match at all.
func migrateV51(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v51")
	if _, err := tx.ExecContext(ctx, `
		UPDATE pr_type_experts
		SET skill_names = $2::jsonb, updated_at = now()
		WHERE pr_type = 'docs' AND skill_names = $1::jsonb
	`, docsPoolOldSeedV51, docsPoolNewSeedV51); err != nil {
		return fmt.Errorf("migration v51: re-bind the docs pool: %w", err)
	}
	return m.migrationError()
}

// migrateV52 (BOOP-442) makes a failed retrospective submission retryable.
//
// Two additive columns, no backfill:
//
//   - submit_attempts is the retry budget. The row insert counts the first
//     attempt and every retry claim increments it BEFORE the K8s call, so a
//     receiver crash mid-submit cannot reset the budget (the same rule
//     run_stage_state.attempts follows, BOOP-373).
//   - retry_after is written only by the receiver's submission-failure path.
//     A NULL value means the failure is terminal: a run failure the stuck
//     sweep recorded, or a submission that spent its last attempt. That is
//     what keeps the retry pass from ever touching a Job that already ran.
//
// Existing rows keep attempts = 0 and retry_after NULL, so nothing that
// failed before this migration is retried; those failures stay the operator's
// signal, exactly as they were.
func migrateV52(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v52")
	m.addColumn("retrospectives", "submit_attempts", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("retrospectives", "retry_after", "TIMESTAMPTZ")
	return m.migrationError()
}

// migrateV53 adds an append-only execution metadata stream. The composite
// primary key supports cursor reads; event IDs make retried batches safe.
func migrateV53(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v53")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_events (
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		sequence BIGINT NOT NULL CHECK (sequence > 0),
		event_id TEXT NOT NULL,
		span_id TEXT NOT NULL,
		parent_span_id TEXT,
		kind TEXT NOT NULL CHECK (kind IN ('stage', 'expert', 'model_call', 'tool_call')),
		status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed', 'retrying', 'unknown')),
		scope TEXT NOT NULL,
		stage TEXT NOT NULL,
		name TEXT NOT NULL,
		model TEXT,
		input_tokens BIGINT CHECK (input_tokens >= 0),
		output_tokens BIGINT CHECK (output_tokens >= 0),
		cost_usd DOUBLE PRECISION CHECK (cost_usd >= 0 AND cost_usd < 'Infinity'::float8),
		duration_ms BIGINT CHECK (duration_ms >= 0),
		artifact_kind TEXT,
		artifact_filename TEXT,
		recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		PRIMARY KEY (run_id, sequence),
		UNIQUE (run_id, event_id)
	)`)
	return m.migrationError()
}

// performanceLensPoolRebindsV54 lists the PR-type pools BOOP-469
// re-binds to the performance lens, with the exact value each row holds
// on a database seeded before the lens landed and the value it takes
// after.
//
// The old value is the seed at the moment BOOP-469 was written; the
// guard in migrateV54 rewrites a row only while it still matches it, so
// a pool an operator PATCHed by hand keeps its edit (SeedPRTypeExperts'
// deliberate no-clobber guarantee, pinned by the store test).
var performanceLensPoolRebindsV54 = []struct {
	prType  string
	oldSeed string
	newSeed string
}{
	{
		prType:  "feature",
		oldSeed: `["api-surface","unhandled-failures","test-gap-taxonomy"]`,
		newSeed: `["api-surface","unhandled-failures","performance-lens"]`,
	},
	{
		prType:  "refactor",
		oldSeed: `["mixed-responsibilities","complexity-hotspots","naming-clarity"]`,
		newSeed: `["mixed-responsibilities","complexity-hotspots","performance-lens"]`,
	},
	{
		prType:  "infra",
		oldSeed: `["recovery-resilience","conditional-dispatch","dependency-testability"]`,
		newSeed: `["recovery-resilience","dependency-testability","performance-lens"]`,
	},
}

// migrateV54 (BOOP-469) re-binds the seeded feature, refactor and infra
// PR-type pools to the performance lens on databases that predate it.
//
// The runtime source of truth for per-type dispatch is the table row:
// PRTypeExpertsJSON threads it to the Job as
// BOOP_PR_TYPE_EXPERTS_JSON, and the runner prefers it over the static
// map. Because SeedPRTypeExperts re-seeds with
// `ON CONFLICT (pr_type) DO NOTHING`, a row seeded before this PR is
// never refreshed — it keeps the pre-lens pool, and those PR types
// never bias the fallback panel toward cost findings. That is the
// BOOP-469 symptom surviving in production while the catalog tests
// read green.
//
// Each UPDATE is scoped to the exact old seed, so a row an operator
// edited no longer matches and is left alone; a re-run finds no match
// at all.
func migrateV54(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v54")
	for _, rebound := range performanceLensPoolRebindsV54 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pr_type_experts
			SET skill_names = $3::jsonb, updated_at = now()
			WHERE pr_type = $1 AND skill_names = $2::jsonb
		`, rebound.prType, rebound.oldSeed, rebound.newSeed); err != nil {
			return fmt.Errorf("migration v54: re-bind the %s pool: %w", rebound.prType, err)
		}
	}
	return m.migrationError()
}

// migrateV55 creates the tenant-owned provider profiles. One row per
// (tenant, slot): `review` is the model that runs the review, and
// `classification` is the optional decision provider. A missing
// classification row means Decisions are off for that tenant.
//
// The CHECK lists below mirror two sources, each authoritative on its
// side: the `slot` values are store.ProviderSlot* (the Go domain type)
// and the provider/protocol values are the OpenAPI ProviderKind /
// ProviderProtocol enums the handler validates against. The constraint
// is the storage backstop, not the first line of validation: a value
// added to the spec but not here fails as a 500, so extend all three
// together (generated types, store constants, this CHECK).
func migrateV55(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v55")
	if _, err := tx.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS tenant_provider_profiles (
			tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
			slot                 TEXT NOT NULL CHECK (slot IN ('review', 'classification')),
			provider             TEXT NOT NULL CHECK (provider IN ('openrouter', 'opencode', 'custom')),
			model                TEXT NOT NULL,
			base_url             TEXT NOT NULL DEFAULT '',
			protocol             TEXT NOT NULL DEFAULT '' CHECK (protocol IN ('', 'openai-compatible', 'anthropic-compatible')),
			api_key_enc          BYTEA,
			api_key_fingerprint  TEXT NOT NULL DEFAULT '',
			updated_at           TEXT NOT NULL,
			updated_by           TEXT NOT NULL,
			PRIMARY KEY (tenant_id, slot)
		)
	`); err != nil {
		return fmt.Errorf("migration v55: create tenant_provider_profiles: %w", err)
	}
	return m.migrationError()
}

// migrateV56 (#1003) adds the freeze manifests and the model/tool call
// ledgers.
//
// One row per (run, manifest kind): the digest is the SHA-256 of the
// canonical manifest JSON, and the object key is content-addressed by it.
// `blob_verified` is the read-back result, not an upload acknowledgement:
// an object that the runner wrote but could not read back has the digest
// on record and `blob_verified = false`, `blob_missing = true`, so a
// failed verification stays explicit.
//
// The ledger tables are keyed by (run_id, call_id) so the runner's
// at-least-once delivery upserts the same call instead of duplicating it.
// `*_missing` is the explicit missing-byte status: true means the model
// request/response (or tool output) was not stored, and the row's digest
// is the locally computed hash of the bytes the runner intended to write.
func migrateV56(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v56")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_input_manifests (
		run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		kind          TEXT NOT NULL CHECK (kind IN ('input', 'configuration')),
		digest        TEXT NOT NULL,
		s3_key        TEXT NOT NULL DEFAULT '',
		size_bytes    BIGINT NOT NULL DEFAULT 0,
		input_count   BIGINT NOT NULL DEFAULT 0,
		blob_verified BOOLEAN NOT NULL DEFAULT FALSE,
		blob_missing  BOOLEAN NOT NULL DEFAULT FALSE,
		recorded_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		verified_at   TIMESTAMPTZ,
		PRIMARY KEY (run_id, kind)
	)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS run_model_calls (
		id                BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		call_id           TEXT NOT NULL,
		stage             TEXT NOT NULL,
		scope             TEXT NOT NULL DEFAULT '',
		model             TEXT NOT NULL DEFAULT '',
		request_filename  TEXT NOT NULL DEFAULT '',
		response_filename TEXT NOT NULL DEFAULT '',
		request_sha256    TEXT NOT NULL,
		response_sha256   TEXT NOT NULL,
		request_missing   BOOLEAN NOT NULL DEFAULT FALSE,
		response_missing  BOOLEAN NOT NULL DEFAULT FALSE,
		input_tokens      BIGINT,
		output_tokens     BIGINT,
		cost_usd          DOUBLE PRECISION,
		recorded_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		UNIQUE (run_id, call_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_model_calls_run_id ON run_model_calls(run_id, recorded_at)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS run_tool_calls (
		id              BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		call_id         TEXT NOT NULL,
		stage           TEXT NOT NULL,
		scope           TEXT NOT NULL DEFAULT '',
		tool            TEXT NOT NULL,
		output_filename TEXT NOT NULL DEFAULT '',
		args_sha256     TEXT NOT NULL,
		output_sha256   TEXT NOT NULL,
		missing_bytes   BOOLEAN NOT NULL DEFAULT FALSE,
		exit_code       BIGINT,
		recorded_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		UNIQUE (run_id, call_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_tool_calls_run_id ON run_tool_calls(run_id, recorded_at)`)
	return m.migrationError()
}

// migrateV57 (#1005) adds immutable review attempts and the append-only
// stage-event stream that projects into run_stage_state.
//
// An attempt is one pipeline execution, bound to the input,
// configuration and code digests it may resume. Rows are never deleted
// or re-bound: a restart either resumes the running attempt whose
// digests match, or records a digest-mismatch terminal status and stops.
// A later execution appends the next attempt instead of editing the
// previous one.
//
// run_stage_events is append-only. `event_id` makes an at-least-once
// retry idempotent, and the (run, scope, stage, id) index supports
// rebuilding the projection. `attempt` is 0 for a legacy write that did
// not identify its attempt; production writes carry the acquired
// attempt. run_stage_state remains the projection the runner reads back
// on start, so BOOP-370 and BOOP-373 keep their behavior.
func migrateV57(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v57")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_attempts (
		run_id               TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		attempt              INTEGER NOT NULL CHECK (attempt > 0),
		input_digest         TEXT NOT NULL DEFAULT '',
		configuration_digest TEXT NOT NULL,
		code_digest          TEXT NOT NULL,
		status               TEXT NOT NULL DEFAULT 'running'
		                     CONSTRAINT run_attempts_status_check
		                     CHECK (status IN ('running', 'passed', 'failed', 'digest_mismatch')),
		created_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		finished_at          TIMESTAMPTZ,
		PRIMARY KEY (run_id, attempt)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_attempts_run ON run_attempts(run_id, attempt DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_attempts_status ON run_attempts(status) WHERE status = 'running'`)
	m.createTable(`CREATE TABLE IF NOT EXISTS run_stage_events (
		id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		attempt     INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
		event_id    TEXT NOT NULL,
		scope       TEXT NOT NULL DEFAULT '',
		stage       TEXT NOT NULL,
		status      TEXT NOT NULL
		            CONSTRAINT run_stage_events_status_check
		            CHECK (status IN ('running', 'retrying', 'passed', 'failed')),
		attempts    INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
		recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		UNIQUE (run_id, event_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stage_events_stream ON run_stage_events(run_id, attempt, id)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_stage_events_stage ON run_stage_events(run_id, scope, stage, id)`)
	return m.migrationError()
}

// migrateV58 (#1006) adds attempt lineage and live A/B comparison records.
//
// A new attempt may name the attempt whose frozen inputs it re-used, and
// the provider/model it ran with, so a comparison is attributable to
// configuration rather than input drift. run_attempt_findings is a
// snapshot of the per-run findings at the moment an attempt finished:
// the findings table is replaced by each execution, so without the
// snapshot a source attempt's findings would be gone by the time the
// next attempt reports. run_attempt_comparisons stores the runner's
// per-finding difference report against that snapshot.
func migrateV58(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v58")
	m.addColumn("run_attempts", "source_run_id", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("run_attempts", "source_attempt", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("run_attempts", "model", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("run_attempts", "provider", "TEXT NOT NULL DEFAULT ''")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_attempt_findings (
		run_id             TEXT NOT NULL,
		attempt            INTEGER NOT NULL,
		id                 TEXT NOT NULL,
		lens               TEXT NOT NULL,
		severity           TEXT NOT NULL,
		kind               TEXT NOT NULL DEFAULT '',
		path               TEXT,
		line               INTEGER,
		headline           TEXT NOT NULL,
		rationale          TEXT NOT NULL,
		posted             BOOLEAN NOT NULL DEFAULT FALSE,
		posted_comment_id  BIGINT,
		rejected_reason    TEXT,
		reject_stage       TEXT,
		validator_reason   TEXT,
		validator_verdict  TEXT,
		adversary_verdict  TEXT,
		adversary_reason   TEXT,
		recorded_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		PRIMARY KEY (run_id, attempt, id),
		FOREIGN KEY (run_id, attempt) REFERENCES run_attempts(run_id, attempt) ON DELETE CASCADE
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_attempt_findings_attempt ON run_attempt_findings(run_id, attempt)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS run_attempt_comparisons (
		run_id          TEXT NOT NULL,
		target_attempt  INTEGER NOT NULL,
		source_run_id   TEXT NOT NULL DEFAULT '',
		source_attempt  INTEGER NOT NULL DEFAULT 0,
		report          JSONB NOT NULL,
		created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		PRIMARY KEY (run_id, target_attempt),
		FOREIGN KEY (run_id, target_attempt) REFERENCES run_attempts(run_id, attempt) ON DELETE CASCADE
	)`)
	return m.migrationError()
}

// migrateV59 (#1007) adds the blob-retention ledger.
//
// Every artifact the receiver indexes gets one row here, written in the
// same transaction as its artifact row. The row is deliberately
// independent of `runs` (no FK): the run row is pruned at 365 days, but
// a blob can still be inside its Compliance retain-until window, or a
// tenant can extend it past that window, and the sweep must still find
// the object. `state` moves from live to tombstoned when the object is
// deleted; the tombstone then records what was removed — tenant, run,
// kind, key, size, digest — for the audit window.
//
// There is no index on sha256 and no dedupe: identity stays
// run/tenant-scoped, so identical bytes stored by another tenant are
// never discoverable from a digest or a shared key.
func migrateV59(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v59")
	m.createTable(`CREATE TABLE IF NOT EXISTS blob_retention (
		id           BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
		tenant_id    TEXT NOT NULL DEFAULT '',
		run_id       TEXT NOT NULL,
		kind         TEXT NOT NULL,
		s3_key       TEXT NOT NULL,
		sha256       TEXT NOT NULL DEFAULT '',
		size_bytes   BIGINT NOT NULL DEFAULT 0,
		retain_until TIMESTAMPTZ NOT NULL,
		state        TEXT NOT NULL DEFAULT 'live'
		             CONSTRAINT blob_retention_state_check
		             CHECK (state IN ('live', 'tombstoned')),
		created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
		deleted_at   TIMESTAMPTZ,
		UNIQUE (s3_key),
		CHECK ((state = 'live' AND deleted_at IS NULL)
		    OR (state = 'tombstoned' AND deleted_at IS NOT NULL))
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_blob_retention_due ON blob_retention(retain_until) WHERE state = 'live'`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_blob_retention_tenant ON blob_retention(tenant_id, state)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_blob_retention_tombstone ON blob_retention(deleted_at) WHERE state = 'tombstoned'`)
	// Backfill the artifacts that predate the ledger. The migration
	// cannot read RUSTFS_BUCKET_RETENTION_DAYS, so it uses the
	// documented 90-day default. If an object was actually written
	// with a longer explicit lock, the sweep's delete fails until the
	// real expiry and retries; it never removes a locked object early.
	// A missing object is a successful delete and becomes a tombstone.
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO blob_retention (
			tenant_id, run_id, kind, s3_key, sha256, size_bytes,
			retain_until, state, created_at
		)
		SELECT COALESCE(r.tenant_id, ''), a.run_id, a.kind, a.s3_key,
			a.sha256, a.size_bytes,
			COALESCE(a.uploaded_at, a.created_at) + interval '90 days',
			'live', a.created_at
		FROM artifacts a
		LEFT JOIN runs r ON r.id = a.run_id
		WHERE a.uploaded_at IS NOT NULL
		ON CONFLICT (s3_key) DO NOTHING
	`); err != nil {
		return fmt.Errorf("migration v59: backfill blob retention: %w", err)
	}
	return m.migrationError()
}

// migrateV61 (BOOP-532) indexes the frozen-input digests.
//
// The repo already does content addressing in the right place: as
// columns, foreign-keyed to the run. `run_input_manifests.digest` holds
// the SHA-256 of the manifest the runner wrote, per run and kind, and
// `run_attempts.input_digest` holds the digest the attempt was bound
// to. What was missing is an index, so "find every run with these
// inputs" was not a queryable operation: it was a table scan.
//
// The indexes are additive. Nothing is dropped and no column changes,
// so the runner's write path keeps the same statements; the write
// cost of the two extra index entries is measured in the ticket's
// test rather than assumed.
func migrateV61(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v61")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_input_manifests_digest ON run_input_manifests(digest)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_run_attempts_input_digest ON run_attempts(input_digest)`)
	return m.migrationError()
}

// migrateV62 (BOOP-538) adds the runner profiles.
//
// A profile is the runner type as data (ADR-WORKFLOW-B-03): the
// receiver resolves one per Job and the profile's fields override the
// Job builder's defaults. One profile exists today, `review`, and it
// reproduces today's behaviour exactly — the full-scope installation
// token, the App private key mount, the standard deadline and the
// standard resource envelope.
//
// The credential questions are open (ADR-WORKFLOW-B-03, questions 2,
// 3 and 4), so nothing here narrows a token, removes the App key
// mount, or splits autofix into its own profile.
//
// The seed row is additive and idempotent: the migration runner skips
// a block whose version is already applied, and the INSERT is a
// no-op when the row is already there.
func migrateV62(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v62")
	m.createTable(`CREATE TABLE IF NOT EXISTS profiles (
		name                 TEXT PRIMARY KEY,
		token_permissions    TEXT NOT NULL DEFAULT 'full',
		repository_scope     TEXT NOT NULL DEFAULT 'full',
		enabled_tools        JSONB NOT NULL DEFAULT '[]'::jsonb,
		engine               TEXT NOT NULL DEFAULT 'opencode',
		job_deadline_seconds INTEGER NOT NULL DEFAULT 0,
		resource_class       TEXT NOT NULL DEFAULT 'standard'
	)`)
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES ('review', 'full', 'full', '[]'::jsonb, 'opencode', 0, 'standard')
		ON CONFLICT (name) DO NOTHING`)
	return m.migrationError()
}

// migrateV63 (BOOP-522) adds the run identity's columns.
//
// The run id stopped being a name and became an identity: a bounded,
// hashed name that carries the runner's facet and the tenant. Three
// columns come with it.
//
//   - workflow_id is the durable orchestrator's workflow that owns
//     the run (BOOP-523). It is empty for every run that was not
//     started through the orchestrator, which is every run today:
//     the orchestrator's wiring landed, but no path enqueues yet
//     (BOOP-526). The completion bridge reads it to address the
//     workflow that is waiting for the runner's terminal POST
//     (BOOP-527).
//   - facet is the runner profile's name, and it is the facet the
//     run identity hashes. The default is the review profile, which
//     is the only profile that exists today, so every row written
//     before this migration reads as a review.
//   - attempt is the run's attempt number: 0 for the first run of a
//     head SHA, and the next number for a re-run. It replaces the
//     `-r{N}` suffix in the run id, which made the attempt number a
//     thing a count of name prefixes had to recover.
//
// The indexes are additive. idx_runs_workflow_id is partial over
// the non-empty values, because the column is empty for every run
// until the orchestrator starts enqueueing, and an index over the
// empty strings would be an index over nothing. idx_runs_pr_review
// covers the pull request's runs and their attempts, which is the
// count the re-run path makes.
//
// The columns are additive and defaulted, so the runner's write path
// keeps the same statements it had.
func migrateV63(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v63")
	m.addColumn("runs", "workflow_id", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("runs", "facet", "TEXT NOT NULL DEFAULT 'review'")
	m.addColumn("runs", "attempt", "INTEGER NOT NULL DEFAULT 0")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_workflow_id ON runs(workflow_id) WHERE workflow_id <> ''`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_pr_review ON runs(tenant_id, owner, repo, pr_number, attempt)`)
	return m.migrationError()
}

// migrateV64 (BOOP-536) adds the webhook event log.
//
// One row per accepted delivery: the event type, the delivery id,
// the tenant, the subject, the HMAC outcome, the received time and
// the payload.
//
// The delivery id is the primary key because it is the dedupe key. A
// redelivery after a receiver restart is recognised as a redelivery
// rather than as a first-time event, which is what the in-memory
// delivery ring could not do.
//
// The tenant is a plain column and not a foreign key. A delivery can
// arrive before the tenant's row exists (a fresh install's first
// delivery, and the legacy path's deliveries, which belong to no
// tenant at all), and a foreign key would refuse to record them.
//
// The payload is the short-lived part: payload_expires_at says when
// it is pruned, and the pruning clears the payload column only. The
// facts around it — the event type, the subject, the coordinates the
// graph needs — are kept for the life of the tenant.
//
// The indexes are additive. idx_webhook_events_payload_expiry is
// partial over the rows that still carry a payload, because the
// pruning sweep only touches those.
func migrateV64(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v64")
	m.createTable(`CREATE TABLE IF NOT EXISTS webhook_events (
		id                 TEXT PRIMARY KEY,
		event_type         TEXT NOT NULL,
		tenant_id          TEXT NOT NULL DEFAULT '',
		installation_id    INTEGER NOT NULL DEFAULT 0,
		subject_type       TEXT NOT NULL DEFAULT '',
		subject_ref        TEXT NOT NULL DEFAULT '',
		pr_number          INTEGER,
		head_sha           TEXT NOT NULL DEFAULT '',
		comment_parent     TEXT NOT NULL DEFAULT '',
		hmac_outcome       TEXT NOT NULL,
		outcome            TEXT NOT NULL DEFAULT 'accepted',
		received_at        TEXT NOT NULL,
		payload            TEXT NOT NULL DEFAULT '',
		payload_truncated  BOOLEAN NOT NULL DEFAULT FALSE,
		payload_expires_at TEXT NOT NULL,
		created_at         TEXT NOT NULL,
		updated_at         TEXT NOT NULL
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_webhook_events_tenant_received ON webhook_events(tenant_id, received_at)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_webhook_events_type ON webhook_events(event_type)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_webhook_events_payload_expiry ON webhook_events(payload_expires_at) WHERE payload <> ''`)
	return m.migrationError()
}

// migrateV65 (BOOP-553) adds the themes.
//
// A theme is a product area: the foreman groups work into themes and
// the learning runner accumulates knowledge under them. A theme is
// proposed (waiting for the tenant to confirm it), confirmed (the
// tenant's own, or a proposal they confirmed) or archived.
//
// The theme_entries table is the work grouped under a theme, and it
// carries the name the work was grouped under. A rename changes the
// theme's title and leaves the entries alone: the old name stays on
// the records that carry it, so the record of what the work was
// grouped under survives the rename.
//
// The goal_id column is the goal the theme serves. The goals table
// lands with BOOP-551, so nothing reads the column yet; it is here so
// the reference is not invented twice.
func migrateV65(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v65")
	m.createTable(`CREATE TABLE IF NOT EXISTS themes (
		id          TEXT PRIMARY KEY,
		tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		title       TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '',
		state       TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'confirmed', 'archived')),
		goal_id     TEXT NOT NULL DEFAULT '',
		created_at  TEXT NOT NULL,
		updated_at  TEXT NOT NULL
	)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS theme_entries (
		id            TEXT PRIMARY KEY,
		theme_id      TEXT NOT NULL REFERENCES themes(id) ON DELETE CASCADE,
		tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		grouped_under TEXT NOT NULL,
		created_at    TEXT NOT NULL
	)`)
	// idx_themes_tenant_state feeds the console's view: the
	// proposals first, then the confirmed ones.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_themes_tenant_state ON themes(tenant_id, state, title)`)
	// idx_theme_entries_theme feeds the theme's entry count, which
	// the list reads for every theme it returns.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_theme_entries_theme ON theme_entries(theme_id)`)
	return m.migrationError()
}

// migrateV67 (BOOP-564, BOOP-565) narrows the runner profiles'
// installation tokens and adds the review-autofix profile.
//
// v62 seeded the review profile with the placeholder scope
// ('full' / 'full'): the receiver minted a full-scope installation
// token for every Job and mounted the App private key into the
// runner. This migration is the credential boundary:
//
//   - the review row's token_permissions become the narrowed set the
//     review runner needs — contents: read (clone), issues: write
//     (the status thread is an issue comment), pull_requests: write
//     (post review comments, resolve threads, minimize outdated
//     comments) and metadata: read (always granted). It cannot push.
//     The repository scope becomes 'repo': the token acts on the one
//     repository the run targets, never the whole installation.
//   - a new review-autofix row (BOOP-565) carries the same set with
//     contents: write — it reviews, comments, and pushes the fix
//     commit to the branch the run is given, and to nothing else.
//     The runner refuses a push anywhere else.
//
// The review profile's existing row is rewritten only while it still
// holds the untouched 'full' scope — an operator who already narrowed
// or widened the row is left alone, the same guard migrateV54 uses.
// The INSERT is idempotent and the seed's JobDeadlineSeconds stays 0
// (the receiver's own deadline applies).
func migrateV67(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v67")
	m.exec(`UPDATE profiles
		SET token_permissions = '{"contents":"read","metadata":"read","issues":"write","pull_requests":"write"}'
		WHERE name = 'review' AND token_permissions = 'full'`)
	m.exec(`UPDATE profiles
		SET repository_scope = 'repo'
		WHERE name = 'review' AND repository_scope = 'full'`)
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'review-autofix',
			'{"contents":"write","metadata":"read","issues":"write","pull_requests":"write"}',
			'repo', '[]'::jsonb, 'opencode', 0, 'standard'
		)
		ON CONFLICT (name) DO NOTHING`)
	return m.migrationError()
}

// migrateV66 (BOOP-539 with BOOP-547) gives a queued run a feed
// position before its Job exists. enqueued_at is written once, when
// the workflow is enqueued, and never updated: started_at stays the
// immutable start time for every run that has one.
//
// started_at was NOT NULL because every run used to have a Job at
// insertion time. A queued row does not, so the column becomes
// nullable. Existing rows are untouched — no backfill, no rewrite of
// a landed migration. The feed orders and paginates on
// COALESCE(started_at, enqueued_at), and the matching expression
// index serves that order without a sort.
func migrateV66(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v66")
	m.addColumn("runs", "enqueued_at", "TIMESTAMPTZ")
	if _, err := tx.ExecContext(ctx, `ALTER TABLE runs ALTER COLUMN started_at DROP NOT NULL`); err != nil {
		return fmt.Errorf("migration v66: make started_at nullable: %w", err)
	}
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_feed_order ON runs ((COALESCE(started_at, enqueued_at)) DESC, id DESC)`)
	return m.migrationError()
}

// migrateV60 (#1007 review) adds the delete-retry columns to an
// existing blob_retention table and rebuilds the due index around them.
//
// v59 is landed on databases that ran the earlier build of this branch,
// so its CREATE TABLE cannot be extended in place: the migration runner
// skips any block whose version is not below the stored user_version.
// The columns are additive and defaulted, and `m.addColumn` is
// idempotent. `DROP INDEX` + `CREATE INDEX` is what lets a database that
// already has the old retain_until index pick up the new ordering;
// `CREATE INDEX IF NOT EXISTS` alone would leave the old index in place.
func migrateV60(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v60")
	m.addColumn("blob_retention", "delete_attempts", "INTEGER NOT NULL DEFAULT 0")
	m.addColumn("blob_retention", "last_attempt_at", "TIMESTAMPTZ")
	if _, err := tx.ExecContext(ctx, `DROP INDEX IF EXISTS idx_blob_retention_due`); err != nil {
		return fmt.Errorf("migration v60: drop due index: %w", err)
	}
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_blob_retention_due ON blob_retention(last_attempt_at ASC NULLS FIRST, retain_until ASC) WHERE state = 'live'`)
	return m.migrationError()
}

// migrateV68 (BOOP-559) gives a run an anchor: the subject it is about.
//
// A run used to require a pull request — pr_number was NOT NULL — so a
// triage, planning or coding run, which has no PR yet, could not be
// recorded. The PR becomes one possible anchor rather than the only
// one: anchor_type says what kind of subject it is (the closed list is
// owned by the store), and anchor_ref names it. A review keeps writing
// both the anchor and pr_number, so every PR-scoped query is unchanged.
//
// Both columns are additive and defaulted, so every existing row reads
// as a PR anchor with an empty reference and the migration never
// rewrites a landed row. pr_number becomes nullable in this same block
// (the runs-to-prs composite FK is MATCH SIMPLE, so a NULL simply stops
// the constraint from checking — no constraint is dropped or
// recreated, and a row with a PR is still checked).
func migrateV68(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v68")
	m.addColumn("runs", "anchor_type", "TEXT NOT NULL DEFAULT 'pr'")
	m.addColumn("runs", "anchor_ref", "TEXT NOT NULL DEFAULT ''")
	if _, err := tx.ExecContext(ctx, `ALTER TABLE runs ALTER COLUMN pr_number DROP NOT NULL`); err != nil {
		return fmt.Errorf("migration v68: make pr_number nullable: %w", err)
	}
	return m.migrationError()
}

// migrateV69 (BOOP-1369) creates the concern-bundle tables.
//
// A concern bundle is a named group of review skills that answer the
// same question kind. The bundle carries the question kind, the
// contract kinds it applies to, and its always-on flag; the
// membership table carries the skills in the bundle.
//
// The membership row references its bundle, so a skill can never
// belong to a bundle that does not exist, and deleting a bundle
// takes its membership with it.
//
// Additive: two new tables, no existing row is read or rewritten.
// The rows arrive from the generated bundle seed at boot.
func migrateV69(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v69")
	m.createTable(`CREATE TABLE IF NOT EXISTS concern_bundles (
			name           TEXT PRIMARY KEY,
			question_kind  TEXT NOT NULL,
			description    TEXT NOT NULL DEFAULT '',
			contract_kinds JSONB NOT NULL DEFAULT '[]'::jsonb,
			always_on      BOOLEAN NOT NULL DEFAULT FALSE,
			enabled        BOOLEAN NOT NULL DEFAULT TRUE,
			created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
		)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS concern_bundle_skills (
			bundle_name    TEXT NOT NULL REFERENCES concern_bundles(name) ON DELETE CASCADE,
			skill_name     TEXT NOT NULL,
			PRIMARY KEY (bundle_name, skill_name)
		)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_concern_bundle_skills_skill ON concern_bundle_skills(skill_name)`)
	return m.migrationError()
}

// migrateV70 (BOOP-1370) renames the tier ceiling column: the ladder
// counts packets, not skills.
//
// Under the plan model a run dispatches packets, and a packet carries a
// whole concern bundle, so the old "skills per review" ceiling bought a
// fraction of the coverage its number read like. The ladder's numbers do
// not change — solo 3, power_solo 5, team 8, enterprise 12 — only the
// unit does, so the rename keeps every row and every number.
//
// The seeded descriptions name the unit, so they are rewritten too.
// Each UPDATE is guarded on the old text, so a description an operator
// edited keeps its words.
func migrateV70(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v70")
	// The rename is guarded: a database whose rename landed but whose
	// version row did not must not fail the next boot.
	renamed, err := hasColumn(ctx, tx, "tier_skill_quotas", "max_packets_per_review")
	if err != nil {
		return fmt.Errorf("migration v70: read the quota columns: %w", err)
	}
	if !renamed {
		m.exec(`ALTER TABLE tier_skill_quotas
			RENAME COLUMN max_skills_per_review TO max_packets_per_review`)
	}
	m.exec(`UPDATE tier_skill_quotas SET description = 'three packets per review'
		WHERE tier = 'solo' AND description = 'the starter ceiling'`)
	m.exec(`UPDATE tier_skill_quotas SET description = 'five packets per review'
		WHERE tier = 'power_solo' AND description = 'the homelab rung'`)
	m.exec(`UPDATE tier_skill_quotas SET description = 'eight packets per review'
		WHERE tier = 'team' AND description = 'multi-team depth'`)
	m.exec(`UPDATE tier_skill_quotas SET description = 'twelve packets per review'
		WHERE tier = 'enterprise' AND description = 'the full catalog per review'`)
	return m.migrationError()
}

// migrateV71 (BOOP-551) adds the per-tenant concurrency budget.
//
// The column is how many reviews a tenant may have in flight at once.
// It defaults to 0, which reads as "use the plan's default", so no
// existing tenant changes behaviour: the budget is only consulted
// once the receiver runs in the isolated mode, where the per-repo
// Lease no longer serialises a repository's reviews.
//
// Additive: one column with a default, no existing row is read or
// rewritten.
func migrateV71(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v71")
	has, err := hasColumn(ctx, tx, "tenants", "max_concurrent_reviews")
	if err != nil {
		return fmt.Errorf("migration v71: read the tenant columns: %w", err)
	}
	if !has {
		m.exec(`ALTER TABLE tenants
			ADD COLUMN max_concurrent_reviews BIGINT NOT NULL DEFAULT 0`)
	}
	// The tenant's queue is read two ways, and the table's only key is
	// the pull request coordinate: every tenant's parked reviews
	// (WHERE tenant_id = $1 ORDER BY requested_at) and the distinct
	// tenants that have any (SELECT DISTINCT tenant_id). Both were a
	// seq scan plus a sort, once per tick and once per drained
	// tenant. The composite index answers both.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_pr_pending_reviews_tenant_requested
		ON pr_pending_reviews (tenant_id, requested_at)`)
	// The tenant's active runs are counted on every drain tick, and
	// the runs table has no index that narrows the count: it scans
	// the tenant's whole run history, which grows without bound. The
	// partial index answers the count in O(active) instead of
	// O(history), and it is small: only the rows that hold a slot.
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_tenant_active
		ON runs (tenant_id) WHERE status IN ('pending', 'running')`)
	return m.migrationError()
}

// migrateV72 (#1367) adds stack-vector stamping and staleness columns
// to runs, plus ancestor-delta metadata on pr_pending_reviews.
//
// Additive: every column has a default so existing rows read as
// non-stacked and non-stale without rewriting history.
func migrateV72(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v72")
	m.addColumn("runs", "stack_vector", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("runs", "stack_root_key", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("runs", "stale", "BOOLEAN NOT NULL DEFAULT FALSE")
	m.addColumn("runs", "stale_at", "TIMESTAMPTZ")
	m.addColumn("runs", "stale_reason", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("pr_pending_reviews", "ancestor_delta_json", "TEXT NOT NULL DEFAULT ''")
	m.addColumn("pr_pending_reviews", "reason", "TEXT NOT NULL DEFAULT ''")
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_stack_root_active
		ON runs (tenant_id, stack_root_key) WHERE status IN ('pending', 'running') AND stack_root_key <> ''`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_runs_repo_stack_vector
		ON runs (owner, repo) WHERE stack_vector <> '' AND stale = FALSE`)
	return m.migrationError()
}

// migrateV73 (BOOP-562, #1072) adds the durable routing table.
//
// Each row maps a GitHub webhook event type to a runner profile,
// scoped either to the platform default (tenant_id = '') or to a
// specific tenant override (tenant_id = '<slug>').
//
// profile_name is deliberately not a foreign key to profiles(name):
// a disabled rule (such as an app-management event with no runner
// profile, or a future disabled issues -> triage rule before the
// triage profile lands) does not require its target profile to exist
// yet. Enabled rules must name an existing profile, enforced by the
// store layer on both save and load (store.ErrUnknownProfile) and by
// the CHECK constraint below that refuses an enabled row with an
// empty profile name.
//
// The platform default rows are seeded idempotently from the
// receiver's canonical event switch vocabulary (ON CONFLICT DO
// NOTHING), so existing operator edits are preserved.
func migrateV73(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v73")
	m.createTable(`CREATE TABLE IF NOT EXISTS routing_rules (
		tenant_id    TEXT NOT NULL DEFAULT '',
		event_type   TEXT NOT NULL,
		profile_name TEXT NOT NULL DEFAULT '',
		enabled      BOOLEAN NOT NULL DEFAULT FALSE,
		created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (tenant_id, event_type),
		CHECK (NOT enabled OR profile_name <> '')
	)`)
	m.exec(`INSERT INTO routing_rules (tenant_id, event_type, profile_name, enabled) VALUES
		('', 'pull_request', 'review', TRUE),
		('', 'issue_comment', 'review', TRUE),
		('', 'installation', '', FALSE),
		('', 'installation_repositories', '', FALSE)
		ON CONFLICT (tenant_id, event_type) DO NOTHING`)
	return m.migrationError()
}

// migrateV74 (BOOP-534, #1044) adds the run_verdicts table keyed by
// (run_id, attempt). Each row stores the two-dimension PR review
// verdict (ticket-completion and code-correctness), their scores,
// thresholds, sources, reasons, combined outcome (met / not_met),
// missing reasons, and the linked GitHub issue reference + frozen
// content digest so the console can project the verdict per attempt.
func migrateV74(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v74")
	m.createTable(`CREATE TABLE IF NOT EXISTS run_verdicts (
		run_id                      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		attempt                     INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
		outcome                     TEXT NOT NULL CHECK (outcome IN ('met', 'not_met')),
		ticket_completion_met       BOOLEAN NOT NULL,
		ticket_completion_score     DOUBLE PRECISION NOT NULL DEFAULT 0,
		ticket_completion_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.8,
		ticket_completion_source    TEXT NOT NULL DEFAULT 'deterministic',
		ticket_completion_reason    TEXT NOT NULL DEFAULT '',
		code_correctness_met        BOOLEAN NOT NULL,
		code_correctness_score      DOUBLE PRECISION NOT NULL DEFAULT 0,
		code_correctness_threshold  DOUBLE PRECISION NOT NULL DEFAULT 0.8,
		code_correctness_source     TEXT NOT NULL DEFAULT 'deterministic',
		code_correctness_reason     TEXT NOT NULL DEFAULT '',
		missing_json                TEXT NOT NULL DEFAULT '[]',
		linked_issue_ref            TEXT NOT NULL DEFAULT '',
		linked_issue_digest         TEXT NOT NULL DEFAULT '',
		recorded_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (run_id, attempt)
	)`)
	return m.migrationError()
}

// migrateV75 (BOOP-560, #1070) creates the tickets and ticket_adoptions tables.
//
// A ticket is a first-class work item scoped to a tenant: a GitHub issue,
// a Linear issue, or an authored item. Uniqueness on (tenant_id, source,
// external_id) keeps webhook redeliveries idempotent. The body is stored
// alongside its SHA-256 hex digest (body_digest) so downstream reviews can
// anchor against a frozen ticket version.
//
// goal_id and theme_id are nullable: a ticket with goal_id IS NULL is
// "Not adopted". Adopting a ticket sets goal_id (and optional theme_id)
// on tickets and appends an immutable row to ticket_adoptions.
//
// Both tables cascade on tenant deletion (ON DELETE CASCADE).
func migrateV75(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v75")
	m.createTable(`CREATE TABLE IF NOT EXISTS tickets (
		id          TEXT PRIMARY KEY,
		tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		source      TEXT NOT NULL CHECK (source IN ('github_issue', 'linear_issue', 'authored')),
		external_id TEXT NOT NULL,
		state       TEXT NOT NULL CHECK (state IN ('new', 'not_run', 'triaged', 'planned', 'in_review', 'done', 'closed')),
		title       TEXT NOT NULL,
		body        TEXT NOT NULL DEFAULT '',
		body_digest TEXT NOT NULL,
		url         TEXT NOT NULL DEFAULT '',
		owner       TEXT NOT NULL DEFAULT '',
		repo        TEXT NOT NULL DEFAULT '',
		number      INTEGER,
		goal_id     TEXT,
		theme_id    TEXT,
		created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE (tenant_id, source, external_id)
	)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS ticket_adoptions (
		id         TEXT PRIMARY KEY,
		ticket_id  TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
		tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		goal_id    TEXT NOT NULL,
		theme_id   TEXT,
		adopted_by TEXT NOT NULL,
		adopted_at TIMESTAMPTZ NOT NULL DEFAULT now()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tickets_tenant_updated ON tickets(tenant_id, updated_at DESC, id DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tickets_tenant_unadopted ON tickets(tenant_id, updated_at DESC, id DESC) WHERE goal_id IS NULL`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tickets_tenant_goal ON tickets(tenant_id, goal_id) WHERE goal_id IS NOT NULL`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_tickets_tenant_state ON tickets(tenant_id, state)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_ticket_adoptions_ticket ON ticket_adoptions(ticket_id, adopted_at DESC, id DESC)`)
	return m.migrationError()
}

// migrateV76 (BOOP-561, #1071) creates the edges table for the typed link graph.
//
// Each row records one directed, tenant-scoped relationship between two nodes
// (ticket, pr, commit, run) with a closed edge kind vocabulary (pr_has_review,
// pr_has_commit, ticket_has_pr, run_evaluates_commit).
//
// Uniqueness on (tenant_id, from_type, from_ref, to_type, to_ref, kind) keeps
// edge inserts idempotent across webhook redeliveries and reruns. Deleting a
// tenant cascades cleanly to all of its edges via ON DELETE CASCADE.
func migrateV76(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v76")
	m.createTable(`CREATE TABLE IF NOT EXISTS edges (
		id         TEXT PRIMARY KEY,
		tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		from_type  TEXT NOT NULL,
		from_ref   TEXT NOT NULL,
		to_type    TEXT NOT NULL,
		to_ref     TEXT NOT NULL,
		kind       TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		CONSTRAINT edges_from_type_check   CHECK (from_type IN ('ticket', 'pr', 'commit', 'run')),
		CONSTRAINT edges_to_type_check     CHECK (to_type IN ('ticket', 'pr', 'commit', 'run')),
		CONSTRAINT edges_kind_check        CHECK (kind IN ('pr_has_review', 'pr_has_commit', 'ticket_has_pr', 'run_evaluates_commit')),
		CONSTRAINT edges_from_ref_nonempty CHECK (from_ref <> ''),
		CONSTRAINT edges_to_ref_nonempty   CHECK (to_ref <> ''),
		CONSTRAINT edges_unique_edge       UNIQUE (tenant_id, from_type, from_ref, to_type, to_ref, kind)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_edges_tenant_from ON edges(tenant_id, from_type, from_ref, kind)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_edges_tenant_to ON edges(tenant_id, to_type, to_ref, kind)`)
	return m.migrationError()
}

// migrateV77 (BOOP-571, #1081) seeds the triage runner profile, enables
// the untouched platform default issues -> triage routing rule, and
// creates ticket_triage_verdicts for durable machine-readable triage
// outcomes.
//
// The triage profile reads repository contents and issues and writes
// issue comments (`contents: read`, `metadata: read`, `issues: write`);
// it cannot push code. It carries its own 600s deadline, the `light`
// resource class, and `workflow:dispatch` in enabled_tools so an
// actionable triage verdict can hand off to planning via BOOP-570.
func migrateV77(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v77")
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'triage',
			'{"contents":"read","metadata":"read","issues":"write"}',
			'repo', '["workflow:dispatch"]'::jsonb, 'opencode', 600, 'light'
		)
		ON CONFLICT (name) DO NOTHING`)
	m.exec(`UPDATE routing_rules
		SET enabled = TRUE, updated_at = NOW()
		WHERE tenant_id = '' AND event_type = 'issues' AND profile_name = 'triage' AND enabled = FALSE`)
	m.exec(`INSERT INTO routing_rules (tenant_id, event_type, profile_name, enabled)
		VALUES ('', 'issues', 'triage', TRUE)
		ON CONFLICT (tenant_id, event_type) DO NOTHING`)
	m.createTable(`CREATE TABLE IF NOT EXISTS ticket_triage_verdicts (
		id            TEXT PRIMARY KEY,
		tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		ticket_id     TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
		run_id        TEXT NOT NULL,
		outcome       TEXT NOT NULL
		              CONSTRAINT ticket_triage_verdicts_outcome_check
		              CHECK (outcome IN ('triaged', 'not_run')),
		reproducible  BOOLEAN NOT NULL,
		is_bug        BOOLEAN NOT NULL,
		is_actionable BOOLEAN NOT NULL,
		reason        TEXT NOT NULL
		              CONSTRAINT ticket_triage_verdicts_reason_check
		              CHECK (length(trim(reason)) > 0),
		evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
		next_profile  TEXT NOT NULL DEFAULT '',
		recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE (run_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_ticket_triage_verdicts_ticket ON ticket_triage_verdicts(tenant_id, ticket_id, recorded_at DESC)`)
	return m.migrationError()
}

// migrateV78 (BOOP-551, #1061) creates initiatives, goals, and goal_criteria.
//
// Initiatives group goals with at most one level of nesting (enforced by the
// store layer). Goals carry tenant-controlled state (draft, active, blocked,
// met, abandoned) and zero or more machine-checkable acceptance criteria in
// goal_criteria. Each criterion binds one platform-fixed dimension (unique per
// goal) to a tenant-editable question and a threshold within [0.5, 0.95].
//
// All three tables cascade cleanly on tenant deletion (ON DELETE CASCADE).
func migrateV78(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v78")
	m.createTable(`CREATE TABLE IF NOT EXISTS initiatives (
		id          TEXT PRIMARY KEY,
		tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		parent_id   TEXT REFERENCES initiatives(id) ON DELETE SET NULL,
		title       TEXT NOT NULL
		            CONSTRAINT initiatives_title_check
		            CHECK (length(trim(title)) > 0),
		description TEXT NOT NULL DEFAULT '',
		created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_initiatives_tenant_created ON initiatives(tenant_id, created_at DESC)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS goals (
		id            TEXT PRIMARY KEY,
		tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		initiative_id TEXT REFERENCES initiatives(id) ON DELETE SET NULL,
		title         TEXT NOT NULL
		              CONSTRAINT goals_title_check
		              CHECK (length(trim(title)) > 0),
		why           TEXT NOT NULL DEFAULT '',
		deadline      TIMESTAMPTZ,
		state         TEXT NOT NULL DEFAULT 'draft'
		              CONSTRAINT goals_state_check
		              CHECK (state IN ('draft', 'active', 'blocked', 'met', 'abandoned')),
		created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_goals_tenant_updated ON goals(tenant_id, updated_at DESC, id DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_goals_tenant_initiative ON goals(tenant_id, initiative_id) WHERE initiative_id IS NOT NULL`)
	m.createTable(`CREATE TABLE IF NOT EXISTS goal_criteria (
		id         TEXT PRIMARY KEY,
		goal_id    TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
		tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		dimension  TEXT NOT NULL
		           CONSTRAINT goal_criteria_dimension_check
		           CHECK (dimension IN ('ticket-completion', 'code-correctness', 'change-clarity', 'context-readiness', 'review-coverage', 'finding-severity')),
		question   TEXT NOT NULL
		           CONSTRAINT goal_criteria_question_check
		           CHECK (length(trim(question)) > 0),
		threshold  DOUBLE PRECISION NOT NULL DEFAULT 0.8
		           CONSTRAINT goal_criteria_threshold_check
		           CHECK (threshold >= 0.5 AND threshold <= 0.95),
		position   INTEGER NOT NULL DEFAULT 0,
		created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		UNIQUE (goal_id, dimension)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_goal_criteria_goal ON goal_criteria(goal_id, position ASC)`)
	return m.migrationError()
}

// migrateV79 (BOOP-572, #1082) seeds the planning runner profile and
// creates the plans and plan_items tables for durable development plans.
//
// The planning profile reads repository contents, metadata, and issues
// (`contents: read`, `metadata: read`, `issues: read`); it does not write
// code and cannot push. It carries its own 900s (15m) deadline, the
// `light` resource class, and `workflow:dispatch` in enabled_tools so a
// completed plan can hand off downstream.
//
// plans stores one durable development plan per run_id (idempotent on
// runner retry) linked to a tenant and goal, plus frozen input digests
// and any pending proposed_themes_json awaiting tenant confirmation.
// plan_items stores the theme-grouped work items referencing confirmed
// themes and tenant tickets. Both tables cascade cleanly on tenant
// deletion.
func migrateV79(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v79")
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'planning',
			'{"contents":"read","metadata":"read","issues":"read"}',
			'repo', '["workflow:dispatch"]'::jsonb, 'opencode', 900, 'light'
		)
		ON CONFLICT (name) DO NOTHING`)
	m.createTable(`CREATE TABLE IF NOT EXISTS plans (
		id                   TEXT PRIMARY KEY,
		tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		goal_id              TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
		run_id               TEXT NOT NULL,
		status               TEXT NOT NULL DEFAULT 'ready'
		                     CONSTRAINT plans_status_check
		                     CHECK (status IN ('ready', 'in_flight', 'completed', 'superseded')),
		input_ticket_digest  TEXT NOT NULL DEFAULT '',
		input_repo_ref       TEXT NOT NULL DEFAULT '',
		input_repo_sha       TEXT NOT NULL DEFAULT '',
		proposed_themes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
		created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		UNIQUE (run_id)
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_plans_tenant_goal ON plans(tenant_id, goal_id, created_at DESC, id DESC)`)
	m.createTable(`CREATE TABLE IF NOT EXISTS plan_items (
		id                 TEXT PRIMARY KEY,
		plan_id            TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
		tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		theme_id           TEXT NOT NULL REFERENCES themes(id) ON DELETE CASCADE,
		ticket_id          TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
		title              TEXT NOT NULL
		                   CONSTRAINT plan_items_title_check
		                   CHECK (length(trim(title)) > 0),
		branch             TEXT NOT NULL DEFAULT '',
		pr_number          INTEGER NOT NULL DEFAULT 0,
		pr_url             TEXT NOT NULL DEFAULT '',
		scope              TEXT NOT NULL
		                   CONSTRAINT plan_items_scope_check
		                   CHECK (length(trim(scope)) > 0),
		definition_of_done TEXT NOT NULL
		                   CONSTRAINT plan_items_dod_check
		                   CHECK (length(trim(definition_of_done)) > 0),
		state              TEXT NOT NULL DEFAULT 'planned'
		                   CONSTRAINT plan_items_state_check
		                   CHECK (state IN ('planned', 'in_flight', 'in_review', 'done', 'blocked')),
		position           INTEGER NOT NULL DEFAULT 0,
		created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_plan_items_plan_pos ON plan_items(plan_id, position ASC, id ASC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_plan_items_tenant_ticket ON plan_items(tenant_id, ticket_id)`)
	return m.migrationError()
}

// migrateV80 (BOOP-573, #1083) seeds the coding runner profile, adds the
// per-plan coding cost columns, and extends the edges vocabularies.
//
// The coding profile (trust envelope recorded 2026-12-24 in
// docs/references/2026-12-24-coding-trust-envelope.md) narrows from the
// existing platform App ceiling exactly as review-autofix does:
// contents/metadata/issues/pull_requests, write where the coder must
// act, scoped to the one repository. Its 1800s deadline stays inside
// the 3300s installation-token TTL, so no token-refresh path exists.
// It holds no workflow:dispatch scope.
//
// plans gains cost_cap_usd (nullable; NULL means record-only with no
// dispatch refusal, and no global default amount exists anywhere) and
// coding_cost_usd (the accumulated recorded coding cost, default 0).
//
// edges gains the plan_item node type and the plan_item_has_pr kind so
// a pull request records the plan item it came from as an edge row.
// The v76 CHECK constraints are replaced additively with wider ones.
func migrateV80(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v80")
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'coding',
			'{"contents":"write","metadata":"read","issues":"write","pull_requests":"write"}',
			'repo', '[]'::jsonb, 'opencode', 1800, 'standard'
		)
		ON CONFLICT (name) DO NOTHING`)
	m.exec(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS cost_cap_usd DOUBLE PRECISION`)
	m.exec(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS coding_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0`)
	m.exec(`ALTER TABLE edges DROP CONSTRAINT IF EXISTS edges_from_type_check`)
	m.exec(`ALTER TABLE edges DROP CONSTRAINT IF EXISTS edges_to_type_check`)
	m.exec(`ALTER TABLE edges DROP CONSTRAINT IF EXISTS edges_kind_check`)
	m.exec(`ALTER TABLE edges ADD CONSTRAINT edges_from_type_check CHECK (from_type IN ('ticket', 'pr', 'commit', 'run', 'plan_item'))`)
	m.exec(`ALTER TABLE edges ADD CONSTRAINT edges_to_type_check CHECK (to_type IN ('ticket', 'pr', 'commit', 'run', 'plan_item'))`)
	m.exec(`ALTER TABLE edges ADD CONSTRAINT edges_kind_check CHECK (kind IN ('pr_has_review', 'pr_has_commit', 'ticket_has_pr', 'run_evaluates_commit', 'plan_item_has_pr'))`)
	return m.migrationError()
}

// migrateV81 (BOOP-574, #1084) seeds the coding foreman profile, records
// plan approval, widens the plan status vocabulary with `approved` and
// `halted`, and adds the merge records table.
//
// The coding-foreman profile (trust envelope recorded 2026-12-24 in
// docs/references/2026-12-24-coding-foreman-trust-envelope.md) narrows
// from the existing platform App ceiling to contents and
// pull_requests write, scoped to the one repository, and holds
// workflow:dispatch scope so the foreman can dispatch coding runners
// through the dispatch path. Its 1800s deadline stays inside the 3300s
// installation-token TTL, like the coding profile's.
//
// plans gains approved_at and approved_by (the tenant approval recorded
// before any coder dispatch; both empty until ApprovePlan lands one),
// and its status CHECK widens additively with `approved` (the tenant
// approved the grouped plan) and `halted` (a merge was refused by
// branch protection; see the trust envelope decision 2).
//
// merge_records is the receiver half of BOOP-556: one durable row per
// foreman merge attempt, outcome `merged` or
// `merge_refused_by_branch_protection`.
func migrateV81(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v81")
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'coding-foreman',
			'{"contents":"write","pull_requests":"write"}',
			'repo', '["workflow:dispatch"]'::jsonb, 'opencode', 1800, 'standard'
		)
		ON CONFLICT (name) DO NOTHING`)
	m.exec(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`)
	m.exec(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS approved_by TEXT NOT NULL DEFAULT ''`)
	m.exec(`ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_status_check`)
	m.exec(`ALTER TABLE plans ADD CONSTRAINT plans_status_check CHECK (status IN ('ready', 'approved', 'in_flight', 'completed', 'superseded', 'halted'))`)
	m.createTable(`CREATE TABLE IF NOT EXISTS merge_records (
		id                   TEXT PRIMARY KEY,
		tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		plan_id              TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
		plan_item_id         TEXT NOT NULL REFERENCES plan_items(id) ON DELETE CASCADE,
		foreman_run_id       TEXT NOT NULL DEFAULT '',
		goal_id              TEXT NOT NULL DEFAULT '',
		owner                TEXT NOT NULL,
		repo                 TEXT NOT NULL,
		pr_number            INTEGER NOT NULL,
		pr_url               TEXT NOT NULL DEFAULT '',
		head_sha             TEXT NOT NULL,
		merge_commit_sha     TEXT NOT NULL DEFAULT '',
		verdict_outcome      TEXT NOT NULL DEFAULT '',
		goal_thresholds_met  BOOLEAN NOT NULL DEFAULT FALSE,
		outcome              TEXT NOT NULL
		                     CONSTRAINT merge_records_outcome_check
		                     CHECK (outcome IN ('merged', 'merge_refused_by_branch_protection')),
		created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_merge_records_plan ON merge_records(plan_id, created_at ASC, id ASC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_merge_records_tenant_item ON merge_records(tenant_id, plan_item_id, created_at DESC, id DESC)`)
	return m.migrationError()
}

// migrateV82 (BOOP-575, #1085) seeds the learning runner profile,
// creates the knowledge entries table, and enables the platform
// default push -> learning routing rule.
//
// The learning profile reads commits, issues, and pull requests and
// writes nothing to GitHub: contents/metadata/issues/pull_requests
// all read, scoped to the one repository, on the light resource
// class with a 900s deadline. It holds no workflow:dispatch scope;
// its only writes are knowledge entries in this store (trust
// envelope in docs/references/2026-12-24-learning-trust-envelope.md).
//
// knowledge_entries stores one learned thing per row with its
// provenance: the run and the ticket-or-commit it came from, the
// pull request when present, an attributed impact claim (empty for
// a direct base-branch push with no PR/ticket evidence), measured
// goal progress (empty when unmeasured), the runner confidence, and
// when it was learned. The CHECK constraints mirror the store-level
// recording rules in knowledge.go so the table cannot hold an entry
// the envelope forbids. ticket_id carries no foreign key: an entry
// keeps its provenance after the ticket row is gone.
func migrateV82(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v82")
	m.exec(`INSERT INTO profiles (
			name, token_permissions, repository_scope, enabled_tools,
			engine, job_deadline_seconds, resource_class
		) VALUES (
			'learning',
			'{"contents":"read","metadata":"read","issues":"read","pull_requests":"read"}',
			'repo', '[]'::jsonb, 'opencode', 900, 'light'
		)
		ON CONFLICT (name) DO NOTHING`)
	m.exec(`INSERT INTO routing_rules (tenant_id, event_type, profile_name, enabled)
		VALUES ('', 'push', 'learning', TRUE)
		ON CONFLICT (tenant_id, event_type) DO NOTHING`)
	m.createTable(`CREATE TABLE IF NOT EXISTS knowledge_entries (
		id             TEXT PRIMARY KEY,
		tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
		theme_id       TEXT NOT NULL REFERENCES themes(id) ON DELETE CASCADE,
		run_id         TEXT NOT NULL,
		ticket_id      TEXT NOT NULL DEFAULT '',
		commit_sha     TEXT NOT NULL DEFAULT '',
		pr_ref         TEXT NOT NULL DEFAULT '',
		body           TEXT NOT NULL
		CONSTRAINT knowledge_entries_body_check
		CHECK (length(trim(body)) > 0),
		impact         TEXT NOT NULL DEFAULT '',
		goal_id        TEXT NOT NULL DEFAULT '',
		goal_progress  TEXT NOT NULL DEFAULT '',
		confidence     DOUBLE PRECISION NOT NULL
		CONSTRAINT knowledge_entries_confidence_check
		CHECK (confidence >= 0 AND confidence <= 1),
		learned_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
		CONSTRAINT knowledge_entries_attribution_check
		CHECK (ticket_id <> '' OR commit_sha <> ''),
		CONSTRAINT knowledge_entries_impact_evidence_check
		CHECK (impact = '' OR ticket_id <> '' OR pr_ref <> ''),
		CONSTRAINT knowledge_entries_goal_check
		CHECK (goal_progress = '' OR goal_id <> '')
	)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_knowledge_entries_theme ON knowledge_entries(tenant_id, theme_id, learned_at DESC, id DESC)`)
	m.createIndex(`CREATE INDEX IF NOT EXISTS idx_knowledge_entries_run ON knowledge_entries(tenant_id, run_id)`)
	return m.migrationError()
}

// migrateV83 (#461) lands the flat, no-seat pricing ladder:
// free / team / business / enterprise.
//
// Tenants remap by price anchor: team->business ($400),
// power_solo->team ($100), solo->team grandfathered at the
// old $15 via the new nullable tenants.price_override_usd
// column (NULL = ladder price). The order is load-bearing:
// business first so the solo->team step cannot be swept by
// the team->business step.
//
// tier_skill_quotas keys and skills/personas tier_min remap
// by quota rung instead — solo->free (3), power_solo->team
// (5), team->business (8) — so a migrated solo tenant keeps
// the starter ceiling under its new team plan value rather
// than inheriting the old team rung's 8. The tier_min column
// defaults move to 'free' with the values.
func migrateV83(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v83")
	m.addColumn("tenants", "price_override_usd", "INTEGER")
	// Rerun guard. Each block runs in one transaction, so a
	// crash-resume never sees partial state; the only rerun on
	// migrated data is a version rewind (the migration tests
	// delete schema_migrations rows and re-open). The tenant
	// remap is not rerun-safe on its own — post-migration
	// 'team' rows (ex-power_solo, ex-solo) would be swept to
	// 'business' — and row-shape markers (a legacy 'solo'
	// quota row) are recreated when v22 re-runs under a rewind.
	// A dedicated marker row survives rewinds: it exists iff
	// the remap already landed.
	m.exec(`CREATE TABLE IF NOT EXISTS pricing_ladder_marker (id INTEGER PRIMARY KEY CHECK (id = 1))`)
	var applied bool
	if err := tx.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM pricing_ladder_marker WHERE id = 1)`).Scan(&applied); err != nil {
		return fmt.Errorf("migration v83: read marker: %w", err)
	}
	if applied {
		return m.migrationError()
	}
	m.exec(`INSERT INTO pricing_ladder_marker (id) VALUES (1)`)
	// Tenant plans, by price anchor (order matters, above).
	m.exec(`UPDATE tenants SET plan = 'business' WHERE plan = 'team'`)
	m.exec(`UPDATE tenants SET plan = 'team' WHERE plan = 'power_solo'`)
	m.exec(`UPDATE tenants SET plan = 'team', price_override_usd = 15 WHERE plan = 'solo'`)
	// Quota keys and tier floors, by rung.
	for _, stmt := range []string{
		`UPDATE tier_skill_quotas SET tier = 'business' WHERE tier = 'team'`,
		`UPDATE tier_skill_quotas SET tier = 'team' WHERE tier = 'power_solo'`,
		`UPDATE tier_skill_quotas SET tier = 'free' WHERE tier = 'solo'`,
		`UPDATE skills SET tier_min = 'business' WHERE tier_min = 'team'`,
		`UPDATE skills SET tier_min = 'team' WHERE tier_min = 'power_solo'`,
		`UPDATE skills SET tier_min = 'free' WHERE tier_min = 'solo'`,
		`UPDATE personas SET tier_min = 'business' WHERE tier_min = 'team'`,
		`UPDATE personas SET tier_min = 'team' WHERE tier_min = 'power_solo'`,
		`UPDATE personas SET tier_min = 'free' WHERE tier_min = 'solo'`,
		`ALTER TABLE skills ALTER COLUMN tier_min SET DEFAULT 'free'`,
		`ALTER TABLE personas ALTER COLUMN tier_min SET DEFAULT 'free'`,
	} {
		m.exec(stmt)
	}
	return m.migrationError()
}

// migrateV84 (#464) adds the stored per-tenant billing mode:
// 'platform' (bundled token allowance) or 'byok' (tenant's
// own key). The column is nullable; EffectiveBillingMode
// reads NULL as platform (Free always resolves to byok).
//
// Defaulting for existing tenants, per the #464 decision:
// a tenant with a configured BYOK substrate — an encrypted
// OpenRouter key or any provider profile row — defaults to
// byok; everyone else to platform. New paid tenants stamp
// platform at onboarding; Free stamps byok.
//
// Reruns converge: the backfill only ever sets 'byok' where
// the substrate exists, so re-applying it over migrated data
// changes nothing.
func migrateV84(ctx context.Context, tx *sql.Tx) error {
	m := newMigration(ctx, tx, "migration v84")
	m.addColumn("tenants", "billing_mode", "TEXT")
	m.exec(`UPDATE tenants SET billing_mode = 'byok'
		WHERE openrouter_api_key_enc IS NOT NULL
		   OR EXISTS (SELECT 1 FROM tenant_secrets s
		              WHERE s.tenant_id = tenants.id AND s.kind = 'openrouter')
		   OR EXISTS (SELECT 1 FROM tenant_provider_profiles p
		              WHERE p.tenant_id = tenants.id)`)
	m.exec(`UPDATE tenants SET billing_mode = 'platform'
		WHERE billing_mode IS NULL`)
	return m.migrationError()
}
