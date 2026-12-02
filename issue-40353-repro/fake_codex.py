#!/usr/bin/env python3
"""Fake `codex app-server` that reproduces pingdotgg/t3code#40353 without a Codex sign-in.

Point T3 Code's Codex "Binary path" at this file (on Windows at fake_codex.cmd).
When T3 starts a turn, this fake plays the frames a real Codex sends when the root
thread talks to a native subagent that was spawned before T3 restarted:

  root  item/started  subAgentActivity kind="interacted"   (kind="started" with --kind started)
  child turn/started  turn.rootTurnId = root turn
  child mcpServer/elicitation/request  (form, serverName demo_mcp)

It waits for T3's answer, then posts that answer as the root agent's reply in the
chat and completes the turn. Every frame in both directions is appended to a JSON
lines log (--log or $FAKE_CODEX_LOG, default fake_codex_frames.jsonl next to this file).

Options are passed via T3's Codex "Launch arguments" setting or the
T3CODE_CODEX_LAUNCH_ARGS environment variable, e.g. "--kind started".
A prompt containing "kind=started" or "kind=interacted" overrides --kind for that turn,
so one server can show the bug and the control side by side.
Python 3.8+, standard library only.
"""

import argparse
import json
import os
import re
import sys
import threading
import time
import uuid

VERSION = "0.171.0"
MODEL = "fake-model"

parser = argparse.ArgumentParser(add_help=False)
parser.add_argument("--kind", choices=["interacted", "started"], default="interacted")
parser.add_argument("--log", default=os.environ.get("FAKE_CODEX_LOG") or
                    os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_codex_frames.jsonl"))
parser.add_argument("-c", "--config", action="append")  # T3 passes `-c thread_unload_delay_secs=0`
args, _unknown = parser.parse_known_args(sys.argv[2:])

SESSION = uuid.uuid4().hex[:8]  # one id per app-server process, to tell probes from the chat session
write_lock = threading.Lock()
log_lock = threading.Lock()
pending = {}  # our request id -> [threading.Event, response frame]
HOME = os.path.expanduser("~")


def log(direction, frame):
    text = json.dumps({"t": round(time.time(), 3), "session": SESSION, "dir": direction, "frame": frame})
    if len(HOME) > 3 and HOME != "/root":  # keep local paths and usernames out of the published log
        text = text.replace(json.dumps(HOME)[1:-1], "~")
    text = re.sub(r'"Bearer [^"]*"', '"Bearer <redacted>"', text)  # T3's own MCP server token
    with log_lock, open(args.log, "a", encoding="utf-8") as f:
        f.write(text + "\n")


def send(frame):
    log("fake->t3", frame)
    with write_lock:
        sys.stdout.write(json.dumps(frame) + "\n")
        sys.stdout.flush()


def notify(method, params):
    if method == "item/started":
        params = dict(params, startedAtMs=int(time.time() * 1000))
    elif method == "item/completed":
        params = dict(params, completedAtMs=int(time.time() * 1000))
    send({"method": method, "params": params})


def request(method, params, timeout=900):
    """Send a server->client request and wait for T3's response."""
    rid = 1000 + len(pending)
    waiter = [threading.Event(), None]
    pending[rid] = waiter
    send({"id": rid, "method": method, "params": params})
    waiter[0].wait(timeout)
    return waiter[1]


def turn(turn_id, status, **extra):
    done = status != "inProgress"
    now = int(time.time())
    return dict({"id": turn_id, "items": [], "itemsView": "notLoaded", "status": status, "error": None,
                 "startedAt": now, "completedAt": now if done else None, "durationMs": None}, **extra)


def thread(thread_id, cwd):
    now = int(time.time())
    return {
        "id": thread_id, "sessionId": thread_id, "forkedFromId": None, "parentThreadId": None,
        "preview": "", "ephemeral": False, "projectId": None, "modelProvider": "openai", "model": MODEL,
        "reasoningEffort": None, "createdAt": now, "updatedAt": now, "status": {"type": "idle"},
        "path": None, "cwd": cwd, "cliVersion": VERSION, "source": "vscode", "threadSource": None,
        "agentNickname": None, "agentRole": None, "gitInfo": None, "name": None, "turns": [],
    }


def model_entry():
    return {
        "id": MODEL, "model": MODEL, "displayName": "Fake model (issue 40353 PoC)",
        "description": "Scripted fake; no network.", "hidden": False, "isDefault": True,
        "defaultReasoningEffort": "medium",
        "supportedReasoningEfforts": [{"reasoningEffort": "medium", "description": "Medium"}],
        "inputModalities": ["text"],
    }


def play_scenario(root_thread, root_turn, mode, kind):
    """The frames Codex sends when the root turn resumes a previously spawned subagent."""
    child_thread = "child-thread-" + uuid.uuid4().hex[:8]
    child_turn = "child-turn-" + uuid.uuid4().hex[:8]
    activity = {"type": "subAgentActivity", "id": "call-demo-worker", "kind": kind,
                "agentThreadId": child_thread, "agentPath": "/root/demo_worker",
                "model": None, "reasoningEffort": None}

    notify("turn/started", {"threadId": root_thread, "turn": turn(root_turn, "inProgress")})
    time.sleep(1.0)
    notify("item/started", {"threadId": root_thread, "turnId": root_turn, "item": activity})
    notify("turn/started", {"threadId": child_thread,
                            "turn": turn(child_turn, "inProgress", rootTurnId=root_turn)})
    time.sleep(0.5)

    sent = time.time()
    response = request("mcpServer/elicitation/request", {
        "threadId": child_thread, "turnId": child_turn, "serverName": "demo_mcp",
        "environmentId": None, "mode": "form",
        "message": "Allow Demo App to send a message?",
        "requestedSchema": {"type": "object", "properties": {}},
        "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name": "send_message",
                  "tool_title": "Send a message", "tool_params": {"text": "hello"}},
    })
    elapsed_ms = int((time.time() - sent) * 1000)
    result = (response or {}).get("result") or {}
    action = str(result.get("action", "no answer")).upper()

    notify("turn/completed", {"threadId": child_thread,
                              "turn": turn(child_turn, "completed", rootTurnId=root_turn)})
    notify("item/completed", {"threadId": root_thread, "turnId": root_turn, "item": activity})

    expected = "ACCEPT" if mode == "full-access" else "an approval card in T3, then the user's choice"
    verdict = "As expected" if action == "ACCEPT" else "BUG: expected " + expected
    text = (f"[fake codex, subAgentActivity kind={kind}, runtime mode={mode}] "
            f"The worker's MCP approval request (demo_mcp) was answered: {action} "
            f"after {elapsed_ms} ms. {verdict}.")
    item_id = "msg-" + uuid.uuid4().hex[:8]
    message = {"type": "agentMessage", "id": item_id, "text": "", "phase": "final_answer"}
    notify("item/started", {"threadId": root_thread, "turnId": root_turn, "item": message})
    notify("item/agentMessage/delta", {"threadId": root_thread, "turnId": root_turn,
                                       "itemId": item_id, "delta": text})
    notify("item/completed", {"threadId": root_thread, "turnId": root_turn,
                              "item": dict(message, text=text)})
    notify("turn/completed", {"threadId": root_thread, "turn": turn(root_turn, "completed")})


def runtime_mode(params):
    policy = params.get("approvalPolicy")
    if isinstance(policy, dict) and policy.get("granular", {}).get("mcp_elicitations"):
        return "full-access"
    return {"untrusted": "approval-required", "never": "full-access"}.get(policy, str(policy))


def turn_kind(params):
    prompt = " ".join(str(part.get("text", "")) for part in params.get("input") or [] if isinstance(part, dict))
    for kind in ("started", "interacted"):
        if "kind=" + kind in prompt:
            return kind
    return args.kind


def handle(frame):
    method, rid, params = frame.get("method"), frame.get("id"), frame.get("params") or {}
    if method is None:  # T3's response to one of our requests
        waiter = pending.get(rid)
        if waiter:
            waiter[1] = frame
            waiter[0].set()
        return
    if rid is None:  # notification such as `initialized`
        return
    result = {}
    if method == "initialize":
        result = {"userAgent": f"codex_cli_rs/{VERSION}", "codexHome": os.path.join(HOME, ".fake-codex"),
                  "platformFamily": "windows" if os.name == "nt" else "unix",
                  "platformOs": {"win32": "windows", "darwin": "macos"}.get(sys.platform, "linux")}
    elif method == "account/read":
        result = {"account": None, "requiresOpenaiAuth": False}
    elif method == "model/list":
        result = {"data": [model_entry()], "nextCursor": None}
    elif method == "skills/list":
        result = {"data": []}
    elif method == "config/read":
        result = {"config": {}, "origins": {}}
    elif method in ("thread/start", "thread/resume", "thread/fork"):
        thread_id = params.get("threadId") if method == "thread/resume" else None
        thread_id = thread_id or "root-thread-" + uuid.uuid4().hex[:8]
        cwd = params.get("cwd") or os.getcwd()
        result = {"thread": thread(thread_id, cwd), "model": MODEL, "modelProvider": "openai",
                  "serviceTier": None, "cwd": cwd, "instructionSources": [],
                  "approvalPolicy": "on-request", "approvalsReviewer": "user",
                  "sandbox": {"type": "dangerFullAccess"}, "reasoningEffort": None}
    elif method == "turn/start":
        root_turn = "root-turn-" + uuid.uuid4().hex[:8]
        send({"id": rid, "result": {"turn": turn(root_turn, "inProgress")}})
        threading.Thread(target=play_scenario, daemon=True,
                         args=(params.get("threadId"), root_turn, runtime_mode(params),
                               turn_kind(params))).start()
        return
    send({"id": rid, "result": result})


def main():
    if "--version" in sys.argv[1:2] or "-V" in sys.argv[1:2]:
        print(f"codex-cli {VERSION}")
        return
    if "mcp" in sys.argv and "list" in sys.argv:  # T3's text generation asks which MCP servers exist
        print("[]")
        return
    if sys.argv[1:2] != ["app-server"]:  # e.g. `exec` for thread titles: not needed for this repro
        sys.stderr.write("fake codex: only `app-server` is implemented\n")
        sys.exit(2)
    sys.stdout.reconfigure(newline="\n")  # plain \n framing on Windows too
    for line in iter(sys.stdin.readline, ""):
        if not line.strip():
            continue
        frame = json.loads(line)
        log("t3->fake", frame)
        handle(frame)


if __name__ == "__main__":
    main()
