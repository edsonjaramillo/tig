import { Console, Effect, FileSystem, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import type { WorktreeStart } from "../services/git";
import {
  fetchOrigin,
  fetchStart,
  findLocalBranch,
  findOriginBranch,
  isDeletedOnOrigin,
  isOnOrigin,
  requireBranchName,
  requireCommit,
  resolveStart,
} from "./branch-lookup";
import { CommandError } from "./failure";
import { goneHint } from "./worktree-lookup";

interface Options {
  /** A branch, or any commit with `detach`. */
  readonly target: string;
  readonly directory: string | undefined;
  readonly from: string | undefined;
  readonly detach: boolean;
  readonly noFetch: boolean;
  readonly dryRun: boolean;
}

interface Plan {
  readonly start: WorktreeStart;
  readonly commit: string;
  /** The past tense and the infinitive of what happens to `subject`. */
  readonly verb: readonly [string, string];
  readonly subject: string;
}

const CREATE = ["created", "create"] as const;
const CHECK_OUT = ["checked out", "check out"] as const;

const directoryName = ({ target, detach }: Options): string =>
  detach
    ? target.replace(/^origin\//, "").replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    : target.replaceAll("/", "-");

const planDetached = Effect.fnUntraced(function* (dir: string, ref: string, canFetch: boolean) {
  const git = yield* Git;
  if (canFetch && (isOnOrigin(ref) || (yield* git.resolveCommit(dir, ref)) === undefined)) {
    yield* fetchOrigin(
      dir,
      `start from ${isOnOrigin(ref) ? `the last known ${ref}` : "what was last fetched"}`,
    );
  }
  const commit = yield* requireCommit(dir, ref);
  return {
    start: { kind: "detached", commit },
    commit,
    verb: CHECK_OUT,
    subject: `${ref} without a branch`,
  } satisfies Plan;
});

const planBranch = Effect.fnUntraced(function* (
  dir: string,
  { target: branch, from }: Options,
  { hasOrigin, canFetch }: { readonly hasOrigin: boolean; readonly canFetch: boolean },
) {
  const rejectFrom = (place: string) =>
    from === undefined
      ? Effect.void
      : CommandError.make({
          message: `${branch} already exists ${place}; leave out --from to check it out, or choose another name`,
        });

  const local = yield* findLocalBranch(dir, branch);
  if (local !== undefined) {
    yield* rejectFrom("locally");
    return {
      start: { kind: "local", branch },
      commit: local,
      verb: CHECK_OUT,
      subject: `existing branch ${branch}`,
    } satisfies Plan;
  }

  if (!hasOrigin && from === undefined) {
    return yield* CommandError.make({
      message: `${branch} doesn't exist and there is no origin to start from; pass a starting point with --from`,
    });
  }
  if (canFetch) {
    yield* fetchStart(dir, from);
  }

  const remote = yield* findOriginBranch(dir, branch, canFetch);
  const isDeleted = remote !== undefined && (yield* isDeletedOnOrigin(dir, branch, canFetch));
  if (isDeleted && from === undefined) {
    return yield* CommandError.make({
      message: `${branch} was deleted on origin; use --no-fetch to start from the last known origin/${branch}, or --from to create a new branch`,
    });
  }
  // With --from, the name of a deleted branch is free again.
  if (remote !== undefined && !isDeleted) {
    yield* rejectFrom("on origin");
    return {
      start: { kind: "origin", branch },
      commit: remote,
      verb: CREATE,
      subject: `branch ${branch} tracking origin/${branch}`,
    } satisfies Plan;
  }

  const { startPoint, commit, shown } = yield* resolveStart(dir, from, canFetch);
  return {
    start: { kind: "new", branch, startPoint },
    commit,
    verb: CREATE,
    subject: `branch ${branch} from ${shown}`,
  } satisfies Plan;
});

/** Says what a failed `git worktree add` left behind, which is up to the user to remove. */
const describeLeftovers = Effect.fnUntraced(function* (
  dir: string,
  destination: string,
  start: WorktreeStart,
) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git;
  const hasBranch =
    (start.kind === "new" || start.kind === "origin") &&
    (yield* git.resolveCommit(dir, `refs/heads/${start.branch}`)) !== undefined;
  const left = [
    ...(hasBranch ? [`the new branch ${start.branch}`] : []),
    ...((yield* fs.exists(destination)) ? [destination] : []),
  ];
  return left.length === 0 ? "" : `\nleft behind: ${left.join(" and ")}`;
});

/** Checks out a branch or commit in a new worktree. Prints only its path to stdout. */
export const worktreeAdd = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  const { target, detach, dryRun } = options;
  if (detach && options.from !== undefined) {
    return yield* CommandError.make({
      message: `--from can't be used with --detach, which already starts at ${target}`,
    });
  }

  // Revisions such as HEAD depend on the worktree, so git runs in the current one.
  const dir = path.resolve(".");
  const home = yield* envVar("HOME");
  const worktrees = yield* git.worktrees(dir);
  const isLinked = yield* git.isLinkedWorktree(dir);
  const main = yield* git.mainWorktree(dir, { worktrees, isLinked });
  if (!detach) {
    yield* requireBranchName(dir, target);
    // Before looking at the destination, which is probably that same worktree.
    const other = worktrees.find(({ branch }) => branch === target);
    if (other !== undefined) {
      // Git lists the main worktree of a submodule somewhere else.
      const place = { path: other === worktrees[0] ? main : other.path, home };
      // Git doesn't check whether a locked one still exists.
      const isGone = other.prunable || !(yield* fs.exists(place.path));
      const hint = isGone ? goneHint(target) : `; go there with: cd ${shellPath(place)}`;
      return yield* CommandError.make({
        message: `${target} is already checked out at ${tildePath(place)}${hint}`,
      });
    }
  }

  const destination = path.resolve(
    options.directory ??
      path.join(path.dirname(main), `${path.basename(main)}.${directoryName(options)}`),
  );
  const shown = tildePath({ path: destination, home });
  // Unlike exists, readLink also finds broken symlinks.
  const isLink = fs.readLink(destination).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if ((yield* fs.exists(destination)) || (yield* isLink)) {
    const hint = options.directory === undefined ? "pass a directory" : "choose another directory";
    return yield* CommandError.make({ message: `${shown} already exists; ${hint}` });
  }

  if (worktrees.some((worktree) => worktree.path === destination)) {
    return yield* CommandError.make({
      message: `${shown} is gone, but still registered as a worktree; run \`twig worktree remove ${shellPath({ path: destination, home })}\` first`,
    });
  }

  const hasOrigin = (yield* git.originUrls(dir)).length > 0;
  const canFetch = hasOrigin && !options.noFetch && !dryRun;
  const { start, commit, verb, subject } = yield* detach
    ? planDetached(dir, target, canFetch)
    : planBranch(dir, options, { hasOrigin, canFetch });
  const { hash, age } = yield* git.describeCommit(dir, commit);
  const summary = `${subject} at ${hash}${options.noFetch || dryRun ? `, from ${age}` : ""}`;

  if (dryRun) {
    yield* Console.error(`would ${verb[1]} ${summary}\nin ${shown}`);
    return;
  }
  yield* git.addWorktree(dir, { destination, start }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        const leftovers = yield* describeLeftovers(dir, destination, start);
        return yield* CommandError.make({ message: `${error.message}${leftovers}` });
      }),
    ),
  );
  yield* Console.error(`${verb[0]} ${summary}`);
  if (detach) {
    yield* Console.error("new commits need a branch: git switch -c NAME");
  }
  yield* Console.log(destination);
});
