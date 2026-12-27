import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ExploreService from "./ExploreService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

type ApprovalCard = Extract<OrchestrationV2ServerCommand, { type: "server_approval.record" }>;
interface Delivery {
  readonly stored: OrchestrationV2StoredEvent;
  readonly processed: Deferred.Deferred<void>;
}

const fixture = Effect.fn("test.ExploreService.fixture")(function* (
  options: {
    readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
    readonly exploreTool?: "on" | "off" | null;
    readonly globallyEnabled?: boolean;
    readonly activeRun?: boolean;
    readonly providerInstanceId?: OrchestrationV2Run["providerInstanceId"];
    readonly worktree?: boolean;
    readonly runtimeModeCeiling?: McpInvocationScope["runtimeModeCeiling"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-explore-service-" }),
  );
  const root = path.join(directory, "workspace");
  const extraRoots = [path.join(directory, "extra-a"), path.join(directory, "extra-b")];
  const secretsDir = path.join(directory, "secrets");
  yield* Effect.forEach([root, ...extraRoots, secretsDir], (folder) => fs.makeDirectory(folder));
  yield* fs.writeFileString(path.join(root, "inside.txt"), "workspace contents\n");
  yield* fs.writeFileString(path.join(extraRoots[0]!, "outside.txt"), "extra contents\n");

  const threadId = ThreadId.make("thread:explore-service");
  let caller: OrchestrationV2ThreadShell = {
    ...liveThreadShell(threadId, { runtimeMode: options.runtimeMode ?? "approval-required" }),
    worktreePath: options.worktree ? root : null,
    exploreTool: options.exploreTool ?? null,
    exploreGrantedRoots: [],
  };
  const now = caller.createdAt;
  let run: OrchestrationV2Run = {
    id: RunId.make("run:explore-service"),
    threadId,
    ordinal: 1,
    providerInstanceId: options.providerInstanceId ?? caller.providerInstanceId,
    modelSelection: caller.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message:explore-service"),
    rootNodeId: NodeId.make("node:explore-root"),
    activeAttemptId: null,
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const commands: OrchestrationV2ServerCommand[] = [];
  const cards = yield* Queue.unbounded<ApprovalCard>();
  const requestEvents = yield* Queue.unbounded<Delivery>();
  const runEvents = yield* Queue.unbounded<Delivery>();
  const interruptEvents = yield* Queue.unbounded<Delivery>();
  const requestSubscribed = yield* Deferred.make<void>();
  const runSubscribed = yield* Deferred.make<void>();
  const interruptSubscribed = yield* Deferred.make<void>();
  const interruptItems: OrchestrationV2TurnItem[] = [];
  let currentCard: ApprovalCard | undefined;
  let request: OrchestrationV2RuntimeRequest | undefined;
  let sequence = 0;
  let projectionReads = 0;

  const events = (queue: Queue.Queue<Delivery>, subscribed: Deferred.Deferred<void>) =>
    Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
      Stream.drain,
      Stream.concat(
        Stream.fromQueue(queue).pipe(
          Stream.flatMap(({ stored, processed }) =>
            Stream.succeed(stored).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
              ),
            ),
          ),
        ),
      ),
    );
  const publish = Effect.fn("test.ExploreService.publish")(function* (
    event: OrchestrationV2StoredEvent["event"],
    queue: Queue.Queue<Delivery>,
  ) {
    const processed = yield* Deferred.make<void>();
    yield* Queue.offer(queue, {
      stored: { sequence: ++sequence, commandId: null, event },
      processed,
    });
    return processed;
  });
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(root, { prefix: "explore-service-config-" })),
  );
  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.succeed(ServerConfig.ServerConfig, { ...config, secretsDir }),
    ServerSettings.layerTest({ exploreToolEnabled: options.globallyEnabled ?? true }),
    // The real in-memory services, with the reads and writes this flow observes replaced.
    Layer.mergeAll(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome({
                id: caller.projectId,
                title: "Explore workspace",
                workspaceRoot: root,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.map(ThreadManagement.ThreadManagementService, (real) =>
          ThreadManagement.ThreadManagementService.of({
            ...real,
            getThreadShell: () => Effect.sync(() => caller),
            getThreadRecords: () =>
              Effect.sync(() => {
                projectionReads++;
                return {
                  ...idleThreadProjection(caller),
                  runs: options.activeRun === false ? [] : [run],
                  runtimeRequests: request === undefined ? [] : [request],
                  turnItems: interruptItems,
                };
              }),
            getThreadEventSequence: () => Effect.sync(() => sequence),
            streamStoredEventsFrom: (input) => {
              expect(input).toMatchObject({ threadId, afterSequence: sequence });
              return input?.eventType === "runtime-request.updated"
                ? events(requestEvents, requestSubscribed)
                : input?.eventType === "run.updated"
                  ? events(runEvents, runSubscribed)
                  : input?.eventType === "turn-item.updated"
                    ? events(interruptEvents, interruptSubscribed)
                    : Stream.never;
            },
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (command.type === "server_approval.record") {
                  currentCard = command;
                  request = {
                    id: command.requestId,
                    nodeId: command.nodeId,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "file-read",
                    status: "pending",
                    responseCapability: { type: "server" },
                    createdAt: now,
                    resolvedAt: null,
                  };
                  yield* Queue.offer(cards, command);
                } else if (command.type === "server_approval.cancel") {
                  if (request?.status === "pending") {
                    request = { ...request, status: "cancelled", resolvedAt: now };
                  }
                } else {
                  throw new Error(`Unexpected service command: ${command.type}`);
                }
                return { sequence, storedEvents: [] };
              }),
          }),
        ),
      ),
    ).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "explore-service" }))),
  );
  const service = yield* ExploreService.ExploreService.pipe(
    Effect.provide(ExploreService.layer.pipe(Layer.provide(dependencies))),
  );
  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:explore-service"),
    capabilities: new Set(),
    issuedAt: 0,
    requestNamespace: "explore-service-test",
    thread: {
      threadId,
      providerInstanceId: caller.providerInstanceId,
      providerSessionId: "session:explore",
    },
    client: undefined,
    ...(options.runtimeModeCeiling ? { runtimeModeCeiling: options.runtimeModeCeiling } : {}),
  };
  return {
    root,
    extraRoots,
    secretsDir,
    commands,
    state: () => ({ caller, request, projectionReads }),
    updateCaller: (change: Partial<OrchestrationV2ThreadShell>) =>
      Effect.sync(() => {
        caller = { ...caller, ...change };
      }),
    takeCard: Queue.take(cards),
    subscribed: Deferred.await(requestSubscribed).pipe(
      Effect.andThen(Deferred.await(runSubscribed)),
      Effect.andThen(Deferred.await(interruptSubscribed)),
    ),
    call: (roots: readonly string[] = extraRoots, code = "return 1;") =>
      service.explore(scope, { code, extraRoots: roots }),
    answer: Effect.fn("test.ExploreService.answer")(function* (
      decision: ProviderApprovalDecision,
      eventRequestId?: RuntimeRequestId,
    ) {
      if (request === undefined || currentCard === undefined)
        throw new Error("No approval to answer");
      request = { ...request, status: "resolved", decision, resolvedAt: now };
      // The respond decider persists session grants atomically with the answer.
      if (decision === "acceptForSession")
        caller = { ...caller, exploreGrantedRoots: currentCard.roots };
      return yield* publish(
        {
          id: EventId.make(`event:answer:${sequence}`),
          threadId,
          type: "runtime-request.updated",
          occurredAt: now,
          payload: { ...request, id: eventRequestId ?? request.id },
        },
        requestEvents,
      );
    }),
    finish: Effect.fn("test.ExploreService.finish")(function* () {
      run = { ...run, status: "completed", completedAt: now };
      yield* publish(
        {
          id: EventId.make(`event:run:${sequence}`),
          threadId,
          type: "run.updated",
          occurredAt: now,
          payload: run,
        },
        runEvents,
      );
    }),
    stop: Effect.fn("test.ExploreService.stop")(function* () {
      const item: OrchestrationV2TurnItem = {
        id: TurnItemId.make("stop:explore"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      };
      interruptItems.push(item);
      yield* publish(
        {
          id: EventId.make("event:stop"),
          threadId,
          type: "turn-item.updated",
          occurredAt: now,
          payload: item,
        },
        interruptEvents,
      );
    }),
  };
});

it.layer(NodeServices.layer)("ExploreService", (it) => {
  it.effect("full access reads extra roots without approval", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ runtimeMode: "full-access", activeRun: false });
      const output = yield* f.call(
        f.extraRoots,
        `return await tools.fs.read({path:${JSON.stringify(`${f.extraRoots[0]}/outside.txt`)}});`,
      );
      expect(output).toContain("extra contents");
      expect(output).toContain("1 tool calls");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const alias = path.join(f.root, "..", "extra-alias");
      yield* fs.symlink(f.extraRoots[0]!, alias);
      expect(
        yield* f.call(
          [alias],
          `return (await tools.fs.read({path:${JSON.stringify(path.join(alias, "outside.txt"))}})).text`,
        ),
      ).toContain("extra contents");
      expect(f.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("an administrator ceiling below full access keeps the folder card", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ runtimeMode: "full-access", runtimeModeCeiling: "auto" });
      const waiting = yield* f.call().pipe(Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      expect(card.roots).toEqual(f.extraRoots);
      yield* f.answer("accept");
      expect(yield* Fiber.join(waiting)).toBe("1\n\n(0 tool calls, 0.0s)");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a run when explore is turned off or a grant revoked during approval", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const off = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      yield* f.takeCard;
      yield* f.subscribed;
      yield* f.updateCaller({ exploreTool: "off" });
      yield* f.answer("accept");
      expect(yield* Fiber.join(off)).toMatchObject({
        code: "invalid_request",
        message: "The explore tool was turned off for this thread.",
      });
      yield* f.updateCaller({ exploreTool: null, exploreGrantedRoots: [f.extraRoots[0]!] });
      const revoked = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      const card = yield* f.takeCard;
      expect(card.roots).toEqual([f.extraRoots[1]]);
      yield* f.updateCaller({ exploreGrantedRoots: [] });
      yield* f.answer("accept");
      expect(yield* Fiber.join(revoked)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder access was revoked; ask again with extraRoots.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("supervised approval combines two roots and accept applies to one call", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = yield* f.call().pipe(Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      expect(card.roots).toEqual(f.extraRoots);
      expect(f.commands).toEqual([card]);
      yield* f.answer("accept");
      expect(yield* Fiber.join(first)).toBe("1\n\n(0 tool calls, 0.0s)");
      expect(f.state().caller.exploreGrantedRoots).toEqual([]);
      expect(f.commands.map((command) => command.type)).toEqual([
        "server_approval.record",
        "server_approval.cancel",
      ]);
      const second = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      const secondCard = yield* f.takeCard;
      expect(secondCard.requestId).not.toBe(card.requestId);
      yield* f.answer("decline");
      expect(yield* Fiber.join(second)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder access was declined or cancelled.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("honors session grants persisted when the answer is applied", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = yield* f.call().pipe(Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      expect(f.state().caller.exploreGrantedRoots).toEqual([]);
      yield* f.answer("acceptForSession");
      expect(yield* Fiber.join(first)).toBe("1\n\n(0 tool calls, 0.0s)");
      expect(f.state().caller.exploreGrantedRoots).toEqual(card.roots);
      expect(yield* f.call()).toBe("1\n\n(0 tool calls, 0.0s)");
      expect(f.commands.map((command) => command.type)).toEqual([
        "server_approval.record",
        "server_approval.cancel",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("decline refuses execution", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      yield* f.answer("decline");
      expect(yield* Fiber.join(waiting)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder access was declined or cancelled.",
      });
      expect(f.commands).toEqual([
        card,
        expect.objectContaining({ type: "server_approval.cancel", requestId: card.requestId }),
      ]);
      expect(f.state().caller.exploreGrantedRoots).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores request updates for another approval", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      const reads = f.state().projectionReads;
      const processed = yield* f.answer("accept", RuntimeRequestId.make("request:unrelated"));
      yield* Deferred.await(processed);
      expect(f.state().projectionReads).toBe(reads);
      expect(f.commands).toEqual([card]);
      yield* f.answer("accept");
      expect(yield* Fiber.join(waiting)).toBe("1\n\n(0 tool calls, 0.0s)");
    }).pipe(Effect.scoped),
  );

  it.effect("run completion wakes the waiter and closes the card", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      yield* f.finish();
      expect(yield* Fiber.join(waiting)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder approval was cancelled because the run ended.",
      });
      expect(f.commands).toEqual([
        card,
        expect.objectContaining({ type: "server_approval.cancel", requestId: card.requestId }),
      ]);
      expect(f.state().request?.status).toBe("cancelled");
    }).pipe(Effect.scoped),
  );

  it.effect("a persisted Stop cancels approval before the provider ends", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      yield* f.takeCard;
      yield* f.subscribed;
      yield* f.stop();
      expect(yield* Fiber.join(waiting)).toMatchObject({
        message: "Explore folder approval was cancelled because the run was stopped.",
      });
      expect(f.state().request?.status).toBe("cancelled");
      expect(f.state().caller.exploreGrantedRoots).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("timeout after ten minutes closes the pending card", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.flip, Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      yield* TestClock.adjust("10 minutes");
      expect(yield* Fiber.join(waiting)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder approval timed out after 10 minutes.",
      });
      expect(f.commands).toEqual([
        card,
        expect.objectContaining({ type: "server_approval.cancel", requestId: card.requestId }),
      ]);
      expect(f.state().request?.status).toBe("cancelled");
    }).pipe(Effect.scoped),
  );

  it.effect("interrupting the caller closes the pending card", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiting = yield* f.call().pipe(Effect.forkScoped);
      const card = yield* f.takeCard;
      yield* f.subscribed;
      yield* Fiber.interrupt(waiting);
      const exit = yield* Fiber.await(waiting);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(f.commands).toEqual([
        card,
        expect.objectContaining({ type: "server_approval.cancel", requestId: card.requestId }),
      ]);
      expect(f.state().request?.status).toBe("cancelled");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { activeRun: false },
    { providerInstanceId: ProviderInstanceId.make("other-provider") },
  ])("refuses approval without an owned active run: %j", (options) =>
    Effect.gen(function* () {
      const f = yield* fixture(options);
      expect(yield* f.call().pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
        message: "Explore folder approval requires an active run owned by this provider session.",
      });
      expect(f.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("blocks credential roots even in full access", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ runtimeMode: "full-access" });
      expect(yield* f.call([f.secretsDir]).pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
        message: `Blocked path: credential folder ${f.secretsDir}`,
      });
      expect(f.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("thread on overrides global off and uses its worktree", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ globallyEnabled: false, exploreTool: "on", worktree: true });
      const output = yield* f.call([], 'return await tools.fs.read({path:"inside.txt"});');
      expect(output).toContain("workspace contents");
      expect(f.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { globallyEnabled: true, exploreTool: "off" as const },
    { globallyEnabled: false },
  ])("refuses when explore is off: %j", (options) =>
    Effect.gen(function* () {
      const f = yield* fixture(options);
      expect(yield* f.call([]).pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
        message: "The explore tool is off for this thread. Turn it on from the thread menu.",
      });
      expect(f.commands).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
