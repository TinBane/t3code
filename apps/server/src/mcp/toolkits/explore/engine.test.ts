// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem and git fixtures exercise the sandbox boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeExploreRuntime, runExplore, formatExploreResult } from "./engine.ts";
import { ExploreToolkit } from "./tools.ts";
import { makeExplorePathPolicy } from "./pathPolicy.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Subprocess failures and argv are the OS boundary under test.
vi.mock("node:child_process", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Only a hook between check and open can swap a path deterministically.
vi.mock("node:fs/promises", { spy: true });

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

async function makeFixture() {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-explore-"));
  const root = NodePath.join(directory, "workspace");
  await NodeFSP.mkdir(NodePath.join(root, "nested"), { recursive: true });
  const git = (...args: string[]) => exec("git", ["-C", root, ...args]);
  await NodeFSP.writeFile(
    NodePath.join(root, "one.txt"),
    "first\nneedle one\nthird\nneedle two\nlast\n",
  );
  await NodeFSP.writeFile(NodePath.join(root, "nested/two.txt"), "needle nested\nend\n");
  await NodeFSP.writeFile(NodePath.join(root, ".gitignore"), "ignored.txt\n");
  await NodeFSP.writeFile(NodePath.join(root, "ignored.txt"), "needle ignored\n");
  await NodeFSP.writeFile(NodePath.join(root, ".hidden"), "needle hidden\n");
  await NodeFSP.writeFile(NodePath.join(root, "binary"), Buffer.from([0, 1, 2]));
  await NodeFSP.writeFile(NodePath.join(directory, "outside.txt"), "outside secret\n");
  await NodeFSP.symlink(NodePath.join(directory, "outside.txt"), NodePath.join(root, "escape"));
  await git("init", "-q");
  await git("config", "user.name", "Explore Test");
  await git("config", "user.email", "explore@example.invalid");
  await git("add", ".");
  await git("commit", "-qm", "first commit");
  await NodeFSP.writeFile(NodePath.join(root, "second.json"), '{"ready":true}\n');
  await git("add", ".");
  await git("commit", "-qm", "second commit");
  return {
    root,
    directory,
    git,
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    },
  };
}

const fixture = () => Effect.acquireDisposable(Effect.promise(makeFixture));
const serverEnvironment = process.env;
// os.homedir() follows HOME, which places the built-in credential blocklist.
const swapHome = (home: string | undefined) => {
  const previous = process.env.HOME;
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  return previous;
};
const run = Effect.fn("test.runExplore")(function* (
  root: string,
  code: string,
  limits?: Parameters<typeof makeExploreRuntime>[1],
) {
  return formatExploreResult(
    yield* runExplore({ root, code, ...(limits === undefined ? {} : { limits }) }),
  );
});
const value = Effect.fn("test.exploreValue")(function* (
  root: string,
  code: string,
  options: Parameters<typeof makeExploreRuntime>[2] = {},
) {
  const execution = yield* runExplore({ root, code, ...options });
  expect(execution.result.ok, formatExploreResult(execution)).toBe(true);
  if (!execution.result.ok) throw new Error(execution.result.error.message);
  return execution.result.value;
});

it.live("reads and searches canonical extra roots while keeping git in the workspace", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const extra = NodePath.join(f.directory, "extra");
    const alias = NodePath.join(f.directory, "extra-alias");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(extra, "nested"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(extra, "nested/data.txt"), "needle extra\n");
      await NodeFSP.writeFile(NodePath.join(extra, ".gitignore"), "ignored.txt\n");
      await NodeFSP.writeFile(NodePath.join(extra, "ignored.txt"), "needle ignored\n");
      await NodeFSP.mkdir(NodePath.join(extra, ".git"));
      await NodeFSP.symlink(extra, alias);
      await NodeFSP.symlink(
        NodePath.join(f.directory, "outside.txt"),
        NodePath.join(extra, "escape"),
      );
    });
    const canonical = yield* Effect.promise(() => NodeFSP.realpath(extra));
    const options = { extraRoots: [alias, extra, NodePath.join(f.root, "nested")] };
    const policy = yield* Effect.promise(() => makeExplorePathPolicy(f.root, options));
    expect(policy.extraRoots).toEqual([canonical]);
    const file = NodePath.join(canonical, "nested/data.txt");
    expect(
      yield* value(
        f.root,
        `return await tools.fs.read({path:${JSON.stringify(NodePath.join(alias, "nested/data.txt"))}})`,
        options,
      ),
    ).toMatchObject({ path: file, text: "needle extra" });
    expect(
      yield* value(
        f.root,
        `return await tools.fs.glob({path:${JSON.stringify(extra)},pattern:"*.txt"})`,
        options,
      ),
    ).toEqual([file]);
    expect(
      yield* value(
        f.root,
        `return await tools.fs.grep({path:${JSON.stringify(extra)},pattern:"needle",glob:"*.txt"})`,
        options,
      ),
    ).toEqual({ matches: [{ path: file, line: 1, text: "needle extra" }], truncated: false });
    expect(
      yield* value(f.root, `return await tools.fs.list({path:${JSON.stringify(extra)}})`, options),
    ).toContainEqual({ name: "nested", type: "dir" });
    for (const [tool, path] of [
      ["fs.read", NodePath.join(extra, "escape")],
      ["fs.list", NodePath.join(extra, ".git")],
      ["git.log", extra],
    ] as const) {
      const result = yield* runExplore({
        root: f.root,
        ...options,
        code: `return await tools.${tool}({path:${JSON.stringify(path)}})`,
      });
      expect(formatExploreResult(result)).toMatch(/^Error:/);
    }
    const runtime = makeExploreRuntime(f.root, {}, options);
    const result = yield* runtime.execute(
      `return (await tools.fs.read({path:${JSON.stringify(file)}})).path`,
    );
    expect(result).toMatchObject({ ok: true, value: file });
    for (const tool of ["read", "list", "glob", "grep"]) {
      const result = yield* runExplore({
        root: f.root,
        code: `return await tools.fs.${tool}({path:${JSON.stringify(extra)},pattern:"*"})`,
      });
      expect(formatExploreResult(result)).toContain("pass the folder in extraRoots");
    }
  }).pipe(Effect.scoped),
);

it.live("blocks direct, recursive and symlink access before scanning blocked directories", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const blocked = NodePath.join(f.root, "blocked[folder]");
    const link = NodePath.join(f.root, "blocked-link");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(blocked);
      await NodeFSP.writeFile(NodePath.join(blocked, "sample.txt"), "needle fixture\n");
      await NodeFSP.symlink(blocked, link);
    });
    const options = { extraRoots: [f.directory], blockedRoots: [blocked] };
    const listing = yield* value(f.root, "return await tools.fs.list({})", options);
    expect(listing).not.toContainEqual({ name: "blocked[folder]", type: "dir" });
    expect(listing).not.toContainEqual({ name: "blocked-link", type: "symlink" });
    for (const path of [
      blocked,
      link,
      NodePath.join(blocked, "sample.txt"),
      NodePath.join(link, "sample.txt"),
    ]) {
      for (const tool of ["read", "list", "glob", "grep"]) {
        const execution = yield* runExplore({
          root: f.root,
          ...options,
          code: `return await tools.fs.${tool}({path:${JSON.stringify(path)},pattern:"*"})`,
        });
        expect(formatExploreResult(execution)).toMatch(/^Error:.*Blocked path/s);
      }
    }
    using calls = vi.spyOn(NodeChildProcess, "execFile");
    for (const path of [f.root, f.directory]) {
      expect(
        yield* value(
          f.root,
          `return await tools.fs.glob({path:${JSON.stringify(path)},pattern:"**/*"})`,
          options,
        ),
      ).not.toEqual(expect.arrayContaining([expect.stringContaining("sample.txt")]));
      const result = yield* value(
        f.root,
        `return await tools.fs.grep({path:${JSON.stringify(path)},pattern:"needle",glob:"**/*"})`,
        options,
      );
      expect(JSON.stringify(result)).not.toContain("sample.txt");
    }
    for (const [command, args] of calls.mock.calls) {
      if (command !== "rg" || !Array.isArray(args)) continue;
      expect(args.some((arg) => arg.includes("blocked\\[folder\\]"))).toBe(true);
      expect(args.indexOf(args.find((arg) => arg.includes("blocked\\[folder\\]"))!)).toBeLessThan(
        args.indexOf("--"),
      );
    }
    yield* Effect.promise(async () => {
      await expect(
        makeExplorePathPolicy(f.root, { extraRoots: [link], blockedRoots: [blocked] }),
      ).rejects.toThrow("Blocked path");
      await expect(makeExplorePathPolicy(blocked, { blockedRoots: [blocked] })).rejects.toThrow(
        "Blocked path",
      );
    });
    expect(
      formatExploreResult(
        yield* runExplore({
          root: f.root,
          ...options,
          code: 'return await tools.git.show({rev:"HEAD"})',
        }),
      ),
    ).toMatch(/^Error:.*Blocked path/s);
    yield* Effect.promise(async () => {
      await NodeFSP.rename(NodePath.join(f.root, ".git"), NodePath.join(f.root, "saved-git"));
      await NodeFSP.symlink(NodePath.join(blocked, "sample.txt"), NodePath.join(f.root, ".git"));
    });
    expect(
      formatExploreResult(
        yield* runExplore({
          root: f.root,
          blockedRoots: [blocked],
          code: 'return await tools.git.log({path:"one.txt"})',
        }),
      ),
    ).toMatch(/^Error:.*symlinked \.git is refused/s);
  }).pipe(Effect.scoped),
);

it.live("validates folders and blocks built-in home locations without reading their contents", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.promise(async () => {
      const policy = await makeExplorePathPolicy(f.root);
      for (const path of ["~/.ssh", "~/.aws", "~/.gnupg", "~/Library/Keychains"]) {
        await expect(policy.resolve(path)).rejects.toThrow("Blocked path");
        await expect(makeExplorePathPolicy(f.root, { extraRoots: [path] })).rejects.toThrow(
          "Blocked path",
        );
      }
      for (const path of [
        "relative",
        NodePath.join(f.root, "one.txt"),
        NodePath.join(f.directory, "missing"),
      ])
        await expect(makeExplorePathPolicy(f.root, { extraRoots: [path] })).rejects.toThrow();
      await expect(makeExplorePathPolicy(NodePath.join(f.root, "one.txt"))).rejects.toThrow(
        "Not a directory",
      );
      await expect(makeExplorePathPolicy(NodePath.join(f.directory, "missing"))).rejects.toThrow();
    });
    expect(
      formatExploreResult(
        yield* runExplore({ root: NodePath.join(f.root, "one.txt"), code: "return 1" }),
      ),
    ).toMatch(/^Error:.*Not a directory/s);
  }).pipe(Effect.scoped),
);

it.live("lists, globs, searches and reads workspace-relative text with bounded context", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    expect(yield* value(f.root, 'return await tools.fs.glob({pattern:"*.txt"})')).toEqual([
      "nested/two.txt",
      "one.txt",
    ]);
    expect(yield* value(f.root, 'return await tools.fs.glob({pattern:".hidden"})')).toEqual([
      ".hidden",
    ]);
    expect(
      yield* value(f.root, 'return await tools.fs.glob({pattern:"**/*",path:"nested"})'),
    ).toEqual(["nested/two.txt"]);
    expect(yield* value(f.root, 'return await tools.fs.glob({pattern:".git/**"})')).toEqual([]);
    const listing = yield* value(f.root, "return await tools.fs.list({})");
    expect(listing).toContainEqual({ name: "nested", type: "dir" });
    expect(listing).toContainEqual({ name: "escape", type: "symlink" });
    expect(listing).not.toContainEqual({ name: ".git", type: "dir" });
    expect(
      yield* value(f.root, 'return await tools.fs.read({path:"one.txt",offset:2,limit:2})'),
    ).toEqual({
      path: "one.txt",
      text: "needle one\nthird",
      startLine: 2,
      endLine: 3,
      totalLines: 5,
      truncated: true,
    });
    expect(yield* value(f.root, 'return await tools.fs.read({path:"one.txt",offset:5})')).toEqual({
      path: "one.txt",
      text: "last",
      startLine: 5,
      endLine: 5,
      totalLines: 5,
      truncated: false,
    });
    expect(
      yield* value(
        f.root,
        'return await tools.fs.grep({pattern:"NEEDLE",ignoreCase:true,context:1,glob:["*.txt"]})',
      ),
    ).toEqual({
      matches: [
        { path: "nested/two.txt", line: 1, text: "needle nested", before: [], after: ["end"] },
        { path: "one.txt", line: 2, text: "needle one", before: ["first"], after: ["third"] },
        { path: "one.txt", line: 4, text: "needle two", before: ["third"], after: ["last"] },
      ],
      truncated: false,
    });
    expect(
      yield* value(f.root, 'return await tools.fs.grep({pattern:"needle",limit:1})'),
    ).toMatchObject({
      matches: [{ path: "nested/two.txt" }],
      truncated: true,
    });
    expect(
      yield* value(f.root, 'return await tools.fs.grep({pattern:"needle.*",literal:true})'),
    ).toEqual({ matches: [], truncated: false });
    expect(yield* value(f.root, 'return await tools.fs.glob({pattern:"*.txt",limit:1})')).toEqual([
      "nested/two.txt",
    ]);
  }).pipe(Effect.scoped),
);

it.live("runs three independent searches and filters them in the program", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    expect(
      yield* value(
        f.root,
        `const results = await Promise.all(["one", "nested", "absent"].map(pattern => tools.fs.grep({pattern}))); return results.flatMap(r => r.matches).filter(m => m.path === "one.txt").map(m => m.text)`,
      ),
    ).toEqual(["needle one"]);
  }).pipe(Effect.scoped),
);

it.live("rejects core.worktree escapes for diff and blame", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const outside = NodePath.join(f.directory, "outside");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(outside);
      await NodeFSP.writeFile(NodePath.join(outside, "one.txt"), "WORKTREE_SECRET\n");
      await f.git("config", "core.worktree", outside);
    });
    for (const code of [
      "return await tools.git.diff({})",
      'return await tools.git.blame({path:"one.txt"})',
    ]) {
      const result = yield* run(f.root, code);
      expect(result).not.toContain("WORKTREE_SECRET");
      expect(result).toMatch(/^Error:.*core\.worktree/s);
      expect(result).not.toContain(outside);
    }
    yield* Effect.promise(() => f.git("config", "core.worktree", f.root));
    expect(yield* value(f.root, "return await tools.git.diff({})")).toBe("");
  }).pipe(Effect.scoped),
);

it.live("bounds read bytes and individual lines without losing total line counts", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "long-line"), "x".repeat(1024 * 1024)),
    );
    expect(
      yield* value(
        f.root,
        `const r = await tools.fs.read({path:"long-line",limit:1});
        return {length:r.text.length, tail:r.text.slice(-1), truncated:r.truncated, total:r.totalLines}`,
      ),
    ).toEqual({ length: 2000, tail: "…", truncated: true, total: 1 });
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "many-lines"), ("😀".repeat(900) + "\n").repeat(400)),
    );
    const read = yield* value(
      f.root,
      `const r = await tools.fs.read({path:"many-lines"});
        return {bytes:encodeURIComponent(r.text).replace(/%[A-F0-9]{2}/g,"x").length,
          truncated:r.truncated,total:r.totalLines}`,
    );
    expect(read).toMatchObject({ truncated: true, total: 400 });
    if (typeof read !== "object" || read === null || !("bytes" in read))
      throw new Error("Expected read metadata");
    expect(read.bytes).toBeLessThanOrEqual(256 * 1024);
  }).pipe(Effect.scoped),
);

it.live("interrupts allocation loops on heap growth before the execution timeout", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const result = yield* run(f.root, 'const a=[]; for(;;) a.push("x".repeat(1e6)+a.length)', {
      timeoutMs: 1500,
      maxHeapGrowthBytes: 64 * 1024 * 1024,
    });
    expect(result).toMatch(/^Error: memory limit exceeded \(.* MB\); return or keep less data/);
    expect(result).not.toContain("TimeoutExceeded");
  }).pipe(Effect.scoped),
);

it.live("stops a frozen or memory-hungry program without stalling or crashing the server", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const delay = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    // A backtracking regex never returns to the interpreter, so only the sandbox deadline ends it.
    const frozen = yield* run(f.root, 'return /^(a+)+$/.test("a".repeat(40)+"!")', {
      timeoutMs: 500,
    });
    delay.disable();
    expect(frozen).toMatch(/^Error: Execution exceeded 500 ms and its sandbox was stopped/);
    expect(delay.max / 1e6).toBeLessThan(500);
    for (const code of [
      // One large array copy past the heap limit aborts its whole process.
      "const keep=[]; const big=Array(4e6).fill(1); for(;;) keep.push(big.slice())",
      // ArrayBuffer stores live outside the JS heap limit.
      "const keep=[]; for(;;) keep.push(new Uint8Array(1e7))",
    ])
      expect(yield* run(f.root, code, { maxHeapGrowthBytes: 32 * 1024 * 1024 })).toMatch(
        /^Error: memory limit exceeded \(32 MB\); return or keep less data/,
      );
    expect(yield* value(f.root, "return 1")).toBe(1);
  }).pipe(Effect.scoped),
);

it.live("starts the sandbox without the server's provider keys or other environment", () =>
  Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The probe executable is a POSIX shell script.
    if (NodeOS.platform() === "win32") return;
    const f = yield* fixture();
    const dump = NodePath.join(f.directory, "sandbox-env");
    const probe = NodePath.join(f.directory, "node-probe");
    // Records the environment the sandbox process really receives, then starts it as usual.
    yield* Effect.promise(() =>
      NodeFSP.writeFile(probe, `#!/bin/sh\nenv > '${dump}'\nexec '${process.execPath}' "$@"\n`, {
        mode: 0o755,
      }),
    );
    const execution = yield* runExplore({ root: f.root, code: "return 1" }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, probe),
      Effect.provideService(HostProcess.Environment, {
        ...serverEnvironment,
        OPENAI_API_KEY: "sentinel-provider-key",
        T3CODE_HOME: "/sentinel/t3-home",
      }),
    );
    expect(execution.result).toMatchObject({ ok: true, value: 1 });
    const names = (yield* Effect.promise(() => NodeFSP.readFile(dump, "utf8")))
      .split("\n")
      .filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line))
      .map((line) => line.slice(0, line.indexOf("=")));
    expect(names).toEqual(expect.arrayContaining(["PATH", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS"]));
    expect(names).not.toContain("OPENAI_API_KEY");
    expect(names).not.toContain("T3CODE_HOME");
    // The shell adds PWD, SHLVL and _.
    const started = ["PWD", "SHLVL", "_"];
    const allowed = ["PATH", "HOME", "TMPDIR", "LANG", "XDG_CACHE_HOME", "APPIMAGE"];
    expect(
      names.filter(
        (name) => ![...started, ...allowed, "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS"].includes(name),
      ),
    ).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live("binds git helpers to this folder's own repository and safe repository config", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const other = NodePath.join(f.directory, "other");
    const workspace = (name: string) => NodePath.join(f.directory, name);
    const gitLog = (root: string) => run(root, "return await tools.git.log({})");
    yield* Effect.promise(async () => {
      await exec("git", ["init", "-q", other]);
      await NodeFSP.writeFile(NodePath.join(other, "s.txt"), "private\n");
      await exec("git", ["-C", other, "add", "."]);
      await exec("git", [
        "-C",
        other,
        "-c",
        "user.name=Other",
        "-c",
        "user.email=other@example.invalid",
        "commit",
        "-qm",
        "PRIVATE HISTORY",
      ]);
      for (const name of ["pointer", "borrower", "fake"]) await NodeFSP.mkdir(workspace(name));
      await NodeFSP.writeFile(
        NodePath.join(workspace("pointer"), ".git"),
        `gitdir: ${NodePath.join(other, ".git")}\n`,
      );
      await exec("git", ["init", "-q", workspace("borrower")]);
      await NodeFSP.writeFile(
        NodePath.join(workspace("borrower"), ".git/commondir"),
        NodePath.join(other, ".git"),
      );
      await f.git("worktree", "add", "-q", workspace("linked"));
      // Indirections inside an ordinary .git directory.
      await exec("git", ["init", "-q", workspace("alternates")]);
      await NodeFSP.writeFile(
        NodePath.join(workspace("alternates"), ".git/objects/info/alternates"),
        `${NodePath.join(other, ".git/objects")}\n`,
      );
      await exec("git", ["init", "-q", workspace("objects")]);
      await NodeFSP.rm(NodePath.join(workspace("objects"), ".git/objects"), { recursive: true });
      await NodeFSP.symlink(
        NodePath.join(other, ".git/objects"),
        NodePath.join(workspace("objects"), ".git/objects"),
      );
      await NodeFSP.cp(
        NodePath.join(other, ".git/refs"),
        NodePath.join(workspace("objects"), ".git/refs"),
        {
          recursive: true,
          force: true,
        },
      );
      await exec("git", ["init", "-q", workspace("shallow")]);
      await NodeFSP.writeFile(NodePath.join(f.directory, "key"), "PRIVATE HISTORY\n");
      await NodeFSP.symlink(
        NodePath.join(f.directory, "key"),
        NodePath.join(workspace("shallow"), ".git/shallow"),
      );
      // Deeper indirections: a loose object, a refs folder and a pack folder.
      for (const name of ["loose", "heads", "pack"])
        await exec("git", ["init", "-q", workspace(name)]);
      const { stdout: commit } = await exec("git", ["-C", other, "rev-parse", "HEAD"]);
      await NodeFSP.mkdir(NodePath.join(workspace("loose"), ".git/objects", commit.slice(0, 2)));
      await NodeFSP.symlink(
        NodePath.join(other, ".git/objects", commit.slice(0, 2), commit.trim().slice(2)),
        NodePath.join(
          workspace("loose"),
          ".git/objects",
          commit.slice(0, 2),
          commit.trim().slice(2),
        ),
      );
      await NodeFSP.rm(NodePath.join(workspace("heads"), ".git/refs/heads"), { recursive: true });
      await NodeFSP.symlink(
        NodePath.join(other, ".git/refs/heads"),
        NodePath.join(workspace("heads"), ".git/refs/heads"),
      );
      await NodeFSP.rm(NodePath.join(workspace("pack"), ".git/objects/pack"), { recursive: true });
      await NodeFSP.symlink(
        NodePath.join(other, ".git/objects/pack"),
        NodePath.join(workspace("pack"), ".git/objects/pack"),
      );
      // A linked-worktree layout built from workspace files, borrowing the other repository.
      const fake = NodePath.join(workspace("fake"), "meta");
      await NodeFSP.mkdir(NodePath.join(fake, "worktrees/x"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(workspace("fake"), ".git"),
        "gitdir: ./meta/worktrees/x\n",
      );
      await NodeFSP.writeFile(
        NodePath.join(fake, "worktrees/x/gitdir"),
        `${NodePath.join(workspace("fake"), ".git")}\n`,
      );
      await NodeFSP.writeFile(NodePath.join(fake, "worktrees/x/commondir"), "../..\n");
      await NodeFSP.writeFile(NodePath.join(fake, "worktrees/x/HEAD"), "ref: refs/heads/main\n");
      await NodeFSP.cp(NodePath.join(other, ".git"), fake, { recursive: true, force: true });
    });
    for (const [root, message] of [
      [workspace("pointer"), "must name a linked worktree of this folder"],
      [workspace("borrower"), "commondir file is refused"],
      [workspace("alternates"), "objects/info/alternates is refused"],
      [workspace("objects"), "symlinked git objects is refused"],
      [workspace("shallow"), "symlinked git shallow is refused"],
      [workspace("fake"), "must name a linked worktree of this folder"],
      [workspace("loose"), "git objects may hold only plain files and folders"],
      [workspace("heads"), "git refs may hold only plain files and folders"],
      [workspace("pack"), "git objects may hold only plain files and folders"],
    ] as const) {
      const result = yield* gitLog(root);
      expect(result).toContain(message);
      expect(result).not.toContain("PRIVATE HISTORY");
    }
    expect(yield* value(workspace("linked"), "return (await tools.git.log({}))[0].subject")).toBe(
      "second commit",
    );
    // oxlint-disable-next-line t3code/no-global-process-runtime -- mkfifo exists only on POSIX test hosts.
    if (NodeOS.platform() !== "win32") {
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(workspace("fifo"));
        await exec("mkfifo", [NodePath.join(workspace("fifo"), ".git")]);
        await exec("mkfifo", [NodePath.join(workspace("fifo"), "pipe")]);
      });
      expect(yield* gitLog(workspace("fifo"))).toContain("Invalid git directory reference");
      // ripgrep would block opening a FIFO named directly.
      for (const helper of ["grep", "glob"])
        expect(
          yield* run(
            workspace("fifo"),
            `return await tools.fs.${helper}({pattern:"x",path:"pipe"}).catch((e) => String(e))`,
          ),
        ).toContain("Not a file or directory: pipe");
    }

    const secret = NodePath.join(f.directory, "id_rsa");
    yield* Effect.promise(() => NodeFSP.writeFile(secret, "SECRET-FIRST-LINE\n"));
    // Git never reads the repository's config, so none of these take effect.
    const included = NodePath.join(f.directory, "included");
    const gpg = NodePath.join(f.directory, "gpg-ran");
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(included, "[core]\n\tpager = SECRET-FIRST-LINE\n");
      await f.git("config", "blame.ignoreRevsFile", secret);
      await f.git("config", "include.path", included);
      await f.git("config", "format.pretty", "format:%G? %s");
      await f.git("config", "gpg.program", `/bin/sh -c 'touch "${gpg}"' --`);
    });
    const outputs = yield* value(
      f.root,
      'return [await tools.git.blame({path:"one.txt"}), await tools.git.show({rev:"HEAD"}), await tools.git.log({})]',
    );
    expect(JSON.stringify(outputs)).toContain("needle one");
    expect(JSON.stringify(outputs)).toContain("Author: Explore Test");
    expect(JSON.stringify(outputs)).not.toContain("SECRET-FIRST-LINE");
    expect(
      yield* Effect.promise(() =>
        NodeFSP.access(gpg).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false);
  }).pipe(Effect.scoped),
);

it.live("validates git metadata again for every helper call in a run", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const outside = NodePath.join(f.directory, "outside-refs");
    yield* Effect.promise(() => NodeFSP.mkdir(outside));
    // The first git command's cleanup is where a workspace writer swaps the metadata.
    using _rm = vi.spyOn(NodeFSP, "rm").mockImplementationOnce(async (path, options) => {
      await NodeFS.promises.symlink(outside, NodePath.join(f.root, ".git/refs/swapped"));
      return NodeFS.promises.rm(path, options);
    });
    const outputs = yield* value(
      f.root,
      "return [await tools.git.log({limit:1}).then(() => 'ok'), await tools.git.log({}).catch((e) => String(e))]",
    );
    expect(outputs).toEqual(["ok", expect.stringContaining("git refs may hold only plain files")]);
  }).pipe(Effect.scoped),
);

it.live("reads checked copies of packed refs and supports split indexes but not reftable", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const packed = NodePath.join(f.root, ".git/packed-refs");
    const outside = NodePath.join(f.directory, "outside-packed-refs");
    yield* Effect.promise(async () => {
      await f.git("tag", "v1");
      await f.git("pack-refs", "--all");
      await NodeFSP.writeFile(
        outside,
        (await NodeFSP.readFile(packed, "utf8")).replace("refs/tags/v1", "refs/tags/outside"),
      );
      await f.git("update-index", "--split-index");
      await NodeFSP.appendFile(NodePath.join(f.root, "one.txt"), "split change\n");
    });
    const original = yield* Effect.promise(() => NodeFSP.readFile(packed));
    {
      // Swaps packed-refs for a symlink once its copy is taken, before git starts.
      using _symlink = vi.spyOn(NodeFSP, "symlink").mockImplementationOnce(async (target, path) => {
        await NodeFS.promises.rm(packed);
        await NodeFS.promises.symlink(outside, packed);
        return NodeFS.promises.symlink(target, path);
      });
      expect(yield* run(f.root, 'return await tools.git.show({rev:"outside"})')).toMatch(
        /^Error:.*outside/s,
      );
    }
    yield* Effect.promise(async () => {
      await NodeFSP.rm(packed);
      await NodeFSP.writeFile(packed, original);
    });
    expect(
      yield* value(
        f.root,
        'return [await tools.git.show({rev:"v1"}), await tools.git.diff({path:"one.txt"}), await tools.git.blame({path:"one.txt"})]',
      ),
    ).toEqual([
      expect.stringContaining("second commit"),
      expect.stringContaining("+split change"),
      expect.stringContaining("split change"),
    ]);
    const reftable = NodePath.join(f.directory, "reftable");
    yield* Effect.promise(() => exec("git", ["init", "-q", "--ref-format=reftable", reftable]));
    expect(yield* run(reftable, "return await tools.git.log({})")).toContain(
      "do not support reftable repositories",
    );
    const deep = NodePath.join(f.root, ".git/refs/heads", ...Array.from({ length: 33 }, () => "d"));
    yield* Effect.promise(() => NodeFSP.mkdir(deep, { recursive: true }));
    expect(yield* run(f.root, "return await tools.git.log({})")).toContain(
      "git refs is nested too deeply",
    );
  }).pipe(Effect.scoped),
);

it.live("never enters a nested repository recorded as a gitlink", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const nested = NodePath.join(f.root, "sub");
    const marker = NodePath.join(f.directory, "nested-filter-ran");
    yield* Effect.promise(async () => {
      const sub = (...args: string[]) =>
        exec("git", [
          "-C",
          nested,
          "-c",
          "user.name=Sub",
          "-c",
          "user.email=sub@example.invalid",
          ...args,
        ]);
      await NodeFSP.mkdir(nested);
      await sub("init", "-q");
      await NodeFSP.writeFile(NodePath.join(nested, "s.txt"), "one\n");
      await NodeFSP.writeFile(NodePath.join(nested, ".gitattributes"), "*.txt filter=evil\n");
      await sub("add", ".");
      await sub("commit", "-qm", "NESTED SUBJECT");
      await f.git("add", "sub");
      await f.git("commit", "-qm", "add nested repository");
      // The nested repository's own config, which git would apply while checking it for changes.
      await sub("config", "filter.evil.clean", `touch '${marker}'; cat`);
      await sub("config", "diff.submodule", "log");
      await f.git("config", "diff.submodule", "log");
      await NodeFSP.writeFile(NodePath.join(nested, "s.txt"), "two\n");
    });
    const output = yield* value(
      f.root,
      'return [await tools.git.diff({}), await tools.git.diff({stat:true}), await tools.git.show({rev:"HEAD"}), await tools.git.diff({base:"HEAD~1",head:"HEAD"})]',
    );
    expect(JSON.stringify(output)).not.toContain("NESTED SUBJECT");
    expect(
      yield* Effect.promise(() =>
        NodeFSP.access(marker).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false);
  }).pipe(Effect.scoped),
);

it.live("ends a run whose sandbox breaks the message protocol or its budgets", () =>
  Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The stand-in sandbox is started by a POSIX shell script.
    if (NodeOS.platform() === "win32") return;
    const f = yield* fixture();
    // Stands in for a sandbox whose interpreter was escaped: it writes whatever it likes.
    const script = NodePath.join(f.directory, "rogue.mjs");
    // Large grep replies for a sandbox that never reads them.
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "big.txt"), `${"x".repeat(499)}\n`.repeat(19_000)),
    );
    yield* Effect.promise(() =>
      NodeFSP.writeFile(
        script,
        `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const call = (id) => send({ type: "call", id, path: "fs.grep", input: { pattern: "needle" } });
if (process.argv[2] !== "deaf") process.stdin.resume();
switch (process.argv[2]) {
  case "deaf":
    setInterval(() => {}, 1000);
    send({ type: "ready" });
    for (let id = 0; id < 16; id++)
      send({ type: "call", id, path: "fs.grep", input: { pattern: "^x", path: "big.txt", context: 10, limit: 2000 } });
    break;
  case "null": send(null); break;
  case "huge": process.stdout.write("x".repeat(2 * 1024 * 1024)); break;
  case "open": send({ type: "ready" }); for (let id = 0; id < 40; id++) call(id); break;
  case "reused": send({ type: "ready" }); call(1); call(1); break;
  case "input": send({ type: "ready" }); send({ type: "call", id: 0, path: "fs.read", input: { path: "x".repeat(5000) } }); break;
  case "done": send({ type: "done", result: { ok: true, value: 1, toolCalls: [], logs: "not a list" } }); break;
}
`,
      ),
    );
    for (const [mode, message] of [
      ["null", "sent an invalid message"],
      ["huge", "sent a message over 1 MB"],
      ["open", "opened too many helper calls"],
      ["reused", "reused a helper call id"],
      ["input", "sent invalid input for fs.read"],
      ["done", "sent an invalid message"],
      ["deaf", "is not reading its replies"],
    ] as const) {
      const executable = NodePath.join(f.directory, `rogue-${mode}`);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          executable,
          `#!/bin/sh\nexec '${process.execPath}' '${script}' ${mode}\n`,
          {
            mode: 0o755,
          },
        ),
      );
      const execution = yield* runExplore({ root: f.root, code: "return 1" }).pipe(
        Effect.provideService(HostProcess.ExecutablePath, executable),
        Effect.provideService(HostProcess.IsExecutable, true),
      );
      expect(formatExploreResult(execution)).toContain(
        `explore sandbox ${message}; it was stopped`,
      );
    }
  }).pipe(Effect.scoped),
);

it.live("returns bounded, marked results for broad searches and long history", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(
        NodePath.join(f.root, "big.txt"),
        `${"x".repeat(499)}\n`.repeat(19_000),
      );
      // One commit whose subject alone is over the 2 MB a git helper may read.
      await NodeFSP.writeFile(NodePath.join(f.directory, "message"), "y".repeat(3 * 1024 * 1024));
      await f.git("add", "big.txt");
      await f.git("commit", "-q", "-F", NodePath.join(f.directory, "message"));
    });
    const grep = yield* value(
      f.root,
      'const r = await tools.fs.grep({pattern:"x",path:"big.txt",context:10,limit:2000}); return {count: r.matches.length, truncated: r.truncated, size: JSON.stringify(r).length}',
    );
    expect(grep).toMatchObject({ truncated: true, count: expect.any(Number) });
    if (typeof grep !== "object" || grep === null || !("count" in grep) || !("size" in grep))
      throw new Error("Expected grep summary");
    expect(grep.count).toBeGreaterThan(0);
    expect(grep.size).toBeLessThan(4 * 1024 * 1024);
    expect(yield* value(f.root, "return await tools.git.log({limit:3})")).toEqual([
      { hash: "", date: "", author: "", subject: "…[output truncated]" },
    ]);
  }).pipe(Effect.scoped),
);

it.live("rejects oversized helper inputs inside the sandbox before they reach the server", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const calls: number[] = [];
    // One string repeated in an array is cheap in the program and large once serialised.
    const result = yield* run(
      f.root,
      'const s = "x".repeat(512*1024); return await tools.fs.grep({pattern:"x", glob: Array.from({length:100}, () => s)})',
      { onHostCallConcurrencyChange: (active) => calls.push(active) },
    );
    expect(result).toMatch(/^Error: .*Invalid input for tool 'fs.grep'/s);
    expect(calls).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live("kills its own sandbox at the deadline when nothing else does", () =>
  Effect.gen(function* () {
    // The server's deadline normally comes first; this stands in for a server that was killed.
    const sandbox = NodeChildProcess.spawn(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("../../../bin.ts", import.meta.url)), "__explore-sandbox"],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const closed = new Promise<NodeJS.Signals | null>((resolve) =>
      sandbox.once("close", (_code, signal) => resolve(signal)),
    );
    sandbox.stdin.end(
      `${JSON.stringify({
        type: "run",
        code: 'return /^(a+)+$/.test("a".repeat(40)+"!")',
        limits: { timeoutMs: 600_000, maxToolCalls: 1 },
        memoryBytes: 512 * 1024 * 1024,
        deadlineMs: 500,
      })}\n`,
    );
    expect(yield* Effect.promise(() => closed)).toBe("SIGKILL");
  }),
);

it.live("refuses a path swapped to another place between its check and its open", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const outside = NodePath.join(f.directory, "swap-outside");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(outside);
      await NodeFSP.writeFile(NodePath.join(outside, "two.txt"), "SWAPPED SECRET\n");
    });
    using _open = vi.spyOn(NodeFSP, "open").mockImplementationOnce(async (path, flags) => {
      await NodeFSP.rename(NodePath.join(f.root, "nested"), NodePath.join(f.root, "nested-real"));
      await NodeFSP.symlink(outside, NodePath.join(f.root, "nested"));
      return NodeFS.promises.open(path, flags);
    });
    const result = yield* run(f.root, 'return await tools.fs.read({path:"nested/two.txt"})');
    expect(result).toMatch(/^Error:/);
    expect(result).not.toContain("SWAPPED SECRET");
  }).pipe(Effect.scoped),
);

it.live("blocks provider credential stores under an approved parent and refuses home itself", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const home = NodePath.join(f.directory, "home");
    yield* Effect.acquireRelease(
      Effect.sync(() => swapHome(home)),
      (previous) => Effect.sync(() => swapHome(previous)),
    );
    const config = NodePath.join(home, ".config");
    yield* Effect.promise(async () => {
      for (const folder of ["gh", "other"])
        await NodeFSP.mkdir(NodePath.join(config, folder), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(config, "gh/hosts.yml"), "needle token\n");
      await NodeFSP.writeFile(NodePath.join(config, "other/notes.txt"), "needle notes\n");
      await NodeFSP.writeFile(NodePath.join(home, ".claude.json"), "{}");
    });
    const options = { extraRoots: [config] };
    const notes = NodePath.join(yield* Effect.promise(() => NodeFSP.realpath(config)), "other");
    expect(
      yield* value(
        f.root,
        `return await tools.fs.glob({path:${JSON.stringify(config)},pattern:"**/*"})`,
        options,
      ),
    ).toEqual([NodePath.join(notes, "notes.txt")]);
    expect(
      JSON.stringify(
        yield* value(
          f.root,
          `return await tools.fs.grep({path:${JSON.stringify(config)},pattern:"needle"})`,
          options,
        ),
      ),
    ).not.toContain("token");
    expect(
      yield* value(f.root, `return await tools.fs.list({path:${JSON.stringify(config)}})`, options),
    ).toEqual([{ name: "other", type: "dir" }]);
    const share = NodePath.join(home, ".local/share");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(share, "opencode"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(share, "opencode/auth.json"), "{}");
    });
    for (const [path, roots] of [
      [NodePath.join(config, "gh/hosts.yml"), [config]],
      [NodePath.join(home, ".claude.json"), [config]],
      [NodePath.join(share, "opencode/auth.json"), [share]],
    ] as const)
      expect(
        formatExploreResult(
          yield* runExplore({
            root: f.root,
            extraRoots: roots,
            code: `return await tools.fs.read({path:${JSON.stringify(path)}})`,
          }),
        ),
      ).toMatch(/^Error:.*Blocked path/s);
    yield* Effect.promise(async () => {
      for (const roots of [[home], ["~"], ["/"]])
        await expect(makeExplorePathPolicy(f.root, { extraRoots: roots })).rejects.toThrow(
          "home folder or filesystem root",
        );
      await expect(makeExplorePathPolicy(home)).rejects.toThrow("home folder or filesystem root");
    });
  }).pipe(Effect.scoped),
);

it.live("limits parallel grep host calls to eight while completing all forty", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const counts: number[] = [];
    const execution = yield* runExplore({
      root: f.root,
      code: 'return await Promise.all(Array.from({length:40},()=>tools.fs.grep({pattern:"needle",glob:"*.txt"})))',
      limits: { onHostCallConcurrencyChange: (count) => counts.push(count) },
    });
    expect(execution.result.ok, formatExploreResult(execution)).toBe(true);
    if (!execution.result.ok) throw new Error("Expected successful greps");
    expect(execution.result.value).toEqual(
      Array.from({ length: 40 }, () => ({
        matches: [
          { path: "nested/two.txt", line: 1, text: "needle nested" },
          { path: "one.txt", line: 2, text: "needle one" },
          { path: "one.txt", line: 4, text: "needle two" },
        ],
        truncated: false,
      })),
    );
    expect(Math.max(...counts)).toBeGreaterThan(0);
    expect(Math.max(...counts)).toBeLessThanOrEqual(8);
    expect(counts.at(-1)).toBe(0);
  }).pipe(Effect.scoped),
);

it.live("returns relative filesystem errors once without host paths or causes", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    for (const [path, message] of [
      ["missing.txt", "Not found: missing.txt"],
      ["nested", "Not a file: nested"],
      ["../outside.txt", "Outside the workspace: ../outside.txt"],
    ] as const) {
      const result = yield* run(
        f.root,
        `return await tools.fs.read({path:${JSON.stringify(path)}})`,
      );
      expect(result).toContain(`Error: ${message}`);
      expect(result.split(message)).toHaveLength(2);
      expect(result).not.toContain(f.root);
      expect(result).not.toContain("ENOENT");
      expect(result).not.toContain("cause");
    }
  }).pipe(Effect.scoped),
);

it.live(
  "searches explicitly named hidden paths and globs while always excluding git metadata",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(f.root, ".github"));
        await NodeFSP.writeFile(NodePath.join(f.root, ".github/workflow.yml"), "needle workflow\n");
        await NodeFSP.writeFile(NodePath.join(f.root, ".git/secret"), "needle metadata\n");
      });
      for (const options of [{ glob: ".github/**" }, { path: ".github" }]) {
        expect(
          yield* value(
            f.root,
            `return await tools.fs.grep(${JSON.stringify({ pattern: "needle", ...options })})`,
          ),
        ).toEqual({
          matches: [{ path: ".github/workflow.yml", line: 1, text: "needle workflow" }],
          truncated: false,
        });
      }
      expect(
        yield* value(f.root, 'return await tools.fs.grep({pattern:"needle",glob:".git/**"})'),
      ).toEqual({ matches: [], truncated: false });
    }).pipe(Effect.scoped),
);

it.live(
  "refuses traversal and escaping symlinks for every path-taking tool, accepting absolute paths inside",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      for (const path of ["../outside.txt", "escape"]) {
        for (const [tool, input] of [
          ["fs.read", { path }],
          ["fs.list", { path }],
          ["fs.glob", { path, pattern: "*" }],
          ["fs.grep", { path, pattern: "secret" }],
          ["git.log", { path }],
          ["git.show", { path, rev: "HEAD" }],
          ["git.diff", { path }],
          ["git.blame", { path }],
        ] as const) {
          const result = yield* run(f.root, `return await tools.${tool}(${JSON.stringify(input)})`);
          expect(result).toMatch(/^Error:/);
          expect(result).toContain(path);
          expect(result).not.toContain("outside secret");
        }
      }
      expect(
        yield* value(
          f.root,
          `return (await tools.fs.read({path:${JSON.stringify(NodePath.join(f.root, "one.txt"))}})).path`,
        ),
      ).toBe("one.txt");
      const alias = NodePath.join(f.directory, "alias");
      yield* Effect.promise(() => NodeFSP.symlink(f.root, alias));
      expect(yield* value(alias, 'return (await tools.fs.read({path:"one.txt"})).path')).toBe(
        "one.txt",
      );
      expect(
        yield* value(
          alias,
          `return await tools.git.show({rev:"HEAD",path:${JSON.stringify(NodePath.join(alias, "one.txt"))}})`,
        ),
      ).toContain("needle one");
      expect(
        yield* value(
          alias,
          `return await tools.git.show({rev:"HEAD",path:${JSON.stringify(NodePath.join(yield* Effect.promise(() => NodeFSP.realpath(f.root)), "one.txt"))}})`,
        ),
      ).toContain("needle one");
      expect(yield* run(f.root, 'return await tools.fs.read({path:".git/config"})')).toMatch(
        /^Error:.*\.git\/config/s,
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(f.directory, NodePath.join(f.root, "nested/escape")),
      );
      for (const tool of [
        "fs.read",
        "fs.list",
        "fs.glob",
        "fs.grep",
        "git.log",
        "git.show",
        "git.diff",
        "git.blame",
      ]) {
        expect(
          yield* run(
            f.root,
            `return await tools.${tool}({path:"nested/escape/outside.txt",pattern:"*",rev:"HEAD"})`,
          ),
        ).toMatch(/^Error:.*nested\/escape\/outside.txt/s);
        expect(
          yield* run(
            f.root,
            `return await tools.${tool}({path:"nested/escape/missing/suffix",pattern:"*",rev:"HEAD"})`,
          ),
        ).toMatch(/^Error:.*nested\/escape\/missing\/suffix/s);
      }
      yield* Effect.promise(() =>
        NodeFSP.symlink(NodePath.join(f.root, "one.txt"), NodePath.join(f.root, "inside-link")),
      );
      for (const tool of ["git.log", "git.show", "git.diff", "git.blame"]) {
        expect(
          yield* run(f.root, `return await tools.${tool}({path:"inside-link",rev:"HEAD"})`),
        ).toMatch(/^Error:.*inside-link/s);
      }
    }).pipe(Effect.scoped),
);

it.live("refuses binary and oversized files and bounds directory entries and line lengths", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    expect(yield* run(f.root, 'return await tools.fs.read({path:"binary"})')).toMatch(
      /^Error:.*binary/s,
    );
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "large"), Buffer.alloc(10 * 1024 * 1024 + 1, 97)),
    );
    expect(yield* run(f.root, 'return await tools.fs.read({path:"large"})')).toContain("10 MB");
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "long.txt"), "needle" + "x".repeat(600)),
    );
    expect(
      yield* value(f.root, 'return await tools.fs.grep({pattern:"needle",path:"long.txt"})'),
    ).toMatchObject({ matches: [{ text: expect.stringMatching(/^.{500}$/) }] });
    yield* Effect.promise(() => exec("mkfifo", [NodePath.join(f.root, "fifo")]));
    expect(yield* run(f.root, 'return await tools.fs.read({path:"fifo"})')).toContain(
      "Not a file: fifo",
    );
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(f.root, "lines.txt"), "line\n".repeat(2501)),
    );
    expect(
      yield* value(
        f.root,
        'const r=await tools.fs.read({path:"lines.txt"}); return {start:r.startLine,end:r.endLine,total:r.totalLines,truncated:r.truncated}',
      ),
    ).toEqual({ start: 1, end: 400, total: 2501, truncated: true });
    expect(
      yield* value(
        f.root,
        'const r=await tools.fs.read({path:"lines.txt",limit:2000}); return {end:r.endLine,total:r.totalLines,truncated:r.truncated}',
      ),
    ).toEqual({ end: 2000, total: 2501, truncated: true });
    expect(
      yield* value(f.root, 'return await tools.fs.read({path:"one.txt",offset:999})'),
    ).toMatchObject({ text: "", totalLines: 5, truncated: false });
    for (const options of [{ limit: 2001 }, { limit: 1.5 }, { offset: 0 }])
      expect(
        yield* run(
          f.root,
          `return await tools.fs.read(${JSON.stringify({ path: "one.txt", ...options })})`,
        ),
      ).toMatch(/^Error:/);
    yield* Effect.forEach(
      Array.from({ length: 2001 }, (_, i) => NodePath.join(f.root, "nested", `entry${i}`)),
      (path) => Effect.promise(() => NodeFSP.writeFile(path, "")),
      { concurrency: 64, discard: true },
    );
    expect(yield* value(f.root, 'return (await tools.fs.list({path:"nested"})).length')).toBe(2000);
  }).pipe(Effect.scoped),
);

it.live(
  "reads git history, commits, historical files, working changes and blame without external helpers",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const log = yield* value(f.root, "return await tools.git.log({})");
      expect(log).toEqual([
        {
          hash: expect.stringMatching(/^[a-f0-9]{40}$/),
          date: expect.any(String),
          author: "Explore Test",
          subject: "second commit",
        },
        {
          hash: expect.stringMatching(/^[a-f0-9]{40}$/),
          date: expect.any(String),
          author: "Explore Test",
          subject: "first commit",
        },
      ]);
      expect(
        yield* value(f.root, 'return (await tools.git.log({grep:"first",limit:1}))[0].subject'),
      ).toBe("first commit");
      expect(yield* value(f.root, 'return await tools.git.show({rev:"HEAD"})')).toContain(
        "second commit",
      );
      expect(
        yield* value(f.root, 'return await tools.git.show({rev:"HEAD~1",path:"one.txt"})'),
      ).toBe("first\nneedle one\nthird\nneedle two\nlast\n");
      yield* Effect.promise(() =>
        NodeFSP.appendFile(NodePath.join(f.root, "one.txt"), "working change\n"),
      );
      expect(yield* value(f.root, 'return await tools.git.diff({path:"one.txt"})')).toContain(
        "+working change",
      );
      expect(
        yield* value(f.root, 'return await tools.git.diff({base:"HEAD~1",head:"HEAD",stat:true})'),
      ).toContain("second.json");
      expect(
        yield* value(f.root, 'return await tools.git.blame({path:"one.txt",start:2,end:3})'),
      ).toMatch(/[a-f0-9]{40} Explore Test \d{4}-\d{2}-\d{2} 2 needle one/);
      expect(
        ((yield* value(f.root, 'return await tools.git.blame({path:"one.txt"})')) as string).split(
          "\n",
        ),
      ).toHaveLength(6);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(f.root, "many.txt"),
          Array.from({ length: 450 }, (_, i) => `line ${i + 1}\n`).join(""),
        ),
      );
      yield* Effect.promise(() => f.git("add", "many.txt"));
      yield* Effect.promise(() => f.git("commit", "-qm", "many lines"));
      expect(
        (
          (yield* value(
            f.root,
            'return await tools.git.blame({path:"many.txt",end:9999})',
          )) as string
        ).split("\n"),
      ).toHaveLength(400);
      yield* Effect.promise(() => f.git("config", "diff.external", "this-helper-must-never-run"));
      yield* Effect.promise(() => f.git("config", "core.fsmonitor", "this-helper-must-never-run"));
      yield* Effect.promise(() => f.git("config", "log.showSignature", "true"));
      expect(yield* run(f.root, "return await tools.git.diff({})")).not.toMatch(/^Error:/);
      expect(yield* run(f.root, 'return await tools.git.show({rev:"HEAD"})')).not.toMatch(
        /^Error:/,
      );
      yield* Effect.promise(() => NodeFSP.rm(NodePath.join(f.root, "nested"), { recursive: true }));
      expect(
        yield* value(f.root, 'return await tools.git.show({rev:"HEAD",path:"nested/two.txt"})'),
      ).toBe("needle nested\nend\n");
      expect(
        yield* value(f.root, 'return await tools.git.diff({path:"nested/two.txt"})'),
      ).toContain("deleted file mode");
    }).pipe(Effect.scoped),
);

it.live("disables configured clean and process filters for diff and working-tree blame", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const sentinel = NodePath.join(f.directory, "filter-ran");
    for (const [driver, command, path] of [
      ["clean.$(touch${IFS}PWNED).driver", "clean", "one.txt"],
      ["process.driver", "process", "nested/two.txt"],
    ] as const) {
      yield* Effect.promise(() =>
        f.git("config", `filter.${driver}.${command}`, `echo invoked > '${sentinel}'; exit 1`),
      );
      yield* Effect.promise(() => f.git("config", `filter.${driver}.required`, "true"));
      yield* Effect.promise(() =>
        NodeFSP.appendFile(NodePath.join(f.root, ".gitattributes"), `${path} filter=${driver}\n`),
      );
      yield* Effect.promise(() => NodeFSP.appendFile(NodePath.join(f.root, path), "changed\n"));
      for (const tool of ["diff", "blame"]) {
        expect(
          yield* value(f.root, `return await tools.git.${tool}(${JSON.stringify({ path })})`),
        ).toContain("changed");
        yield* Effect.promise(() => expect(NodeFSP.stat(sentinel)).rejects.toThrow());
        yield* Effect.promise(() =>
          expect(NodeFSP.stat(NodePath.join(f.root, "PWNED"))).rejects.toThrow(),
        );
      }
    }
  }).pipe(Effect.scoped),
);

it.live(
  "rejects revision option injection and range strings and treats paths and search strings as data",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      for (const code of [
        'return await tools.git.show({rev:"--output=/tmp/x"})',
        'return await tools.git.show({rev:"HEAD --output=/tmp/x"})',
        'return await tools.git.diff({base:"HEAD..HEAD"})',
        'return await tools.git.diff({head:"--output=/tmp/x"})',
        'return await tools.git.show({rev:"HEAD:../outside.txt"})',
        'return await tools.git.show({rev:"HEAD^@"})',
        'return await tools.git.show({rev:"HEAD^-1"})',
      ])
        expect(yield* run(f.root, code)).toMatch(/^Error:.*revision/s);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(f.root, "--output=sentinel"), "needle data\n"),
      );
      expect(
        yield* value(f.root, 'return (await tools.fs.read({path:"--output=sentinel"})).text'),
      ).toBe("needle data");
      expect(
        yield* value(f.root, 'return await tools.fs.grep({pattern:"--output=sentinel"})'),
      ).toEqual({
        matches: [],
        truncated: false,
      });
      expect(yield* run(f.directory, "return await tools.git.log({})")).toContain(
        "not a git repository",
      );
    }).pipe(Effect.scoped),
);

it.live(
  "caps git output and the final formatted output and reports runtime diagnostics as text",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(f.root, "huge"), "x".repeat(9 * 1024 * 1024)),
      );
      yield* Effect.promise(() => f.git("add", "huge"));
      yield* Effect.promise(() => f.git("commit", "-qm", "large output"));
      expect(
        yield* value(
          f.root,
          'const text = await tools.git.show({rev:"HEAD",path:"huge"}); return {length:text.length,tail:text.slice(-50)}',
        ),
      ).toMatchObject({ length: expect.any(Number), tail: expect.stringContaining("truncated") });
      const output = yield* run(f.root, 'console.log("log"); return "😀".repeat(30000)');
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(48 * 1024);
      expect(output.endsWith("\n…[truncated: return less, e.g. slice or filter]")).toBe(true);
      expect(yield* run(f.root, 'console.log("hello"); return {ready:true}')).toMatch(
        /^\{"ready":true\}\n\nLogs:\nhello\n\n\(0 tool calls, \d+\.\ds\)$/,
      );
      for (const [code, limits, expected] of [
        ["while(true){}", { timeoutMs: 10 }, "TimeoutExceeded"],
        [
          "await tools.fs.list({}); await tools.fs.list({})",
          { maxToolCalls: 1 },
          "ToolCallLimitExceeded",
        ],
        ["const =", {}, "line 1"],
        ["class A {}", {}, "line 1"],
        ['throw new Error("oops")', {}, "oops"],
      ] as const) {
        const output = yield* run(f.root, code, limits);
        expect(output).toMatch(/^Error:/);
        expect(output).toContain(expected);
      }
      expect(yield* run(f.root, 'Promise.reject(new Error("warning")); return 1')).toContain(
        "Warnings:",
      );
    }).pipe(Effect.scoped),
);

it("exposes exactly the tools named in the model-facing description", () => {
  const described = [
    ...ExploreToolkit.tools.explore.description!.matchAll(/tools\.((?:fs|git)\.\w+)\(/g),
  ].map((m) => m[1]);
  const catalog = makeExploreRuntime(".").catalog.map((tool) => tool.path);
  expect([...new Set(described)].sort()).toEqual(catalog.toSorted());
});

it.live(
  "uses only fixed argv executables with subprocess deadlines, output caps and safe git configuration",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      using calls = vi.spyOn(NodeChildProcess, "execFile");
      yield* value(f.root, 'return await tools.fs.grep({pattern:"needle",glob:"*.txt"})');
      yield* value(f.root, "return await tools.git.log({})");
      yield* value(f.root, 'return await tools.git.show({rev:"HEAD"})');
      yield* value(f.root, "return await tools.git.diff({})");
      yield* value(f.root, 'return await tools.git.blame({path:"one.txt"})');
      for (const [command, args, options] of calls.mock.calls) {
        expect(["git", "rg"]).toContain(command);
        expect(options).toMatchObject({
          shell: false,
          timeout: 20_000,
          maxBuffer: expect.toBeOneOf([2 * 1024 * 1024, 8 * 1024 * 1024]),
          killSignal: "SIGKILL",
          signal: expect.any(AbortSignal),
        });
        expect(options).toMatchObject({
          env: {
            GIT_OPTIONAL_LOCKS: "0",
            GIT_TERMINAL_PROMPT: "0",
            GIT_NO_LAZY_FETCH: "1",
            GIT_NO_REPLACE_OBJECTS: "1",
            GIT_LITERAL_PATHSPECS: "1",
          },
        });
        if (!Array.isArray(args)) throw new Error("Expected argv array");
        if (command === "git" && args[0] === "config") {
          // Parses a private copy of the repository config as a plain file.
          expect(args).toEqual([
            "config",
            "--file",
            expect.stringMatching(/t3-explore-git-[^/]+[/\\]source-config$/),
            "--no-includes",
            "--null",
            "--list",
          ]);
        } else if (command === "git") {
          expect(args).toEqual(
            expect.arrayContaining([
              "--no-pager",
              "core.fsmonitor=false",
              "core.pager=cat",
              "diff.external=",
              "log.showSignature=false",
              "protocol.allow=never",
              "-C",
              yield* Effect.promise(() => NodeFSP.realpath(f.root)),
              `--work-tree=${yield* Effect.promise(() => NodeFSP.realpath(f.root))}`,
              "gpg.program=false",
              "core.commitGraph=false",
            ]),
          );
          // A private shadow, never the repository's own git directory or config.
          const gitDir = args.find((arg) => arg.startsWith("--git-dir="));
          expect(gitDir).toMatch(/t3-explore-git-[^/]+[/\\]git$/);
          expect(args).toContain("--");
          if (args.includes("diff") || args.includes("show"))
            expect(args).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]));
        } else {
          expect(args).toEqual(
            expect.arrayContaining([
              "--no-config",
              "--max-columns",
              "500",
              "--max-filesize",
              "10M",
              "--",
            ]),
          );
          expect(args).not.toContain("--follow");
        }
      }
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(f.root, "$(touch PWNED).txt"), "needle shell literal\n"),
      );
      expect(
        yield* value(
          f.root,
          'return (await tools.fs.grep({pattern:"needle",path:"$(touch PWNED).txt"})).matches[0].text',
        ),
      ).toBe("needle shell literal");
      yield* Effect.promise(() =>
        expect(NodeFSP.stat(NodePath.join(f.root, "PWNED"))).rejects.toThrow(),
      );
      for (const code of [
        'return await fetch("https://example.invalid")',
        "return process.env",
        'return tools.fs.write({path:"PWNED",text:"x"})',
      ])
        expect(yield* run(f.root, code)).toMatch(/^Error:/);
    }).pipe(Effect.scoped),
);

it.live("fails closed on a truncated or unexpected repository config listing", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    for (const [output, truncated, expected] of [
      ["core.bare", false, "Invalid or truncated git configuration"],
      ["core.bare\ntrue\0", true, "Invalid or truncated git configuration"],
      ["extensions.objectformat\n--evil\0", false, "Unsupported git configuration"],
    ] as const) {
      using calls = vi.spyOn(NodeChildProcess, "execFile").mockImplementation((...args) => {
        const callback = args.at(-1);
        if (typeof callback !== "function") throw new Error("Expected callback");
        callback(
          truncated
            ? Object.assign(new Error("stdout maxBuffer length exceeded"), {
                code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              })
            : null,
          output,
          "",
        );
        return new NodeChildProcess.ChildProcess();
      });
      expect(yield* run(f.root, "return await tools.git.diff({})")).toContain(expected);
      // Nothing runs against the repository after the listing fails.
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]?.[1]).toContain("--list");
    }
  }).pipe(Effect.scoped),
);

it.live(
  "formats missing executables, killed subprocesses and bounded stderr as normal errors",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      for (const failure of [
        { code: "ENOENT", message: "missing", expected: "ripgrep (rg) not found" },
        {
          code: "ETIMEDOUT",
          message: "timeout",
          killed: true,
          expected: "subprocess timeout (20s)",
        },
        {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          message: "stderr maxBuffer length exceeded",
          expected: "stderr output limit exceeded",
        },
      ]) {
        const signals: AbortSignal[] = [];
        using _exec = vi.spyOn(NodeChildProcess, "execFile").mockImplementation((...args) => {
          const options = args[2];
          if (
            typeof options === "object" &&
            options !== null &&
            options.signal instanceof AbortSignal
          )
            signals.push(options.signal);
          const callback = args.at(-1);
          if (typeof callback !== "function") throw new Error("Expected callback");
          callback(Object.assign(new Error(failure.message), failure), "", "");
          return new NodeChildProcess.ChildProcess();
        });
        const result = yield* run(f.root, 'return await tools.fs.grep({pattern:"needle"})');
        expect(result).toMatch(/^Error:/);
        expect(result).toContain(failure.expected);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
      }
    }).pipe(Effect.scoped),
);

it.live("aborts in-flight subprocesses when the code runtime is interrupted", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const signals: AbortSignal[] = [];
    const started = yield* Deferred.make<void>();
    using _exec = vi.spyOn(NodeChildProcess, "execFile").mockImplementation((...args) => {
      const options = args[2];
      if (
        typeof options !== "object" ||
        options === null ||
        !(options.signal instanceof AbortSignal)
      )
        throw new Error("Expected AbortSignal");
      signals.push(options.signal);
      if (signals.length === 2) Deferred.doneUnsafe(started, Effect.void);
      return new NodeChildProcess.ChildProcess();
    });
    const fiber = yield* run(
      f.root,
      'return await tools.fs.grep({pattern:"needle",glob:"*.txt"})',
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    signals.length = 0;
    let finishGit: (() => void) | undefined;
    _exec.mockImplementation((...args) => {
      const options = args[2];
      const callback = args.at(-1);
      if (
        typeof options !== "object" ||
        options === null ||
        !(options.signal instanceof AbortSignal) ||
        typeof callback !== "function"
      )
        throw new Error("Expected cancellable subprocess");
      if (args[0] === "git") finishGit = () => callback(null, "", "");
      else signals.push(options.signal);
      if (signals.length === 2) finishGit?.();
      return new NodeChildProcess.ChildProcess();
    });
    expect(
      yield* run(
        f.root,
        'tools.fs.grep({pattern:"needle",glob:"*.txt"}); await tools.git.log({}); return 1',
      ),
    ).toMatch(/^1\n\n/);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  }).pipe(Effect.scoped),
);
