import { BunRuntime, BunServices } from "@effect/platform-bun";
import { runAsync } from "@optique/run";
import { Console, Effect, Layer } from "effect";

import { cli, cliOptions } from "./cli";
import type { Invocation } from "./cli";
import { branchCreate } from "./commands/branch-create";
import { branchDelete, branchDeleteMerged } from "./commands/branch-delete";
import { branchList } from "./commands/branch-list";
import { branchSwitch } from "./commands/branch-switch";
import { branchSync } from "./commands/branch-sync";
import { configCheck } from "./commands/config-check";
import { configInit } from "./commands/config-init";
import { configPath } from "./commands/config-path";
import { AlreadyReported } from "./commands/failure";
import { keepAdd } from "./commands/keep-add";
import { keepApply } from "./commands/keep-apply";
import { keepList } from "./commands/keep-list";
import { keepRemove } from "./commands/keep-remove";
import { keepRun } from "./commands/keep-run";
import { keepStatus } from "./commands/keep-status";
import { repoClone } from "./commands/repo-clone";
import { repoCreate } from "./commands/repo-create";
import { shellInit } from "./commands/shell-init";
import { worktreeAdd } from "./commands/worktree-add";
import { worktreeGoto } from "./commands/worktree-goto";
import { worktreeList } from "./commands/worktree-list";
import { worktreePath } from "./commands/worktree-path";
import { worktreeRemove } from "./commands/worktree-remove";
import { layer as GitLayer } from "./services/git";
import { layer as GitHubLayer } from "./services/github";

const execute = Effect.fnUntraced(function* (invocation: Invocation) {
  switch (invocation.command) {
    case "config path":
      return yield* configPath(invocation);
    case "config check":
      return yield* configCheck(invocation);
    case "config init":
      return yield* configInit(invocation);
    case "keep add":
      return yield* keepAdd(invocation);
    case "keep remove":
      return yield* keepRemove(invocation);
    case "keep list":
      return yield* keepList(invocation);
    case "keep status":
      return yield* keepStatus(invocation);
    case "keep sync":
    case "keep clone":
    case "keep pull":
    case "keep hooks":
      return yield* keepApply(invocation);
    case "keep run":
      return yield* keepRun(invocation);
    case "repo create":
      return yield* repoCreate(invocation);
    case "repo clone": {
      const [repo, directory] = invocation.target;
      return yield* repoClone({ repo, directory, ssh: invocation.ssh });
    }
    case "branch create":
      return yield* branchCreate(invocation);
    case "branch switch":
      return yield* branchSwitch(invocation);
    case "branch sync":
      return yield* branchSync(invocation);
    case "branch delete":
      return yield* invocation.merged ? branchDeleteMerged(invocation) : branchDelete(invocation);
    case "branch list":
      return yield* branchList(invocation);
    case "worktree add": {
      const [target, directory] = invocation.target;
      return yield* worktreeAdd({ ...invocation, target, directory });
    }
    case "worktree list":
      return yield* worktreeList(invocation);
    case "worktree goto":
      return yield* worktreeGoto({ ...invocation, isTerminal: process.stdout.isTTY });
    case "shell-init":
      return yield* shellInit;
    case "worktree path":
      return yield* worktreePath(invocation);
    case "worktree remove":
      return yield* worktreeRemove(invocation);
  }
});

const program = Effect.promise(() => runAsync(cli, cliOptions)).pipe(
  Effect.flatMap(execute),
  Effect.catchIf(
    (error) => error._tag !== "AlreadyReported",
    (error) => Console.error(error.message).pipe(Effect.andThen(AlreadyReported.make())),
  ),
  Effect.provide(Layer.merge(GitLayer, GitHubLayer).pipe(Layer.provideMerge(BunServices.layer))),
);

// runMain only handles SIGINT and SIGTERM. Without this, closing the terminal would leave hooks
// and git running, because they are in their own process groups.
process.once("SIGHUP", () => process.kill(process.pid, "SIGTERM"));

BunRuntime.runMain(program);
