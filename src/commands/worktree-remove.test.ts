import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, commitFile, createRemote, git, gitSandbox } from "../testing/git";
import { worktreeRemove } from "./worktree-remove";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const remove = (
  cwd: string,
  target: string,
  options: Partial<Parameters<typeof worktreeRemove>[0]> = {},
) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return worktreeRemove({
      target,
      force: false,
      deleteBranch: false,
      dryRun: false,
      ...options,
    });
  }).pipe(Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))));

/** Clones a remote to `<root>/proj`, with a worktree for the new branch `feat/x` at `<root>/x`. */
const setup = () => {
  const { root } = sandbox;
  const { url, bare } = createRemote({ root, name: "proj" });
  const proj = join(root, "proj");
  cloneRemote({ bare, dir: proj });
  const dir = join(root, "x");
  git(proj, "worktree", "add", "-q", "--no-track", "-b", "feat/x", dir, "origin/main");
  /** Adds a worktree without a branch at `<root>/<name>`. */
  const addDetached = (name: string): string => {
    const path = join(root, name);
    git(proj, "worktree", "add", "-q", "--detach", path);
    return path;
  };
  return { root, url, proj, dir, addDetached };
};

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const hasBranch = (dir: string, branch: string): boolean =>
  git(dir, "branch", "--list", branch) !== "";
const isRegistered = (dir: string, path: string): boolean =>
  git(dir, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${path}`);

/** Ignores `node_modules` and `*.log` in every worktree. */
const ignoreFiles = (proj: string): void =>
  writeFileSync(join(proj, ".git", "info", "exclude"), "node_modules\n*.log\n");

it.effect("removes a worktree by branch, keeping the branch", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    yield* remove(proj, "feat/x");
    expect(existsSync(dir)).toBe(false);
    expect(isRegistered(proj, dir)).toBe(false);
    expect(hasBranch(proj, "feat/x")).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([proj]);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([`removed ${dir}`]);
  }),
);

it.effect("removes a worktree by path, through a symlink", () =>
  Effect.gen(function* () {
    const { root, proj, dir, addDetached } = setup();
    yield* remove(proj, "../x");
    expect(existsSync(dir)).toBe(false);
    const detached = addDetached("d");
    symlinkSync(root, join(root, "link"));
    yield* remove(proj, join(root, "link", "d"));
    expect(existsSync(detached)).toBe(false);
  }),
);

it.effect("removes the current worktree from a subdirectory", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    mkdirSync(join(dir, "sub"));
    yield* remove(join(dir, "sub"), ".");
    expect(existsSync(dir)).toBe(false);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([proj]);
  }),
);

it.effect.each([
  ["an unknown branch", "nope", "no worktree has a branch nope"],
  ["a directory inside a worktree", "../x/sub", "no worktree"],
  ["an empty argument", "", "is empty"],
  ["the main worktree by branch", "main", "it is the main worktree"],
  ["the main worktree by path", ".", "it is the main worktree"],
] as const)("refuses %s, even with --force", ([, target, message]) =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    mkdirSync(join(dir, "sub"));
    const error = yield* Effect.flip(remove(proj, target, { force: true }));
    expect(error.message).toContain(message);
    expect(existsSync(dir)).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
  }),
);

it.effect("refuses a branch that is also the path of another worktree", () =>
  Effect.gen(function* () {
    const { proj, dir, addDetached } = setup();
    const other = addDetached("proj/feat/x");
    const error = yield* Effect.flip(remove(proj, "feat/x", { force: true }));
    expect(error.message).toContain("feat/x matches several worktrees");
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(other)).toBe(true);
    yield* remove(proj, dir);
    expect(existsSync(dir)).toBe(false);
  }),
);

/** Stops a rebase of the last commit before it starts, leaving a clean worktree. */
const pauseRebase = (dir: string, ...flags: ReadonlyArray<string>): void => {
  vi.stubEnv("GIT_SEQUENCE_EDITOR", "echo break >");
  git(dir, "rebase", "-q", "-i", ...flags, "HEAD~1");
};

interface Place {
  readonly dir: string;
  readonly url: string;
}

/** Each makes a problem in the worktree at `dir`. */
const PROBLEMS = {
  modified: ({ dir }: Place) => writeFileSync(join(dir, "README"), "changed"),
  untracked: ({ dir }: Place) => writeFileSync(join(dir, "new"), ""),
  hidden: ({ dir }: Place) => {
    git(dir, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(dir, "new"), "");
  },
  submodule: ({ dir, url }: Place) => {
    git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", url, "sub");
    git(dir, "commit", "-q", "-m", "add submodule");
  },
  detached: ({ dir }: Place) => {
    git(dir, "switch", "-q", "--detach");
    commitFile({ dir, file: "more" });
  },
  unwatched: ({ dir }: Place) => {
    git(dir, "update-index", "--skip-worktree", "README");
    writeFileSync(join(dir, "README"), "changed");
  },
  assumed: ({ dir }: Place) => {
    git(dir, "update-index", "--assume-unchanged", "README");
    writeFileSync(join(dir, "README"), "changed");
  },
  autostash: ({ dir }: Place) => {
    commitFile({ dir, file: "more" });
    writeFileSync(join(dir, "README"), "changed");
    pauseRebase(dir, "--autostash");
  },
  bisect: ({ dir }: Place) => {
    commitFile({ dir, file: "a" });
    commitFile({ dir, file: "b" });
    git(dir, "switch", "-q", "--detach");
    commitFile({ dir, file: "more" });
    git(dir, "bisect", "start", "HEAD", "origin/main");
  },
};

it.effect.each([
  ["modified", "it has uncommitted changes"],
  ["untracked", "it has untracked files"],
  ["hidden", "it has untracked files"],
  ["submodule", "it contains submodules"],
  ["detached", "commits on no branch or tag"],
  ["unwatched", "assume-unchanged: README"],
  ["assumed", "assume-unchanged: README"],
  ["autostash", "an unfinished rebase"],
  ["bisect", "an unfinished rebase, merge or bisect"],
] as const)("needs --force for a worktree with a problem: %s", ([problem, message]) =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS[problem]({ dir, url });
    const error = yield* Effect.flip(remove(proj, dir));
    expect(error.message).toContain(message);
    expect(error.message).toContain("use --force");
    expect(existsSync(dir)).toBe(true);
    yield* remove(proj, dir, { force: true });
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("refuses a locked worktree, even with --force", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    git(proj, "worktree", "lock", dir);
    const plain = yield* Effect.flip(remove(proj, "feat/x", { force: true }));
    expect(plain.message).toContain(`it is locked; run \`git worktree unlock ${dir}\``);
    git(proj, "worktree", "unlock", dir);
    git(proj, "worktree", "lock", "--reason", "on a\nUSB stick", dir);
    const explained = yield* Effect.flip(remove(proj, "feat/x"));
    expect(explained.message).toContain("it is locked (on a USB stick)");
    expect(explained.message).not.toContain("--force");
    expect(existsSync(dir)).toBe(true);
  }),
);

it.effect("refuses to delete another worktree nested inside, unless that is gone", () =>
  Effect.gen(function* () {
    const { proj, dir, addDetached } = setup();
    ignoreFiles(proj);
    const nested = addDetached("x/node_modules/nested");
    const error = yield* Effect.flip(remove(proj, "feat/x", { force: true }));
    expect(error.message).toContain(`another worktree is inside it: ${nested}`);
    expect(existsSync(nested)).toBe(true);
    rmSync(nested, { recursive: true });
    yield* remove(proj, "feat/x");
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("refuses a directory that lost its .git file", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    rmSync(join(dir, ".git"));
    const error = yield* Effect.flip(remove(proj, "feat/x", { force: true }));
    expect(error.message).toContain("git worktree repair");
    git(proj, "worktree", "repair");
    yield* remove(proj, "feat/x");
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("reports every problem at once", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.detached({ dir, url });
    PROBLEMS.modified({ dir, url });
    PROBLEMS.untracked({ dir, url });
    git(proj, "worktree", "lock", dir);
    const error = yield* Effect.flip(remove(proj, dir, { deleteBranch: true }));
    for (const part of ["locked", "uncommitted", "untracked", "no branch or tag", "no branch to"]) {
      expect(error.message).toContain(part);
    }
    // It wouldn't be enough.
    expect(error.message).not.toContain("--force");
  }),
);

it.effect("prints how to keep the commits of a detached HEAD", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.detached({ dir, url });
    const commit = head(dir);
    yield* remove(proj, dir, { force: true });
    const progress = yield* TestConsole.errorLines;
    const hash = /git branch NAME (\w+)/.exec(progress.join("\n"))?.[1] ?? "";
    expect(git(proj, "rev-parse", hash)).toBe(commit);
  }),
);

it.effect("prints how to keep the changes that a rebase stashed", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.autostash({ dir, url });
    yield* remove(proj, dir, { force: true });
    const progress = yield* TestConsole.errorLines;
    const hash = /git branch NAME (\w+)/.exec(progress.join("\n"))?.[1] ?? "";
    expect(git(proj, "show", `${hash}:README`)).toBe("changed");
  }),
);

it.effect("finds a worktree in the middle of a rebase only by path", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    commitFile({ dir, file: "more" });
    pauseRebase(dir);
    const error = yield* Effect.flip(remove(proj, "feat/x"));
    expect(error.message).toContain("no worktree has a branch feat/x");
    yield* remove(proj, dir);
    expect(existsSync(dir)).toBe(false);
    expect(hasBranch(proj, "feat/x")).toBe(true);
  }),
);

it.effect("still prints how to keep detached commits if removing fails", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.detached({ dir, url });
    mkdirSync(join(dir, "sub"));
    commitFile({ dir, file: "sub/a" });
    const commit = head(dir);
    chmodSync(join(dir, "sub"), 0o555);
    const error = yield* Effect.flip(remove(proj, dir, { force: true }));
    chmodSync(join(dir, "sub"), 0o755);
    expect(error.message).toContain(`git branch NAME ${commit}`);
  }),
);

it.effect("allows the missing files of a sparse checkout", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    mkdirSync(join(dir, "sub"));
    commitFile({ dir, file: "sub/a" });
    git(dir, "sparse-checkout", "set", "other");
    expect(existsSync(join(dir, "sub"))).toBe(false);
    yield* remove(proj, "feat/x");
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("removes a detached HEAD at a commit that only a tag has", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.detached({ dir, url });
    git(dir, "tag", "v1");
    yield* remove(proj, dir);
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("removes ignored files, and mentions them", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    ignoreFiles(proj);
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "a"), "");
    for (const name of ["1", "2", "3", "4", "5"]) {
      writeFileSync(join(dir, `${name}.log`), "");
    }
    yield* remove(proj, "feat/x", { dryRun: true });
    yield* remove(proj, "feat/x");
    const [planned, done] = yield* TestConsole.errorLines;
    expect(planned).toContain("node_modules/");
    expect(planned).not.toContain("more");
    expect(done).toMatch(/, including ignored files: .+ and 1 more$/);
    expect(existsSync(dir)).toBe(false);
  }),
);

it.effect("clears only the registration of the worktree that is gone", () =>
  Effect.gen(function* () {
    const { root, proj, dir, addDetached } = setup();
    const other = addDetached("other");
    rmSync(dir, { recursive: true });
    rmSync(other, { recursive: true });
    symlinkSync(root, join(root, "link"));
    yield* remove(proj, join(root, "link", "x"), { deleteBranch: true });
    expect(isRegistered(proj, dir)).toBe(false);
    expect(hasBranch(proj, "feat/x")).toBe(false);
    expect(isRegistered(proj, other)).toBe(true);
    const progress = yield* TestConsole.errorLines;
    expect(progress[0]).toBe(`removed ${dir}, which was already gone`);
  }),
);

it.effect("still protects detached commits if the directory is gone", () =>
  Effect.gen(function* () {
    const { proj, dir, url } = setup();
    PROBLEMS.detached({ dir, url });
    rmSync(dir, { recursive: true });
    const error = yield* Effect.flip(remove(proj, dir));
    expect(error.message).toContain("commits on no branch or tag");
    expect(isRegistered(proj, dir)).toBe(true);
  }),
);

it.effect("deletes a new branch without commits of its own", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    const commit = head(dir);
    const hash = git(dir, "rev-parse", "--short", "HEAD");
    yield* remove(proj, "feat/x", { deleteBranch: true });
    expect(hasBranch(proj, "feat/x")).toBe(false);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([proj]);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      `removed ${dir}`,
      `deleted branch feat/x at ${hash}; restore it with: git branch feat/x ${hash}`,
    ]);
    git(proj, "branch", "feat/x", hash);
    expect(git(proj, "rev-parse", "feat/x")).toBe(commit);
  }),
);

it.effect("deletes a pushed branch only locally", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    commitFile({ dir, file: "new" });
    git(dir, "push", "-q", "-u", "origin", "feat/x");
    yield* remove(proj, "feat/x", { deleteBranch: true });
    expect(hasBranch(proj, "feat/x")).toBe(false);
    expect(git(proj, "ls-remote", "origin", "refs/heads/feat/x")).not.toBe("");
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain("origin/feat/x is not deleted");
  }),
);

it.effect("needs --force to delete unpushed commits, and refuses before removing anything", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    commitFile({ dir, file: "new" });
    const error = yield* Effect.flip(remove(proj, "feat/x", { deleteBranch: true }));
    expect(error.message).toContain("feat/x has commits that are on no other branch or tag");
    expect(existsSync(dir)).toBe(true);
    expect(hasBranch(proj, "feat/x")).toBe(true);
    yield* remove(proj, "feat/x", { deleteBranch: true, force: true });
    expect(existsSync(dir)).toBe(false);
    expect(hasBranch(proj, "feat/x")).toBe(false);
  }),
);

it.effect(
  "deletes a squash-merged branch once origin's is pruned, unless it has later commits",
  () =>
    Effect.gen(function* () {
      const { proj, dir } = setup();
      commitFile({ dir, file: "new" });
      git(dir, "push", "-q", "origin", "feat/x");
      git(proj, "merge", "-q", "--squash", "feat/x");
      git(proj, "commit", "-q", "-m", "squashed");
      yield* remove(proj, "feat/x", { deleteBranch: true, dryRun: true });
      git(proj, "push", "-q", "origin", "main", ":feat/x");
      const merged = head(dir);
      commitFile({ dir, file: "later" });
      const error = yield* Effect.flip(remove(proj, "feat/x", { deleteBranch: true }));
      expect(error.message).toContain("on no other branch or tag");
      expect(existsSync(dir)).toBe(true);
      git(dir, "reset", "-q", "--hard", merged);
      yield* remove(proj, "feat/x", { deleteBranch: true });
      expect(existsSync(dir)).toBe(false);
      expect(hasBranch(proj, "feat/x")).toBe(false);
    }),
);

it.effect("never deletes the default branch or one checked out elsewhere", () =>
  Effect.gen(function* () {
    const { root, proj, dir } = setup();
    git(proj, "switch", "-q", "-c", "other");
    git(proj, "worktree", "add", "-q", join(root, "m"), "main");
    const options = { deleteBranch: true, force: true };
    const isDefault = yield* Effect.flip(remove(proj, "main", options));
    expect(isDefault.message).toContain("main is the default branch of origin");
    git(proj, "worktree", "add", "-q", "--force", join(root, "x2"), "feat/x");
    const isElsewhere = yield* Effect.flip(remove(proj, dir, options));
    expect(isElsewhere.message).toContain(`feat/x is also checked out at ${root}/x2`);
    const isUnclear = yield* Effect.flip(remove(proj, "feat/x"));
    expect(isUnclear.message).toContain("feat/x matches several worktrees");
    commitFile({ dir: join(root, "x2"), file: "more" });
    pauseRebase(join(root, "x2"));
    const isRebased = yield* Effect.flip(remove(proj, "feat/x", options));
    expect(isRebased.message).toContain(`feat/x is also checked out at ${root}/x2`);
    expect(existsSync(dir)).toBe(true);
    expect(hasBranch(proj, "main")).toBe(true);
  }),
);

it.effect("removes a worktree whose branch has no commits yet", () =>
  Effect.gen(function* () {
    const { root, proj } = setup();
    const dir = join(root, "o");
    git(proj, "worktree", "add", "-q", "--orphan", "-b", "empty", dir);
    yield* remove(proj, "empty", { deleteBranch: true });
    expect(existsSync(dir)).toBe(false);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([`removed ${dir}`]);
  }),
);

it.effect("reports a branch that can't be deleted after removing the worktree", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    writeFileSync(join(proj, ".git", "refs", "heads", "feat", "x.lock"), "");
    const error = yield* Effect.flip(remove(proj, "feat/x", { deleteBranch: true }));
    expect(error._tag).toBe("AlreadyReported");
    expect(existsSync(dir)).toBe(false);
    expect(hasBranch(proj, "feat/x")).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([proj]);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toContain("the worktree is gone, but branch feat/x remains: git ");
  }),
);

it.effect("keeps the branch and says what is left if removing fails", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    mkdirSync(join(dir, "sub"));
    commitFile({ dir, file: "sub/a" });
    git(dir, "push", "-q", "origin", "feat/x");
    chmodSync(join(dir, "sub"), 0o555);
    const error = yield* Effect.flip(remove(proj, "feat/x", { deleteBranch: true }));
    chmodSync(join(dir, "sub"), 0o755);
    expect(error.message).toContain(`still there: the directory ${dir}, `);
    expect(error.message).toContain("the branch feat/x");
    expect(hasBranch(proj, "feat/x")).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
  }),
);

it.effect("changes nothing with --dry-run", () =>
  Effect.gen(function* () {
    const { proj, dir } = setup();
    yield* remove(proj, "feat/x", { deleteBranch: true, dryRun: true });
    expect(existsSync(dir)).toBe(true);
    expect(isRegistered(proj, dir)).toBe(true);
    expect(hasBranch(proj, "feat/x")).toBe(true);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      `would remove ${dir}`,
      expect.stringMatching(/^would delete branch feat\/x at \w+$/),
    ]);
  }),
);
