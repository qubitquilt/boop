#!/usr/bin/env python3
"""SQLite → Postgres history bridge for the boop receiver (BOOP-290e cutover).

Source: the boop-receiver-data PVC's SQLite (pre-290e image), exported
as CSV with headers (sqlite3 -csv -header per table — see the aux pod
in the session log). Postgres: the receiver's v22 schema (migrations
0→22 ran on first boot).

Design:
- Staging keeps the bridge repeatable: DROP + CREATE a text-typed
  scratch table per source table, \copy the CSV in, then INSERT /
  ON CONFLICT DO NOTHING into the real table with per-column casts.
- TIMESTAMPTZ columns take the store's RFC3339 text directly.
- BLOB columns decode hex (prod ran the noop KMS provider, so the
  stored bytes are the plaintext; sqlite3 prints blobs raw).
- JSON columns cast via ::jsonb (the CSV quoting keeps the doc intact).
- v20–v22 columns absent from the pre-290e dump keep Postgres defaults.

Usage (in the container that has both psql and the dumps):
  ./load.py /dump            # applies bridge, prints per-table counts
"""

import csv
import os
import subprocess
import sys

DUMP_DIR = sys.argv[1] if len(sys.argv) > 1 else "/dump"
DRY = os.environ.get("BRIDGE_DRY", "") == "1"

# FULL reference order — parents (tenants first), dependents after;
# FK constraints: tenant_config/tenant_memberships/tracked_prs →
# tenants(id); runs → installations? (no FK); run_stages/telemetry/
# findings/lens_telemetry/review_feedback → runs(id) cascade.
TABLES = [
    "tenants", "installations", "tenant_config", "runs", "run_stages",
    "telemetry", "findings", "lens_telemetry", "tracked_prs", "audit_events",
]

COLUMNS = {
    "tenants": ["id", "display_name", "plan", "github_app_id",
                "github_app_client_id", "github_app_client_secret_enc",
                "webhook_secret_enc", "openrouter_api_key_enc",
                "openrouter_monthly_budget_usd", "daily_review_limit",
                "monthly_review_limit", "priority_class", "storage_quota_gb",
                "paused", "created_at", "updated_at", "offboarded_at",
                "offboarded_by"],
    "installations": ["id", "account_login", "account_type",
                      "repository_selection", "installed_at", "fetched_at",
                      "paused", "lens_opt_out"],    "tenant_config": ["tenant_id", "persona", "models", "default_skill_set",
                      "budget", "runner_image", "runner_resources",
                      "setup_manifest", "retention", "allowed_repos",
                      "custom_skills", "updated_at", "updated_by"],
    "runs": ["id", "owner", "repo", "pr_number", "commit_sha", "base_ref",
             "review_number", "reason", "installation_id", "status",
             "started_at", "ended_at", "duration_ms", "error", "created_at",
             "updated_at", "failure_class", "last_heartbeat_at",
             "parent_run_id", "superseded_by_id", "tenant_id"],
    "run_stages": ["id", "run_id", "stage", "started_at", "ended_at",
                   "duration_ms", "meta"],
    "telemetry": ["run_id", "model", "provider", "input_tokens",
                  "output_tokens", "reasoning_tokens", "cache_read_tokens",
                  "cache_write_tokens", "cost_usd", "step_count",
                  "recorded_at", "total_tokens", "cost_prompt_usd",
                  "cost_completion_usd", "cost_upstream_usd", "is_byok",
                  "server_tool_calls_executed", "server_tool_calls_requested",
                  "request_id", "duration_ms", "error", "error_status_code",
                  "error_content_type", "error_body"],
    "findings": ["pk", "id", "run_id", "lens", "severity", "path", "line",
                 "headline", "rationale", "posted", "posted_comment_id",
                 "rejected_reason", "recorded_at"],
    "lens_telemetry": ["id", "run_id", "lens", "model", "provider",
                       "input_tokens", "output_tokens", "reasoning_tokens",
                       "cache_read_tokens", "cache_write_tokens", "cost_usd",
                       "step_count", "recorded_at"],
    "tracked_prs": ["tenant_id", "owner", "repo", "pr_number", "head_sha",
                    "base_sha", "author_login", "author_user_id", "title",
                    "state", "last_seen_at", "last_review_run_id",
                    "review_status", "triggered_by_user_id",
                    "triggered_by_login"],
    "audit_events": ["id", "action", "actor", "target_id", "occurred_at",
                     "details"],
}

BLOB_COLUMNS = {
    "tenants": {"github_app_client_secret_enc", "webhook_secret_enc",
                "openrouter_api_key_enc"},
}
JSON_COLUMNS = {
    "tenant_config": {"persona", "models", "default_skill_set", "budget",
                      "runner_image", "runner_resources", "setup_manifest",
                      "retention", "allowed_repos", "custom_skills"},
    "installations": {"lens_opt_out"},
}
BIGINT_COLUMNS = {
    "tenants": {"github_app_id", "daily_review_limit", "monthly_review_limit",
                "storage_quota_gb", "paused"},
    "installations": {"id", "paused"},
    "runs": {"pr_number", "review_number", "installation_id", "duration_ms"},
    "run_stages": {"id", "duration_ms"},
    "telemetry": {"input_tokens", "output_tokens", "reasoning_tokens",
                  "cache_read_tokens", "cache_write_tokens", "total_tokens",
                  "step_count", "is_byok", "server_tool_calls_executed",
                  "server_tool_calls_requested", "error_status_code",
                  "duration_ms"},
    "findings": {"pk", "line", "posted", "posted_comment_id"},
    "lens_telemetry": {"id", "input_tokens", "output_tokens",
                       "reasoning_tokens", "cache_read_tokens",
                       "cache_write_tokens", "step_count"},
    "tracked_prs": {"pr_number", "author_user_id", "triggered_by_user_id"},
    "audit_events": {"id"},
}
NUMERIC_COLUMNS = {
    "tenants": {"openrouter_monthly_budget_usd"},
    "telemetry": {"cost_usd", "cost_prompt_usd", "cost_completion_usd",
                  "cost_upstream_usd"},
    "lens_telemetry": {"cost_usd"},
}
# These columns hold RFC3339 text in the CSV; every other numeric/byte
# column loads as-is (the dump carries the same SQL types).
TS_SUFFIXES = ("_at",)


def cast(table, col):
    """Insert-side cast. TEXT columns pass through verbatim — the CSV
    renders both SQLite NULL and '' as an empty field, and the store's
    nullString writer treats '' and NULL identically on the read side
    (Go zero value), so writing '' keeps the load deterministic.
    Empty blobs/numbers/timestamps/json become SQL NULL (their NOT NULL
    counterparts never carry empty text in a v19 dump)."""
    if table in BLOB_COLUMNS and col in BLOB_COLUMNS[table]:
        return f"decode({col}, 'hex')"
    if table in JSON_COLUMNS and col in JSON_COLUMNS[table]:
        return f"NULLIF({col}, '')::jsonb"
    if table in BIGINT_COLUMNS and col in BIGINT_COLUMNS[table]:
        return f"NULLIF({col}, '')::bigint"
    if table in NUMERIC_COLUMNS and col in NUMERIC_COLUMNS[table]:
        return f"NULLIF({col}, '')::numeric"
    if col.endswith(TS_SUFFIXES):
        return f"NULLIF({col}, '')::timestamptz"
    return col


def psql(sql, stdin=None):
    r = subprocess.run(["psql", "-v", "ON_ERROR_STOP=1", "-qAt", "-c", sql],
                       input=stdin, capture_output=True, text=True)
    if r.returncode != 0:
        print(f"psql ERROR: {sql[:120]!r} :: {r.stderr.strip()[-300:]}",
              file=sys.stderr)
        return None
    return r.stdout.strip()


def bridge(table):
    path = os.path.join(DUMP_DIR, f"{table}.csv")
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        return f"{table}: no dump (skipped)"
    with open(path) as f:
        header = next(csv.reader(f))
    cols = [c for c in header if c in COLUMNS[table]]
    if not cols:
        return f"{table}: no mappable columns"

    if psql(f"DROP TABLE IF EXISTS bridge_stage_{table}") is None:
        return None
    defs = ",\n".join(f'"{c}" TEXT' for c in cols)
    if psql(f"CREATE TABLE bridge_stage_{table} ({defs})") is None:
        return None
    with open(path) as f:
        copy = subprocess.run(
            ["psql", "-v", "ON_ERROR_STOP=1", "-q", "-c",
             f"\\copy bridge_stage_{table} ({','.join(cols)}) FROM STDIN WITH (FORMAT csv, HEADER true)"],
            stdin=f, capture_output=True, text=True)
    if copy.returncode != 0:
        print(f"copy ERROR ({table}): {copy.stderr.strip()[-300:]}", file=sys.stderr)
        return None
    staged = psql(f"SELECT count(*) FROM bridge_stage_{table}")

    inserts = ",\n".join(f"{cast(table, c)} AS {c}" for c in cols)
    target = ",".join(cols)
    if psql(f"INSERT INTO {table} ({target})\nSELECT {inserts}\nFROM bridge_stage_{table}\nON CONFLICT DO NOTHING") is None:
        return f"{table}: bridge insert failed (staged {staged})"
    loaded = psql(f"SELECT count(*) FROM {table}")
    return f"{table}: staged {staged}, table now {loaded}"


if __name__ == "__main__":
    if DRY:
        print("bridge: parse ok; tables:", ", ".join(TABLES))
        sys.exit(0)
    rc = 0
    for t in TABLES:
        line = bridge(t)
        if line is None or "ERROR" in (line or ""):
            rc = 1
        print(line)
    sys.exit(rc)
