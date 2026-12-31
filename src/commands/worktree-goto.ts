import { Effect } from "effect";

import { envVar } from "../config/path";
import { CommandError } from "./failure";
import { describeSetup } from "./shell-init";
import { worktreePath } from "./worktree-path";

/** Like `worktree path`, for the shell function of `shell-init`, which goes there. */
export const worktreeGoto = Effect.fnUntraced(function* ({
  branch,
  isTerminal,
}: {
  readonly branch: string;
  /** Whether stdout is a terminal. The function captures it, so then it isn't loaded. */
  readonly isTerminal: boolean;
}) {
  if (isTerminal) {
    const shell = yield* envVar("SHELL");
    return yield* CommandError.make({
      message: `goto needs shell integration; ${describeSetup(shell)}`,
    });
  }
  yield* worktreePath({ branch });
});
