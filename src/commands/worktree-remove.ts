import { Console, Effect, FileSystem, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import { AlreadyReported, CommandError } from "./failure";

interface Options {
  /** A branch, or the root of a worktree; `.` is the current one, from anywhere inside it. */
  readonly target: string;
  readonly force: boolean;
  readonly deleteBranch: boolean;
  readonly dryRun: boolean;
}

interface Problem {
  readonly message: string;
  /** Whether `--force` overrides it. */
  readonly canForce: boolean;
}

/** How many files to name, except that `--dry-run` lists every ignored one. */
const MAX_FILES = 5;

const blocker = (message: string): Problem => ({ message, canForce: false });
const forceable = (message: string): Problem => ({ message, canForce: true });

const listFiles = (files: ReadonlyArray<string>, max: number): string => {
  const more = files.length - max;
  return `${files.slice(0, max).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

/** Resolves symlinks, also in the path to something that doesn't exist. */
const realPath = Effect.fnUntraced(function* (absolute: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const missing: Array<string> = [];
  let current = absolute;
  while (true) {
    const found = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => undefined));
    if (found !== undefined) {
      return path.join(found, ...missing);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return absolute;
    }
    missing.unshift(path.basename(current));
    current = parent;
  }
});

/** Every worktree of the repo, with its real path, and the main one apart. */
const listWorktrees = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  const [first, ...rest] = yield* git.worktrees(dir);
  const main = yield* git.mainWorktree(dir);
  const linked = yield* Effect.forEach(
    rest,
    (worktree) => realPath(worktree.path).pipe(Effect.map((real) => ({ ...worktree, real }))),
    { concurrency: 1 },
  );
  return { main: { path: main, real: yield* realPath(main), branch: first?.branch }, linked };
});

type Worktrees = Effect.Success<ReturnType<typeof listWorktrees>>;
type Linked = Worktrees["linked"][number];

/** Finds the linked worktree that `target` stands for. */
const findTarget = Effect.fnUntraced(function* (
  dir: string,
  target: string,
  { main, linked }: Worktrees,
) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const home = yield* envVar("HOME");
  if (target === "") {
    // It would resolve to the current directory, probably because a shell variable is unset.
    return yield* CommandError.make({ message: "the branch or directory is empty" });
  }
  const directory =
    target === "."
      ? yield* git.topLevel(dir).pipe(Effect.orElseSucceed(() => dir))
      : path.resolve(dir, target);
  const real = yield* realPath(directory);
  const isMatch = (worktree: { readonly branch: string | undefined; readonly real: string }) =>
    worktree.branch === target || worktree.real === real;
  const found = linked.filter(isMatch);
  const matches = [...(isMatch(main) ? [main] : []), ...found];
  if (matches.length > 1) {
    const paths = matches.map((worktree) => tildePath({ path: worktree.path, home }));
    return yield* CommandError.make({
      message: `${target} matches several worktrees: ${paths.join(", ")}; pass the full path of one`,
    });
  }
  if (matches.length === 0) {
    return yield* CommandError.make({
      message: `no worktree has a branch ${target} checked out or is at ${tildePath({ path: directory, home })}; see \`git worktree list\``,
    });
  }
  const [match] = found;
  if (match === undefined) {
    return yield* CommandError.make({
      message: `can't remove ${tildePath({ path: main.path, home })}: it is the main worktree`,
    });
  }
  return match;
});

/** Reads files that git keeps about the worktree at `dir`, leaving out missing ones. */
const readGitFiles = Effect.fnUntraced(function* (dir: string, names: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = yield* (yield* Git).gitDir(dir);
  const contents = yield* Effect.forEach(
    names,
    (name) => fs.readFileString(path.join(gitDir, name)).pipe(Effect.orElseSucceed(() => "")),
    { concurrency: 1 },
  );
  return contents.map((content) => content.trim()).filter((content) => content !== "");
});

/**
 * Commits on no branch or tag that only an unfinished rebase, merge or bisect in the worktree at
 * `dir` remembers: where it started, and the changes it stashed.
 */
const findSavedCommits = Effect.fnUntraced(function* (main: string, dir: string) {
  const git = yield* Git;
  const saved = yield* readGitFiles(dir, [
    "rebase-merge/autostash",
    "rebase-merge/orig-head",
    "rebase-apply/autostash",
    "rebase-apply/orig-head",
    "MERGE_AUTOSTASH",
    // The name of a branch, or a hash.
    "BISECT_START",
  ]);
  const commits = yield* Effect.forEach(saved, (revision) => git.resolveCommit(main, revision), {
    concurrency: 1,
  });
  return yield* Effect.filter(
    [...new Set(commits.filter((commit) => commit !== undefined))],
    (commit) => git.hasUnreachableCommits(main, commit),
  );
});

/** Whether the worktree at `dir` is rebasing or bisecting `branch`, which detaches HEAD. */
const isBusyWith = Effect.fnUntraced(function* (dir: string, branch: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(dir, ".git")))) {
    return false;
  }
  const names = yield* readGitFiles(dir, [
    "rebase-merge/head-name",
    "rebase-apply/head-name",
    "BISECT_START",
  ]);
  return names.includes(branch) || names.includes(`refs/heads/${branch}`);
});

/** Problems with deleting the files of a worktree, which must exist. */
const checkFiles = Effect.fnUntraced(function* (target: Linked, { main, linked }: Worktrees) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  const home = yield* envVar("HOME");
  // Without it, git would look at whatever repo the directory is in.
  if (!(yield* fs.exists(path.join(target.path, ".git")))) {
    return [
      blocker("its .git file is missing; run `git worktree repair`, or delete the directory first"),
    ];
  }
  const inside = [main, ...linked].filter(({ real }) =>
    real.startsWith(`${target.real}${path.sep}`),
  );
  // Nothing is lost if only the registration of a nested one is left.
  const nested = yield* Effect.filter(inside, (worktree) => fs.exists(worktree.path));
  const { dirty, untracked } = yield* git.changes(target.path);
  const marked = yield* git.unwatchedFiles(target.path);
  // In a sparse checkout most of these don't exist.
  const unwatched = yield* Effect.filter(
    marked,
    (file) => fs.exists(path.join(target.path, file)),
    { concurrency: 32 },
  );
  return [
    ...nested.map((worktree) =>
      blocker(`another worktree is inside it: ${tildePath({ path: worktree.path, home })}`),
    ),
    ...(dirty ? [forceable("it has uncommitted changes")] : []),
    ...(untracked > 0 ? [forceable("it has untracked files")] : []),
    ...(unwatched.length > 0
      ? [
          forceable(
            `changes may be hidden in files marked skip-worktree or assume-unchanged: ${listFiles(unwatched, MAX_FILES)}`,
          ),
        ]
      : []),
    ...((yield* git.hasSubmodules(target.path))
      ? [forceable("it contains submodules, which may have unpushed commits")]
      : []),
  ];
});

/** Problems with deleting the branch of a worktree. */
const checkBranch = Effect.fnUntraced(function* (target: Linked, { main, linked }: Worktrees) {
  const git = yield* Git;
  const home = yield* envVar("HOME");
  const { branch, head } = target;
  if (branch === undefined) {
    return [blocker("it has no branch to delete, because HEAD is detached")];
  }
  const others = yield* Effect.filter([main, ...linked], (worktree) =>
    worktree === target || worktree.branch !== undefined
      ? Effect.succeed(worktree !== target && worktree.branch === branch)
      : isBusyWith(worktree.path, branch),
  );
  return [
    ...((yield* git.originHead(main.path)) === branch
      ? [blocker(`${branch} is the default branch of origin, which can't be deleted`)]
      : []),
    ...others.map(({ path }) =>
      blocker(`${branch} is also checked out at ${tildePath({ path, home })}`),
    ),
    ...(head !== undefined && (yield* git.hasUnreachableCommits(main.path, head, branch))
      ? [forceable(`${branch} has commits that are on no other branch or tag`)]
      : []),
  ];
});

/** Fails with every problem that `--force`, if given, doesn't override. */
const rejectProblems = Effect.fnUntraced(function* (
  shown: string,
  problems: ReadonlyArray<Problem>,
  force: boolean,
) {
  const blocking = problems.filter(({ canForce }) => !(force && canForce));
  if (blocking.length === 0) {
    return;
  }
  const messages = blocking.map(({ message }) => message);
  const list = messages.length === 1 ? ` ${messages.join("")}` : `\n- ${messages.join("\n- ")}`;
  const hint = blocking.every(({ canForce }) => canForce)
    ? "\nuse --force to remove it anyway"
    : "";
  return yield* CommandError.make({ message: `can't remove ${shown}:${list}${hint}` });
});

/** Says what a failed `git worktree remove` left, which may be only a part. */
const describeLeftovers = Effect.fnUntraced(function* (main: string, target: Linked) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git;
  const home = yield* envVar("HOME");
  const hasDirectory = yield* fs.exists(target.path);
  const isRegistered = (yield* git.worktrees(main)).some(({ path }) => path === target.path);
  const left = [
    ...(hasDirectory ? [`the directory ${tildePath({ path: target.path, home })}`] : []),
    ...(isRegistered ? ["its registration as a worktree"] : []),
    ...(target.branch === undefined ? [] : [`the branch ${target.branch}`]),
  ];
  return left.length === 0 ? "" : `\nstill there: ${left.join(", ")}`;
});

/** Removes a linked worktree. Prints only the path of the main one to stdout. */
export const worktreeRemove = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  const home = yield* envVar("HOME");
  const { force, dryRun } = options;

  const dir = path.resolve(".");
  const worktrees = yield* listWorktrees(dir);
  // Git has to run here, because the current directory may be the one that gets deleted.
  const main = worktrees.main.path;
  const target = yield* findTarget(dir, options.target, worktrees);
  const { branch, head } = target;
  const shown = tildePath({ path: target.path, home });

  const exists = yield* fs.exists(target.path);
  const losesDetached =
    branch === undefined && head !== undefined && (yield* git.hasUnreachableCommits(main, head));
  const isIntact = yield* fs.exists(path.join(target.path, ".git"));
  const saved = isIntact ? yield* findSavedCommits(main, target.path) : [];
  const reason = target.locked?.replaceAll(/\s+/g, " ") ?? "";
  const problems = [
    ...(target.locked === undefined
      ? []
      : [
          blocker(
            `it is locked${reason === "" ? "" : ` (${reason})`}; run \`git worktree unlock ${shellPath({ path: target.path, home })}\` first`,
          ),
        ]),
    ...(exists ? yield* checkFiles(target, worktrees) : []),
    ...(losesDetached ? [forceable("HEAD is detached, with commits on no branch or tag")] : []),
    ...(saved.length > 0
      ? [forceable("an unfinished rebase, merge or bisect has commits on no branch or tag")]
      : []),
    ...(options.deleteBranch ? yield* checkBranch(target, worktrees) : []),
  ];
  yield* rejectProblems(shown, problems, force);

  const ignored = exists ? yield* git.ignoredFiles(target.path) : [];
  const hash = head === undefined ? "" : (yield* git.describeCommit(main, head)).hash;
  const orphans = [...new Set([...(losesDetached ? [head] : []), ...saved])];
  const orphaned = orphans
    .map((commit) => `\non no branch or tag; keep it with: git branch NAME ${commit}`)
    .join("");
  const including =
    ignored.length === 0
      ? ""
      : `, including ignored files: ${listFiles(ignored, dryRun ? ignored.length : MAX_FILES)}`;
  const removed = `${shown}${exists ? "" : ", which was already gone"}${including}${orphaned}`;
  // A branch without commits doesn't exist yet, so it goes away with the worktree.
  const doomed = options.deleteBranch && head !== undefined ? branch : undefined;
  const onOrigin =
    doomed !== undefined &&
    (yield* git.resolveCommit(main, `refs/remotes/origin/${doomed}`)) !== undefined
      ? `\norigin/${doomed} is not deleted`
      : "";

  if (dryRun) {
    yield* Console.error(`would remove ${removed}`);
    if (doomed !== undefined) {
      yield* Console.error(`would delete branch ${doomed} at ${hash}${onOrigin}`);
    }
    return;
  }

  const apply = Effect.gen(function* () {
    yield* git.removeWorktree(main, { path: target.path, force }).pipe(
      Effect.catch(
        Effect.fnUntraced(function* (error) {
          const leftovers = yield* describeLeftovers(main, target);
          return yield* CommandError.make({ message: `${error.message}${leftovers}${orphaned}` });
        }),
      ),
    );
    yield* Console.error(`removed ${removed}`);
    if (doomed !== undefined) {
      yield* git.deleteBranch(main, doomed).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            yield* Console.error(
              `the worktree is gone, but branch ${doomed} remains: ${error.message}`,
            );
            // The shell may be in the deleted directory.
            yield* Console.log(main);
            return yield* AlreadyReported.make();
          }),
        ),
      );
      yield* Console.error(
        `deleted branch ${doomed} at ${hash}; restore it with: git branch ${doomed} ${hash}${onOrigin}`,
      );
    }
    yield* Console.log(main);
  });
  // An interruption between the two steps would keep the branch without saying so.
  yield* Effect.uninterruptible(apply);
});
