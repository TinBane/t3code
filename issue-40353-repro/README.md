# Reproduction for pingdotgg/t3code#40353

A resumed native Codex subagent's MCP approval request is cancelled by T3 Code instead of being accepted (Full access) or shown to the user (Supervised). This reproduces it against the published `t3` server with no Codex/ChatGPT sign-in, using a scripted fake `codex app-server`, and shows that a server built from the proposed fix behaves correctly with the same script.

Tested: `t3@0.1.13` (npm `latest`, 2026-11-26) on Linux (Docker `node:22-bookworm`, arm64) and Windows 11 (x64, portable Node 22, Python 3.12). The same code path is unchanged in `v0.1.14-nightly.20261202.5597` and `origin/main` (71f2b6a06f) at the time of writing (`registerSubagentActivity` in `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts` only registers a subagent on `kind === "started"`). Fixed build: the proposed fix built from source and run in the same Linux container.

## What the fake does

`fake_codex.py` (Python 3.8+, stdlib only) answers T3's startup probes (`initialize`, `account/read`, `model/list`, `skills/list`, `config/read`) and `thread/start`, then on `turn/start` plays the frames a real Codex sends when the root thread talks to a subagent spawned before a T3 restart, taken from the frames posted in the issue:

1. root `turn/started`
2. root `item/started` `subAgentActivity` with `kind: "interacted"` (or `"started"` for the control)
3. child `turn/started` with `turn.rootTurnId` = the root turn
4. child `mcpServer/elicitation/request` (`serverName: demo_mcp`, `mode: form`, "Allow Demo App to send a message?")

It waits for T3's answer, then posts that answer as the root agent's reply in the chat and completes the turn. Every frame is logged as JSON lines. A prompt containing `kind=started` or `kind=interacted` picks the kind per turn; `--kind` (via T3's Codex launch arguments or `T3CODE_CODEX_LAUNCH_ARGS`) sets the default.

## Results

| Run | Permission | Subagent activity | Expected | 0.1.13 Linux | 0.1.13 Windows | With the fix, Linux |
| --- | --- | --- | --- | --- | --- | --- |
| bug-full | Full access | `interacted` | `accept` | `cancel` after 9 ms | `cancel` after 9 ms | `accept` after 8 ms |
| bug-supervised | Supervised | `interacted` | approval card, waits for the user | no card, `cancel` after 8 ms | no card, `cancel` after 8 ms | card shown; Approve gives `accept` |
| control-supervised | Supervised | `started` | approval card, waits for the user | card; Approve gives `accept` | card; Approve gives `accept` | card; Approve gives `accept` |
| control-full | Full access | `started` | `accept` | `accept` | `accept` | `accept` |

For every cancelled request the 0.1.13 server logs `WARN: Cancelled an MCP elicitation without an active Codex turn context. { serverName: 'demo_mcp' }` (`logs/*-server-warnings.log`); the fixed build logs none. The frame logs (`logs/*-fake_codex_frames.jsonl`) show the request and T3's reply, e.g. from Linux 0.1.13:

```
fake->t3 {"id": 1000, "method": "mcpServer/elicitation/request", "params": {"threadId": "child-thread-…", "turnId": "child-turn-…", "serverName": "demo_mcp", "mode": "form", "message": "Allow Demo App to send a message?", …}}
t3->fake {"id": 1000, "result": {"action": "cancel"}}
```

In the 0.1.13 bug runs the worker never appears in the thread's lineage panel either; in the control runs and with the fix it shows as "Demo Worker".

Media in `media/linux/`, `media/windows/` and `media/linux-fixed/`: one mp4 per run, `bug-supervised.gif` (the approval-required run), `*-result.png` (chat showing the answer), `*-approval-card.png` (the card; on 0.1.13 only the control run has one), and `results.json` (what the driver observed). The run names are the scenarios; on the fixed build the "bug" scenarios behave correctly.

## Run it

Driver setup (any machine with Python 3 and uv):

```
uv run --with playwright playwright install chromium
```

Linux, server and fake inside Docker, browser on the host:

```
URL=$(./run_linux_docker.sh 37741)
uv run --with playwright python driver.py "$URL" out/linux --server http://127.0.0.1:37741
./make_media.sh out/linux media/linux
docker rm -f t3-40353-poc
```

Any Linux or macOS host directly:

```
URL=$(./run_server.sh /tmp/t3-40353 37761)
uv run --with playwright python driver.py "$URL" out/host
kill $(cat /tmp/t3-40353/server.pid)
```

Windows (needs `node`/`npx` and `python` on PATH; set `FAKE_CODEX_PYTHON` to a `python.exe` if `python` is a shim). Keep the PowerShell session open while the driver runs; if the browser is on another machine, forward the port over SSH and pass `--server http://127.0.0.1:<forwarded port>`:

```
powershell -ExecutionPolicy Bypass -File windows\run_server_windows.ps1 -Work %TEMP%\t3-40353\run -Port 37771
```

## Other server builds

Append the server command: `./run_linux_docker.sh 37741 npx -y t3@<version>`, `./run_server.sh /tmp/t3-40353 37761 <command>`, or `-ServerCmd "npx -y t3@<version>"` on Windows. The scripts add `--base-dir <fresh dir> --host --port --no-browser --auto-bootstrap-project-from-cwd`, so every run starts from an empty T3 home with one demo project.

The fixed-build run used a local build of a t3code checkout, with Linux dependencies installed in a container:

```
# in the t3code checkout (deps installed): build the web client and the server bundle
npx -y pnpm@12.14.0 --filter ./apps/web run build
npx -y pnpm@12.14.0 --filter ./apps/server run build:bundle
# copy the source plus both dist folders, then install the server's Linux dependencies
mkdir fixed-build && (cd <checkout> && git archive HEAD) | tar -x -C fixed-build
cp -R <checkout>/apps/server/dist fixed-build/apps/server/ && cp -R <checkout>/apps/web/dist fixed-build/apps/web/
docker run --rm -v "$PWD/fixed-build:/src" -w /src -e CI=1 node:22-bookworm \
  npx -y pnpm@12.14.0 install --frozen-lockfile --filter 't3...' --ignore-scripts
URL=$(T3_SRC="$PWD/fixed-build" ./run_linux_docker.sh 37741 node /src/apps/server/dist/bin.mjs)
```

## Notes

- The fake does not implement `codex exec`, so T3's thread-title generation fails and logs an unrelated warning; the thread keeps the prompt as its title.
- T3's own MCP bearer token in `thread/start` is redacted in the frame logs, and the user's home directory is shortened to `~`.
- The Windows videos show "Open in Finder" in the editor menu because the recording browser ran on a Mac.
