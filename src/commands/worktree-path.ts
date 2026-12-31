import { Console, Effect, Path } from "effect";

import { requireWorktreeOf } from "./worktree-lookup";

/** Prints only the path of the worktree that has a branch checked out. */
export const worktreePath = Effect.fnUntraced(function* ({ branch }: { readonly branch: string }) {
  const path = yield* Path.Path;
  const found = yield* requireWorktreeOf(path.resolve("."), branch);
  yield* Console.log(found);
});
