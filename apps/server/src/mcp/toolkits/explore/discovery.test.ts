import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { McpThreadInvocationScope } from "../../McpInvocationContext.ts";

it.effect(
  "hides explore from tools/list while off and preserves the off refusal through HTTP",
  () => {
    const threadId = ThreadId.make("explore-discovery");
    let shell = {
      ...liveThreadShell(threadId),
      worktreePath: process.cwd(),
      exploreTool: null as "on" | "off" | null,
    };
    const scope: McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("explore-discovery"),
      requestNamespace: "explore-discovery",
      thread: {
        threadId,
        providerSessionId: "explore-discovery",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };
    return Effect.gen(function* () {
      const context = yield* Effect.context<
        | ServerSettings.ServerSettingsService
        | ThreadManagement.ThreadManagementService
        | ProjectService.ProjectService
        | McpSessionRegistry.McpSessionRegistry
        | ServerConfig.ServerConfig
        | SecureRandom.SecureRandom
      >();
      const web = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            McpHttpServer.layerMcpTransport(McpHttpServer.layerExploreToolkit).pipe(
              Layer.provide(Layer.succeedContext(context)),
            ),
            { disableLogger: true },
          ),
        ),
        (web) => Effect.promise(() => web.dispose()),
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      const post = (body: object, sessionId?: string | null) =>
        Effect.promise(() =>
          web.handler(
            new Request("http://explore.test/mcp", {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                authorization: "Bearer explore-test",
                "content-type": "application/json",
                ...(sessionId
                  ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }
                  : {}),
              },
              body: JSON.stringify(body),
            }),
          ),
        );
      const initialize = yield* post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "explore-test", version: "1" },
        },
      });
      expect(initialize.status).toBe(200);
      const rpc = (method: string, params: object) =>
        post(
          { jsonrpc: "2.0", id: 2, method, params },
          initialize.headers.get("mcp-session-id"),
        ).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
      for (const [globalEnabled, override, effective] of [
        [false, null, false],
        [true, null, true],
        [true, "off", false],
        [false, "on", true],
      ] as const) {
        shell.exploreTool = override;
        yield* settings.updateSettings({ exploreToolEnabled: globalEnabled });
        expect(yield* rpc("tools/list", {})).toMatchObject({
          result: {
            tools: effective ? [expect.objectContaining({ name: "explore" })] : [],
          },
        });
        if (!effective)
          expect(
            yield* rpc("tools/call", { name: "explore", arguments: { code: "return 1" } }),
          ).toMatchObject({
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "The explore tool is off for this thread. Turn it on from the thread menu.",
                },
              ],
            },
          });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          Layer.mergeAll(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.map(ThreadManagement.ThreadManagementService, (real) =>
                ThreadManagement.ThreadManagementService.of({
                  ...real,
                  getThreadShell: () => Effect.succeed(shell),
                }),
              ),
            ),
            Layer.effect(
              ProjectService.ProjectService,
              Effect.map(ProjectService.ProjectService, (real) =>
                ProjectService.ProjectService.of({ ...real, getById: () => Effect.succeedNone }),
              ),
            ),
          ).pipe(
            Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "explore-discovery" })),
          ),
          Layer.succeed(
            McpSessionRegistry.McpSessionRegistry,
            McpSessionRegistry.McpSessionRegistry.of({
              issue: () => Effect.die("unused"),
              resolve: () => Effect.succeed(scope),
              touch: () => Effect.void,
              revokeProviderSession: () => Effect.void,
              revokeThread: () => Effect.void,
              revokeAll: Effect.void,
            }),
          ),
          ServerConfig.layerTest(process.cwd(), { prefix: "explore-discovery-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeCrypto.layer,
        ),
      ),
    );
  },
);
