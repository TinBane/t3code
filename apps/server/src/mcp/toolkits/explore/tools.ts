import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ExploreService from "../../ExploreService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const rawTextResult = <A extends object>(result: A) =>
  !(Predicate.hasProperty(result, "isError") && result.isError === true) &&
  Predicate.hasProperty(result, "structuredContent") &&
  typeof result.structuredContent === "string"
    ? { ...result, content: [{ type: "text", text: result.structuredContent }] }
    : result;

const description = `Search and read this thread's workspace with one small read-only JavaScript program, instead of a string of separate search and read calls. Reach for it when a question needs three or more lookups, or when results need filtering before you read them. Your own Read/Grep tools still work for a single lookup.

Run independent lookups together with \`await Promise.all([...])\`, use one result to choose the next call, and return only what you need: the program's \`return\` value (or last expression) is all you see, so return the matching lines, not whole files. \`console.log\` output is shown too.

Read-only: no writes, commands or network. Paths are relative to the workspace root. Outside paths are refused unless their folder is listed in extraRoots (absolute folders; ~ expands to your home). Listing extraRoots asks the user once to allow this explore run or the whole thread. Filesystem helpers accept absolute paths beneath approved roots; git helpers stay workspace-only. Sensitive credential folders are always blocked, even when approved. Plain JavaScript with async/await; no classes, imports, timers or require. Limits: 60 s, 200 tool calls, 48 KB of output.

Tools, callable only inside the program:
tools.fs.glob({ pattern, path?, limit? }) -> string[]   (gitignore respected; default 500)
tools.fs.grep({ pattern, path?, glob?, ignoreCase?, literal?, context?, limit? }) -> { matches: [{ path, line, text, before?, after? }], truncated }   (ripgrep regex; default 200 matches)
tools.fs.read({ path, offset?, limit? }) -> { path, text, startLine, endLine, totalLines, truncated }   (1-based offset; default 400 lines, max 2000)
tools.fs.list({ path? }) -> [{ name, type }]
tools.git.log({ path?, limit?, grep? }) -> [{ hash, date, author, subject }]
tools.git.show({ rev, path? }) -> string
tools.git.diff({ base?, head?, path?, stat? }) -> string
tools.git.blame({ path, start?, end? }) -> string

Example:
const hits = await tools.fs.grep({ pattern: "retryPolicy", glob: "*.ts" })
const files = [...new Set(hits.matches.map(m => m.path))].slice(0, 5)
const reads = await Promise.all(files.map(path => tools.fs.read({ path, limit: 80 })))
return reads.map(r => ({ path: r.path, head: r.text }))`;

export const ExploreToolkit = Toolkit.make(
  Tool.make("explore", {
    description,
    parameters: Schema.Struct({
      code: Schema.String.annotate({
        description: "The JavaScript program. Send plain source, no code fence.",
      }),
      extraRoots: Schema.optional(
        Schema.Array(Schema.String).annotate({
          description:
            "Additional absolute folders to read, with ~ expanded; asks for user approval unless already allowed.",
        }),
      ),
    }),
    success: Schema.String,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      ProjectService.ProjectService,
      ExploreService.ExploreService,
    ],
  })
    .annotate(Tool.Title, "Explore code")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
