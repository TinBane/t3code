// oxlint-disable effecttsgo/node-builtin-import -- Canonical filesystem paths define the explore sandbox boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface ExplorePathOptions {
  extraRoots?: readonly string[] | undefined;
  blockedRoots?: readonly string[] | undefined;
}

const inside = (root: string, target: string) => {
  const rel = NodePath.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel);
};
const relative = (root: string, target: string) =>
  NodePath.relative(root, target).split(NodePath.sep).join("/");
const metadata = (path: string) =>
  path.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
const expandHome = (path: string) =>
  path === "~"
    ? NodeOS.homedir()
    : path.startsWith("~/")
      ? NodePath.join(NodeOS.homedir(), path.slice(2))
      : path;
const absoluteFolder = (input: string) => {
  const path = expandHome(input);
  if (!NodePath.isAbsolute(path) || path.includes("\0"))
    throw new Error("Extra and blocked roots must be absolute folders");
  return NodePath.resolve(path);
};
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

// Block missing locations too, resolving existing ancestors so aliases cannot bypass the block.
async function canonicalLocation(path: string): Promise<string> {
  try {
    return await NodeFSP.realpath(path);
  } catch (cause) {
    if (!missing(cause)) throw cause;
    const parent = NodePath.dirname(path);
    if (parent === path) throw cause;
    return NodePath.join(await canonicalLocation(parent), NodePath.basename(path));
  }
}

export async function makeExplorePathPolicy(rootInput: string, options: ExplorePathOptions = {}) {
  const home = NodeOS.homedir();
  // Credential and token stores of common CLIs, agent providers and browsers.
  const builtIn = [
    ".ssh",
    ".aws",
    ".gnupg",
    "Library/Keychains",
    ".codex",
    ".claude",
    ".claude.json",
    ".config/gh",
    ".config/gcloud",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    ".docker",
    ".kube",
    ".gemini",
    ".azure",
    ".cargo/credentials.toml",
    ".local/share/keyrings",
    "Library/Application Support/Google/Chrome",
    "Library/Application Support/Firefox",
    ".local/share/opencode",
  ].map((path) => NodePath.join(home, path));
  // Providers that move their stores when these are set; OpenCode keeps auth.json in its data dir.
  const { CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_DATA_HOME } = process.env;
  const moved = [
    CODEX_HOME,
    CLAUDE_CONFIG_DIR,
    XDG_DATA_HOME && NodePath.join(XDG_DATA_HOME, "opencode"),
  ].filter((path): path is string => !!path && NodePath.isAbsolute(path));
  const blockedInputs = [...builtIn, ...moved, ...(options.blockedRoots ?? []).map(absoluteFolder)];
  const blockedRoots = [
    ...new Set([...blockedInputs, ...(await Promise.all(blockedInputs.map(canonicalLocation)))]),
  ];
  // Approving these would hand over everything outside the blocklist at once.
  const tooBroad = new Set([home, await canonicalLocation(home)]);
  const assertUnblocked = (target: string) => {
    const blocked = blockedRoots.find((path) => inside(path, target));
    if (blocked !== undefined) throw new Error(`Blocked path: credential folder ${blocked}`);
  };
  const folder = async (input: string) => {
    assertUnblocked(input);
    const canonical = await NodeFSP.realpath(input);
    assertUnblocked(canonical);
    if (metadata(input) || metadata(canonical)) throw new Error("Git metadata path refused");
    if (tooBroad.has(canonical) || NodePath.parse(canonical).root === canonical)
      throw new Error(
        "The home folder or filesystem root cannot be explored; choose a narrower folder",
      );
    if (!(await NodeFSP.stat(canonical)).isDirectory()) throw new Error("Not a directory");
    return { input, canonical };
  };
  const workspace = await folder(NodePath.resolve(expandHome(rootInput)));
  const roots = [workspace];
  const extraRoots: string[] = [];
  for (const input of options.extraRoots ?? []) {
    const extra = await folder(absoluteFolder(input));
    if (inside(workspace.canonical, extra.canonical)) continue;
    roots.push(extra);
    if (!extraRoots.includes(extra.canonical)) extraRoots.push(extra.canonical);
  }
  const outside = (input: string) =>
    new Error(`Outside the workspace: ${input}; pass the folder in extraRoots`);
  const display = (canonical: string) =>
    inside(workspace.canonical, canonical)
      ? relative(workspace.canonical, canonical) || "."
      : canonical;
  const resolve = async (input = ".", git = false) => {
    if (
      input.includes("\0") ||
      input.split(/[\\/]/).includes("..") ||
      (git && input.startsWith(":"))
    )
      throw outside(input);
    const requested = NodePath.resolve(workspace.input, expandHome(input));
    assertUnblocked(requested);
    const allowed = (git ? [workspace] : roots).find(
      ({ input, canonical }) => inside(input, requested) || inside(canonical, requested),
    );
    if (!allowed) throw outside(input);
    const target = inside(allowed.input, requested)
      ? NodePath.resolve(allowed.canonical, NodePath.relative(allowed.input, requested))
      : requested;
    assertUnblocked(target);
    if (metadata(relative(allowed.canonical, target))) throw outside(input);
    let existing = allowed.canonical;
    if (git) {
      for (const part of relative(allowed.canonical, target).split("/")) {
        const next = NodePath.join(existing, part);
        let stat;
        try {
          stat = await NodeFSP.lstat(next);
        } catch (cause) {
          if (missing(cause)) break;
          throw cause;
        }
        if (stat.isSymbolicLink()) throw new Error(`Symlink path refused: ${input}`);
        existing = next;
      }
    }
    const canonical = git
      ? NodePath.resolve(await NodeFSP.realpath(existing), NodePath.relative(existing, target))
      : await NodeFSP.realpath(target);
    assertUnblocked(canonical);
    if (!inside(allowed.canonical, canonical) || metadata(relative(allowed.canonical, canonical)))
      throw outside(input);
    if (git && blockedRoots.some((blocked) => inside(canonical, blocked)))
      throw new Error("Blocked path within git scope; select a narrower path");
    return {
      root: allowed.canonical,
      target: canonical,
      path: display(canonical),
      searchPath: relative(allowed.canonical, canonical) || ".",
    };
  };
  const exclusions = (root: string) =>
    blockedRoots
      .filter((blocked) => inside(root, blocked))
      .flatMap((blocked) => {
        const path = relative(root, blocked).replace(/[\\*?[\]{}!]/g, "\\$&");
        return ["--glob", `!/${path}`, "--glob", `!/${path}/**`];
      });
  return {
    root: workspace.canonical,
    extraRoots,
    blockedRoots,
    resolve,
    exclusions,
    assertUnblocked,
  };
}
