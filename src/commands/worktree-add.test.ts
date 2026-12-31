import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, commitFile, createRemote, git, gitSandbox } from "../testing/git";
import { worktreeAdd } from "./worktree-add";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const add = (
  cwd: string,
  target: string,
  options: Partial<Parameters<typeof worktreeAdd>[0]> = {},
) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return worktreeAdd({
      target,
      directory: undefined,
      from: undefined,
      detach: false,
      noFetch: false,
      dryRun: false,
      ...options,
    });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

/** Clones a remote to `<root>/proj`. */
const setup = () => {
  const { root } = sandbox;
  const { url, work, bare } = createRemote({ root, name: "proj" });
  const proj = join(root, "proj");
  cloneRemote({ bare, dir: proj });
  /** Pushes a branch with a commit of its own, which the clone doesn't know about yet. */
  const pushBranch = (branch: string): string => {
    git(work, "switch", "-q", "-c", branch, "main");
    commitFile({ dir: work, file: branch.replaceAll("/", "-") });
    git(work, "push", "-q", "origin", branch);
    return git(work, "rev-parse", "HEAD");
  };
  /** Pushes a commit to main, which the clone doesn't know about yet. */
  const pushMain = (): string => {
    git(work, "switch", "-q", "main");
    commitFile({ dir: work, file: "more" });
    git(work, "push", "-q", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  };
  return { root, proj, url, bare, pushBranch, pushMain };
};

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const branches = (dir: string): string => git(dir, "branch", "--format=%(refname:short)");
const upstream = (dir: string, branch: string): string =>
  git(dir, "for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`);

it.effect("creates a new branch from the latest default branch, without an upstream", () =>
  Effect.gen(function* () {
    const { root, proj, pushMain } = setup();
    const latest = pushMain();
    yield* add(proj, "feat/x");
    const dir = join(root, "proj.feat-x");
    expect(git(dir, "branch", "--show-current")).toBe("feat/x");
    expect(head(dir)).toBe(latest);
    expect(upstream(proj, "feat/x")).toBe("");
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([dir]);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      `created branch feat/x from origin/main at ${git(dir, "rev-parse", "--short", "HEAD")}`,
    ]);
  }),
);

it.effect("checks out a local branch without fetching", () =>
  Effect.gen(function* () {
    const { root, proj, bare } = setup();
    git(proj, "branch", "old");
    // A tag with the same name must not win.
    commitFile({ dir: proj, file: "later" });
    git(proj, "tag", "old");
    rmSync(bare, { recursive: true });
    yield* add(proj, "old");
    const dir = join(root, "proj.old");
    expect(git(dir, "branch", "--show-current")).toBe("old");
    expect(head(dir)).toBe(git(proj, "rev-parse", "refs/heads/old"));
    expect(git(dir, "status", "--porcelain")).toBe("");
  }),
);

it.effect("tracks a branch that is only on origin", () =>
  Effect.gen(function* () {
    const { root, proj, pushBranch } = setup();
    const commit = pushBranch("theirs");
    yield* add(proj, "theirs");
    expect(head(join(root, "proj.theirs"))).toBe(commit);
    expect(upstream(proj, "theirs")).toBe("refs/remotes/origin/theirs");
  }),
);

it.effect("starts a new branch from --from", () =>
  Effect.gen(function* () {
    const { root, proj, pushBranch } = setup();
    const commit = pushBranch("dev");
    yield* add(proj, "x", { from: "origin/dev" });
    expect(head(join(root, "proj.x"))).toBe(commit);
    expect(upstream(proj, "x")).toBe("");
  }),
);

it.effect("rejects --from for a branch that exists", () =>
  Effect.gen(function* () {
    const { proj, pushBranch } = setup();
    git(proj, "branch", "mine");
    pushBranch("theirs");
    const local = yield* Effect.flip(add(proj, "mine", { from: "main" }));
    expect(local.message).toContain("mine already exists locally");
    const remote = yield* Effect.flip(add(proj, "theirs", { from: "main" }));
    expect(remote.message).toContain("theirs already exists on origin");
  }),
);

/** Clones a remote whose branch `gone` was fetched, and then deleted on origin. */
const setupGone = () => {
  const { root, proj, bare, pushBranch } = setup();
  const commit = pushBranch("gone");
  git(proj, "fetch", "-q");
  git(bare, "branch", "-D", "gone");
  return { proj, commit, dir: join(root, "proj.gone") };
};

it.effect("doesn't bring back a branch that was deleted on origin", () =>
  Effect.gen(function* () {
    const { proj, dir } = setupGone();
    const error = yield* Effect.flip(add(proj, "gone"));
    expect(error.message).toBe(
      "gone was deleted on origin; use --no-fetch to start from the last known origin/gone, or --from to create a new branch",
    );
    expect(branches(proj)).toBe("main");
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("reuses the name of a branch that was deleted on origin with --from", () =>
  Effect.gen(function* () {
    const { proj, dir } = setupGone();
    yield* add(proj, "gone", { from: "main" });
    expect(git(dir, "branch", "--show-current")).toBe("gone");
    expect(head(dir)).toBe(head(proj));
    expect(upstream(proj, "gone")).toBe("");
  }),
);

it.effect("uses the last known branch that was deleted on origin with --no-fetch", () =>
  Effect.gen(function* () {
    const { proj, commit, dir } = setupGone();
    yield* add(proj, "gone", { noFetch: true });
    expect(head(dir)).toBe(commit);
    expect(upstream(proj, "gone")).toBe("refs/remotes/origin/gone");
  }),
);

it.effect("says where a branch is already checked out", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    yield* add(proj, "x");
    const error = yield* Effect.flip(add(proj, "x"));
    expect(error.message).toBe(
      `x is already checked out at ${root}/proj.x; go there with: cd ${root}/proj.x`,
    );
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([join(root, "proj.x")]);
    rmSync(join(root, "proj.x"), { recursive: true });
    const gone = yield* Effect.flip(add(proj, "x"));
    expect(gone.message).toContain("twig worktree remove x");
    expect(gone.message).not.toContain("cd ");
    git(proj, "worktree", "add", "-q", "--lock", "-b", "y", join(root, "y"));
    rmSync(join(root, "y"), { recursive: true });
    const locked = yield* Effect.flip(add(proj, "y"));
    expect(locked.message).toContain("which is gone");
  }),
);

it.effect("refuses a destination that exists", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    yield* add(proj, "feat/x");
    const error = yield* Effect.flip(add(proj, "feat-x"));
    expect(error.message).toBe(`${root}/proj.feat-x already exists; pass a directory`);
    expect(branches(proj)).not.toContain("feat-x");
  }),
);

it.effect("notices broken symlinks and deleted worktrees before creating a branch", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    symlinkSync("nowhere", join(root, "proj.a"));
    const link = yield* Effect.flip(add(proj, "a"));
    expect(link.message).toContain("already exists");
    yield* add(proj, "main", { detach: true });
    rmSync(join(root, "proj.main"), { recursive: true });
    const gone = yield* Effect.flip(add(proj, "b", { directory: "../proj.main" }));
    expect(gone.message).toContain(`twig worktree remove ${root}/proj.main`);
    expect(branches(proj)).toBe("main");
  }),
);

it.effect("puts worktrees of a submodule next to it", () =>
  Effect.gen(function* () {
    const { root, url } = setup();
    const top = join(root, "super");
    mkdirSync(top);
    git(top, "init", "-q");
    git(top, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", url, "sub");
    yield* add(join(top, "sub"), "a");
    yield* add(join(top, "sub.a"), "b");
    expect(existsSync(join(top, "sub.a", "README"))).toBe(true);
    expect(existsSync(join(top, "sub.b", "README"))).toBe(true);
  }),
);

it.effect("doesn't recreate a branch of origin that a single-branch clone skips", () =>
  Effect.gen(function* () {
    const { root, url, pushBranch } = setup();
    const commit = pushBranch("theirs");
    const single = join(root, "single");
    git(root, "clone", "-q", "--single-branch", url, single);
    const error = yield* Effect.flip(add(single, "theirs"));
    expect(error.message).toContain("git remote set-branches --add origin theirs");
    yield* add(single, "new");
    git(single, "remote", "set-branches", "--add", "origin", "theirs");
    yield* add(single, "theirs");
    expect(head(join(root, "single.theirs"))).toBe(commit);
  }),
);

it.effect("never checks out a branch under a name in another case", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    git(proj, "branch", "topic");
    // On a case-sensitive file system this is simply a new branch.
    const isInsensitive = existsSync(join(proj, ".git", "refs", "heads", "TOPIC"));
    const message = yield* add(proj, "TOPIC").pipe(
      Effect.as(""),
      Effect.catch((error) => Effect.succeed(error.message)),
    );
    expect(message).toBe(
      isInsensitive ? "TOPIC differs only in case from the existing branch topic" : "",
    );
    expect(existsSync(join(root, "proj.TOPIC"))).toBe(!isInsensitive);
  }),
);

it.effect("names worktrees after the main one, from anywhere in the repo", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    const sub = join(proj, "sub");
    mkdirSync(sub);
    yield* add(sub, "a");
    yield* add(join(root, "proj.a"), "b");
    expect(existsSync(join(root, "proj.a", "README"))).toBe(true);
    expect(existsSync(join(root, "proj.b", "README"))).toBe(true);
  }),
);

it.effect("resolves a directory with spaces from the current one", () =>
  Effect.gen(function* () {
    const { proj } = setup();
    const sub = join(proj, "sub");
    mkdirSync(sub);
    yield* add(sub, "a", { directory: "../../my work/a b" });
    const dir = join(proj, "..", "my work", "a b");
    expect(existsSync(join(dir, "README"))).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([dir]);
  }),
);

it.effect.each([
  ["an invalid name", "a..b", {}, '"a..b" is not a valid branch name'],
  ["a shorthand for another branch", "@{-1}", {}, "is not a valid branch name"],
  ["an unknown --from", "x", { from: "nope" }, "can't find a commit named nope"],
  ["--detach with --from", "main", { detach: true, from: "main" }, "--from can't be used"],
  ["an unknown REF", "nope", { detach: true }, "can't find a commit named nope"],
  ["a negated REF", "^main", { detach: true }, "can't find a commit"],
  ["a REF only on origin", "theirs", { detach: true }, "did you mean origin/theirs?"],
] as const)("fails for %s, changing nothing", ([, target, options, message]) =>
  Effect.gen(function* () {
    const { proj, pushBranch } = setup();
    pushBranch("theirs");
    const error = yield* Effect.flip(add(proj, target, options));
    expect(error.message).toContain(message);
    expect(branches(proj)).toBe("main");
    expect(git(proj, "worktree", "list").split("\n")).toHaveLength(1);
  }),
);

it.effect("needs --from without an origin", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    git(proj, "remote", "remove", "origin");
    const error = yield* Effect.flip(add(proj, "x"));
    expect(error.message).toContain("--from");
    yield* add(proj, "x", { from: "main" });
    expect(head(join(root, "proj.x"))).toBe(head(proj));
    const progress = yield* TestConsole.errorLines;
    expect(progress).not.toContain("fetching origin");
  }),
);

it.effect("asks origin for an unknown default branch, unless offline", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    // Newer versions of git would record it when fetching.
    git(proj, "config", "remote.origin.followRemoteHEAD", "never");
    git(proj, "remote", "set-head", "origin", "--delete");
    const error = yield* Effect.flip(add(proj, "x", { noFetch: true }));
    expect(error.message).toContain("default branch of origin is unknown");
    yield* add(proj, "x");
    expect(existsSync(join(root, "proj.x"))).toBe(true);
  }),
);

it.effect("asks for --from if origin has no default branch", () =>
  Effect.gen(function* () {
    const { proj, bare } = setup();
    git(proj, "remote", "set-head", "origin", "--delete");
    git(bare, "symbolic-ref", "HEAD", "refs/heads/gone");
    const error = yield* Effect.flip(add(proj, "x"));
    expect(error.message).toContain("pass a starting point with --from");
  }),
);

it.effect("creates nothing if fetching fails, and works offline", () =>
  Effect.gen(function* () {
    const { root, proj, bare } = setup();
    rmSync(bare, { recursive: true });
    const error = yield* Effect.flip(add(proj, "x"));
    expect(error.message).toContain("can't fetch from origin: ");
    expect(error.message).toContain("use --no-fetch to start from the last known origin/main");
    expect(branches(proj)).toBe("main");

    yield* add(proj, "x", { dryRun: true });
    expect(branches(proj)).toBe("main");
    expect(existsSync(join(root, "proj.x"))).toBe(false);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toMatch(
      /^would create branch x from origin\/main at \w+, from .+ ago\nin .+\/proj\.x$/,
    );

    yield* add(proj, "x", { noFetch: true });
    const loggedAfter = yield* TestConsole.logLines;
    expect(loggedAfter).toEqual([join(root, "proj.x")]);
    const progressAfter = yield* TestConsole.errorLines;
    expect(progressAfter.at(-1)).toMatch(/ago$/);
  }),
);

it.effect("reports what a failed hook leaves behind", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    const hook = join(proj, ".git", "hooks", "post-checkout");
    mkdirSync(join(proj, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho broken >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const error = yield* Effect.flip(add(proj, "x"));
    expect(error.message).toContain("broken");
    expect(error.message).toContain(`left behind: the new branch x and ${root}/proj.x`);
  }),
);

it.effect("checks out any commit with --detach, without creating a branch", () =>
  Effect.gen(function* () {
    const { root, proj, pushBranch } = setup();
    const first = head(proj);
    git(proj, "tag", "-a", "v1.2.0", "-m", "release");
    const theirs = pushBranch("feat/y");
    for (const [ref, name, commit] of [
      ["v1.2.0", "v1.2.0", first],
      [first, first, first],
      ["origin/feat/y", "feat-y", theirs],
      ["main", "main", first],
    ] as const) {
      yield* add(proj, ref, { detach: true });
      const dir = join(root, `proj.${name}`);
      expect(head(dir)).toBe(commit);
      expect(git(dir, "branch", "--show-current")).toBe("");
    }
    expect(
      branches(proj)
        .split("\n")
        .filter((line) => !line.startsWith("(")),
    ).toEqual(["main"]);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain("git switch -c NAME");
  }),
);

it.effect("resolves HEAD in the current worktree with --detach", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    yield* add(proj, "x");
    const linked = join(root, "proj.x");
    commitFile({ dir: linked, file: "new" });
    yield* add(linked, "HEAD", { detach: true });
    expect(head(join(root, "proj.HEAD"))).toBe(head(linked));
    expect(head(linked)).not.toBe(head(proj));
  }),
);
