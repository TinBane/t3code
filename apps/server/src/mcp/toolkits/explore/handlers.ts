import * as Effect from "effect/Effect";

import * as ExploreService from "../../ExploreService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ExploreToolkit } from "./tools.ts";

const handlers = {
  explore: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const service = yield* ExploreService.ExploreService;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* service.explore(scope, input);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ExploreToolkit.tools>;

export const layer = McpToolAccess.toLayer(ExploreToolkit, handlers);
