import * as NodeWorkerThreads from "node:worker_threads";

import { toolError, type ToolError } from "@opencode/codemode";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import {
  SANDBOX_OPEN_CALLS,
  frame,
  makeExploreCodeMode,
  makeFrameReader,
  type ExploreHostMessage,
  type ExploreSandboxMessage,
  type ExploreToolOutput,
  type ExploreToolPath,
} from "./catalog.ts";

// Kills this process when the deadline passes or the server that started it is gone (it was
// reparented). It runs on its own thread, so a builtin that never yields cannot stop it.
const WATCHDOG = `
const { workerData } = require("node:worker_threads");
const kill = () => process.kill(process.pid, "SIGKILL");
setTimeout(kill, workerData.deadlineMs);
setInterval(() => { if (process.ppid !== workerData.parent) kill(); }, 200);
`;

/**
 * Runs one explore program in this child process (`__explore-sandbox`). It only interprets: every
 * helper call goes as a framed JSON message on stdout to the server, which owns the path policy,
 * the subprocesses and a deadline that kills this process even inside a builtin that never
 * yields. A heap overflow ends this process, not the server.
 */
export function runExploreSandbox() {
  const parent = process.ppid;
  const post = (message: ExploreSandboxMessage) => process.stdout.write(frame(message));
  // The server owns this process; without it there is nobody to answer helper calls.
  const exit = () => process.exit(0);
  process.stdin.once("end", exit);
  process.stdout.once("error", exit);
  const pending = new Map<
    number,
    (reply: Extract<ExploreHostMessage, { type: "reply" }>) => void
  >();
  const open = Semaphore.makeUnsafe(SANDBOX_OPEN_CALLS);
  let next = 0;
  let started = false;
  const call = <P extends ExploreToolPath>(path: P, input: unknown) =>
    Effect.callback<ExploreToolOutput<P>, ToolError>((resume) => {
      const id = next++;
      pending.set(id, (reply) =>
        resume(
          reply.ok
            ? // CodeMode checks the value against the tool's output schema.
              Effect.succeed(reply.value as ExploreToolOutput<P>)
            : Effect.fail(toolError(reply.message)),
        ),
      );
      post({ type: "call", id, path, input });
      return Effect.sync(() => {
        if (pending.delete(id)) post({ type: "cancel", id });
      });
    }).pipe(open.withPermits(1));
  const receive = (message: ExploreHostMessage) => {
    if (message.type === "reply") {
      const resume = pending.get(message.id);
      pending.delete(message.id);
      resume?.(message);
      return;
    }
    if (started) return;
    started = true;
    new NodeWorkerThreads.Worker(WATCHDOG, {
      eval: true,
      workerData: { deadlineMs: message.deadlineMs, parent },
    }).unref();
    const runtime = makeExploreCodeMode(message.limits, call);
    // A cooperative growth check, polled between steps; the heap limit is the hard bound. It also
    // counts ArrayBuffer stores, which live outside the heap.
    const used = () => {
      const usage = process.memoryUsage();
      return usage.heapUsed + usage.arrayBuffers;
    };
    const baseline = used();
    Effect.runFork(
      Effect.sync(used).pipe(
        Effect.repeat({
          while: (now) => now - baseline <= message.memoryBytes,
          schedule: Schedule.spaced("100 millis"),
        }),
        Effect.andThen(Effect.sync(() => post({ type: "memory" }))),
      ),
    );
    post({ type: "ready" });
    void Effect.runPromise(runtime.execute(message.code)).then((result) =>
      post({ type: "done", result }),
    );
  };
  // The server is trusted, so its messages need no size bound.
  process.stdin.on(
    "data",
    makeFrameReader(
      Number.POSITIVE_INFINITY,
      (text) => receive(JSON.parse(text)),
      () => undefined,
    ),
  );
}
