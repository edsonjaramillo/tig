import { findSimilar } from "@optique/core/suggestion";
import { Console, Effect, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import type { BranchStart, Divergence } from "../services/git";
import { checkOut, describeOrphans, requireNoOperation } from "./branch-checkout";
import { isUsing } from "./branch-checks";
import { fetchOrigin, findLocalBranch, findOriginBranch, requireBranchName } from "./branch-lookup";
import { CommandError } from "./failure";

interface Options {
  /** A branch, or `-` for the previous one. */
  readonly target: string;
  readonly noFetch: boolean;
  readonly dryRun: boolean;
}

/** The branch that `-` stands for. */
const findPrevious = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  const previous = yield* git.previousBranch(dir);
  if (previous === undefined) {
    return yield* CommandError.make({ message: "there is no previous branch to switch to" });
  }
  const isHash = /^(?:[\da-f]{40}|[\da-f]{64})$/.test(previous);
  if (isHash && (yield* git.resolveCommit(dir, `refs/heads/${previous}`)) === undefined) {
    return yield* CommandError.make({
      message: `the previous checkout had no branch; go back to it with: git switch --detach ${previous}`,
    });
  }
  return previous;
});

/** An existing branch that `target` may have been meant to be. */
const findClosest = Effect.fnUntraced(function* (dir: string, target: string) {
  const refs = yield* (yield* Git).refs(dir);
  const branches = refs.flatMap(({ name }) => {
    const [, branch] = /^refs\/(?:heads|remotes\/origin)\/(.+)$/.exec(name) ?? [];
    return branch === undefined ? [] : [branch];
  });
  const names = [...new Set(branches)];
  return (
    names.find((name) => target === `origin/${name}` || name.endsWith(`/${target}`)) ??
    findSimilar(target, names, { maxSuggestions: 1 })[0]
  );
});

const describeDivergence = (branch: string, { ahead, behind }: Divergence): string | undefined => {
  const counts = [
    ...(ahead > 0 ? [`${ahead} ahead${behind > 0 ? "" : " of"}`] : []),
    ...(behind > 0 ? [`${behind} behind`] : []),
  ];
  return counts.length === 0
    ? undefined
    : `${counts.join(", ")} origin/${branch}, as of the last fetch`;
};

const reportDivergence = Effect.fnUntraced(function* (dir: string, branch: string) {
  const divergence = yield* (yield* Git).divergence(dir, branch);
  const shown = divergence === undefined ? undefined : describeDivergence(branch, divergence);
  if (shown !== undefined) {
    yield* Console.error(shown);
  }
});

/** Fetches a branch that isn't local, and fails if origin doesn't have it either. */
const findRemote = Effect.fnUntraced(function* (
  dir: string,
  branch: string,
  { noFetch, dryRun }: Options,
) {
  const git = yield* Git;
  const hasOrigin = (yield* git.originUrls(dir)).length > 0;
  const canFetch = hasOrigin && !noFetch && !dryRun;
  if (canFetch) {
    const isKnown = (yield* git.resolveCommit(dir, `refs/remotes/origin/${branch}`)) !== undefined;
    yield* fetchOrigin(dir, isKnown ? `the last known origin/${branch}` : "what was last fetched");
  }
  const commit = yield* findOriginBranch(dir, branch, canFetch);
  if (commit !== undefined) {
    // Fetching keeps branches that were deleted on origin.
    if (canFetch && !(yield* git.originHasBranch(dir, branch))) {
      return yield* CommandError.make({
        message: `${branch} was deleted on origin; use --no-fetch to start from the last known origin/${branch}`,
      });
    }
    return commit;
  }
  const closest = yield* findClosest(dir, branch);
  const places = hasOrigin
    ? `locally or on origin${canFetch ? "" : ", as of the last fetch"}`
    : "locally, and there is no origin";
  const hint =
    closest === undefined
      ? `create it with: twig branch create ${branch}`
      : `did you mean ${closest}?`;
  return yield* CommandError.make({ message: `${branch} doesn't exist ${places}; ${hint}` });
});

/** Switches to an existing branch, keeping uncommitted changes. Only fetches if it isn't local. */
export const branchSwitch = Effect.fnUntraced(function* (options: Options) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const { noFetch, dryRun } = options;
  const dir = path.resolve(".");
  // Fails in a bare repo.
  yield* git.topLevel(dir);
  const branch = options.target === "-" ? yield* findPrevious(dir) : options.target;
  yield* requireBranchName(dir, branch);

  const local = yield* findLocalBranch(dir, branch);
  const isCurrent = (yield* git.currentBranch(dir)) === branch;
  if (local !== undefined && isCurrent) {
    yield* Console.error(`already on ${branch}`);
    yield* reportDivergence(dir, branch);
    return;
  }
  const worktrees = yield* git.worktrees(dir);
  const other = isCurrent ? undefined : worktrees.find((worktree) => worktree.branch === branch);
  if (other !== undefined) {
    const home = yield* envVar("HOME");
    const hint = other.prunable
      ? `, which is gone; run \`twig worktree remove ${branch}\` first`
      : `; go there with: cd ${shellPath({ path: other.path, home })}`;
    return yield* CommandError.make({
      message: `${branch} is already checked out at ${tildePath({ path: other.path, home })}${hint}`,
    });
  }
  yield* requireNoOperation(dir);
  const [busy] = yield* Effect.filter(worktrees, (worktree) =>
    isCurrent ? Effect.succeed(false) : isUsing(worktree, branch),
  );
  if (busy !== undefined) {
    const shown = tildePath({ path: busy.path, home: yield* envVar("HOME") });
    return yield* CommandError.make({
      message: `${branch} is in use by an unfinished rebase or bisect at ${shown}`,
    });
  }

  const commit = local ?? (yield* findRemote(dir, branch, options));
  const start: BranchStart = { kind: local === undefined ? "origin" : "local", branch };
  const { hash, age } = yield* git.describeCommit(dir, commit);
  // Before switching, because it's about the current HEAD.
  const orphans = yield* describeOrphans(dir, commit);
  yield* checkOut(dir, { start, commit, dryRun });

  const summary =
    local === undefined
      ? `${dryRun ? "would create" : "created"} branch ${branch} tracking origin/${branch} at ${hash}${noFetch || dryRun ? `, from ${age}` : ""}`
      : `${dryRun ? "would switch" : "switched"} to branch ${branch} at ${hash}`;
  yield* Console.error(summary);
  if (orphans !== undefined) {
    yield* Console.error(orphans);
  }
  if (!dryRun && local !== undefined) {
    yield* reportDivergence(dir, branch);
  }
});
