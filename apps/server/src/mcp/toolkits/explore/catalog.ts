// The explore helpers as the program sees them. Both processes import this: the sandbox builds its
// CodeMode runtime from it, and the server validates each forwarded call against it. Keep it free
// of Node and server imports so the sandbox's module graph stays small.
import { CodeMode, Namespace, Tool, type ToolError } from "@opencode/codemode";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OUTPUT_BYTES = 48 * 1024;
/**
 * The most bytes of one framed message the server accepts from the sandbox. Inputs are bounded by
 * the schemas below, and a result by CodeMode's output budgets: 2 × OUTPUT_BYTES of text, which
 * JSON escaping can grow at most sixfold.
 */
export const SANDBOX_MESSAGE_BYTES = 1024 * 1024;
/** Helper calls the sandbox keeps open at once; the server ends a run that opens more. */
export const SANDBOX_OPEN_CALLS = 16;

// Bounded so a program cannot make the server hold large inputs.
const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Path = text(4096);
const Pattern = text(4096);
const Revision = text(256);
const optionalPath = { path: Schema.optional(Path) };
const integer = (min: number, max: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }));
const optionalLimit = (max: number) => Schema.optional(integer(1, max));

const Match = Schema.Struct({
  path: Schema.String,
  line: Schema.Int,
  text: Schema.String,
  before: Schema.optional(Schema.Array(Schema.String)),
  after: Schema.optional(Schema.Array(Schema.String)),
});
const LogEntry = Schema.Struct({
  hash: Schema.String,
  date: Schema.String,
  author: Schema.String,
  subject: Schema.String,
});
const ReadResult = Schema.Struct({
  path: Schema.String,
  text: Schema.String,
  startLine: Schema.Int,
  endLine: Schema.Int,
  totalLines: Schema.Int,
  truncated: Schema.Boolean,
});
const ListEntry = Schema.Struct({
  name: Schema.String,
  type: Schema.Literals(["file", "dir", "symlink"]),
});

export const exploreTools = {
  "fs.glob": {
    description: "List matching files respecting ignores",
    input: Schema.Struct({ pattern: Pattern, ...optionalPath, limit: optionalLimit(5000) }),
    output: Schema.Array(Schema.String),
  },
  "fs.grep": {
    description: "Search file contents with ripgrep",
    input: Schema.Struct({
      pattern: Pattern,
      ...optionalPath,
      glob: Schema.optional(
        Schema.Union([text(1024), Schema.Array(text(1024)).check(Schema.isMaxLength(32))]),
      ),
      ignoreCase: Schema.optional(Schema.Boolean),
      literal: Schema.optional(Schema.Boolean),
      context: Schema.optional(integer(0, 10)),
      limit: optionalLimit(2000),
    }),
    output: Schema.Struct({ matches: Schema.Array(Match), truncated: Schema.Boolean }),
  },
  "fs.read": {
    description: "Read bounded UTF8 text lines",
    input: Schema.Struct({
      path: Path,
      offset: Schema.optional(integer(1, Number.MAX_SAFE_INTEGER)),
      limit: optionalLimit(2000),
    }),
    output: ReadResult,
  },
  "fs.list": {
    description: "List directory entries",
    input: Schema.Struct(optionalPath),
    output: Schema.Array(ListEntry),
  },
  "git.log": {
    description: "List commits",
    input: Schema.Struct({
      ...optionalPath,
      limit: optionalLimit(200),
      grep: Schema.optional(Pattern),
    }),
    output: Schema.Array(LogEntry),
  },
  "git.show": {
    description: "Read a commit or its file contents",
    input: Schema.Struct({ rev: Revision, ...optionalPath }),
    output: Schema.String,
  },
  "git.diff": {
    description: "Read working tree or revision changes",
    input: Schema.Struct({
      ...optionalPath,
      base: Schema.optional(Revision),
      head: Schema.optional(Revision),
      stat: Schema.optional(Schema.Boolean),
    }),
    output: Schema.String,
  },
  "git.blame": {
    description: "Read authorship for up to 400 lines",
    input: Schema.Struct({
      path: Path,
      start: Schema.optional(integer(1, Number.MAX_SAFE_INTEGER)),
      end: Schema.optional(integer(1, Number.MAX_SAFE_INTEGER)),
    }),
    output: Schema.String,
  },
} as const;

export type ExploreToolPath = keyof typeof exploreTools;
export type ExploreToolInput<P extends ExploreToolPath> = (typeof exploreTools)[P]["input"]["Type"];
export type ExploreToolOutput<P extends ExploreToolPath> =
  (typeof exploreTools)[P]["output"]["Encoded"];

export const isExploreToolPath = (path: unknown): path is ExploreToolPath =>
  typeof path === "string" && Object.hasOwn(exploreTools, path);

export interface ExploreCodeModeLimits {
  readonly timeoutMs: number;
  readonly maxToolCalls: number;
}

/** The CodeMode runtime over the explore helpers; `call` performs each helper call. */
export const makeExploreCodeMode = (
  limits: ExploreCodeModeLimits,
  call: <P extends ExploreToolPath>(
    path: P,
    input: unknown,
  ) => Effect.Effect<ExploreToolOutput<P>, ToolError>,
) => {
  const tool = <P extends ExploreToolPath>(path: P) => ({
    ...exploreTools[path],
    execute: (input: unknown) => call(path, input),
  });
  return CodeMode.make({
    limits: { ...limits, maxOutputBytes: OUTPUT_BYTES },
    tools: {
      fs: Namespace.make({
        description: "Read and search workspace files",
        tools: {
          glob: Tool.make(tool("fs.glob")),
          grep: Tool.make(tool("fs.grep")),
          read: Tool.make(tool("fs.read")),
          list: Tool.make(tool("fs.list")),
        },
      }),
      git: Namespace.make({
        description: "Read local git history and changes",
        tools: {
          log: Tool.make(tool("git.log")),
          show: Tool.make(tool("git.show")),
          diff: Tool.make(tool("git.diff")),
          blame: Tool.make(tool("git.blame")),
        },
      }),
    },
  });
};

/** The server's messages to the sandbox process: one run, then replies to its helper calls. */
export type ExploreHostMessage =
  | {
      readonly type: "run";
      readonly code: string;
      readonly limits: ExploreCodeModeLimits;
      /** Heap plus ArrayBuffer growth the program may cause before the run is stopped. */
      readonly memoryBytes: number;
      /** When the sandbox kills itself if the server has not: the server may be gone. */
      readonly deadlineMs: number;
    }
  | { readonly type: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly type: "reply"; readonly id: number; readonly ok: false; readonly message: string };

const CallId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What the sandbox may send; the server decodes every message against it. */
export const ExploreSandboxMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({
    type: Schema.Literal("call"),
    id: CallId,
    path: text(64),
    input: Schema.Unknown,
  }),
  Schema.Struct({ type: Schema.Literal("cancel"), id: CallId }),
  Schema.Struct({ type: Schema.Literal("memory") }),
  Schema.Struct({ type: Schema.Literal("done"), result: CodeMode.Result }),
]);
export type ExploreSandboxMessage = typeof ExploreSandboxMessage.Type;

/**
 * Splits a byte stream into newline-terminated messages. `onOverflow` runs instead once a message
 * grows past `maxBytes`, before it is decoded; nothing more is read after that.
 */
export const makeFrameReader = (
  maxBytes: number,
  onMessage: (text: string) => void,
  onOverflow: () => void,
) => {
  const decoder = new TextDecoder();
  let parts: Uint8Array[] = [];
  let size = 0;
  let stopped = false;
  return (chunk: Uint8Array) => {
    let start = 0;
    while (!stopped) {
      const end = chunk.indexOf(10, start);
      size += (end === -1 ? chunk.length : end) - start;
      if (size > maxBytes) {
        stopped = true;
        parts = [];
        return onOverflow();
      }
      if (end === -1) {
        if (start < chunk.length) parts.push(chunk.subarray(start));
        return;
      }
      parts.push(chunk.subarray(start, end));
      const message =
        parts.length === 1
          ? decoder.decode(parts[0])
          : parts.map((part) => decoder.decode(part, { stream: true })).join("") + decoder.decode();
      parts = [];
      size = 0;
      start = end + 1;
      onMessage(message);
    }
  };
};

/** One framed message: JSON never contains a raw newline. */
export const frame = (message: unknown) => `${JSON.stringify(message)}\n`;
