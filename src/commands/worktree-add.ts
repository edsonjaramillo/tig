import { Console, Effect, FileSystem, Path } from "effect";

import { envVar } from "../config/path";
import { shellPath, tildePath } from "../output/path";
import { Git } from "../services/git";
import type { WorktreeStart } from "../services/git";
import { CommandError } from "./failure";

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

/** Whether a revision names something that fetching from origin can move. */
const isOnOrigin = (ref: string): boolean => /^(?:(?:refs\/)?remotes\/)?origin(?:\/|$)/.test(ref);

const directoryName = ({ target, detach }: Options): string =>
  detach
    ? target.replace(/^origin\//, "").replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    : target.replaceAll("/", "-");

/** Fetches from origin; `lastKnown` is what `--no-fetch` would use instead. */
const fetchOrigin = Effect.fnUntraced(function* (dir: string, lastKnown: string) {
  const git = yield* Git;
  yield* Console.error("fetching origin");
  yield* git.fetch(dir).pipe(
    Effect.mapError((error) =>
      CommandError.make({
        message: `can't fetch from origin: ${error.message}; use --no-fetch to start from ${lastKnown}`,
      }),
    ),
  );
});

/** Resolves a revision the user gave, suggesting the one on origin if only that exists. */
const requireCommit = Effect.fnUntraced(function* (dir: string, ref: string) {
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

const planDetached = Effect.fnUntraced(function* (dir: string, ref: string, canFetch: boolean) {
  const git = yield* Git;
  if (canFetch && (isOnOrigin(ref) || (yield* git.resolveCommit(dir, ref)) === undefined)) {
    yield* fetchOrigin(dir, isOnOrigin(ref) ? `the last known ${ref}` : "what was last fetched");
  }
  const commit = yield* requireCommit(dir, ref);
  return {
    start: { kind: "detached", commit },
    commit,
    verb: CHECK_OUT,
    subject: `${ref} without a branch`,
  } satisfies Plan;
});

/** Finds the default branch of origin, asking origin only if that was never recorded. */
const defaultStart = Effect.fnUntraced(function* (dir: string, canFetch: boolean) {
  const git = yield* Git;
  let head = yield* git.originHead(dir);
  if (head === undefined && canFetch) {
    // Origin may not have one, which is reported below.
    yield* git.refreshOriginHead(dir).pipe(Effect.ignore);
    head = yield* git.originHead(dir);
  }
  if (head === undefined) {
    return yield* CommandError.make({
      message: "the default branch of origin is unknown; pass a starting point with --from",
    });
  }
  const startPoint = `refs/remotes/origin/${head}`;
  const commit = yield* git.resolveCommit(dir, startPoint);
  if (commit === undefined) {
    return yield* CommandError.make({
      message: `origin/${head}, the last known default branch, doesn't exist; run \`git remote set-head origin --auto\`, or pass --from`,
    });
  }
  return { startPoint, commit, shown: `origin/${head}` };
});

/** The commit of a branch, given the start of its full ref. */
const findBranch = Effect.fnUntraced(function* (dir: string, prefix: string, branch: string) {
  const git = yield* Git;
  const ref = `${prefix}${branch}`;
  const commit = yield* git.resolveCommit(dir, ref);
  if (commit === undefined) {
    return undefined;
  }
  // Refs are files, so on macOS git also finds them in a different case.
  const names = (yield* git.refs(dir)).map(({ name }) => name);
  const other = names.find((name) => name.toLowerCase() === ref.toLowerCase());
  return names.includes(ref) || other === undefined
    ? commit
    : yield* CommandError.make({
        message: `${branch} differs only in case from the existing branch ${other.slice(prefix.length)}`,
      });
});

const planBranch = Effect.fnUntraced(function* (
  dir: string,
  { target: branch, from }: Options,
  { hasOrigin, canFetch }: { readonly hasOrigin: boolean; readonly canFetch: boolean },
) {
  const git = yield* Git;
  const rejectFrom = (place: string) =>
    from === undefined
      ? Effect.void
      : CommandError.make({
          message: `${branch} already exists ${place}; leave out --from to check it out, or choose another name`,
        });

  const local = yield* findBranch(dir, "refs/heads/", branch);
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
    const head = yield* git.originHead(dir);
    const start = from ?? (head === undefined ? "" : `origin/${head}`);
    yield* fetchOrigin(
      dir,
      isOnOrigin(start) ? `the last known ${start}` : "what was last fetched",
    );
  }

  const remote = yield* findBranch(dir, "refs/remotes/origin/", branch);
  if (remote !== undefined) {
    yield* rejectFrom("on origin");
    return {
      start: { kind: "origin", branch },
      commit: remote,
      verb: CREATE,
      subject: `branch ${branch} tracking origin/${branch}`,
    } satisfies Plan;
  }

  if (canFetch && (yield* git.isUnfetchedBranch(dir, branch))) {
    return yield* CommandError.make({
      message: `${branch} exists on origin, but this clone doesn't fetch it; run \`git remote set-branches --add origin ${branch}\` first`,
    });
  }

  const { startPoint, commit, shown } =
    from === undefined
      ? yield* defaultStart(dir, canFetch)
      : yield* requireCommit(dir, from).pipe(
          Effect.map((hash) => ({ startPoint: hash, commit: hash, shown: from })),
        );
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
  if (!detach) {
    if (!(yield* git.isBranchName(dir, target))) {
      return yield* CommandError.make({ message: `"${target}" is not a valid branch name` });
    }
    // Before looking at the destination, which is probably that same worktree.
    const other = worktrees.find(({ branch }) => branch === target);
    if (other !== undefined) {
      const hint = other.prunable
        ? `, which is gone; run \`twig worktree remove ${target}\` first`
        : "";
      return yield* CommandError.make({
        message: `${target} is already checked out at ${tildePath({ path: other.path, home })}${hint}`,
      });
    }
  }

  const main = yield* git.mainWorktree(dir);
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
