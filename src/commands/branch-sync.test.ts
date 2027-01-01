import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { branchSync } from "./branch-sync";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

const sync = (cwd: string, options: Partial<Parameters<typeof branchSync>[0]> = {}) =>
  Effect.suspend(() => {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return branchSync({ base: false, noFetch: false, dryRun: false, ...options });
  }).pipe(
    Effect.provide(
      Layer.merge(
        GitLayer.pipe(Layer.provideMerge(BunServices.layer)),
        // The default one keeps the environment of the first test.
        ConfigProvider.layer(Effect.sync(() => ConfigProvider.fromEnvRecord({ ...process.env }))),
      ),
    ),
  );

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");
const parents = (dir: string): string => git(dir, "log", "-1", "--format=%P");
/** HEAD, every ref, the index and the state of the files. */
const snapshot = (dir: string) => [
  head(dir),
  git(dir, "for-each-ref", "refs/heads"),
  git(dir, "ls-files", "--stage"),
  git(dir, "status", "--porcelain", "--ignored"),
  git(dir, "diff"),
  git(dir, "stash", "list"),
  existsSync(join(git(dir, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")),
];

const write = (dir: string, file: string, content: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
};
const commit = (dir: string, file: string, content: string): string => {
  write(dir, file, content);
  git(dir, "add", "-f", file);
  git(dir, "commit", "-q", "-m", `write ${file}`);
  return head(dir);
};

/**
 * A clone on branch `x`, which tracks origin, with `pushTo` to commit any content to a branch of
 * origin.
 */
const setUp = () => {
  const { root } = sandbox;
  const project = cloneProject(root);
  const { proj, push } = project;
  const work = join(root, "work", "proj");
  push("x");
  git(proj, "fetch", "-q");
  git(proj, "switch", "-q", "x");
  const pushTo = (branch: string, file: string, content: string): string => {
    git(work, "switch", "-q", branch);
    const pushed = commit(work, file, content);
    git(work, "push", "-q", "origin", branch);
    return pushed;
  };
  return { ...project, root, pushTo };
};

const hook = (dir: string, name: string, script: string): void => {
  const file = join(dir, ".git", "hooks", name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
};

/** Expects a sync to fail without changing anything, with and without `--dry-run`. */
const expectBlocked = Effect.fnUntraced(function* (
  dir: string,
  message: string,
  options: Partial<Parameters<typeof branchSync>[0]> = {},
) {
  const before = snapshot(dir);
  const error = yield* Effect.flip(sync(dir, options));
  expect(error.message).toBe(message);
  expect(snapshot(dir)).toEqual(before);
  const dry = yield* Effect.flip(sync(dir, { ...options, dryRun: true }));
  expect(dry.message).toBe(message);
  expect(snapshot(dir)).toEqual(before);
});

it.effect("does nothing if up to date or only ahead", () =>
  Effect.gen(function* () {
    const { proj } = setUp();
    yield* sync(proj);
    commitFile({ dir: proj, file: "mine" });
    const before = snapshot(proj);
    yield* sync(proj);
    expect(snapshot(proj)).toEqual(before);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      "up to date with origin/x",
      "fetching origin",
      "up to date with origin/x, 1 ahead",
    ]);
  }),
);

it.effect("fast-forwards, and then has nothing left to do", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    const latest = pushTo("x", "a", "1");
    pushTo("main", "b", "1");
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
    const hint = "1 behind origin/main; merge it with: twig branch sync --base";
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      "fast-forwarded 1 commit from origin/x",
      hint,
      "fetching origin",
      "up to date with origin/x",
      hint,
    ]);
  }),
);

it.effect("merges a diverged branch, keeping unrelated changes", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    const mine = commit(proj, "mine", "1");
    const theirs = pushTo("x", "a", "1");
    write(proj, "README", "changed");
    write(proj, "untracked", "1");
    yield* sync(proj);
    expect(parents(proj)).toBe(`${mine} ${theirs}`);
    expect(git(proj, "log", "-1", "--format=%s %an")).toBe(
      "Merge remote-tracking branch 'origin/x' into x Test",
    );
    expect(git(proj, "status", "--porcelain")).toBe("M README\n?? untracked");
    const merged = head(proj);
    yield* sync(proj);
    expect(head(proj)).toBe(merged);
    const progress = yield* TestConsole.errorLines;
    expect(progress[1]).toBe("merged 1 commit from origin/x");
  }),
);

it.effect("changes nothing if there are conflicts, and lists them", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    for (const file of ["README", "x ü"]) {
      commit(proj, file, "mine");
      pushTo("x", file, "theirs");
    }
    write(proj, "untracked", "1");
    yield* expectBlocked(proj, "nothing changed: merging origin/x conflicts in README, x ü");
  }),
);

it.effect.each([["fast-forward"], ["merge"]] as const)(
  "lists every local file in the way of a %s",
  ([kind]) =>
    Effect.gen(function* () {
      const { proj, pushTo } = setUp();
      if (kind === "merge") {
        commit(proj, "mine", "1");
      }
      for (const file of ["README", "x", "new/file"]) {
        pushTo("x", file, "theirs");
      }
      for (const file of ["README", "x", "new/file", "unrelated"]) {
        write(proj, file, "local");
      }
      yield* expectBlocked(
        proj,
        "nothing changed: local changes are in the way of incoming commits: README, x, new/file",
      );
    }),
);

it.effect("refuses to merge with something staged, but fast-forwards", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    write(proj, "staged", "1");
    git(proj, "add", "staged");
    pushTo("x", "a", "1");
    yield* sync(proj);
    expect(git(proj, "status", "--porcelain")).toBe("A  staged");
    git(proj, "commit", "-q", "-m", "mine");
    pushTo("x", "b", "1");
    write(proj, "staged", "2");
    git(proj, "add", "staged");
    yield* expectBlocked(
      proj,
      "nothing changed: can't merge with staged changes; commit or unstage them first",
    );
  }),
);

it.effect.each([
  ["a file", ".env", ".env", ".env"],
  ["a file in an ignored directory", "build/a/b", "build/a/b", "build/a/b"],
  ["a file where a directory is needed", "build/a", "build/a/b", "build/a/b"],
  ["a directory where a file is needed", "build/a", "build", "build"],
] as const)("never overwrites ignored files: %s", ([, ignored, incoming, shown]) =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    write(proj, ".git/info/exclude", ".env\nbuild\n");
    write(proj, ignored, "precious");
    write(proj, "build/other", "1");
    pushTo("x", incoming, "theirs");
    const message = `nothing changed: ignored files are in the way of incoming commits: ${shown}`;
    yield* expectBlocked(proj, message);
    commit(proj, "mine", "1");
    yield* expectBlocked(proj, message);
    expect(readFileSync(join(proj, ignored), "utf8")).toBe("precious");
  }),
);

it.effect("leaves ignored files alone that aren't in the way", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    write(proj, ".git/info/exclude", "build\n");
    write(proj, "build/mine", "1");
    commit(proj, "mine", "1");
    pushTo("x", "build/theirs", "1");
    yield* sync(proj);
    expect(readFileSync(join(proj, "build/mine"), "utf8")).toBe("1");
    expect(existsSync(join(proj, "build/theirs"))).toBe(true);
  }),
);

it.effect("skips a missing upstream, suggesting --base", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    git(proj, "switch", "-q", "--no-track", "-c", "y", "origin/main");
    pushTo("main", "a", "1");
    const before = head(proj);
    yield* sync(proj);
    expect(head(proj)).toBe(before);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "fetching origin",
      "y has no upstream; merge the default branch with: twig branch sync --base",
      "1 behind origin/main",
    ]);
  }),
);

it.effect("skips an upstream that was deleted on origin, pruned or not", () =>
  Effect.gen(function* () {
    const { proj, bare } = setUp();
    git(bare, "branch", "-D", "x");
    const before = head(proj);
    yield* sync(proj);
    git(proj, "config", "fetch.prune", "true");
    yield* sync(proj);
    expect(head(proj)).toBe(before);
    const line =
      "origin/x no longer exists; merge the default branch with: twig branch sync --base, or delete the branch with: twig branch delete x";
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual(["fetching origin", line, "fetching origin", line]);
  }),
);

it.effect.each([
  ["a local branch", ".", "main", "main"],
  ["another remote", "fork", "x", "x of fork"],
] as const)("skips an upstream that is %s", ([, remote, branch, shown]) =>
  Effect.gen(function* () {
    const { proj } = setUp();
    git(proj, "config", "branch.x.remote", remote);
    git(proj, "config", "branch.x.merge", `refs/heads/${branch}`);
    const before = snapshot(proj);
    yield* sync(proj);
    expect(snapshot(proj)).toEqual(before);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toBe(
      `skipped the upstream ${shown}: only branches of origin are supported`,
    );
  }),
);

it.effect("uses an upstream with another name", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    git(proj, "branch", "-q", "-m", "x", "a=b");
    const latest = pushTo("x", "a", "1");
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
    commit(proj, "mine", "1");
    pushTo("x", "b", "1");
    yield* sync(proj);
    const progress = yield* TestConsole.errorLines;
    expect(progress.at(-1)).toBe("merged 1 commit from origin/x");
  }),
);

it.effect("explains an upstream that a single-branch clone skips", () =>
  Effect.gen(function* () {
    const { root, url, proj } = setUp();
    rmSync(proj, { recursive: true });
    git(root, "clone", "-q", "--single-branch", url, proj);
    git(proj, "config", "branch.main.merge", "refs/heads/x");
    const error = yield* Effect.flip(sync(proj));
    expect(error.message).toContain("git remote set-branches --add origin x");
  }),
);

it.effect("merges the upstream and then the default branch with --base", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    const mine = commit(proj, "mine", "1");
    const theirs = pushTo("x", "a", "1");
    const main = pushTo("main", "b", "1");
    yield* sync(proj, { base: true, dryRun: true, noFetch: true });
    yield* sync(proj, { base: true });
    const [first, second] = parents(proj).split(" ");
    expect(second).toBe(main);
    expect(git(proj, "log", "-1", "--format=%P", first ?? "")).toBe(`${mine} ${theirs}`);
    const merged = head(proj);
    yield* sync(proj, { base: true });
    expect(head(proj)).toBe(merged);
    const progress = yield* TestConsole.errorLines;
    expect(progress.slice(2, 6)).toEqual([
      "fetching origin",
      "merged 1 commit from origin/x",
      "merged 1 commit from origin/main",
      "fetching origin",
    ]);
  }),
);

it.effect("doesn't merge the default branch again if the upstream already did", () =>
  Effect.gen(function* () {
    const { root, proj, pushTo } = setUp();
    pushTo("main", "b", "1");
    const work = join(root, "work", "proj");
    git(work, "switch", "-q", "x");
    git(work, "merge", "-q", "--no-edit", "main");
    git(work, "push", "-q", "origin", "x");
    yield* sync(proj, { base: true });
    expect(head(proj)).toBe(head(work));
    const progress = yield* TestConsole.errorLines;
    expect(progress.slice(1)).toEqual([
      "fast-forwarded 2 commits from origin/x",
      "up to date with origin/main, 2 ahead",
    ]);
  }),
);

it.effect("changes nothing if only the second merge conflicts", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    commit(proj, "mine", "1");
    // Only conflicts with what the first merge brings in.
    pushTo("x", "README", "theirs");
    pushTo("main", "README", "main");
    yield* expectBlocked(proj, "nothing changed: merging origin/main conflicts in README", {
      base: true,
    });
  }),
);

it.effect("notices local changes in the way of the first step that the second undoes", () =>
  Effect.gen(function* () {
    const { root, proj, pushTo } = setUp();
    const original = readFileSync(join(proj, "README"), "utf8");
    const changed = pushTo("x", "README", "theirs");
    const work = join(root, "work", "proj");
    git(work, "switch", "-q", "main");
    git(work, "merge", "-q", "--ff-only", changed);
    git(work, "push", "-q", "origin", "main");
    pushTo("main", "README", original);
    write(proj, "README", "local");
    yield* expectBlocked(
      proj,
      "nothing changed: local changes are in the way of incoming commits: README",
      { base: true },
    );
  }),
);

/** Makes `x` contain `main` on origin. */
const mergeMainOnOrigin = (work: string): void => {
  git(work, "switch", "-q", "x");
  git(work, "merge", "-q", "--no-edit", "main");
  git(work, "push", "-q", "origin", "x");
};

it.effect("notices conflicts that aren't about a file, before the first step", () =>
  Effect.gen(function* () {
    const { root, proj, pushTo } = setUp();
    const work = join(root, "work", "proj");
    for (const file of ["1", "2"]) {
      pushTo("main", `d/${file}`, `content of ${file}`);
    }
    mergeMainOnOrigin(work);
    yield* sync(proj);
    pushTo("x", "d/new", "1");
    git(work, "switch", "-q", "main");
    mkdirSync(join(work, "e"));
    mkdirSync(join(work, "f"));
    git(work, "mv", "d/1", "e/1");
    git(work, "mv", "d/2", "f/2");
    git(work, "commit", "-q", "-m", "split");
    git(work, "push", "-q", "origin", "main");
    const before = snapshot(proj);
    const error = yield* Effect.flip(sync(proj, { base: true }));
    expect(error.message).toContain("nothing changed: merging origin/main conflicts in ");
    expect(error.message).toContain("Unclear where to rename d to");
    expect(snapshot(proj)).toEqual(before);
  }),
);

it.effect("checks the second merge with the attributes that the first step brings", () =>
  Effect.gen(function* () {
    const { root, proj, pushTo } = setUp();
    pushTo("main", "log", "base\n");
    mergeMainOnOrigin(join(root, "work", "proj"));
    yield* sync(proj);
    pushTo("x", ".gitattributes", "log merge=union\n");
    pushTo("x", "log", "base\nx\n");
    pushTo("main", "log", "base\nmain\n");
    yield* sync(proj, { base: true });
    expect(readFileSync(join(proj, "log"), "utf8")).toBe("base\nx\nmain\n");
    git(proj, "push", "-q", "origin", "x");
    git(join(root, "work", "proj"), "switch", "-q", "x");
    git(join(root, "work", "proj"), "pull", "-q", "origin", "x");
    // Would merge cleanly without the attribute.
    pushTo("x", ".gitattributes", "log -merge\n");
    pushTo("x", "log", "first\nbase\nx\nmain\n");
    pushTo("main", "log", "base\nmain\nlast\n");
    yield* expectBlocked(proj, "nothing changed: merging origin/main conflicts in log", {
      base: true,
    });
  }),
);

it.effect.each([
  ["a directory", "."],
  ["nothing", "missing"],
] as const)("never replaces an ignored link to %s", ([, target]) =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    write(proj, ".git/info/exclude", "nm\n");
    write(proj, "nm/other", "1");
    symlinkSync(target, join(proj, "nm/link"));
    commit(proj, "mine", "1");
    pushTo("x", "nm/link/f", "theirs");
    yield* expectBlocked(
      proj,
      "nothing changed: ignored files are in the way of incoming commits: nm/link/f",
    );
    expect(lstatSync(join(proj, "nm/link")).isSymbolicLink()).toBe(true);
  }),
);

it.effect("refuses to merge with a submodule staged that git is told to ignore", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    const addLink = (to: string) =>
      git(proj, "update-index", "--add", "--cacheinfo", `160000,${to},sub`);
    write(proj, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
    git(proj, "add", ".gitmodules");
    addLink(git(proj, "rev-parse", "HEAD~1"));
    git(proj, "commit", "-q", "-m", "add submodule");
    addLink(head(proj));
    pushTo("x", "a", "1");
    yield* expectBlocked(
      proj,
      "nothing changed: can't merge with staged changes; commit or unstage them first",
    );
  }),
);

it.effect("doesn't download anything for a dry run in a partial clone", () =>
  Effect.gen(function* () {
    const { root, proj, url, bare, pushTo } = setUp();
    git(bare, "config", "uploadpack.allowFilter", "true");
    rmSync(proj, { recursive: true });
    git(root, "clone", "-q", "--filter=blob:none", "-b", "x", url, proj);
    const latest = pushTo("x", "a", "1");
    git(proj, "fetch", "-q");
    const error = yield* Effect.flip(sync(proj, { dryRun: true }));
    expect(error.message).toContain("can't check this without the network");
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
  }),
);

it.effect("doesn't use a default branch that is gone from origin", () =>
  Effect.gen(function* () {
    const { proj, bare } = setUp();
    git(bare, "branch", "-m", "main", "trunk");
    const error = yield* Effect.flip(sync(proj, { base: true }));
    expect(error.message).toBe(
      "origin/main, the last known default branch, no longer exists; run `git remote set-head origin --auto` first",
    );
  }),
);

it.effect("keeps config from the environment, and ignores merge options of a=b", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    git(proj, "branch", "-q", "-m", "x", "a=b");
    git(proj, "config", "branch.a=b.mergeOptions", "--squash");
    hook(proj, "post-merge", "git config test.value >seen");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "test.value");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "kept");
    const latest = pushTo("x", "a", "1");
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
    expect(readFileSync(join(proj, "seen"), "utf8")).toBe("kept\n");
  }),
);

it.effect("adds nothing with --base on the default branch", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    git(proj, "switch", "-q", "main");
    const latest = pushTo("main", "a", "1");
    yield* sync(proj, { base: true });
    expect(head(proj)).toBe(latest);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual(["fetching origin", "fast-forwarded 1 commit from origin/main"]);
  }),
);

it.effect("isn't affected by the user's merge options", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    git(proj, "config", "merge.ff", "false");
    git(proj, "config", "merge.autoStash", "true");
    git(proj, "config", "branch.x.mergeOptions", "--squash --no-commit -s ours");
    const latest = pushTo("x", "a", "1");
    yield* sync(proj);
    expect(head(proj)).toBe(latest);
    git(proj, "config", "merge.ff", "only");
    const mine = commit(proj, "mine", "1");
    const theirs = pushTo("x", "b", "1");
    yield* sync(proj);
    expect(parents(proj)).toBe(`${mine} ${theirs}`);
    expect(existsSync(join(proj, "b"))).toBe(true);
    pushTo("x", "README", "theirs");
    write(proj, "README", "local");
    yield* expectBlocked(
      proj,
      "nothing changed: local changes are in the way of incoming commits: README",
    );
  }),
);

it.effect("undoes a merge that a hook rejects", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    commit(proj, "mine", "1");
    pushTo("x", "a", "1");
    write(proj, "README", "local");
    hook(proj, "pre-merge-commit", "echo not today; exit 1");
    const before = snapshot(proj);
    const error = yield* Effect.flip(sync(proj));
    expect(error.message).toBe("can't merge origin/x: git merge: not today");
    expect(snapshot(proj)).toEqual(before);
  }),
);

it.effect("says that the first step is done if a hook rejects the second", () =>
  Effect.gen(function* () {
    const { proj, pushTo } = setUp();
    const theirs = pushTo("x", "a", "1");
    pushTo("main", "b", "1");
    hook(proj, "commit-msg", "echo not today; exit 1");
    const error = yield* Effect.flip(sync(proj, { base: true }));
    expect(error.message).toBe(
      "fast-forwarded 1 commit from origin/x\ncan't merge origin/main: git merge: not today",
    );
    expect(head(proj)).toBe(theirs);
    expect(git(proj, "status", "--porcelain")).toBe("");
  }),
);

it.effect("works offline with --dry-run and --no-fetch", () =>
  Effect.gen(function* () {
    const { proj, bare, pushTo } = setUp();
    const latest = pushTo("x", "a", "1");
    pushTo("main", "b", "1");
    git(proj, "fetch", "-q");
    renameSync(bare, `${bare}.gone`);
    const before = snapshot(proj);
    yield* sync(proj, { dryRun: true });
    yield* sync(proj, { base: true, dryRun: true });
    expect(snapshot(proj)).toEqual(before);
    const error = yield* Effect.flip(sync(proj));
    expect(error.message).toContain("use --no-fetch to merge what was last fetched");
    expect(snapshot(proj)).toEqual(before);
    yield* sync(proj, { noFetch: true });
    expect(head(proj)).toBe(latest);
    const hint =
      "1 behind origin/main, as of the last fetch; merge it with: twig branch sync --base";
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "would fast-forward 1 commit from origin/x, as of the last fetch",
      hint,
      "would fast-forward 1 commit from origin/x, as of the last fetch",
      "would merge 1 commit from origin/main, as of the last fetch",
      "fetching origin",
      "fast-forwarded 1 commit from origin/x, as of the last fetch",
      hint,
    ]);
  }),
);

it.effect("runs in a subdirectory of a linked worktree", () =>
  Effect.gen(function* () {
    const { root, proj, pushTo } = setUp();
    git(proj, "switch", "-q", "main");
    const linked = join(root, "linked");
    git(proj, "worktree", "add", "-q", linked, "x");
    const mainBefore = snapshot(proj)[0];
    write(proj, ".git/info/exclude", ".env\n");
    write(linked, "sub/mine", "1");
    write(linked, ".env", "precious");
    commit(linked, "mine", "1");
    pushTo("x", "a", "1");
    yield* sync(join(linked, "sub"));
    expect(existsSync(join(linked, "a"))).toBe(true);
    expect(snapshot(proj)[0]).toBe(mainBefore);
    pushTo("x", ".env", "theirs");
    yield* expectBlocked(
      join(linked, "sub"),
      "nothing changed: ignored files are in the way of incoming commits: .env",
    );
  }),
);

it.effect("refuses without a branch to merge into", () =>
  Effect.gen(function* () {
    const { root, proj, bare } = setUp();
    const inBare = yield* Effect.flip(sync(bare));
    expect(inBare.message).toContain("must be run in a work tree");
    git(proj, "switch", "-q", "--detach");
    const detached = yield* Effect.flip(sync(proj));
    expect(detached.message).toBe("can't sync a detached HEAD; switch to a branch first");
    const empty = join(root, "empty");
    git(root, "init", "-q", "-b", "main", empty);
    const unborn = yield* Effect.flip(sync(empty));
    expect(unborn.message).toBe("can't sync main: it has no commits yet");
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([]);
  }),
);

it.effect.each([
  ["merge", "other"],
  ["rebase", "other"],
  ["cherry-pick", "other"],
  ["revert", "HEAD~1"],
  ["bisect", "start"],
] as const)("refuses during an unfinished %s", ([name, argument]) =>
  Effect.gen(function* () {
    const { proj } = setUp();
    git(proj, "branch", "other");
    commit(proj, "README", "1");
    commit(proj, "README", "2");
    git(proj, "switch", "-q", "other");
    commit(proj, "README", "other");
    git(proj, "switch", "-q", "x");
    // Git fails when it stops at a conflict.
    yield* Effect.try(() => git(proj, name, argument)).pipe(Effect.ignore);
    const before = git(proj, "status");
    const error = yield* Effect.flip(sync(proj));
    expect(error.message).toContain(`can't sync during an unfinished ${name}`);
    expect(git(proj, "status")).toBe(before);
  }),
);

it.effect("needs to know the default branch for --base only", () =>
  Effect.gen(function* () {
    const { proj } = setUp();
    git(proj, "remote", "set-head", "origin", "--delete");
    yield* sync(proj, { dryRun: true });
    const unknown = yield* Effect.flip(sync(proj, { base: true, dryRun: true }));
    expect(unknown.message).toBe(
      "the default branch of origin is unknown; run `git remote set-head origin --auto` first",
    );
    yield* sync(proj, { base: true });
    git(proj, "remote", "remove", "origin");
    const noOrigin = yield* Effect.flip(sync(proj, { base: true }));
    expect(noOrigin.message).toBe("there is no origin to merge from");
  }),
);
