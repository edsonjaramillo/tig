import { Console, Effect, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import { blocker, checkCommits, checkNotDefault, isUsing } from "./branch-checks";
import type { Problem } from "./branch-checks";
import { findAmong } from "./branch-lookup";
import { AlreadyReported, CommandError } from "./failure";
import { loadRepoState } from "./repo-state";
import type { RepoState } from "./repo-state";

interface Options {
  readonly branches: ReadonlyArray<string>;
  readonly force: boolean;
  readonly dryRun: boolean;
}

/** A problem if a worktree uses the branch, saying how to change that. */
const checkUnused = Effect.fnUntraced(function* (
  branch: string,
  { currentBranch, originHead, topLevel, worktrees }: RepoState,
) {
  const home = yield* envVar("HOME");
  if (currentBranch === branch) {
    const other = originHead ?? "BRANCH";
    return [
      blocker(
        `${branch} is the current branch; switch to another one first: twig branch switch ${other}`,
      ),
    ];
  }
  const [main] = worktrees;
  const users = yield* Effect.filter(worktrees, (worktree) => isUsing(worktree, branch));
  return users.map((worktree) => {
    const shown = tildePath({ path: worktree.path, home });
    if (worktree.branch !== branch) {
      const place = worktree.path === topLevel ? "here" : `at ${shown}`;
      return blocker(`${branch} is in use by an unfinished rebase or bisect ${place}`);
    }
    const hint =
      worktree === main
        ? `switch to another one there first: cd ${shellPath({ path: worktree.path, home })}`
        : `remove both with: twig worktree remove --delete-branch ${branch}`;
    return blocker(`${branch} is checked out at ${shown}; ${hint}`);
  });
});

/** Finds a branch and what is wrong with deleting it, together with the other `branches`. */
const checkBranch = Effect.fnUntraced(function* (
  dir: string,
  branch: string,
  branches: ReadonlyArray<string>,
  state: RepoState,
) {
  const isOnOrigin = state.origin.has(branch);
  const found = yield* findAmong(dir, state.local, branch).pipe(
    Effect.map((commit) => ({ commit, message: `there is no local branch ${branch}` })),
    Effect.catchTag("CommandError", ({ message }) =>
      Effect.succeed({ commit: undefined, message }),
    ),
  );
  const { commit } = found;
  if (commit === undefined) {
    const hint = isOnOrigin ? `, and origin/${branch} is never deleted` : "";
    return { branch, commit: "", isOnOrigin, problems: [blocker(`${found.message}${hint}`)] };
  }
  const isDefault = checkNotDefault({ branch, originHead: state.originHead });
  const problems: ReadonlyArray<Problem> = [
    // Switching away from the default branch wouldn't help.
    ...(isDefault.length > 0 ? isDefault : yield* checkUnused(branch, state)),
    // The others go away too, so they don't keep any commits.
    ...(yield* checkCommits(dir, { branch, commit, branches }, state)),
  ];
  return { branch, commit, isOnOrigin, problems };
});

/**
 * Deletes branches that passed the checks, printing how to restore each one. Goes on if one can't be
 * deleted, and fails at the end.
 */
const deleteAll = Effect.fnUntraced(
  function* (
    dir: string,
    branches: ReadonlyArray<{
      readonly branch: string;
      readonly commit: string;
      readonly isOnOrigin: boolean;
    }>,
    dryRun: boolean,
  ) {
    const git = yield* Git;
    let hasFailed = false;
    for (const { branch, commit, isOnOrigin } of branches) {
      const { hash } = yield* git.describeCommit(dir, commit);
      const onOrigin = isOnOrigin ? `\norigin/${branch} is not deleted` : "";
      if (dryRun) {
        yield* Console.error(`would delete branch ${branch} at ${hash}${onOrigin}`);
        continue;
      }
      // Checking many branches takes a while, and new commits weren't checked.
      const latest = yield* git.resolveCommit(dir, `refs/heads/${branch}`);
      const problem =
        latest === commit
          ? yield* git.deleteBranch(dir, branch).pipe(
              Effect.as(undefined),
              // Git refuses branches in use, also by a worktree that can't be checked.
              Effect.catch(({ message }) => Effect.succeed(message)),
            )
          : "it changed in the meantime; try again";
      if (problem !== undefined) {
        hasFailed = true;
        yield* Console.error(`can't delete branch ${branch}: ${problem}`);
        continue;
      }
      yield* Console.error(
        `deleted branch ${branch} at ${hash}; restore it with: git branch ${branch} ${hash}${onOrigin}`,
      );
    }
    if (hasFailed) {
      return yield* AlreadyReported.make();
    }
  },
  // An interruption must not hide how to restore a branch.
  Effect.uninterruptible,
);

/** Deletes local branches, or none if there is a problem with any of them. */
export const branchDelete = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;
  const { force, dryRun } = options;
  const dir = path.resolve(".");
  const branches = [...new Set(options.branches)];
  const state = yield* loadRepoState(dir);
  const checked = yield* Effect.forEach(
    branches,
    (branch) => checkBranch(dir, branch, branches, state),
    { concurrency: 4 },
  );

  const problems = checked
    .flatMap((branch) => branch.problems)
    .filter(({ canForce }) => !(force && canForce));
  if (problems.length > 0) {
    const messages = problems.map(({ message }) => message);
    const list = messages.length === 1 ? ` ${messages.join("")}` : `\n- ${messages.join("\n- ")}`;
    const hint = problems.every(({ canForce }) => canForce) ? "\nuse --force to delete anyway" : "";
    return yield* CommandError.make({
      message: `${branches.length === 1 ? "can't delete it:" : "nothing deleted:"}${list}${hint}`,
    });
  }

  yield* deleteAll(dir, checked, dryRun);
});

/**
 * Deletes every local branch that is merged into the default branch of origin, as of the last
 * fetch, except those in use.
 */
export const branchDeleteMerged = Effect.fnUntraced(function* ({
  dryRun,
}: {
  readonly dryRun: boolean;
}) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const dir = path.resolve(".");
  const { originHead, origin, local, currentBranch, worktrees } = yield* loadRepoState(dir);
  const tip = originHead === undefined ? undefined : origin.get(originHead);
  if (tip === undefined) {
    if ((yield* git.originUrls(dir)).length === 0) {
      return yield* CommandError.make({
        message: "there is no origin to be merged into; name the branches to delete instead",
      });
    }
    const reason =
      originHead === undefined
        ? "the default branch of origin is unknown"
        : `origin/${originHead}, the last known default branch, doesn't exist`;
    return yield* CommandError.make({
      message: `${reason}; run \`git fetch\` and \`git remote set-head origin --auto\` first`,
    });
  }

  const refs = yield* git.refs(dir);
  const aliases = new Set(refs.flatMap(({ name, symbolic }) => (symbolic ? [name] : [])));
  const candidates = [...local].filter(
    ([branch, commit]) =>
      // Such as a master that stands for main.
      !aliases.has(`refs/heads/${branch}`) &&
      branch !== originHead &&
      branch !== currentBranch &&
      // Probably new and still unused.
      commit !== tip,
  );
  const merged = yield* Effect.filter(
    candidates,
    Effect.fnUntraced(function* ([branch, commit]) {
      const users = yield* Effect.filter(worktrees, (worktree) =>
        // A broken worktree shouldn't be in the way of the rest.
        isUsing(worktree, branch).pipe(Effect.orElseSucceed(() => false)),
      );
      return users.length === 0 && (yield* git.isMerged(dir, { commit, into: tip }));
    }),
    { concurrency: 8 },
  );
  if (merged.length === 0) {
    yield* Console.error("no merged branches to delete, as of the last fetch");
    return;
  }
  yield* deleteAll(
    dir,
    merged.map(([branch, commit]) => ({ branch, commit, isOnOrigin: origin.has(branch) })),
    dryRun,
  );
});
