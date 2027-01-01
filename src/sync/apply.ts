import { Effect, FileSystem, Path } from "effect";

import { requireNoOperation } from "../commands/branch-checkout";
import { CommandError } from "../commands/failure";
import { Git } from "../services/git";
import type { Upstream } from "../services/git";
import { describeStep, planStep } from "./plan";
import type { Source, Step } from "./plan";

/** The default branch of origin. */
interface Base {
  /** E.g. `origin/main`. */
  readonly shown: string;
  readonly commit: string;
}

interface Options {
  /** `undefined` if it isn't known. */
  readonly base: Base | undefined;
  /** Whether to merge `base` too, rather than only report how far behind it is. */
  readonly mergeBase: boolean;
  /** Whether origin no longer has the upstream, even if it's still known locally. */
  readonly isUpstreamDeleted: boolean;
  readonly dryRun: boolean;
}

/** Fails if there is no branch to merge into, or an unfinished operation. */
export const requireSyncable = Effect.fnUntraced(function* (dir: string) {
  const git = yield* Git;
  // Fails in a bare repo.
  const root = yield* git.topLevel(dir);
  yield* requireNoOperation(dir, "sync");
  const branch = yield* git.currentBranch(dir);
  if (branch === undefined) {
    return yield* CommandError.make({
      message: "can't sync a detached HEAD; switch to a branch first",
    });
  }
  const commit = yield* git.resolveCommit(dir, "HEAD");
  if (commit === undefined) {
    return yield* CommandError.make({ message: `can't sync ${branch}: it has no commits yet` });
  }
  return { root, branch, commit };
});

/** The name of an upstream that is a branch of origin, or `undefined` for any other. */
export const originBranchOf = ({ remote, ref }: Upstream): string | undefined =>
  remote === "origin" && ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : undefined;

const readUpstream = Effect.fnUntraced(function* (
  dir: string,
  head: { readonly branch: string; readonly commit: string },
  isDeleted: boolean,
) {
  const git = yield* Git;
  const upstream = yield* git.upstreamOf(dir, head.branch);
  if (upstream === undefined) {
    return { kind: "none" } satisfies Source;
  }
  const branch = originBranchOf(upstream);
  if (branch === undefined) {
    const name = upstream.ref.replace(/^refs\/heads\//, "");
    const shown = upstream.remote === "." ? name : `${name} of ${upstream.remote}`;
    return { kind: "unsupported", shown } satisfies Source;
  }
  const shown = `origin/${branch}`;
  const commit = isDeleted ? undefined : yield* git.resolveCommit(dir, `refs/remotes/${shown}`);
  return commit === undefined
    ? ({ kind: "gone", shown } satisfies Source)
    : ({
        kind: "ok",
        shown,
        commit,
        ...(yield* git.compare(dir, { commit: head.commit, to: commit })),
      } satisfies Source);
});

/** The commit that a step on top of `onto` leads to, or a temporary one just like it. */
const previewStep = Effect.fnUntraced(function* (
  dir: string,
  {
    head,
    onto,
    step,
    offline,
  }: {
    readonly head: string;
    /** HEAD, or what the previous step leads to. */
    readonly onto: string;
    readonly step: Step;
    readonly offline: boolean;
  },
) {
  const git = yield* Git;
  if (step.action === "nothing") {
    return onto;
  }
  const { commit, shown } = step;
  if (step.action === "fast-forward") {
    return commit;
  }
  // Attributes decide how files merge, and by then the previous step has updated them.
  const before =
    onto === head ? [] : yield* git.incomingFiles(dir, { from: head, to: onto, offline });
  const hasNewAttributes = before.some(({ file }) => /(?:^|\/)\.gitattributes$/.test(file));
  const { tree, conflicts } = yield* git.previewMerge(dir, {
    onto,
    commit,
    attributesFrom: hasNewAttributes ? onto : undefined,
    offline,
  });
  if (conflicts !== undefined) {
    return yield* CommandError.make({
      message: `nothing changed: merging ${shown} conflicts in ${conflicts.join(", ")}`,
    });
  }
  return yield* git.temporaryCommit(dir, { tree, parents: [onto, commit] });
});

const isWithin = (file: string, directory: string): boolean =>
  file === directory || file.startsWith(`${directory}/`);

/** Whether creating `file` would replace something inside `directory`, which exists. */
const replacesWithin = Effect.fnUntraced(function* (root: string, file: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = directory;
  for (const name of file.slice(directory.length + 1).split("/")) {
    current = `${current}/${name}`;
    const absolute = path.join(root, current);
    // Following a link could make it look like a directory, or missing.
    const isLink = yield* Effect.isSuccess(fs.readLink(absolute));
    if (isLink) {
      return true;
    }
    const info = yield* fs
      .stat(absolute)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    if (info === undefined) {
      return false;
    }
    if (info.type !== "Directory") {
      return true;
    }
  }
  return true;
});

/** Ignored files that new files would replace. Git overwrites them without asking when merging. */
const findIgnoredInWay = Effect.fnUntraced(function* (
  dir: string,
  root: string,
  newFiles: ReadonlyArray<string>,
) {
  const git = yield* Git;
  if (newFiles.length === 0) {
    return [];
  }
  const ignoresCase = yield* git.ignoresCase(dir);
  const fold = (file: string) => (ignoresCase ? file.toLowerCase() : file);
  const found = new Set<string>();
  for (const entry of yield* git.ignoredFiles(dir)) {
    const isDirectory = entry.endsWith("/");
    const ignored = isDirectory ? entry.slice(0, -1) : entry;
    for (const file of newFiles) {
      if (isWithin(fold(ignored), fold(file))) {
        found.add(ignored);
      } else if (isWithin(fold(file), fold(ignored))) {
        if (!isDirectory) {
          found.add(ignored);
        } else if (yield* replacesWithin(root, file, ignored)) {
          found.add(file);
        }
      }
    }
  }
  return [...found];
});

/** Fails if local files are in the way of moving from HEAD through each of `commits`. */
const checkLocalFiles = Effect.fnUntraced(function* (
  dir: string,
  {
    root,
    head,
    commits,
    offline,
  }: {
    readonly root: string;
    readonly head: string;
    readonly commits: ReadonlyArray<string>;
    readonly offline: boolean;
  },
) {
  const git = yield* Git;
  const changes = yield* Effect.forEach(
    commits,
    (commit) => git.incomingFiles(dir, { from: head, to: commit, offline }),
    { concurrency: "unbounded" },
  );
  const incoming = changes.flat();
  // Each of them, because the last may undo a change of the one before.
  yield* Effect.forEach(
    commits,
    (commit) => git.checkSwitch(dir, commit, { what: "incoming commits", offline }),
    { concurrency: 1, discard: true },
  ).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        // Git names only one file.
        const files = (yield* git.changedFiles(dir)).filter((changed) =>
          incoming.some(({ file }) => isWithin(changed, file) || isWithin(file, changed)),
        );
        return yield* CommandError.make({
          message: `nothing changed: ${files.length === 0 ? error.message : `local changes are in the way of incoming commits: ${files.join(", ")}`}`,
        });
      }),
    ),
  );
  const ignored = yield* findIgnoredInWay(
    dir,
    root,
    incoming.flatMap(({ file, isNew }) => (isNew ? [file] : [])),
  );
  if (ignored.length > 0) {
    return yield* CommandError.make({
      message: `nothing changed: ignored files are in the way of incoming commits: ${ignored.join(", ")}`,
    });
  }
});

/** Runs steps that passed the checks. Only a hook or a change in the meantime can stop them. */
const runSteps = Effect.fnUntraced(
  function* (dir: string, branch: string, steps: ReadonlyArray<Step>) {
    const git = yield* Git;
    const done: Array<string> = [];
    for (const step of steps) {
      if (step.action === "nothing") {
        continue;
      }
      const { shown, commit } = step;
      const message =
        step.action === "merge"
          ? `Merge remote-tracking branch '${shown}' into ${branch}`
          : undefined;
      yield* git.merge(dir, { branch, commit, message }).pipe(
        Effect.mapError((error) =>
          CommandError.make({
            message: [...done, `can't merge ${shown}: ${error.message}`].join("\n"),
          }),
        ),
      );
      done.push(describeStep({ step, dryRun: false, asOf: "" }));
    }
  },
  // Stopping between two steps would leave only the first one done.
  Effect.uninterruptible,
);

/**
 * Merges the upstream of the current branch, and then `base` if asked, or changes nothing if either
 * isn't possible. Doesn't fetch. With `dryRun`, only checks.
 */
export const syncCheckout = Effect.fnUntraced(function* (
  dir: string,
  { base, mergeBase, isUpstreamDeleted, dryRun }: Options,
) {
  const git = yield* Git;
  const head = yield* requireSyncable(dir);
  const { root, branch } = head;
  const upstream = yield* readUpstream(dir, head, isUpstreamDeleted);
  const planned = {
    branch,
    canMergeBase: base !== undefined && !mergeBase,
    isDefault: base?.shown === `origin/${branch}`,
  };

  const first = planStep({ ...planned, source: upstream });
  const afterFirst = yield* previewStep(dir, {
    head: head.commit,
    onto: head.commit,
    step: first,
    offline: dryRun,
  });
  const steps = [first];
  const commits = [afterFirst];
  let behindBase = 0;
  if (base !== undefined && !(upstream.kind === "ok" && upstream.shown === base.shown)) {
    // Compared with the result of the first step, which may already contain it.
    const divergence = yield* git.compare(dir, { commit: afterFirst, to: base.commit });
    if (mergeBase) {
      const second = planStep({ ...planned, source: { kind: "ok", ...base, ...divergence } });
      steps.push(second);
      const afterSecond = yield* previewStep(dir, {
        head: head.commit,
        onto: afterFirst,
        step: second,
        offline: dryRun,
      });
      commits.push(afterSecond);
    } else {
      behindBase = divergence.behind;
    }
  }

  // Git only merges into a clean index, but fast-forwards keep what is staged.
  if (steps.some(({ action }) => action === "merge") && (yield* git.hasStaged(dir))) {
    return yield* CommandError.make({
      message: "nothing changed: can't merge with staged changes; commit or unstage them first",
    });
  }
  yield* checkLocalFiles(dir, {
    root,
    head: head.commit,
    commits: [...new Set(commits)].filter((commit) => commit !== head.commit),
    offline: dryRun,
  });
  if (!dryRun) {
    yield* runSteps(dir, branch, steps);
  }
  return {
    steps,
    /** How many commits of `base` are still missing, unless it was merged. */
    behindBase,
    /** Whether a step already suggests merging `base`. */
    suggestsBase: planned.canMergeBase && (upstream.kind === "none" || upstream.kind === "gone"),
  };
});
