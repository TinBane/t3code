#!/bin/sh
# Run the throwaway T3 server + fake codex on Linux inside Docker and print its pairing URL.
# Usage: run_linux_docker.sh HOST_PORT [SERVER_CMD...]   (default SERVER_CMD: npx -y t3@0.1.13)
# Logs land in ./linux-run/run/ (server.log, fake_codex_frames.jsonl). Stop with: docker rm -f t3-40353-poc
# To test a local build, set T3_SRC to a built t3code checkout (mounted read-only at /src) and pass
# e.g. `node /src/apps/server/dist/bin.mjs` as SERVER_CMD.
set -eu
PORT=$1; shift
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HERE/linux-run"
docker rm -f t3-40353-poc >/dev/null 2>&1 || true
rm -rf "$HERE/linux-run/run"
SRC_MOUNT=${T3_SRC:+-v $T3_SRC:/src:ro}
docker run -d --name t3-40353-poc -p "127.0.0.1:$PORT:37731" \
  -v "$HERE:/poc:ro" -v "$HERE/linux-run:/out" $SRC_MOUNT -e HOST=0.0.0.0 -e T3CODE_ENVIRONMENT_LABEL=linux-container -e T3CODE_RUNTIME_CACHE=/root/t3-runtime \
  node:22-bookworm sh -c 'cp /poc/fake_codex.py /poc/run_server.sh /opt/ && chmod +x /opt/*.* &&
    /opt/run_server.sh /out/run 37731 "$@"; tail -f /dev/null' sh "$@" >/dev/null
for _ in $(seq 1 300); do
  URL=$(cat "$HERE/linux-run/run/server.log" 2>/dev/null | grep -o 'http://[^ ]*/pair#token=[A-Za-z0-9]*' | tail -1 || true)
  [ -n "$URL" ] && { echo "$URL"; exit 0; }
  sleep 1
done
docker logs t3-40353-poc >&2; exit 1
