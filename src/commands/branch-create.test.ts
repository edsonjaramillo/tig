import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { branchCreate } from "./branch-create";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const create = (
  cwd: string,
  name: string,
  options: Partial<Parameters<typeof branchCreate>[0]> = {},
) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchCreate({
      name,
      from: undefined,
      noSwitch: false,
      noFetch: false,
      dryRun: false,
      ...options,
    });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const current = (dir: string): string => git(dir, "branch", "--show-current");
const branches = (dir: string): string => git(dir, "branch", "--format=%(refname)");

it.effect("switches to a new branch from the latest default branch, without an upstream", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    const latest = push("main", "more");
    yield* create(proj, "feat/x");
    expect(current(proj)).toBe("feat/x");
    expect(head(proj)).toBe(latest);
    expect(git(proj, "for-each-ref", "--format=%(upstream)", "refs/heads/feat/x")).toBe("");
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      `created branch feat/x from origin/main at ${git(proj, "rev-parse", "--short", "HEAD")}`,
    ]);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
  }),
);

it.effect("only creates it with --no-switch", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    const latest = push("main", "more");
    const before = head(proj);
    yield* create(proj, "x", { noSwitch: true });
    expect(current(proj)).toBe("main");
    expect(head(proj)).toBe(before);
    expect(git(proj, "rev-parse", "x")).toBe(latest);
  }),
);

it.effect("carries uncommitted changes over", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("main", "more");
    writeFileSync(join(proj, "README"), "changed");
    writeFileSync(join(proj, "untracked"), "new");
    yield* create(proj, "x");
    expect(current(proj)).toBe("x");
    expect(git(proj, "status", "--porcelain")).toBe("M README\n?? untracked");
  }),
);

it.effect.each([
  ["untracked", ""],
  ["ignored", "more\nother\n"],
] as const)("lists %s files in the way and changes nothing", ([, exclude]) =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("main", "more");
    push("main", "other");
    writeFileSync(join(proj, ".git", "info", "exclude"), exclude);
    writeFileSync(join(proj, "more"), "mine");
    writeFileSync(join(proj, "other"), "mine");
    const before = head(proj);
    const error = yield* Effect.flip(create(proj, "x"));
    expect(error.message).toBe("local changes are in the way of switching: more, other");
    expect(branches(proj)).toBe("refs/heads/main");
    expect(head(proj)).toBe(before);
    expect(readFileSync(join(proj, "more"), "utf8")).toBe("mine");
  }),
);

it.effect("warns about unpushed commits left behind, unless they are included", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    commitFile({ dir: proj, file: "a" });
    commitFile({ dir: proj, file: "b" });
    const latest = head(proj);
    yield* create(proj, "x", { from: "HEAD" });
    expect(head(proj)).toBe(latest);
    const quiet = yield* TestConsole.errorLines;
    expect(quiet.join("\n")).not.toContain("unpushed");
    git(proj, "switch", "-q", "main");
    yield* create(proj, "y");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toBe(
      "main has 2 unpushed commits that aren't in this branch; use --from HEAD to include them",
    );
  }),
);

it.effect("says how to keep the commits of a detached HEAD", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "switch", "-q", "--detach");
    commitFile({ dir: proj, file: "a" });
    const lost = head(proj);
    yield* create(proj, "x");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain(`git branch NAME ${lost}`);
  }),
);

it.effect("points to switch if the branch exists", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    git(proj, "branch", "mine");
    push("theirs");
    const local = yield* Effect.flip(create(proj, "mine"));
    expect(local.message).toBe(
      "mine already exists locally; switch to it with: twig branch switch mine",
    );
    const remote = yield* Effect.flip(create(proj, "theirs", { from: "main" }));
    expect(remote.message).toContain("theirs already exists on origin; switch to it");
    expect(current(proj)).toBe("main");
  }),
);

it.effect("notices a branch of origin that a single-branch clone skips", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { url, push } = cloneProject(root);
    push("theirs");
    const single = join(root, "single");
    git(root, "clone", "-q", "--single-branch", url, single);
    const error = yield* Effect.flip(create(single, "theirs"));
    expect(error.message).toContain("git remote set-branches --add origin theirs");
    yield* create(single, "new");
    expect(current(single)).toBe("new");
  }),
);

it.effect("isn't confused by a tag with the same name", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    git(proj, "tag", "x");
    const latest = push("main", "more");
    yield* create(proj, "x");
    expect(current(proj)).toBe("x");
    expect(head(proj)).toBe(latest);
  }),
);

it.effect("refuses a name that differs only in case, also from a packed branch", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    git(proj, "branch", "topic");
    push("theirs");
    git(proj, "fetch", "-q");
    git(proj, "config", "core.ignoreCase", "true");
    for (const packed of [false, true]) {
      if (packed) {
        git(proj, "pack-refs", "--all");
      }
      const local = yield* Effect.flip(create(proj, "TOPIC"));
      expect(local.message).toBe("TOPIC differs only in case from the existing branch topic");
      const remote = yield* Effect.flip(create(proj, "THEIRS"));
      expect(remote.message).toContain("differs only in case from the existing branch theirs");
    }
  }),
);

it.effect("changes nothing if the name conflicts with a longer one", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    git(proj, "branch", "feat/x");
    push("main", "more");
    const error = yield* Effect.flip(create(proj, "feat"));
    expect(error.message).toContain("refs/heads/feat/x");
    expect(git(proj, "status", "--porcelain")).toBe("");
    expect(current(proj)).toBe("main");
  }),
);

it.effect("reuses the name of a branch that was deleted on origin", () =>
  Effect.gen(function* () {
    const { proj, bare, push } = cloneProject(sandbox.root);
    push("gone");
    git(proj, "fetch", "-q");
    git(bare, "branch", "-D", "gone");
    yield* create(proj, "gone");
    expect(head(proj)).toBe(git(proj, "rev-parse", "origin/main"));
  }),
);

it.effect("needs --from without an origin", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "remote", "remove", "origin");
    const error = yield* Effect.flip(create(proj, "x"));
    expect(error.message).toContain("pass a starting point with --from");
    yield* create(proj, "x", { from: "main" });
    expect(current(proj)).toBe("x");
  }),
);

it.effect("works before the first commit", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { url } = cloneProject(root);
    const empty = join(root, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q", "-b", "main");
    const error = yield* Effect.flip(create(empty, "x", { from: "HEAD" }));
    expect(error.message).toContain("can't find a commit named HEAD");
    git(empty, "remote", "add", "origin", url);
    yield* create(empty, "x");
    expect(current(empty)).toBe("x");
    expect(existsSync(join(empty, "README"))).toBe(true);
  }),
);

it.effect("creates nothing if fetching fails, and works offline", () =>
  Effect.gen(function* () {
    const { proj, bare } = cloneProject(sandbox.root);
    rmSync(bare, { recursive: true });
    const error = yield* Effect.flip(create(proj, "x"));
    expect(error.message).toContain("use --no-fetch to start from the last known origin/main");
    yield* create(proj, "x", { dryRun: true });
    expect(branches(proj)).toBe("refs/heads/main");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toMatch(
      /^would create branch x from origin\/main at \w+, from .+ ago$/,
    );
    yield* create(proj, "x", { noFetch: true });
    expect(current(proj)).toBe("x");
  }),
);

it.effect("notices conflicts with --dry-run", () =>
  Effect.gen(function* () {
    const { proj, push } = cloneProject(sandbox.root);
    push("main", "more");
    git(proj, "fetch", "-q");
    writeFileSync(join(proj, "more"), "mine");
    const error = yield* Effect.flip(create(proj, "x", { dryRun: true }));
    expect(error.message).toBe("local changes are in the way of switching: more");
  }),
);

it.effect("ignores touched files with --dry-run", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    git(proj, "branch", "old");
    writeFileSync(join(proj, "README"), "changed");
    git(proj, "commit", "-q", "-a", "-m", "change");
    utimesSync(join(proj, "README"), 1, 1);
    yield* create(proj, "x", { from: "old", dryRun: true });
    const progress = yield* TestConsole.errorLines;
    expect(progress[0]).toContain("would create branch x");
  }),
);

it.effect("reports a failing hook after switching", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    const hooks = join(proj, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\nprintf '\\tat broken' >&2\nexit 1\n");
    chmodSync(join(hooks, "post-checkout"), 0o755);
    yield* create(proj, "x");
    expect(current(proj)).toBe("x");
    const progress = yield* TestConsole.errorLines;
    expect(progress.join("\n")).toMatch(/post-checkout hook failed: git switch: .*broken/s);
    expect(progress.at(-1)).toContain("created branch x");
  }),
);
