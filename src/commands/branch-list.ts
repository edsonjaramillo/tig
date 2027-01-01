import { Console, Effect, Path } from "effect";

import { envVar } from "../config/path";
import { syncFrom } from "../keep/status";
import { makeColors, styleTable } from "../output/color";
import { printJson } from "../output/json";
import { tildePath } from "../output/path";
import { formatTable } from "../output/table";
import { Git } from "../services/git";
import { loadRepoState } from "./repo-state";
import type { RepoState } from "./repo-state";

const LOCAL = "refs/heads/";
const ORIGIN = "refs/remotes/origin/";

interface Branch {
  readonly branch: string;
  readonly commit: string;
  /** The full name of the ref it tracks, which may not exist. */
  readonly upstream: string | undefined;
}

const readState = Effect.fnUntraced(function* (
  dir: string,
  { branch, commit }: Branch,
  { originHead, origin }: RepoState,
) {
  const git = yield* Git;
  if (branch === originHead) {
    return "default";
  }
  // Origin's default branch may be recorded, but not fetched.
  const isMerged =
    originHead !== undefined &&
    origin.has(originHead) &&
    (yield* git.isMerged(dir, { commit, into: `${ORIGIN}${originHead}` }));
  if (isMerged) {
    return "merged";
  }
  return (yield* git.isUnpushed(dir, commit)) ? "unpushed" : "pushed";
});

/** How a branch compares with the one of the same name on origin; `undefined` if there is none. */
const readOrigin = Effect.fnUntraced(function* (
  dir: string,
  { branch, commit, upstream }: Branch,
  { origin }: RepoState,
) {
  const git = yield* Git;
  const isGone =
    upstream !== undefined &&
    !(upstream.startsWith(ORIGIN) && origin.has(upstream.slice(ORIGIN.length))) &&
    // It can track a branch of another remote, or a local one.
    (yield* git.resolveCommit(dir, upstream)) === undefined;
  if (isGone) {
    return { state: "gone" } as const;
  }
  const other = origin.get(branch);
  if (other === undefined) {
    return undefined;
  }
  return syncFrom(
    other === commit ? { ahead: 0, behind: 0 } : yield* git.compare(dir, { commit, to: other }),
  );
});

const describeOrigin = (origin: Effect.Success<ReturnType<typeof readOrigin>>): string => {
  if (origin === undefined) {
    return "-";
  }
  return origin.state === "ahead" || origin.state === "behind"
    ? `${origin.state} ${origin[origin.state]}`
    : origin.state;
};

/** Lists local branches, newest first, as of the last fetch. */
export const branchList = Effect.fnUntraced(function* (options: { readonly json: boolean }) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const dir = path.resolve(".");
  const state = yield* loadRepoState(dir);
  const refs = yield* git.refs(dir);
  const branches = refs.flatMap(({ name, age, upstream }) => {
    const branch = name.startsWith(LOCAL) ? name.slice(LOCAL.length) : undefined;
    const commit = branch === undefined ? undefined : state.local.get(branch);
    return branch === undefined || commit === undefined ? [] : [{ branch, commit, age, upstream }];
  });

  const items = yield* Effect.forEach(
    branches,
    Effect.fnUntraced(function* (branch) {
      const isCurrent = branch.branch === state.currentBranch;
      return {
        branch: branch.branch,
        isCurrent,
        state: yield* readState(dir, branch, state),
        origin: yield* readOrigin(dir, branch, state),
        age: branch.age,
        /** Only if that isn't the current worktree. */
        worktree: isCurrent
          ? undefined
          : state.worktrees.find((worktree) => worktree.branch === branch.branch)?.path,
      };
    }),
    // Recognizing a squash merge takes several processes.
    { concurrency: 8 },
  );

  if (options.json) {
    return yield* printJson(
      items.map(({ branch, isCurrent, state: branchState, origin, age, worktree }) => {
        const none = origin?.state === "up-to-date" ? { ahead: 0, behind: 0 } : undefined;
        const counts = origin !== undefined && "ahead" in origin ? origin : none;
        return {
          branch,
          current: isCurrent,
          state: branchState,
          origin: origin?.state,
          ahead: counts?.ahead,
          behind: counts?.behind,
          age,
          worktree,
        };
      }),
    );
  }
  if (items.length === 0) {
    yield* Console.error("there are no local branches yet");
    return;
  }
  const home = yield* envVar("HOME");
  const hasOthers = items.some(({ worktree }) => worktree !== undefined);
  yield* Console.log(
    formatTable({
      rows: [
        ["BRANCH", "STATE", "ORIGIN", "AGE", ...(hasOthers ? ["WORKTREE"] : [])],
        ...items.map(({ branch, isCurrent, state: branchState, origin, age, worktree }) => [
          `${isCurrent ? "*" : " "} ${branch}`,
          branchState,
          describeOrigin(origin),
          age,
          ...(worktree === undefined ? [] : [tildePath({ path: worktree, home })]),
        ]),
      ],
      style: styleTable({
        colors: makeColors({ stream: process.stdout, env: process.env }),
        stateColumns: [1, 2],
      }),
    }),
  );
});
