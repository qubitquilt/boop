#!/bin/sh
# Runs INSIDE the frozen ReviewBench sandbox (the agent execs it during
# setup, after extracting the payload to /work/boop-runtime). Wires the
# sandbox user's rtk config (the production image bakes it into the
# ubuntu user's home; the sandbox runs as root, so the copy lands under
# $HOME/.config) and trusts the bundled filter, then reports the payload's
# own versions. Every step degrades gracefully: a failed rtk trust only
# means reads fall back to raw, which is the same contract the bench image
# has when rtk is disabled.
set -eu

ROOT="${BOOP_SANDBOX_RUNTIME:-/work/boop-runtime}"

if [ ! -x "$ROOT/bin/node" ] || [ ! -x "$ROOT/bin/rtk" ] || [ ! -x "$ROOT/lib/libatomic.so.1" ]; then
  echo "payload incomplete under $ROOT" >&2
  exit 1
fi

# rtk config: the image copies apps/runner/rtk/ into ~/.config/rtk; the
# sandbox user's HOME stands in for it here. Trust tolerates failure --
# the adapter falls back to raw reads exactly as it does when rtk is
# absent from PATH.
if [ -d "$ROOT/rtk-config" ]; then
  mkdir -p "$HOME/.config/rtk"
  cp -R "$ROOT/rtk-config/." "$HOME/.config/rtk/"
  if "$ROOT/bin/rtk" trust --yes 2>&1; then
    echo "rtk trust: ok"
  else
    echo "rtk trust failed (non-fatal): reads fall back to raw" >&2
  fi
fi

node_out="$("$ROOT/bin/node" --version 2>&1)" || {
  echo "payload node failed to run: $node_out" >&2
  exit 1
}
echo "node: $node_out"
echo "rtk: $("$ROOT/bin/rtk" --version 2>&1)"
echo "payload ready at $ROOT"
