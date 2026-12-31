import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { branchSwitch } from "./branch-switch";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const switchTo = (
  cwd: string,
  target: string,
  options: Partial<Parameters<typeof branchSwitch>[0]> = {},
) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchSwitch({ target, noFetch: false, dryRun: false, ...options });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const short = (dir: string): string => git(dir, "rev-parse", "--short", "HEAD");
const current = (dir: string): string => git(dir, "branch", "--show-current");

it.effect("switches to a local branch without the network, even if a tag has its name", () =>
  Effect.gen(function* () {
    const { proj, bare } = cloneProject(sandbox.root);
    git(proj, "branch", "x");
    const commit = head(proj);
    commitFile({ dir: proj, file: "later" });
    git(proj, "tag", "x");
    rmSync(bare, { recursive: true });
    yield* switchTo(proj, "x");
    expect(current(proj)).toBe("x");
    expect(head(proj)).toBe(commit);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([`switched to branch x at ${short(proj)}`]);
  }),
);

it.effect("fetches and tracks a branch that is only on origin", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    const commit = push("feat/x");
    yield* switchTo(proj, "feat/x");
    expect(head(proj)).toBe(commit);
    expect(git(proj, "for-each-ref", "--format=%(upstream)", "refs/heads/feat/x")).toBe(
      "refs/remotes/origin/feat/x",
    );
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      `created branch feat/x tracking origin/feat/x at ${short(proj)}`,
    ]);
  }),
);

it.effect("fetches only the branch it switches to, contacting origin once", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("other");
    push("x");
    git(proj, "fetch", "-q");
    const before = git(proj, "rev-parse", "origin/other");
    push("other", "more");
    const commit = push("x", "newer");
    const log = join(sandbox.root, "contacts");
    git(proj, "config", "remote.origin.uploadpack", `echo x >>'${log}'; git-upload-pack`);
    yield* switchTo(proj, "x");
    expect(head(proj)).toBe(commit);
    expect(git(proj, "rev-parse", "origin/other")).toBe(before);
    expect(readFileSync(log, "utf8")).toBe("x\n");
  }),
);

it.effect.each([
  ["a typo", "feat/serach", "did you mean feat/search?"],
  ["the last part of a name", "search", "did you mean feat/search?"],
  ["a branch with origin/", "origin/feat/search", "did you mean feat/search?"],
  ["anything else", "zzzzzzzz", "create it with: twig branch create zzzzzzzz"],
] as const)("never creates a branch from %s", ([, target, hint]) =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("feat/search");
    const error = yield* Effect.flip(switchTo(proj, target));
    expect(error.message).toBe(`${target} doesn't exist locally or on origin; ${hint}`);
    expect(git(proj, "branch", "--format=%(refname)")).toBe("refs/heads/main");
  }),
);

it.effect("goes back to the previous branch with -", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    const none = yield* Effect.flip(switchTo(proj, "-"));
    expect(none.message).toBe("there is no previous branch to switch to");
    git(proj, "switch", "-q", "-c", "x");
    yield* switchTo(proj, "-");
    expect(current(proj)).toBe("main");
    yield* switchTo(proj, "-");
    expect(current(proj)).toBe("x");
    git(proj, "switch", "-q", "--detach");
    git(proj, "switch", "-q", "main");
    const detached = yield* Effect.flip(switchTo(proj, "-"));
    expect(detached.message).toContain(`git switch --detach ${head(proj)}`);
  }),
);

it.effect("reports how far it is from origin, without pulling", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("x");
    yield* switchTo(proj, "x");
    const before = head(proj);
    git(proj, "switch", "-q", "main");
    push("x", "more");
    git(proj, "fetch", "-q");
    yield* switchTo(proj, "x");
    expect(head(proj)).toBe(before);
    commitFile({ dir: proj, file: "mine" });
    yield* switchTo(proj, "x");
    const progress = yield* TestConsole.errorLines;
    expect(progress.slice(-3)).toEqual([
      "1 behind origin/x, as of the last fetch",
      "already on x",
      "1 ahead, 1 behind origin/x, as of the last fetch",
    ]);
  }),
);

it.effect("prints how to get to a branch in another worktree", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    const other = join(root, "my x");
    git(proj, "worktree", "add", "-q", "-b", "x", other);
    const error = yield* Effect.flip(switchTo(proj, "x"));
    expect(error.message).toBe(
      `x is already checked out at ${other}; go there with: cd '${other}'`,
    );
    rmSync(other, { recursive: true });
    const gone = yield* Effect.flip(switchTo(proj, "x"));
    expect(gone.message).toContain("twig worktree remove x");
  }),
);

it.effect("carries changes over, or lists all in the way and changes nothing", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    commitFile({ dir: proj, file: "a" });
    commitFile({ dir: proj, file: "b" });
    git(proj, "branch", "old", "origin/main");
    writeFileSync(join(proj, "README"), "changed");
    yield* switchTo(proj, "old");
    expect(git(proj, "status", "--porcelain")).toBe("M README");
    yield* switchTo(proj, "main");
    writeFileSync(join(proj, "a"), "changed");
    writeFileSync(join(proj, "b"), "changed");
    const error = yield* Effect.flip(switchTo(proj, "old"));
    expect(error.message).toBe("local changes are in the way of switching: a, b");
    const dry = yield* Effect.flip(switchTo(proj, "old", { dryRun: true }));
    expect(dry.message).toContain("local changes are in the way of switching: a");
    expect(current(proj)).toBe("main");
    expect(git(proj, "stash", "list")).toBe("");
  }),
);

it.effect("says how to keep the commits of a detached HEAD, unless a branch has them", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "switch", "-q", "--detach");
    commitFile({ dir: proj, file: "a" });
    const lost = head(proj);
    yield* switchTo(proj, "main");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain(`git branch NAME ${lost}`);
    git(proj, "branch", "kept", lost);
    git(proj, "switch", "-q", "--detach", lost);
    yield* switchTo(proj, "main");
    const after = yield* TestConsole.errorLines;
    expect(after.at(-1)).toContain("switched to branch main");
  }),
);

it.effect("says how to keep a commit made on a detached HEAD while fetching", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("x");
    git(proj, "switch", "-q", "--detach");
    const commit = `git -C '${proj}' commit -q --allow-empty -m late`;
    git(proj, "config", "remote.origin.uploadpack", `${commit}; git-upload-pack`);
    yield* switchTo(proj, "x");
    const lost = git(proj, "rev-parse", "HEAD@{1}");
    expect(git(proj, "log", "-1", "--format=%s", lost)).toBe("late");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain(`git branch NAME ${lost}`);
  }),
);

it.effect.each([
  ["rebase", "x"],
  ["merge", "x"],
  ["cherry-pick", "x"],
  ["bisect", "start"],
] as const)("refuses during an unfinished %s", ([name, argument]) =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "other");
    for (const branch of ["x", "main"]) {
      git(proj, "switch", "-q", ...(branch === "x" ? ["-c"] : []), branch);
      writeFileSync(join(proj, "README"), branch);
      git(proj, "commit", "-q", "-a", "-m", branch);
    }
    // Git fails when it stops at the conflict between main and x.
    yield* Effect.try(() => git(proj, name, argument)).pipe(Effect.ignore);
    const before = git(proj, "status");
    const error = yield* Effect.flip(switchTo(proj, "other"));
    expect(error.message).toContain(`can't switch during an unfinished ${name}`);
    expect(git(proj, "status")).toBe(before);
  }),
);

it.effect("suggests --no-fetch if fetching fails, which uses what was last fetched", () =>
  Effect.gen(function* () {
    const { proj, bare, push } = cloneProject(sandbox.root);
    const commit = push("x");
    git(proj, "fetch", "-q");
    rmSync(bare, { recursive: true });
    const error = yield* Effect.flip(switchTo(proj, "x"));
    expect(error.message).toContain("use --no-fetch to start from the last known origin/x");
    yield* switchTo(proj, "x", { dryRun: true });
    expect(current(proj)).toBe("main");
    const unknown = yield* Effect.flip(switchTo(proj, "zzzzzz", { noFetch: true }));
    expect(unknown.message).toContain("as of the last fetch");
    yield* switchTo(proj, "x", { noFetch: true });
    expect(head(proj)).toBe(commit);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-2)).toMatch(
      /^would create branch x tracking origin\/x at \w+, from .+ ago$/,
    );
  }),
);

it.effect("changes nothing if a branch of origin conflicts with a longer local name", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    git(proj, "branch", "feat/x");
    push("feat");
    const error = yield* Effect.flip(switchTo(proj, "feat"));
    expect(error.message).toContain("refs/heads/feat/x");
    expect(git(proj, "status", "--porcelain")).toBe("");
    expect(current(proj)).toBe("main");
  }),
);

it.effect("makes way for a branch if fetching prunes, and reports the conflict otherwise", () =>
  Effect.gen(function* () {
    const { proj, bare, push } = cloneProject(sandbox.root);
    push("feat");
    git(proj, "fetch", "-q");
    git(bare, "branch", "-D", "feat");
    git(bare, "branch", "feat/x", "main");
    const error = yield* Effect.flip(switchTo(proj, "feat/x"));
    expect(error.message).toContain("can't fetch from origin: git fetch:");
    git(proj, "config", "fetch.prune", "true");
    yield* switchTo(proj, "feat/x");
    expect(current(proj)).toBe("feat/x");
  }),
);

it.effect("doesn't leave a new branch behind if changes are in the way", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("x");
    writeFileSync(join(proj, "x"), "mine");
    const error = yield* Effect.flip(switchTo(proj, "x"));
    expect(error.message).toBe("local changes are in the way of switching: x");
    expect(git(proj, "branch", "--format=%(refname)")).toBe("refs/heads/main");
  }),
);

it.effect("doesn't bring back a branch that was deleted on origin, unless asked", () =>
  Effect.gen(function* () {
    const { proj, bare, push } = cloneProject(sandbox.root);
    push("gone");
    git(proj, "fetch", "-q");
    git(bare, "branch", "-D", "gone");
    const error = yield* Effect.flip(switchTo(proj, "gone"));
    expect(error.message).toContain("gone was deleted on origin; use --no-fetch");
    yield* switchTo(proj, "gone", { noFetch: true });
    expect(current(proj)).toBe("gone");
  }),
);

it.effect("refuses a branch that another worktree is bisecting, also with --dry-run", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    const other = join(root, "other");
    git(proj, "worktree", "add", "-q", "-b", "x", other);
    git(other, "bisect", "start");
    git(other, "switch", "-q", "--detach");
    const error = yield* Effect.flip(switchTo(proj, "x", { dryRun: true }));
    expect(error.message).toBe(`x is in use by an unfinished rebase or bisect at ${other}`);
  }),
);

it.effect("refuses between the commits of a cherry-pick", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "other");
    git(proj, "switch", "-q", "-c", "x");
    for (const content of ["1", "2"]) {
      writeFileSync(join(proj, "README"), content);
      git(proj, "commit", "-q", "-a", "-m", content);
    }
    git(proj, "switch", "-q", "main");
    writeFileSync(join(proj, "README"), "main");
    git(proj, "commit", "-q", "-a", "-m", "main");
    yield* Effect.try(() => git(proj, "cherry-pick", "x~1", "x")).pipe(Effect.ignore);
    git(proj, "commit", "-q", "-a", "-m", "resolved");
    const error = yield* Effect.flip(switchTo(proj, "other", { dryRun: true }));
    expect(error.message).toContain("unfinished cherry-pick or revert");
  }),
);

it.effect("explains a branch of origin that a single-branch clone skips", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { url, push } = cloneProject(root);
    push("theirs");
    const single = join(root, "single");
    git(root, "clone", "-q", "--single-branch", url, single);
    const error = yield* Effect.flip(switchTo(single, "theirs"));
    expect(error.message).toContain("git remote set-branches --add origin theirs");
  }),
);

it.effect("works before the first commit, and without an origin", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { url } = cloneProject(root);
    const empty = join(root, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q", "-b", "main");
    const error = yield* Effect.flip(switchTo(empty, "main"));
    expect(error.message).toContain("main doesn't exist locally, and there is no origin");
    git(empty, "remote", "add", "origin", url);
    yield* switchTo(empty, "main");
    expect(git(empty, "status", "--porcelain")).toBe("");
    expect(git(empty, "log", "--format=%s")).toBe("update README");
  }),
);
