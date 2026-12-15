#!/usr/bin/env bash
# Compare an AEE scan against the trusted baseline and enforce the CI gate.
#
# Three invariants live here so the workflow stays thin and contract-tested:
#   1. On a pull request, when the base branch already has `.aee/baseline.json`
#      and the pinned tool `ref:` in `.github/workflows/aee-gate.yaml` did not
#      change, compare against the BASE branch's baseline. A pull request cannot
#      lower its own baseline to hide a regression. When the tool pin changes,
#      the PR's refreshed baseline is used as documented.
#   2. Distinguish a real score drop (valid JSON with numeric `delta < 0`) from
#      a CLI crash, missing baseline, or schema drift so a measurement failure
#      is never misreported as a score drop.
#   3. Fail when `newBlockers` is non-empty, validating the field type before
#      reading it.
set -euo pipefail

aee_cli=""
repo_dir=""
head_baseline=""
base_baseline=""
head_workflow=""
base_workflow=""
out_file=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --aee-cli) aee_cli="$2"; shift 2 ;;
    --repo) repo_dir="$2"; shift 2 ;;
    --head-baseline) head_baseline="$2"; shift 2 ;;
    --base-baseline) base_baseline="$2"; shift 2 ;;
    --head-workflow) head_workflow="$2"; shift 2 ;;
    --base-workflow) base_workflow="$2"; shift 2 ;;
    --out) out_file="$2"; shift 2 ;;
    *)
      echo "::error::aee-gate-check.sh: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

: "${aee_cli:?--aee-cli is required}"
: "${repo_dir:?--repo is required}"
: "${head_baseline:?--head-baseline is required}"
: "${out_file:?--out is required}"

extract_tool_ref() {
  local wf="$1"
  [ -f "${wf}" ] || return 0
  awk '
    /repository:[[:space:]]*qubitquilt\/agent-effectiveness-evaluator/ { found=1; next }
    found && /ref:[[:space:]]*/ {
      sub(/^[[:space:]]*ref:[[:space:]]*/, "")
      sub(/[[:space:]]*(#.*)?$/, "")
      print
      exit
    }
  ' "${wf}"
}

baseline_file="${head_baseline}"
baseline_source="head"
if [ -n "${base_baseline}" ] && [ -f "${base_baseline}" ]; then
  base_ref="$(extract_tool_ref "${base_workflow}")"
  head_ref="$(extract_tool_ref "${head_workflow}")"
  if [ -n "${base_ref}" ] && [ -n "${head_ref}" ] && [ "${base_ref}" != "${head_ref}" ]; then
    baseline_file="${head_baseline}"
    baseline_source="head (tool pin changed)"
  else
    baseline_file="${base_baseline}"
    baseline_source="base"
  fi
fi

echo "aee-gate: comparing against ${baseline_source} baseline (${baseline_file})"

node_bin="${AEE_NODE_BIN:-node}"
rc=0
"${node_bin}" "${aee_cli}" diff "${repo_dir}" --baseline "${baseline_file}" > "${out_file}" || rc=$?

if [ -s "${out_file}" ]; then
  cat "${out_file}"
fi

"${node_bin}" - "${out_file}" "${rc}" <<'EOF'
  const fs = require("node:fs");
  const outFile = process.argv[2];
  const diffExit = Number(process.argv[3]);

  let raw = "";
  try {
    raw = fs.readFileSync(outFile, "utf8").trim();
  } catch (err) {
    console.error(`::error::aee diff produced no readable output (exit ${diffExit}): ${err.message}`);
    process.exit(1);
  }
  if (!raw) {
    console.error(`::error::aee diff failed to produce a diff report (exit ${diffExit}); check stderr for a CLI or baseline error.`);
    process.exit(1);
  }

  let diff;
  try {
    diff = JSON.parse(raw);
  } catch (err) {
    console.error(`::error::aee diff wrote non-JSON output (exit ${diffExit}): ${err.message}`);
    process.exit(1);
  }

  if (
    typeof diff !== "object" ||
    diff === null ||
    typeof diff.delta !== "number" ||
    !Array.isArray(diff.newBlockers)
  ) {
    console.error(`::error::aee diff output did not match expected schema (missing numeric delta or newBlockers array; exit ${diffExit}).`);
    process.exit(1);
  }

  if (diff.delta < 0) {
    console.error(
      `::error::the agent effectiveness score dropped (${diff.previousScore} -> ${diff.score}, delta ${diff.delta}). Inspect the uploaded aee-report artifact or .aee/report.md.`,
    );
    process.exit(1);
  }

  if (diff.newBlockers.length > 0) {
    console.error(`::error::new blockers: ${diff.newBlockers.join(", ")}`);
    process.exit(1);
  }

  if (diffExit !== 0) {
    console.error(`::error::aee diff exited with code ${diffExit} without reporting a score drop or new blockers.`);
    process.exit(1);
  }
EOF
