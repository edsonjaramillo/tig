import { Console, Effect, FileSystem, Path } from "effect";

import { envVar } from "../config/path";
import { makeColors, styleTable } from "../output/color";
import { printJson } from "../output/json";
import { tildePath } from "../output/path";
import { formatTable } from "../output/table";
import { Git } from "../services/git";
import { listWorktrees, realPath } from "./worktree-lookup";
import type { Worktrees } from "./worktree-lookup";

type State = "clean" | "dirty" | "gone" | "unknown";

/** Whether there is anything uncommitted, including untracked files. `undefined` if it's bare. */
const readState = Effect.fnUntraced(function* (
  worktree: Worktrees["main"] | Worktrees["linked"][number],
  isMain: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  if (!(yield* fs.exists(worktree.path))) {
    return "gone";
  }
  if (worktree.bare) {
    return undefined;
  }
  // Without it, git would look at whatever repo the directory is in.
  if (!isMain && !(yield* fs.exists(path.join(worktree.path, ".git")))) {
    return "unknown";
  }
  const { dirty, untracked } = yield* git.changes(worktree.path);
  return dirty || untracked > 0 ? "dirty" : "clean";
});

/** The worktree that contains `dir`, which is the innermost one if they are nested. */
const findCurrent = Effect.fnUntraced(function* (dir: string, { main, linked }: Worktrees) {
  const path = yield* Path.Path;
  const real = yield* realPath(dir);
  return [main, ...linked]
    .filter((worktree) => `${real}${path.sep}`.startsWith(`${worktree.real}${path.sep}`))
    .toSorted((a, b) => b.real.length - a.real.length)[0];
});

/** Lists every worktree of the repo, the main one first. */
export const worktreeList = Effect.fnUntraced(function* (options: { readonly json: boolean }) {
  const path = yield* Path.Path;
  const dir = path.resolve(".");
  const worktrees = yield* listWorktrees(dir);
  const { main, linked } = worktrees;
  const current = yield* findCurrent(dir, worktrees);

  const items = yield* Effect.forEach(
    [main, ...linked],
    Effect.fnUntraced(function* (worktree) {
      const isMain = worktree === main;
      const state: State | undefined = yield* readState(worktree, isMain).pipe(
        Effect.orElseSucceed(() => "unknown" as const),
      );
      return {
        branch: worktree.branch,
        path: worktree.path,
        current: worktree === current,
        main: isMain,
        bare: worktree.bare,
        state,
        locked: "locked" in worktree && worktree.locked !== undefined,
      };
    }),
    { concurrency: 8 },
  );

  if (options.json) {
    return yield* printJson(items);
  }
  const home = yield* envVar("HOME");
  yield* Console.log(
    formatTable({
      rows: [
        ["  BRANCH", "PATH", "STATE"],
        ...items.map((item) => [
          `${item.current ? "*" : " "} ${item.branch ?? (item.bare ? "(bare)" : "(detached)")}`,
          tildePath({ path: item.path, home }),
          item.state === "gone"
            ? item.state
            : [item.main ? "main" : undefined, item.state, item.locked ? "locked" : undefined]
                .filter((part) => part !== undefined)
                .join(", "),
        ]),
      ],
      style: styleTable({
        colors: makeColors({ stream: process.stdout, env: process.env }),
        stateColumns: [2],
      }),
    }),
  );
});
