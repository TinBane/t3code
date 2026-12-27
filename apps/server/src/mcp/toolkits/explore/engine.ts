// oxlint-disable effecttsgo/node-builtin-import -- Node handles provide nonblocking regular-file checks, kill-on-cap subprocesses and the killable sandbox process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import type { CodeMode } from "@opencode/codemode";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  ExploreSandboxMessage,
  OUTPUT_BYTES,
  SANDBOX_MESSAGE_BYTES,
  SANDBOX_OPEN_CALLS,
  exploreTools,
  frame,
  isExploreToolPath,
  makeExploreCodeMode,
  makeFrameReader,
  type ExploreHostMessage,
  type ExploreToolInput,
  type ExploreToolOutput,
  type ExploreToolPath,
} from "./catalog.ts";
import { makeExplorePathPolicy, type ExplorePathOptions } from "./pathPolicy.ts";

const FILE_BYTES = 10 * 1024 * 1024;
const READ_BYTES = 256 * 1024;
const GIT_REFERENCE_BYTES = 4096;
const MB = 1024 * 1024;
// The sandbox's own modules sit in its heap beside the program's data.
const SANDBOX_HEAP_HEADROOM_MB = 128;
const SANDBOX_STARTUP_MS = 15_000;
// CodeMode stops the program at its timeout; this only catches a builtin that never yields.
const SANDBOX_DEADLINE_GRACE_MS = 1_000;
// Replies queued for a sandbox that is not reading them; open calls cap it at 16 replies anyway.
const SANDBOX_QUEUED_BYTES = 16 * 1024 * 1024;
const SANDBOX_REPLY_CHARS = 8 * 1024 * 1024;
const exploreRuns = Semaphore.makeUnsafe(2);
// What one subprocess may write before it is killed: file listings, which must be complete, and
// search, history and diff output, which is returned truncated.
const PROCESS_BYTES = 8 * 1024 * 1024;
const RESULT_BYTES = 2 * 1024 * 1024;
const OUTPUT_TRUNCATED = "…[output truncated]";
const TRUNCATED = "\n…[truncated: return less, e.g. slice or filter]";
// The sandbox gets only what Node needs to start and place its compile cache: no provider keys,
// tokens or T3 settings, which a program that escaped the interpreter could otherwise read.
const SANDBOX_ENVIRONMENT = ["PATH", "HOME", "TMPDIR", "LANG", "XDG_CACHE_HOME", "APPIMAGE"];
const SANDBOX_WINDOWS_ENVIRONMENT = ["SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"];
// In a bundle import.meta.url is a chunk beside bin.mjs; development and tests use the source.
const CLI_ENTRY = NodeURL.fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "../../../bin.ts" : "./bin.mjs", import.meta.url),
);

const cut = (text: string, bytes: number, marker = TRUNCATED) => {
  if (Buffer.byteLength(text) <= bytes) return text;
  const prefix = Buffer.from(text).subarray(0, Math.max(0, bytes - Buffer.byteLength(marker)));
  return new TextDecoder("utf-8", { fatal: false }).decode(prefix).replace(/\uFFFD$/, "") + marker;
};
const relative = (root: string, target: string) =>
  NodePath.relative(root, target).split(NodePath.sep).join("/");
const namesHiddenPath = (path: string) => /(^|\/)\.[^/*?[]/.test(path);
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const scrubPaths = (message: string, root: string) =>
  message.replace(
    /(?<![\w.])(?:[A-Za-z]:[\\/]|\/)[^\s'"),;]+/g,
    (path) => relative(NodePath.resolve(root), path) || ".",
  );

function hostError(cause: unknown, root: string) {
  const safe = (path: string) =>
    NodePath.isAbsolute(path) ? relative(NodePath.resolve(root), path) || "." : path;
  if (cause instanceof Error && "code" in cause) {
    const path = "path" in cause && typeof cause.path === "string" ? safe(cause.path) : ".";
    if (cause.code === "ENOENT") return `Not found: ${path}`;
    if (cause.code === "EISDIR") return `Not a file: ${path}`;
    if (cause.code === "ENOTDIR") return `Not a directory: ${path}`;
    return `Cannot access: ${path}`;
  }
  return scrubPaths(cause instanceof Error ? cause.message : "Workspace operation failed", root);
}

function subprocess(
  command: "rg" | "git",
  args: string[],
  cwd: string,
  signal: AbortSignal,
  allowNoMatch = false,
  maxBytes = PROCESS_BYTES,
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return new Promise<{ stdout: string; truncated: boolean }>((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      args,
      {
        cwd,
        signal,
        shell: false,
        timeout: 20_000,
        killSignal: "SIGKILL",
        maxBuffer: maxBytes,
        encoding: "utf8",
        env: {
          ...env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_LITERAL_PATHSPECS: "1",
        },
      },
      (error, stdout, stderr) => {
        const code = error?.code;
        if (code === "ENOENT" && command === "rg")
          return reject(new Error("ripgrep (rg) not found"));
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          if (error?.message.includes("stdout")) return resolve({ stdout, truncated: true });
          return reject(new Error(`${command}: stderr output limit exceeded`));
        }
        if (error && !(code === 1 && (command === "rg" || allowNoMatch))) {
          return reject(
            new Error(
              error.killed
                ? `${command}: subprocess timeout (20s)`
                : // Enough for "bad revision" and the like.
                  cut(stderr.trim() || error.message, 400, "…"),
            ),
          );
        }
        resolve({ stdout, truncated: false });
      },
    );
  });
}

// On the command line these also override a submodule's own ignore setting in .gitmodules.
const DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=all",
  "--submodule=short",
];
const SHOW_FLAGS = [...DIFF_FLAGS, "--no-show-signature"];
const rgArgs = ["--no-config", "--no-require-git", "--max-columns", "500", "--max-filesize", "10M"];
const excludes = ["--glob", "!.git", "--glob", "!.git/**"];
const revision = (value: string) => {
  if (
    !/^(?:@|[a-zA-Z0-9_][a-zA-Z0-9_./+-]*)(?:[~^][0-9]*)*$/.test(value) ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("//")
  ) {
    throw new Error(`Invalid revision: ${value}`);
  }
  return value;
};
// Git never reads the repository's own config: it runs against a shadow git directory whose
// config holds only the format keys below. These overrides stay as a second line of defence.
const gitPrefix = (root: string, gitDir: string) => [
  `--git-dir=${gitDir}`,
  `--work-tree=${root}`,
  "--no-pager",
  ...[
    "core.fsmonitor=false",
    "core.pager=cat",
    "diff.external=",
    "log.showSignature=false",
    "log.mailmap=false",
    "core.hooksPath=/dev/null",
    "protocol.allow=never",
    "core.attributesFile=/dev/null",
    "core.excludesFile=/dev/null",
    "mailmap.file=/dev/null",
    "mailmap.blob=",
    "diff.orderFile=/dev/null",
    "gpg.program=false",
    "gpg.ssh.program=false",
    "gpg.x509.program=false",
    "diff.autoRefreshIndex=false",
    "core.commitGraph=false",
    "core.multiPackIndex=false",
    "gc.auto=0",
    "maintenance.auto=false",
    // A nested repository's own config would apply inside it, filters and all.
    "diff.ignoreSubmodules=all",
    "diff.submodule=short",
    "status.submoduleSummary=false",
    "submodule.recurse=false",
  ].flatMap((setting) => ["-c", setting]),
  "-C",
  root,
];

/** Reads a small regular file without following a final symlink or blocking on a FIFO. */
async function readSmallFile(path: string, signal: AbortSignal, maxBytes = GIT_REFERENCE_BYTES) {
  const handle = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid git directory reference");
    signal.throwIfAborted();
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new Error("Invalid git directory reference");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

const lstatIfPresent = (path: string) =>
  NodeFSP.lstat(path).catch((cause: unknown) => {
    if (missing(cause)) return undefined;
    throw cause;
  });

// Entries git reads from a git directory. A symlink among them would make git read another
// repository's objects or refs, or echo an outside file in an error.
const GIT_METADATA = [
  "HEAD",
  "config",
  "config.worktree",
  "index",
  "commondir",
  "gitdir",
  "packed-refs",
  "shallow",
  "objects",
  "refs",
];
// The trees the shadow git directory links to, loose objects included. logs/ is not linked, so
// git never reads it, and it is often the largest tree.
const GIT_TREES = ["refs", "objects"];
const GIT_TREE_ENTRIES = 500_000;
const GIT_TREE_DEPTH = 32;

/** Walks one metadata tree a directory at a time, refusing anything but plain files and folders. */
async function assertPlainTree(
  base: string,
  tree: string,
  budget: { left: number },
  signal: AbortSignal,
) {
  const pending = [{ path: base, depth: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    signal.throwIfAborted();
    // Git may remove a folder while repacking; what is gone cannot be read through.
    const dir = await NodeFSP.opendir(next.path).catch((cause: unknown) => {
      if (missing(cause)) return undefined;
      throw cause;
    });
    if (dir === undefined) continue;
    for await (const entry of dir) {
      signal.throwIfAborted();
      if (--budget.left < 0)
        throw new Error(
          `git metadata holds over ${GIT_TREE_ENTRIES} entries; git helpers are unavailable for this repository`,
        );
      if (entry.isDirectory()) {
        if (next.depth === GIT_TREE_DEPTH) throw new Error(`git ${tree} is nested too deeply`);
        pending.push({ path: NodePath.join(next.path, entry.name), depth: next.depth + 1 });
      } else if (!entry.isFile())
        throw new Error(`git ${tree} may hold only plain files and folders`);
    }
  }
}

/** Refuses symlinks, special files and alternates anywhere git reads metadata from. */
async function assertPlainMetadata(directory: string, signal: AbortSignal) {
  for (const name of GIT_METADATA)
    if ((await lstatIfPresent(NodePath.join(directory, name)))?.isSymbolicLink())
      throw new Error(`A symlinked git ${name} is refused`);
  if (await lstatIfPresent(NodePath.join(directory, "objects/info/alternates")))
    throw new Error("A repository with objects/info/alternates is refused");
  const budget = { left: GIT_TREE_ENTRIES };
  for (const tree of GIT_TREES)
    await assertPlainTree(NodePath.join(directory, tree), tree, budget, signal);
}

/**
 * Copies a regular file without following a final symlink, so git reads what was checked even
 * if the original is swapped afterwards. Returns false when there is no such file.
 */
async function copyPlainFile(from: string, to: string, maxBytes: number, signal: AbortSignal) {
  let handle;
  try {
    handle = await NodeFSP.open(
      from,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
    );
  } catch (cause) {
    if (missing(cause)) return false;
    throw cause;
  }
  const name = NodePath.basename(from);
  const tooLarge = new Error(
    `git ${name} is over ${maxBytes / MB} MB; git helpers are unavailable for this repository`,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`git ${name} must be a plain file`);
    if (stat.size > maxBytes) throw tooLarge;
    const output = await NodeFSP.open(to, "wx", 0o600);
    try {
      const buffer = Buffer.alloc(Math.min(MB, maxBytes + 1));
      let total = 0;
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) return true;
        total += bytesRead;
        if (total > maxBytes) throw tooLarge;
        await output.write(buffer, 0, bytesRead);
      }
    } finally {
      await output.close();
    }
  } finally {
    await handle.close();
  }
}

interface GitLocation {
  /** Holds HEAD and the index: the .git directory, or a linked worktree's own directory. */
  readonly gitDir: string;
  /** Holds config, refs and objects; the same as gitDir outside a linked worktree. */
  readonly common: string;
}

// Only a repository whose top level is the workspace root: `--work-tree=<root>` would
// misplace every path for a root nested inside a larger repository. A `.git` file may only name a
// linked worktree of this folder, so workspace contents cannot point git at another repository.
async function resolveGitDir(
  root: string,
  assertUnblocked: (path: string) => void,
  signal: AbortSignal,
): Promise<GitLocation> {
  const entry = NodePath.join(root, ".git");
  let stat;
  try {
    stat = await NodeFSP.lstat(entry);
  } catch (cause) {
    if (!missing(cause)) throw cause;
    throw new Error("not a git repository (the workspace root has no .git)", { cause });
  }
  if (stat.isSymbolicLink()) throw new Error("A symlinked .git is refused");
  if (stat.isDirectory()) {
    // commondir would borrow another repository's objects and refs.
    if (await lstatIfPresent(NodePath.join(entry, "commondir")))
      throw new Error("A .git directory with a commondir file is refused");
    return { gitDir: entry, common: entry };
  }
  if (!stat.isFile()) throw new Error("Invalid git directory reference");
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readSmallFile(entry, signal));
  if (!match) throw new Error("Invalid git directory reference");
  const notLinked = new Error("The workspace .git file must name a linked worktree of this folder");
  let gitDir;
  let common;
  try {
    gitDir = await NodeFSP.realpath(NodePath.resolve(root, match[1]!));
    assertUnblocked(gitDir);
    // A linked worktree's directory is <common>/worktrees/<id>; it names <common> in commondir and
    // this .git file in gitdir.
    const [back, commonDir] = await Promise.all([
      readSmallFile(NodePath.join(gitDir, "gitdir"), signal),
      readSmallFile(NodePath.join(gitDir, "commondir"), signal),
    ]);
    const pointed = await NodeFSP.realpath(NodePath.resolve(gitDir, back.trim()));
    common = await NodeFSP.realpath(NodePath.resolve(gitDir, commonDir.trim()));
    // A real main repository is outside its linked worktree; one inside it is workspace content.
    if (
      pointed !== entry ||
      NodePath.dirname(gitDir) !== NodePath.join(common, "worktrees") ||
      common === root ||
      common.startsWith(root + NodePath.sep)
    )
      throw notLinked;
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("Blocked path:")) throw cause;
    throw notLinked;
  }
  assertUnblocked(common);
  return { gitDir, common };
}

// What git needs to read a repository correctly. Nothing that names a program, a file or an
// output format: a repository's config cannot make the helpers run or read anything.
const SHADOW_CONFIG: Readonly<Record<string, RegExp>> = {
  "core.repositoryformatversion": /^[01]$/,
  "core.ignorecase": /^(true|false|yes|no|on|off|1|0)$/i,
  "core.precomposeunicode": /^(true|false|yes|no|on|off|1|0)$/i,
  "core.filemode": /^(true|false|yes|no|on|off|1|0)$/i,
  "core.symlinks": /^(true|false|yes|no|on|off|1|0)$/i,
  "extensions.objectformat": /^(sha1|sha256)$/i,
  "extensions.refstorage": /^(files|reftable)$/i,
};
const CONFIG_BYTES = 1024 * 1024;

/**
 * Runs one git command against a private shadow of the validated repository: generated config,
 * copies of HEAD, packed-refs and shallow, and links to the real refs, objects and index. Metadata is validated again
 * every time, since a workspace writer can change it between helper calls.
 */
async function gitRun(root: string, location: GitLocation, args: string[], signal: AbortSignal) {
  const { gitDir, common } = location;
  await assertPlainMetadata(gitDir, signal);
  if (common !== gitDir) await assertPlainMetadata(common, signal);
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-explore-git-"));
  try {
    const shadow = NodePath.join(temporary, "git");
    const source = NodePath.join(temporary, "source-config");
    await NodeFSP.mkdir(shadow, { mode: 0o700 });
    const [head, config] = await Promise.all([
      readSmallFile(NodePath.join(gitDir, "HEAD"), signal),
      readSmallFile(NodePath.join(common, "config"), signal, CONFIG_BYTES).catch(
        (cause: unknown) => {
          if (missing(cause)) return "";
          throw cause;
        },
      ),
    ]);
    await NodeFSP.writeFile(source, config, { mode: 0o600 });
    // Parsing a private copy as a plain file: no includes, no repository, nothing run.
    const listed = await subprocess(
      "git",
      ["config", "--file", source, "--no-includes", "--null", "--list"],
      temporary,
      signal,
      true,
    );
    if (
      listed.truncated ||
      (listed.stdout !== "" && !listed.stdout.endsWith("\0")) ||
      listed.stdout.includes("\uFFFD")
    )
      throw new Error("Invalid or truncated git configuration");
    const kept = new Map<string, string>();
    for (const entry of listed.stdout === "" ? [] : listed.stdout.slice(0, -1).split("\0")) {
      const newline = entry.indexOf("\n");
      const key = (newline === -1 ? entry : entry.slice(0, newline)).toLowerCase();
      // A key without a value is a true boolean.
      const value = newline === -1 ? "true" : entry.slice(newline + 1);
      if (key === "core.worktree") {
        let canonical;
        try {
          canonical = await NodeFSP.realpath(NodePath.resolve(gitDir, value));
        } catch {
          throw new Error("core.worktree must match the workspace root");
        }
        if (value === "" || canonical !== root)
          throw new Error("core.worktree must match the workspace root");
      }
      const allowed = SHADOW_CONFIG[key];
      if (allowed === undefined) continue;
      if (!allowed.test(value)) throw new Error(`Unsupported git configuration: ${key}`);
      kept.set(key, value);
    }
    // Reftable's tables.list names its tables as text, which would need validating too.
    if (kept.get("extensions.refstorage")?.toLowerCase() === "reftable")
      throw new Error("git helpers do not support reftable repositories");
    const sections = new Map<string, string[]>([["core", ["\tbare = false"]]]);
    for (const [key, value] of kept) {
      const [section = "", name = ""] = key.split(".");
      sections.set(section, [...(sections.get(section) ?? []), `\t${name} = ${value}`]);
    }
    await NodeFSP.writeFile(
      NodePath.join(shadow, "config"),
      [...sections].map(([section, lines]) => `[${section}]\n${lines.join("\n")}\n`).join(""),
    );
    await NodeFSP.writeFile(NodePath.join(shadow, "HEAD"), head);
    // Git echoes these files' contents in its errors, so it reads private copies.
    await copyPlainFile(
      NodePath.join(common, "packed-refs"),
      NodePath.join(shadow, "packed-refs"),
      64 * MB,
      signal,
    );
    await copyPlainFile(
      NodePath.join(common, "shallow"),
      NodePath.join(shadow, "shallow"),
      16 * MB,
      signal,
    );
    // The rest is linked: the index and a split index's shared parts from the worktree's own
    // directory, refs and objects from the common one. A swap between the walk above and git
    // opening these is the pathname race accepted for the fs helpers too.
    // Git refreshes a shared index's mtime when it reads one; that touches no content.
    const shared: Array<{ readonly name: string }> = [];
    let seen = 0;
    for await (const entry of await NodeFSP.opendir(gitDir)) {
      signal.throwIfAborted();
      if (++seen > GIT_TREE_ENTRIES)
        throw new Error(
          `git metadata holds over ${GIT_TREE_ENTRIES} entries; git helpers are unavailable for this repository`,
        );
      if (!/^sharedindex\.[0-9a-f]{40,64}$/.test(entry.name)) continue;
      if (!entry.isFile()) throw new Error(`git ${entry.name} must be a plain file`);
      shared.push({ name: entry.name });
    }
    for (const [name, from] of [
      ["index", gitDir],
      ...shared.map((entry) => [entry.name, gitDir] as const),
      ["refs", common],
      ["objects", common],
    ] as const) {
      const target = NodePath.join(from, name);
      if (await lstatIfPresent(target)) await NodeFSP.symlink(target, NodePath.join(shadow, name));
    }
    const result = await subprocess(
      "git",
      [...gitPrefix(root, shadow), ...args],
      root,
      signal,
      false,
      RESULT_BYTES,
    );
    return result.stdout + (result.truncated ? `\n${OUTPUT_TRUNCATED}` : "");
  } finally {
    await NodeFSP.rm(temporary, { recursive: true, force: true });
  }
}

interface ExploreLimits {
  timeoutMs?: number;
  maxToolCalls?: number;
  maxHeapGrowthBytes?: number;
  onHostCallConcurrencyChange?: (active: number) => void;
}

type Handlers = {
  readonly [P in ExploreToolPath]: (
    input: ExploreToolInput<P>,
    signal: AbortSignal,
  ) => Promise<ExploreToolOutput<P>>;
};

// Compiled once; keyed like the catalog.
const decodeToolInput: {
  readonly [P in ExploreToolPath]: (input: unknown) => Option.Option<ExploreToolInput<P>>;
} = {
  "fs.glob": Schema.decodeUnknownOption(exploreTools["fs.glob"].input),
  "fs.grep": Schema.decodeUnknownOption(exploreTools["fs.grep"].input),
  "fs.read": Schema.decodeUnknownOption(exploreTools["fs.read"].input),
  "fs.list": Schema.decodeUnknownOption(exploreTools["fs.list"].input),
  "git.log": Schema.decodeUnknownOption(exploreTools["git.log"].input),
  "git.show": Schema.decodeUnknownOption(exploreTools["git.show"].input),
  "git.diff": Schema.decodeUnknownOption(exploreTools["git.diff"].input),
  "git.blame": Schema.decodeUnknownOption(exploreTools["git.blame"].input),
};
const ignoreSendError = () => undefined;
const decodeSandboxMessage = Schema.decodeUnknownOption(ExploreSandboxMessage);

class ExploreRootRefused extends Schema.TaggedError<ExploreRootRefused>()("ExploreRootRefused", {
  message: Schema.String,
}) {}

type HostResult = { ok: true; value: unknown } | { ok: false; message: string };

const failure = (
  message: string,
  kind: "ExecutionFailure" | "TimeoutExceeded" = "ExecutionFailure",
): CodeMode.Result => ({ ok: false, error: { kind, message }, toolCalls: [] });

export const makeExploreRuntime = (
  root: string,
  limits: ExploreLimits = {},
  options: ExplorePathOptions & {
    pathPolicy?: Awaited<ReturnType<typeof makeExplorePathPolicy>> | undefined;
  } = {},
) => {
  let pathPolicy =
    options.pathPolicy === undefined ? undefined : Promise.resolve(options.pathPolicy);
  const policy = () => (pathPolicy ??= makeExplorePathPolicy(root, options));
  const resolvePath = async (input?: string, git = false) => (await policy()).resolve(input, git);
  const hostCalls = Semaphore.makeUnsafe(8);
  const timeoutMs = limits.timeoutMs ?? 60_000;
  const maxToolCalls = limits.maxToolCalls ?? 200;
  const memoryBytes = limits.maxHeapGrowthBytes ?? 512 * MB;
  let active = 0;
  // Only the location is cached; gitRun validates the metadata again for every command.
  let location: Promise<GitLocation> | undefined;
  const git = async (root: string, args: string[], signal: AbortSignal) => {
    const { assertUnblocked } = await policy();
    location ??= resolveGitDir(root, assertUnblocked, signal).catch((cause: unknown) => {
      location = undefined;
      throw cause;
    });
    const found = await location;
    assertUnblocked(found.gitDir);
    assertUnblocked(found.common);
    return gitRun(root, found, args, signal);
  };

  // ripgrep blocks on a FIFO or device named directly, so search only files and folders.
  const searchable = async (path?: string) => {
    const resolved = await resolvePath(path);
    const stat = await NodeFSP.lstat(resolved.target);
    if (!stat.isFile() && !stat.isDirectory())
      throw new Error(`Not a file or directory: ${path ?? "."}`);
    return resolved;
  };

  const handlers: Handlers = {
    "fs.glob": async ({ pattern, path, limit }, signal) => {
      const resolved = await searchable(path);
      const exclusions = (await policy()).exclusions(resolved.root);
      const hidden = namesHiddenPath(pattern) || namesHiddenPath(resolved.path);
      // Positive rg globs override gitignore, so intersect with an unfiltered ignored-aware listing.
      const [result, visible] = await Promise.all([
        subprocess(
          "rg",
          [
            ...rgArgs,
            "--files",
            ...(hidden ? ["--hidden"] : []),
            "--glob",
            pattern,
            ...excludes,
            ...exclusions,
            "--",
            resolved.searchPath,
          ],
          resolved.root,
          signal,
        ),
        subprocess(
          "rg",
          [
            ...rgArgs,
            "--files",
            ...(hidden ? ["--hidden"] : []),
            ...excludes,
            ...exclusions,
            "--",
            resolved.searchPath,
          ],
          resolved.root,
          signal,
        ),
      ]);
      if (result.truncated || visible.truncated)
        throw new Error("glob subprocess output truncated; narrow the pattern or path");
      const allowed = new Set(visible.stdout.split("\n"));
      const paths: string[] = [];
      for (const file of result.stdout.split("\n").filter(Boolean)) {
        if (!allowed.has(file)) continue;
        const checked = await resolvePath(NodePath.resolve(resolved.root, file));
        paths.push(checked.path);
      }
      return [...new Set(paths)].sort().slice(0, limit ?? 500);
    },
    "fs.grep": async (
      { pattern, path, glob, ignoreCase, literal, context = 0, limit = 200 },
      signal,
    ) => {
      const resolved = await searchable(path);
      const exclusions = (await policy()).exclusions(resolved.root);
      const globs = typeof glob === "string" ? [glob] : (glob ?? []);
      const hidden = globs.some(namesHiddenPath) || namesHiddenPath(resolved.path);
      const [result, visible] = await Promise.all([
        subprocess(
          "rg",
          [
            ...rgArgs,
            "--json",
            ...(hidden ? ["--hidden"] : []),
            "--sort",
            "path",
            "--max-columns-preview",
            ...(ignoreCase ? ["-i"] : []),
            ...(literal ? ["-F"] : []),
            "-C",
            String(context),
            ...globs.flatMap((g) => ["--glob", g]),
            ...excludes,
            ...exclusions,
            "-e",
            pattern,
            "--",
            resolved.searchPath,
          ],
          resolved.root,
          signal,
          false,
          RESULT_BYTES,
        ),
        // A positive glob overrides ignore files, so only then is a listing needed to apply them.
        globs.length === 0
          ? undefined
          : subprocess(
              "rg",
              [
                ...rgArgs,
                "--files",
                ...(hidden ? ["--hidden"] : []),
                ...excludes,
                ...exclusions,
                "--",
                resolved.searchPath,
              ],
              resolved.root,
              signal,
            ),
      ]);
      if (visible?.truncated) throw new Error("grep file listing truncated; narrow the path");
      const allowed = visible && new Set(visible.stdout.split("\n"));
      const lines = new Map<string, Map<number, string>>();
      const matches: {
        path: string;
        line: number;
        text: string;
        before?: string[];
        after?: string[];
      }[] = [];
      let count = 0;
      const checked = new Map<string, string>();
      for (const entry of result.stdout.split("\n").filter(Boolean)) {
        let event: {
          type: string;
          data: {
            path?: { text?: string };
            lines?: { text?: string };
            line_number?: number;
          };
        };
        try {
          event = JSON.parse(entry);
        } catch {
          if (result.truncated) break;
          throw new Error("Invalid ripgrep output");
        }
        if (event.type !== "match" && event.type !== "context") continue;
        const file = event.data.path?.text;
        const number = event.data.line_number;
        if (file === undefined || number === undefined) continue;
        if (allowed && !allowed.has(file)) continue;
        if (!checked.has(file)) {
          checked.set(file, (await resolvePath(NodePath.resolve(resolved.root, file))).path);
        }
        const name = checked.get(file)!;
        const text = (event.data.lines?.text ?? "").replace(/\r?\n$/, "").slice(0, 500);
        let fileLines = lines.get(name);
        if (!fileLines) {
          fileLines = new Map();
          lines.set(name, fileLines);
        }
        fileLines.set(number, text);
        if (event.type === "match") {
          count++;
          if (matches.length < limit) matches.push({ path: name, line: number, text });
        }
      }
      // Context repeats lines across neighbouring matches, so the reply has its own budget.
      let size = 0;
      let kept = 0;
      for (const match of matches) {
        if (context > 0) {
          const fileLines = lines.get(match.path)!;
          match.before = Array.from({ length: context }, (_, i) =>
            fileLines.get(match.line - context + i),
          ).filter((line): line is string => line !== undefined);
          match.after = Array.from({ length: context }, (_, i) =>
            fileLines.get(match.line + i + 1),
          ).filter((line): line is string => line !== undefined);
        }
        size +=
          match.path.length +
          match.text.length +
          [...(match.before ?? []), ...(match.after ?? [])].reduce((sum, l) => sum + l.length, 0);
        if (size > RESULT_BYTES) break;
        kept++;
      }
      return {
        matches: matches.slice(0, kept),
        truncated: result.truncated || count > limit || kept < matches.length,
      };
    },
    "fs.read": async ({ path, offset = 1, limit = 400 }, signal) => {
      const resolved = await resolvePath(path);
      const handle = await NodeFSP.open(
        resolved.target,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
      );
      try {
        const stat = await handle.stat();
        // O_NOFOLLOW covers only the last component: an ancestor swapped after the check would
        // open another file, so the policy must still place this exact file where it allowed.
        const again = await resolvePath(path);
        const current = await NodeFSP.stat(again.target);
        if (
          again.target !== resolved.target ||
          current.dev !== stat.dev ||
          current.ino !== stat.ino
        )
          throw new Error(`Path changed while opening: ${path}`);
        if (!stat.isFile()) throw new Error(`Not a file: ${path}`);
        if (stat.size > FILE_BYTES) throw new Error(`File exceeds 10 MB: ${path}`);
        const buffer = Buffer.alloc(16 * 1024);
        const decoder = new TextDecoder();
        const selected: string[] = [];
        let length = 0;
        let lineNumber = 1;
        let line = "";
        let lineLength = 0;
        let bytes = 0;
        let truncated = false;
        let full = false;
        const finishLine = () => {
          if (lineNumber >= offset && lineNumber < offset + limit && !full) {
            let text = line.replace(/\r$/, "");
            if (lineLength - (lineLength === line.length && line.endsWith("\r") ? 1 : 0) > 2000) {
              text = text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, "") + "…";
              truncated = true;
            }
            const separator = selected.length === 0 ? 0 : 1;
            const remaining = READ_BYTES - bytes - separator;
            if (remaining < Buffer.byteLength(text)) {
              text = cut(text, remaining, "…");
              truncated = true;
              full = true;
            }
            if (remaining >= Buffer.byteLength(text)) {
              selected.push(text);
              bytes += separator + Buffer.byteLength(text);
            }
          }
          lineNumber++;
          line = "";
          lineLength = 0;
        };
        const consume = (text: string) => {
          const parts = text.split("\n");
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i]!;
            lineLength += part.length;
            if (lineNumber >= offset && lineNumber < offset + limit && !full)
              line += part.slice(0, Math.max(0, 2001 - line.length));
            if (i < parts.length - 1) finishLine();
          }
        };
        // Exact totalLines needs a full scan; retain only the requested bounded text.
        for (;;) {
          signal.throwIfAborted();
          const read = await handle.read(buffer, 0, buffer.length, null);
          if (read.bytesRead === 0) break;
          if (
            length < 8192 &&
            buffer.subarray(0, Math.min(read.bytesRead, 8192 - length)).includes(0)
          )
            throw new Error(`Cannot read binary file: ${path}`);
          length += read.bytesRead;
          if (length > FILE_BYTES) throw new Error(`File exceeds 10 MB: ${path}`);
          consume(decoder.decode(buffer.subarray(0, read.bytesRead), { stream: true }));
        }
        consume(decoder.decode());
        if (lineLength > 0) finishLine();
        const totalLines = lineNumber - 1;
        return {
          path: resolved.path,
          text: selected.join("\n"),
          startLine: offset,
          endLine: offset + selected.length - 1,
          totalLines,
          truncated: truncated || offset - 1 + selected.length < totalLines,
        };
      } finally {
        await handle.close();
      }
    },
    "fs.list": async ({ path }, signal) => {
      const resolved = await resolvePath(path);
      const dir = await NodeFSP.opendir(resolved.target);
      const entries: { name: string; type: "file" | "dir" | "symlink" }[] = [];
      for await (const entry of dir) {
        signal.throwIfAborted();
        if (entry.name.toLowerCase() === ".git") continue;
        if (!entry.isSymbolicLink() && !entry.isDirectory() && !entry.isFile()) continue;
        const entryPath = NodePath.join(resolved.target, entry.name);
        try {
          (await policy()).assertUnblocked(entryPath);
          if (entry.isSymbolicLink())
            (await policy()).assertUnblocked(await NodeFSP.realpath(entryPath));
        } catch (cause) {
          if (cause instanceof Error && cause.message.startsWith("Blocked path:")) continue;
          if (!missing(cause)) throw cause;
        }
        entries.push({
          name: entry.name,
          type: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : "file",
        });
        if (entries.length === 4000)
          entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).splice(2000);
      }
      return entries
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, 2000);
    },
    "git.log": async ({ path, limit = 20, grep }, signal) => {
      const resolved = await resolvePath(path, true);
      const text = await git(
        resolved.root,
        [
          "log",
          "--no-show-signature",
          `--max-count=${limit}`,
          "--format=%H%x00%aI%x00%an%x00%s",
          ...(grep === undefined ? [] : ["--fixed-strings", `--grep=${grep}`]),
          "--",
          resolved.path,
        ],
        signal,
      );
      const truncated = text.endsWith(`\n${OUTPUT_TRUNCATED}`);
      const lines = text.trimEnd().split("\n").filter(Boolean);
      // The commit before the marker may be cut off mid-line.
      if (truncated) lines.splice(-2);
      const entries = lines.map((line) => {
        const [hash = "", date = "", author = "", subject = ""] = line.split("\0");
        return { hash, date, author, subject };
      });
      return truncated
        ? [...entries, { hash: "", date: "", author: "", subject: OUTPUT_TRUNCATED }]
        : entries;
    },
    "git.show": async ({ rev, path }, signal) => {
      const resolved = await resolvePath(path, true);
      const ref = revision(rev);
      if (path !== undefined) {
        // The work tree is the workspace root, so its paths are the repository's.
        const object = `${ref}:${resolved.path}`;
        return cut(
          await git(resolved.root, ["show", ...SHOW_FLAGS, object], signal),
          100 * 1024,
          "\n…[truncated]",
        );
      }
      return cut(
        await git(
          resolved.root,
          ["show", ...SHOW_FLAGS, "--pretty=medium", ref, "--", "."],
          signal,
        ),
        100 * 1024,
        "\n…[truncated]",
      );
    },
    "git.diff": async ({ path, base = "HEAD", head, stat }, signal) => {
      const resolved = await resolvePath(path, true);
      const refs = head === undefined ? [revision(base)] : [`${revision(base)}..${revision(head)}`];
      return cut(
        await git(
          resolved.root,
          ["diff", ...DIFF_FLAGS, ...(stat ? ["--stat"] : []), ...refs, "--", resolved.path],
          signal,
        ),
        100 * 1024,
        "\n…[truncated]",
      );
    },
    "git.blame": async ({ path, start = 1, end }, signal) => {
      const resolved = await resolvePath(path, true);
      if (end !== undefined && end < start) throw new Error("blame end must be at least start");
      const text = await git(
        resolved.root,
        [
          "blame",
          "--line-porcelain",
          "--no-textconv",
          "-L",
          `${start},${Math.min(end ?? start + 399, start + 399)}`,
          "--",
          resolved.path,
        ],
        signal,
      );
      let hash = "",
        author = "",
        date = "",
        line = "";
      const result: string[] = [];
      for (const entry of text.split("\n")) {
        const header = /^([a-f0-9]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(entry);
        if (header) {
          hash = header[1]!;
          line = header[2]!;
        } else if (entry.startsWith("author ")) author = entry.slice(7);
        else if (entry.startsWith("author-time "))
          date = DateTime.formatIso(DateTime.makeUnsafe(Number(entry.slice(12)) * 1000)).slice(
            0,
            10,
          );
        else if (entry.startsWith("\t"))
          result.push(`${hash} ${author} ${date} ${line} ${entry.slice(1)}`);
      }
      if (text.endsWith(`\n${OUTPUT_TRUNCATED}`)) result.push(OUTPUT_TRUNCATED);
      return cut(result.slice(0, 401).join("\n"), 100 * 1024, "\n…[truncated]");
    },
  };

  // One forwarded helper call with decoded input; resolves to the reply, and rejects only when
  // `signal` aborts. The sandbox already validated the input, but the path policy lives here.
  const call = <P extends ExploreToolPath>(
    path: P,
    input: ExploreToolInput<P>,
    signal: AbortSignal,
  ) =>
    Effect.runPromise(
      Effect.promise(async (interrupted): Promise<HostResult> => {
        const cleanup = new AbortController();
        active++;
        limits.onHostCallConcurrencyChange?.(active);
        try {
          const handler = handlers[path] as (
            input: ExploreToolInput<P>,
            signal: AbortSignal,
          ) => Promise<unknown>;
          const value = await handler(
            input,
            AbortSignal.any([signal, interrupted, cleanup.signal]),
          );
          return { ok: true, value };
        } catch (cause) {
          return {
            ok: false,
            message: hostError(cause, await NodeFSP.realpath(root).catch(() => root)),
          };
        } finally {
          cleanup.abort();
          active--;
          limits.onHostCallConcurrencyChange?.(active);
        }
      }).pipe(hostCalls.withPermits(1)),
      { signal },
    );

  // The live child process of one run, and what its event handlers share.
  interface Session {
    readonly child: NodeChildProcess.ChildProcessByStdio<
      NodeStream.Writable,
      NodeStream.Readable,
      NodeStream.Readable
    >;
    readonly run: AbortController;
    readonly exited: Promise<void>;
    readonly ready: Deferred.Deferred<void>;
  }

  const openSession = (child: Session["child"]): Session => {
    const exited = Promise.withResolvers<void>();
    // A process that never started emits error but no close.
    child.once("close", () => exited.resolve());
    child.once("error", () => {
      if (child.pid === undefined) exited.resolve();
    });
    // Writes race the child's exit, which the close handler reports.
    child.stdin.on("error", ignoreSendError);
    return {
      child,
      run: new AbortController(),
      exited: exited.promise,
      ready: Deferred.makeUnsafe<void>(),
    };
  };

  const start = Effect.fn("Explore.startSandbox")(function* (code: string) {
    const executable = yield* HostProcess.ExecutablePath;
    const isExecutable = yield* HostProcess.IsExecutable;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const heapMb = Math.ceil(memoryBytes / MB) + SANDBOX_HEAP_HEADROOM_MB;
    const inherited = new Set([
      ...SANDBOX_ENVIRONMENT,
      ...(platform === "win32" ? SANDBOX_WINDOWS_ENVIRONMENT : []),
    ]);
    // Framed JSON over stdin and stdout rather than Node IPC, which decodes a message of any size
    // before this process could look at it.
    const child = NodeChildProcess.spawn(
      executable,
      [...(isExecutable ? [] : [CLI_ENTRY]), "__explore-sandbox"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...Object.fromEntries(
            Object.entries(environment).filter(([key]) => inherited.has(key.toUpperCase())),
          ),
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: `--max-old-space-size=${heapMb}`,
        },
      },
    );
    const session = openSession(child);
    send(session, {
      type: "run",
      code,
      limits: { timeoutMs, maxToolCalls },
      memoryBytes,
      deadlineMs: timeoutMs + SANDBOX_STARTUP_MS + 2 * SANDBOX_DEADLINE_GRACE_MS,
    });
    return session;
  });

  // `written` runs once the message is handed to the pipe, or will never be.
  const send = ({ child, run }: Session, message: ExploreHostMessage, written?: () => void) => {
    if (run.signal.aborted || !child.stdin.writable) return written?.();
    let text = frame(message);
    if (message.type === "reply" && text.length > SANDBOX_REPLY_CHARS)
      text = frame({
        type: "reply",
        id: message.id,
        ok: false,
        message: "The helper result is over 8 MB; narrow the path, pattern, context or limit",
      });
    child.stdin.write(text, () => written?.());
  };

  // Settles with the program's result, or with why the sandbox ended without one. The sandbox is
  // untrusted: a message that breaks the protocol or its budgets ends the run.
  const outcome = (session: Session) =>
    Effect.callback<CodeMode.Result>((resume) => {
      const { child, run } = session;
      const calls = new Map<number, AbortController>();
      const seen = new Set<number>();
      let stderr = "";
      const finish = (result: CodeMode.Result) => {
        if (run.signal.aborted) return;
        run.abort();
        resume(Effect.succeed(result));
      };
      const broken = (why: string) => finish(failure(`explore sandbox ${why}; it was stopped`));
      const admit = (id: number, path: string, input: unknown) => {
        if (seen.has(id)) return broken("reused a helper call id");
        if (seen.size >= maxToolCalls) return broken("made more helper calls than allowed");
        if (calls.size >= SANDBOX_OPEN_CALLS) return broken("opened too many helper calls");
        if (!isExploreToolPath(path)) return broken("called an unknown helper");
        const decoded = decodeToolInput[path](input);
        if (Option.isNone(decoded)) return broken(`sent invalid input for ${path}`);
        seen.add(id);
        const controller = new AbortController();
        calls.set(id, controller);
        call(path, decoded.value, AbortSignal.any([run.signal, controller.signal])).then(
          (reply) => {
            if (controller.signal.aborted) return calls.delete(id);
            // A sandbox that stops reading would otherwise pile its replies up in this process.
            if (child.stdin.writableLength > SANDBOX_QUEUED_BYTES) {
              calls.delete(id);
              return broken("is not reading its replies");
            }
            // The call keeps its slot until its reply has left this process.
            send(session, { type: "reply", id, ...reply }, () => calls.delete(id));
          },
          () => calls.delete(id),
        );
      };
      const receive = (text: string) => {
        if (run.signal.aborted) return;
        const message = decodeSandboxMessage(JSON.parse(text));
        if (Option.isNone(message)) return broken("sent an invalid message");
        switch (message.value.type) {
          case "ready":
            Deferred.doneUnsafe(session.ready, Effect.void);
            return;
          case "call":
            return admit(message.value.id, message.value.path, message.value.input);
          case "cancel":
            calls.get(message.value.id)?.abort();
            calls.delete(message.value.id);
            return;
          case "memory":
            return finish(memoryFailure);
          case "done":
            return finish(message.value.result);
        }
      };
      const read = makeFrameReader(
        SANDBOX_MESSAGE_BYTES,
        (text) => {
          try {
            receive(text);
          } catch {
            broken("sent an invalid message");
          }
        },
        () => broken(`sent a message over ${SANDBOX_MESSAGE_BYTES / MB} MB`),
      );
      child.stdout.on("data", (chunk: Buffer) => {
        if (!run.signal.aborted) read(chunk);
      });
      child.stderr.setEncoding("utf8");
      // V8 reports an out-of-memory abort first, before a long native stack.
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 8192) stderr = (stderr + chunk).slice(0, 8192);
      });
      child.on("error", (error) =>
        finish(failure(`explore sandbox failed: ${scrubPaths(error.message, root)}`)),
      );
      // close, not exit: V8's out-of-memory report may still be in the stderr pipe at exit.
      child.on("close", (exitCode, signal) =>
        finish(
          /heap out of memory|heap limit/i.test(stderr)
            ? memoryFailure
            : failure(`explore sandbox exited unexpectedly (${signal ?? exitCode})`),
        ),
      );
    });

  // CodeMode's own timeout normally ends the program first; this deadline stops a builtin that
  // never yields, such as a backtracking regex.
  const deadline = (session: Session) =>
    Deferred.await(session.ready).pipe(
      Effect.timeoutOption(SANDBOX_STARTUP_MS),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(failure("explore sandbox did not start")),
          onSome: () =>
            Effect.sleep(timeoutMs + SANDBOX_DEADLINE_GRACE_MS).pipe(
              Effect.as(
                failure(
                  `Execution exceeded ${timeoutMs} ms and its sandbox was stopped`,
                  "TimeoutExceeded",
                ),
              ),
            ),
        }),
      ),
    );

  const memoryFailure = failure(
    `memory limit exceeded (${Math.round(memoryBytes / MB)} MB); return or keep less data`,
  );

  // Runs the program in a child process this one can kill, even inside a builtin that never
  // yields, and whose heap limit ends that process, not the server. A worker thread is not
  // enough: V8 aborts the whole process when one large allocation crosses a worker's heap limit.
  const sandbox = (code: string) =>
    Effect.acquireUseRelease(
      start(code),
      (session) => Effect.raceFirst(outcome(session), deadline(session)),
      ({ child, run, exited }) =>
        Effect.promise(() => {
          run.abort();
          child.kill("SIGKILL");
          return exited;
        }),
    );

  return {
    get catalog() {
      return makeExploreCodeMode({ timeoutMs, maxToolCalls }, () => Effect.never).catalog;
    },
    /** `admit` runs once this run holds its execution permit, right before the sandbox starts. */
    execute: <E = never>(code: string, admit?: Effect.Effect<void, E>) =>
      (admit ?? Effect.void).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: policy,
            catch: (cause) => new ExploreRootRefused({ message: hostError(cause, root) }),
          }).pipe(
            Effect.matchEffect({
              onFailure: ({ message }) => Effect.succeed(failure(message)),
              onSuccess: () => sandbox(code),
            }),
          ),
        ),
        exploreRuns.withPermits(1),
      ),
  };
};

export const runExplore = Effect.fn("Explore.run")(function* <E = never>({
  root,
  code,
  limits,
  extraRoots,
  blockedRoots,
  pathPolicy,
  admit,
}: {
  root: string;
  code: string;
  limits?: ExploreLimits;
  admit?: Effect.Effect<void, E>;
} & ExplorePathOptions & {
    pathPolicy?: Awaited<ReturnType<typeof makeExplorePathPolicy>> | undefined;
  }) {
  const started = yield* Clock.currentTimeMillis;
  const result = yield* Effect.suspend(() =>
    makeExploreRuntime(root, limits, { extraRoots, blockedRoots, pathPolicy }).execute(code, admit),
  ).pipe(
    Effect.catchDefect((cause) =>
      Effect.succeed<CodeMode.Result>({
        ok: false,
        error: { kind: "ExecutionFailure", message: String(cause) },
        toolCalls: [],
      }),
    ),
  );
  const finished = yield* Clock.currentTimeMillis;
  return { result, seconds: (finished - started) / 1000 };
});

const diagnostic = (d: CodeMode.Diagnostic) =>
  `${d.message} [${d.kind}]${d.location ? ` at line ${d.location.line}, column ${d.location.column}` : ""}${d.suggestions?.length ? `\nHints: ${d.suggestions.join("; ")}` : ""}`;
export function formatExploreResult({
  result,
  seconds,
}: {
  result: CodeMode.Result;
  seconds: number;
}) {
  let output: string;
  try {
    output = result.ok
      ? typeof result.value === "string"
        ? result.value
        : JSON.stringify(result.value)
      : `Error: ${diagnostic(result.error)}`;
  } catch {
    output = "Error: the result could not be formatted [ExecutionFailure]";
  }
  if (result.logs?.length) output += `\n\nLogs:\n${result.logs.join("\n")}`;
  if (result.ok && result.warnings?.length)
    output += `\n\nWarnings:\n${result.warnings.map(diagnostic).join("\n")}`;
  output += `\n\n(${result.toolCalls.length} tool calls, ${seconds.toFixed(1)}s)`;
  if (result.truncated) output += TRUNCATED;
  return cut(output, OUTPUT_BYTES);
}
