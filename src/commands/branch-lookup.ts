import { Console, Effect, Result } from "effect";

import { Git } from "../services/git";
import type { BranchPrefix } from "../services/git";
import { CommandError } from "./failure";

/** Whether a revision names something that fetching from origin can move. */
export const isOnOrigin = (ref: string): boolean =>
  /^(?:(?:refs\/)?remotes\/)?origin(?:\/|$)/.test(ref);

const fetchFailed = (error: { readonly message: string }, alternative: string) =>
  CommandError.make({
    message: `can't fetch from origin: ${error.message}; use --no-fetch to ${alternative}`,
  });

/** Fetches from origin; `alternative` is what `--no-fetch` would do instead. */
export const fetchOrigin = Effect.fnUntraced(function* (dir: string, alternative: string) {
  const git = yield* Git;
  yield* Console.error("fetching origin");
  yield* git.fetch(dir).pipe(Effect.mapError((error) => fetchFailed(error, alternative)));
});

/** Fetches from origin before creating a branch at `from`, or at the default branch. */
export const fetchStart = Effect.fnUntraced(function* (dir: string, from: string | undefined) {
  const head = yield* (yield* Git).originHead(dir);
  const start = from ?? (head === undefined ? "" : `origin/${head}`);
  yield* fetchOrigin(
    dir,
    `start from ${isOnOrigin(start) ? `the last known ${start}` : "what was last fetched"}`,
  );
});

export const requireBranchName = Effect.fnUntraced(function* (dir: string, name: string) {
  if (!(yield* (yield* Git).isBranchName(dir, name))) {
    return yield* CommandError.make({ message: `"${name}" is not a valid branch name` });
  }
});

/** Resolves a revision the user gave, suggesting the one on origin if only that exists. */
export const requireCommit = Effect.fnUntraced(function* (dir: string, ref: string) {
  const git = yield* Git;
  const commit = yield* git.resolveCommit(dir, ref);
  if (commit !== undefined) {
    return commit;
  }
  const onOrigin = `origin/${ref}`;
  const hint =
    (yield* git.resolveCommit(dir, `refs/remotes/${onOrigin}`)) === undefined
      ? ""
      : `; did you mean ${onOrigin}?`;
  return yield* CommandError.make({ message: `can't find a commit named ${ref}${hint}` });
});

/**
 * Finds the default branch of origin, asking origin only if that was never recorded. `hasFrom` is
 * whether the user could pass --from instead.
 */
export const findDefaultBranch = Effect.fnUntraced(function* (
  dir: string,
  { canFetch, hasFrom }: { readonly canFetch: boolean; readonly hasFrom: boolean },
) {
  const git = yield* Git;
  let head = yield* git.originHead(dir);
  if (head === undefined && canFetch) {
    // Origin may not have one, which is reported below.
    yield* git.refreshOriginHead(dir).pipe(Effect.ignore);
    head = yield* git.originHead(dir);
  }
  if (head === undefined) {
    return yield* CommandError.make({
      message: `the default branch of origin is unknown; ${hasFrom ? "pass a starting point with --from" : "run `git remote set-head origin --auto` first"}`,
    });
  }
  const startPoint = `refs/remotes/origin/${head}`;
  const commit = yield* git.resolveCommit(dir, startPoint);
  if (commit === undefined) {
    return yield* CommandError.make({
      message: `origin/${head}, the last known default branch, doesn't exist; run \`git remote set-head origin --auto\`${hasFrom ? ", or pass --from" : " first"}`,
    });
  }
  return { startPoint, commit, shown: `origin/${head}` };
});

/** Where a new branch starts: at `from`, or at the default branch of origin. */
export const resolveStart = Effect.fnUntraced(function* (
  dir: string,
  from: string | undefined,
  canFetch: boolean,
) {
  if (from === undefined) {
    return yield* findDefaultBranch(dir, { canFetch, hasFrom: true });
  }
  const commit = yield* requireCommit(dir, from);
  return { startPoint: commit, commit, shown: from };
});

/** The commit of a branch among `branches`, which are all the local ones or all of origin's. */
export const findAmong = Effect.fnUntraced(function* (
  dir: string,
  branches: ReadonlyMap<string, string>,
  branch: string,
) {
  // Not by resolving it, which also accepts revisions such as main~1.
  const commit = branches.get(branch);
  if (commit !== undefined) {
    return commit;
  }
  // Refs are files, so on macOS one in a different case can be the same, unless it's packed.
  const other = [...branches.keys()].find((name) => name.toLowerCase() === branch.toLowerCase());
  return other === undefined || !(yield* (yield* Git).ignoresCase(dir))
    ? undefined
    : yield* CommandError.make({
        message: `${branch} differs only in case from the existing branch ${other}`,
      });
});

const findBranch = Effect.fnUntraced(function* (dir: string, prefix: BranchPrefix, branch: string) {
  const branches = yield* (yield* Git).branches(dir, prefix);
  return yield* findAmong(dir, branches, branch);
});

export const findLocalBranch = Effect.fnUntraced(function* (dir: string, branch: string) {
  return yield* findBranch(dir, "refs/heads/", branch);
});

/** Whether origin no longer has a branch that was fetched before: fetching keeps those. */
export const isDeletedOnOrigin = Effect.fnUntraced(function* (
  dir: string,
  branch: string,
  canFetch: boolean,
) {
  return canFetch && !(yield* (yield* Git).originHasBranch(dir, branch));
});

const skippedByClone = (branch: string) =>
  CommandError.make({
    message: `${branch} exists on origin, but this clone doesn't fetch it; run \`git remote set-branches --add origin ${branch}\` first`,
  });

/** Looks among the branches last fetched, but fails if origin has one that this clone skips. */
export const findOriginBranch = Effect.fnUntraced(function* (
  dir: string,
  branch: string,
  canFetch: boolean,
) {
  const commit = yield* findBranch(dir, "refs/remotes/origin/", branch);
  if (commit === undefined && canFetch && (yield* (yield* Git).isUnfetchedBranch(dir, branch))) {
    return yield* skippedByClone(branch);
  }
  return commit;
});

/**
 * Fetches just one branch of origin and returns its commit. If origin doesn't have it, fetches
 * everything, so that similar names can be suggested, and returns `undefined`.
 */
export const fetchOriginBranch = Effect.fnUntraced(function* (dir: string, branch: string) {
  const git = yield* Git;
  yield* Console.error("fetching origin");
  const fetched = yield* Effect.result(git.fetchBranch(dir, branch));
  const known = yield* findOriginBranch(dir, branch, false);
  if (Result.isSuccess(fetched)) {
    return known ?? (yield* skippedByClone(branch));
  }
  const alternative = `start from ${known === undefined ? "what was last fetched" : `the last known origin/${branch}`}`;
  // Git exits with the same code for a missing branch as for a network problem.
  const exists = yield* git
    .originHasBranch(dir, branch)
    .pipe(Effect.mapError(() => fetchFailed(fetched.failure, alternative)));
  if (!exists && known !== undefined) {
    return yield* CommandError.make({
      message: `${branch} was deleted on origin; use --no-fetch to ${alternative}`,
    });
  }
  // If it does exist, a deleted branch may be in the way, such as `feat` for `feat/x`. With
  // fetch.prune, only fetching everything removes that.
  yield* git
    .fetch(dir)
    .pipe(Effect.mapError((error) => fetchFailed(exists ? fetched.failure : error, alternative)));
  return yield* findOriginBranch(dir, branch, exists);
});
