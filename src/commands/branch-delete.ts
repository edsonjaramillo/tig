import { Console, Effect, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import { blocker, checkCommits, checkNotDefault, isUsing } from "./branch-checks";
import type { Problem } from "./branch-checks";
import { findLocalBranch } from "./branch-lookup";
import { CommandError } from "./failure";

interface Options {
  readonly branches: ReadonlyArray<string>;
  readonly force: boolean;
  readonly dryRun: boolean;
}

/** A problem if a worktree uses the branch, saying how to change that. */
const checkUnused = Effect.fnUntraced(function* (dir: string, branch: string) {
  const git = yield* Git;
  const home = yield* envVar("HOME");
  if ((yield* git.currentBranch(dir)) === branch) {
    const other = (yield* git.originHead(dir)) ?? "BRANCH";
    return [
      blocker(
        `${branch} is the current branch; switch to another one first: twig branch switch ${other}`,
      ),
    ];
  }
  const current = yield* git.topLevel(dir).pipe(Effect.orElseSucceed(() => undefined));
  const [first, ...linked] = yield* git.worktrees(dir);
  const main = { path: yield* git.mainWorktree(dir), branch: first?.branch };
  const users = yield* Effect.filter([main, ...linked], (worktree) => isUsing(worktree, branch));
  return users.map((worktree) => {
    const shown = tildePath({ path: worktree.path, home });
    if (worktree.branch !== branch) {
      const place = worktree.path === current ? "here" : `at ${shown}`;
      return blocker(`${branch} is in use by an unfinished rebase or bisect ${place}`);
    }
    const hint =
      worktree === main
        ? `switch to another one there first: cd ${shellPath({ path: main.path, home })}`
        : `remove both with: twig worktree remove --delete-branch ${branch}`;
    return blocker(`${branch} is checked out at ${shown}; ${hint}`);
  });
});

/** Finds a branch and what is wrong with deleting it, together with the other `branches`. */
const checkBranch = Effect.fnUntraced(function* (
  dir: string,
  branch: string,
  branches: ReadonlyArray<string>,
) {
  const git = yield* Git;
  const isOnOrigin = (yield* git.resolveCommit(dir, `refs/remotes/origin/${branch}`)) !== undefined;
  const found = yield* findLocalBranch(dir, branch).pipe(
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
  const isDefault = yield* checkNotDefault(dir, branch);
  const problems: ReadonlyArray<Problem> = [
    // Switching away from the default branch wouldn't help.
    ...(isDefault.length > 0 ? isDefault : yield* checkUnused(dir, branch)),
    // The others go away too, so they don't keep any commits.
    ...(yield* checkCommits(dir, { branch, commit, branches })),
  ];
  return { branch, commit, isOnOrigin, problems };
});

/** Deletes local branches, or none if there is a problem with any of them. */
export const branchDelete = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const { force, dryRun } = options;
  const dir = path.resolve(".");
  const branches = [...new Set(options.branches)];
  const checked = yield* Effect.forEach(branches, (branch) => checkBranch(dir, branch, branches), {
    concurrency: 1,
  });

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

  const deleteAll = Effect.forEach(
    checked,
    Effect.fnUntraced(function* ({ branch, commit, isOnOrigin }) {
      const { hash } = yield* git.describeCommit(dir, commit);
      const onOrigin = isOnOrigin ? `\norigin/${branch} is not deleted` : "";
      if (dryRun) {
        yield* Console.error(`would delete branch ${branch} at ${hash}${onOrigin}`);
        return;
      }
      yield* git.deleteBranch(dir, branch);
      yield* Console.error(
        `deleted branch ${branch} at ${hash}; restore it with: git branch ${branch} ${hash}${onOrigin}`,
      );
    }),
    { concurrency: 1, discard: true },
  );
  // An interruption must not hide how to restore a branch.
  yield* Effect.uninterruptible(deleteAll);
});
