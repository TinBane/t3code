// oxlint-disable effecttsgo/node-builtin-import -- Handler integration tests read real isolated workspaces.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { Project } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ExploreService from "../../ExploreService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { layerExploreToolkit, layerInProcessMcpServer } from "../../McpHttpServer.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ExploreHandlers from "./handlers.ts";
import { ExploreToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:explore");
const call = (options: {
  worktreePath?: string;
  workspaceRoot?: string;
  noCaller?: boolean;
  missingThread?: boolean;
  code?: string;
  registered?: boolean;
  globalEnabled?: boolean;
  override?: "on" | "off" | null;
}) => {
  const shell = {
    ...liveThreadShell(threadId),
    worktreePath: options.worktreePath ?? null,
    exploreTool: options.override ?? null,
  };
  const project: Project = {
    id: shell.projectId,
    title: "Explore",
    workspaceRoot: options.workspaceRoot ?? "",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  return Effect.gen(function* () {
    if (options.registered) {
      const clientInfo = { name: "explore-test", version: "1" };
      return yield* McpServer.McpServer.pipe(
        Effect.flatMap((server) =>
          server.callTool({ name: "explore", arguments: { code: options.code ?? "return 1" } }),
        ),
        Effect.provideService(McpSchema.McpServerClient, {
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo,
          initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
          getClient: Effect.die("unused"),
        }),
        Effect.provide(layerExploreToolkit.pipe(Layer.provideMerge(layerInProcessMcpServer))),
        Effect.scoped,
      );
    }
    const toolkit = yield* ExploreToolkit;
    const results = yield* toolkit
      .handle("explore", {
        code: options.code ?? 'return (await tools.fs.read({path:"marker"})).text',
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    return results.at(-1)?.result;
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ExploreHandlers.layer).pipe(
        Layer.provideMerge(ExploreService.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:explore"),
              requestNamespace: "provider:explore",
              thread: options.noCaller
                ? undefined
                : {
                    threadId,
                    providerSessionId: "provider:explore",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                  },
              client: { access: "read-only", sessionId: "explore-test", label: "Explore test" },
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
              exploreToolEnabled:
                options.override == null
                  ? options.globalEnabled !== false
                  : options.override === "on",
            }),
            Layer.mergeAll(
              Layer.effect(
                ThreadManagement.ThreadManagementService,
                Effect.map(ThreadManagement.ThreadManagementService, (real) =>
                  ThreadManagement.ThreadManagementService.of({
                    ...real,
                    getThreadShell: () => Effect.succeed(options.missingThread ? null : shell),
                  }),
                ),
              ),
              Layer.effect(
                ProjectService.ProjectService,
                Effect.map(ProjectService.ProjectService, (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeed(
                        options.workspaceRoot === undefined ? Option.none() : Option.some(project),
                      ),
                  }),
                ),
              ),
            ).pipe(
              Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "explore-handlers" })),
            ),
            ServerSettings.layerTest({ exploreToolEnabled: options.globalEnabled !== false }),
            ServerConfig.layerTest(process.cwd(), { prefix: "explore-handlers-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );
};

it.live("reads the current worktree and falls back to the project for read-only callers", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "explore-handler-")),
    );
    try {
      const worktree = NodePath.join(root, "worktree");
      yield* Effect.promise(() => NodeFSP.mkdir(worktree));
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "marker"), "project"));
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(worktree, "marker"), "worktree"));
      expect(yield* call({ worktreePath: worktree, workspaceRoot: root })).toMatch(/^worktree\n\n/);
      expect(yield* call({ workspaceRoot: root })).toMatch(/^project\n\n/);
      expect(yield* call({ workspaceRoot: root, code: "class Unsupported {}" })).toMatch(/^Error:/);
    } finally {
      yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
    }
  }),
);

it.effect("fails missing callers, missing threads and missing workspaces through MCP", () =>
  Effect.gen(function* () {
    for (const options of [{ noCaller: true }, { missingThread: true }, {}]) {
      const error = yield* call(options).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "OrchestratorMcpFailure" });
    }
  }),
);

it.live("refuses disabled calls and honors thread overrides", () =>
  Effect.gen(function* () {
    for (const options of [
      { globalEnabled: false },
      { globalEnabled: true, override: "off" as const },
    ]) {
      const error = yield* call({ ...options, workspaceRoot: "." }).pipe(Effect.flip);
      expect(error.message).toBe(
        "The explore tool is off for this thread. Turn it on from the thread menu.",
      );
      const result = yield* call({ ...options, registered: true, workspaceRoot: "." });
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: error.message }],
      });
    }
    const enabled = yield* call({
      globalEnabled: false,
      override: "on",
      workspaceRoot: ".",
      code: "return 1",
    });
    expect(enabled).toMatch(/^1\n\n/);
  }),
);

it.live("returns raw bounded text through the registered MCP tool and preserves failures", () =>
  Effect.gen(function* () {
    for (const [code, firstLine] of [
      ['return "plain\\ntext"', /^plain\ntext\n\n/],
      ["class Unsupported {}", /^Error:/],
      ['return "\\"\\n😀".repeat(30000)', /😀/],
    ] as const) {
      const result = yield* call({ registered: true, workspaceRoot: ".", code });
      expect(result).toMatchObject({ isError: false, content: [{ type: "text" }] });
      if (typeof result !== "object" || result === null || !("content" in result))
        throw new Error("Expected MCP result");
      expect(result.content).toHaveLength(1);
      const content = result.content[0];
      if (content?.type !== "text") throw new Error("Expected text content");
      // Effect 4.2+ sends a plain-text tool result once, as text, without structuredContent.
      expect("structuredContent" in result ? result.structuredContent : undefined).toBeUndefined();
      expect(content.text.slice(0, 120)).toMatch(firstLine);
      expect(Buffer.byteLength(content.text)).toBeLessThanOrEqual(48 * 1024);
    }
    expect(yield* call({ registered: true })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "The calling thread has no workspace." }],
    });
  }),
);
