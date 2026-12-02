#!/bin/sh
# Start a throwaway T3 Code server whose Codex provider is fake_codex.py.
# Usage: run_server.sh WORKDIR PORT [SERVER_CMD...]   (default SERVER_CMD: npx -y t3@0.1.13)
# Prints the one-time pairing URL; server output goes to WORKDIR/server.log.
set -eu
WORK=$1; PORT=$2; shift 2
[ $# -gt 0 ] || set -- npx -y t3@0.1.13
HERE=$(cd "$(dirname "$0")" && pwd)
CMD=$1; shift
case $CMD in */*) CMD="$(cd "$(dirname "$CMD")" && pwd)/$(basename "$CMD")";; esac
set -- "$CMD" "$@"
rm -rf "$WORK"; mkdir -p "$WORK/base/userdata" "$WORK/demo-project"
WORK=$(cd "$WORK" && pwd)
printf '{"providerInstances":{"codex":{"driver":"codex","enabled":true,"config":{"binaryPath":"%s"}}}}\n' \
  "$HERE/fake_codex.py" > "$WORK/base/userdata/settings.json"
cd "$WORK/demo-project"
# The npm launcher caches the downloaded server under T3CODE_HOME; --base-dir keeps all state in WORK.
export T3CODE_HOME="${T3CODE_RUNTIME_CACHE:-$WORK/runtime-cache}"
export T3CODE_ENVIRONMENT_LABEL="${T3CODE_ENVIRONMENT_LABEL:-poc-host}"
export FAKE_CODEX_LOG="$WORK/fake_codex_frames.jsonl"
nohup "$@" --base-dir "$WORK/base" --host "${HOST:-127.0.0.1}" --port "$PORT" --no-browser \
  --auto-bootstrap-project-from-cwd < /dev/null > "$WORK/server.log" 2>&1 &
echo $! > "$WORK/server.pid"
for _ in $(seq 1 180); do
  URL=$(grep -o 'http://[^ ]*/pair#token=[A-Za-z0-9]*' "$WORK/server.log" | tail -1 || true)
  [ -n "$URL" ] && { echo "$URL"; exit 0; }
  kill -0 "$(cat "$WORK/server.pid")" 2>/dev/null || break
  sleep 1
done
echo "server did not print a pairing URL; see $WORK/server.log" >&2; exit 1
