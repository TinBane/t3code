// oxlint-disable effecttsgo/node-builtin-import -- Resolve the standalone CLI's fixed workspace before starting Effect.
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This independent stdio entrypoint uses a fixed root, without thread authentication.
import * as McpServer from "effect/ai/McpServer";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { formatExploreResult, runExplore } from "../src/mcp/toolkits/explore/engine.ts";
import { ExploreToolkit, rawTextResult } from "../src/mcp/toolkits/explore/tools.ts";

const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== "--root" || !args[1])) {
  throw new Error("Usage: node scripts/explore-mcp-stdio.ts [--root directory]");
}
const root = NodePath.resolve(args[1] ?? process.cwd());
const source = ExploreToolkit.tools.explore;
const toolkit = Toolkit.make(
  Tool.make("explore", {
    description: source.description!,
    parameters: source.parametersSchema,
    success: Schema.String,
  })
    .annotate(Tool.Title, "Explore code")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);
const handlers = toolkit.toLayer({
  explore: ({ code }) => runExplore({ root, code }).pipe(Effect.map(formatExploreResult)),
});
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- The standalone fixed-root stdio tool intentionally has no HTTP caller context.
const registrations = McpServer.toolkit(toolkit).pipe(
  Layer.provide(handlers),
  Layer.provide(McpServer.middleware((effect) => Effect.map(effect, rawTextResult)).layer),
);
McpServer.layerStdio({
  name: "T3 Code Explore",
  version: "1.0.0",
  protocols: [McpProtocol.v2025_06_18],
  registrations,
}).pipe(Layer.provide(NodeStdio.layer), Layer.launch, NodeRuntime.runMain);
