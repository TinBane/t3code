import { CommandId, NodeId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { dispatchFailure, unavailable } from "./threadAccess.ts";
import { formatExploreResult, runExplore } from "./toolkits/explore/engine.ts";
import { makeExplorePathPolicy } from "./toolkits/explore/pathPolicy.ts";

export class ExploreService extends Context.Service<
  ExploreService,
  {
    readonly explore: (
      scope: McpInvocationScope,
      input: { readonly code: string; readonly extraRoots?: readonly string[] | undefined },
    ) => Effect.Effect<string, OrchestratorMcpFailure>;
  }
>()("t3/mcp/ExploreService") {}

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;

  const explore: ExploreService["Service"]["explore"] = Effect.fn("ExploreService.explore")(
    function* (scope, input) {
      if (scope.thread === undefined) return yield* refused("Explore needs a calling thread.");
      const threadId = scope.thread.threadId;
      const caller = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (caller === null || caller.deletedAt !== null)
        return yield* refused("The calling thread was not found.");
      const enabled = Effect.fn("ExploreService.enabled")(function* (
        thread: NonNullable<typeof caller>,
      ) {
        const global = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        return thread.exploreTool == null ? global.exploreToolEnabled : thread.exploreTool === "on";
      });
      if (!(yield* enabled(caller)))
        return yield* refused(
          "The explore tool is off for this thread. Turn it on from the thread menu.",
        );
      const project =
        caller.worktreePath === null
          ? yield* projects.getById(caller.projectId).pipe(Effect.mapError(unavailable))
          : Option.none();
      const root = caller.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (!root) return yield* refused("The calling thread has no workspace.");
      const blockedRoots = [config.secretsDir];
      const policy = yield* Effect.tryPromise({
        try: () =>
          makeExplorePathPolicy(root, { extraRoots: input.extraRoots ?? [], blockedRoots }),
        catch: (cause) =>
          refused(cause instanceof Error ? cause.message : "Cannot read the requested folders."),
      });
      // Full access skips the folder card, unless an administrator's ceiling is below it.
      const exempt = (thread: NonNullable<typeof caller>) =>
        thread.runtimeMode === "full-access" &&
        !isRuntimeModeAbove("full-access", scope.runtimeModeCeiling);
      const granted = new Set(caller.exploreGrantedRoots ?? []);
      const pending = policy.extraRoots.filter((path) => !granted.has(path));
      const approved = new Set<string>();
      if (pending.length > 0 && !exempt(caller)) {
        const projection = yield* threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.mapError(unavailable));
        const run = ThreadManagement.latestActiveRun(projection);
        if (
          !run ||
          run.rootNodeId === null ||
          run.providerInstanceId !== scope.thread.providerInstanceId
        )
          return yield* refused(
            "Explore folder approval requires an active run owned by this provider session.",
          );
        const id = yield* random.uuidV4();
        const requestId = RuntimeRequestId.make(`explore:${id}`);
        const afterSequence = yield* threads
          .getThreadEventSequence(threadId)
          .pipe(Effect.mapError(unavailable));
        const cancel = threads
          .dispatch({
            type: "server_approval.cancel",
            commandId: CommandId.make(`explore-cancel:${id}`),
            threadId,
            requestId,
          })
          .pipe(
            Effect.catch(() => Effect.logWarning("Could not cancel an explore folder approval.")),
          );
        const outcome = yield* Effect.gen(function* () {
          yield* threads
            .dispatch({
              type: "server_approval.record",
              commandId: CommandId.make(`explore-ask:${id}`),
              threadId,
              runId: run.id,
              nodeId: NodeId.make(`explore-node:${id}`),
              requestId,
              turnItemId: TurnItemId.make(`explore-item:${id}`),
              roots: pending,
            })
            .pipe(Effect.mapError(dispatchFailure));
          const readAnswer = Effect.fn("ExploreService.readApproval")(function* () {
            const current = yield* threads
              .getThreadRecords(threadId, ["runtimeRequests", "runs", "turnItems"], {
                turnItemTypes: ["run_interrupt_request"],
                turnItemRunIds: [run.id],
              })
              .pipe(Effect.mapError(unavailable));
            const active = current.runs.find((candidate) => candidate.id === run.id);
            if (!active || ThreadManagement.isTerminalRunStatus(active.status))
              return "run-ended" as const;
            if (
              current.turnItems.some(
                (item) => item.runId === run.id && item.type === "run_interrupt_request",
              )
            )
              return "run-stopped" as const;
            const request = current.runtimeRequests.find((candidate) => candidate.id === requestId);
            return request?.status === "pending" || request === undefined
              ? null
              : (request.decision ?? "cancel");
          });
          const initial = yield* readAnswer();
          if (initial !== null) return initial;
          return yield* Stream.mergeAll(
            [
              threads
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence,
                  eventType: "runtime-request.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "runtime-request.updated" && event.payload.id === requestId,
                  ),
                ),
              threads
                .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
                .pipe(
                  Stream.filter(
                    ({ event }) => event.type === "run.updated" && event.payload.id === run.id,
                  ),
                ),
              threads
                .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "turn-item.updated" &&
                      event.payload.runId === run.id &&
                      event.payload.type === "run_interrupt_request",
                  ),
                ),
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Stream.mapError(unavailable),
            Stream.mapEffect(() => readAnswer()),
            Stream.filter((answer) => answer !== null),
            Stream.runHead,
            Effect.map(Option.getOrNull),
          );
        }).pipe(Effect.timeoutOption("10 minutes"), Effect.ensuring(cancel));
        if (Option.isNone(outcome))
          return yield* refused("Explore folder approval timed out after 10 minutes.");
        if (outcome.value === "run-ended")
          return yield* refused("Explore folder approval was cancelled because the run ended.");
        if (outcome.value === "run-stopped")
          return yield* refused(
            "Explore folder approval was cancelled because the run was stopped.",
          );
        if (outcome.value !== "accept" && outcome.value !== "acceptForSession")
          return yield* refused("Explore folder access was declined or cancelled.");
        for (const path of pending) approved.add(path);
      }
      // The approval wait and the queue for an execution slot can be long: the user may have
      // turned explore off or revoked a folder since, so check again once the run holds its slot.
      const admit = Effect.gen(function* () {
        const current = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (current === null || current.deletedAt !== null)
          return yield* refused("The calling thread was not found.");
        if (!(yield* enabled(current)))
          return yield* refused("The explore tool was turned off for this thread.");
        const stillGranted = new Set(current.exploreGrantedRoots ?? []);
        if (
          !exempt(current) &&
          policy.extraRoots.some((path) => !stillGranted.has(path) && !approved.has(path))
        )
          return yield* refused("Explore folder access was revoked; ask again with extraRoots.");
      });
      return formatExploreResult(
        yield* runExplore({
          root,
          code: input.code,
          extraRoots: policy.extraRoots,
          blockedRoots,
          pathPolicy: policy,
          admit,
        }),
      );
    },
  );
  return ExploreService.of({ explore });
});

export const layer = Layer.effect(ExploreService, make);
