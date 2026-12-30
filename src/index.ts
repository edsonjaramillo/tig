import { BunRuntime, BunServices } from "@effect/platform-bun";
import { run } from "@optique/run";
import { Console, Effect } from "effect";

import { cli, cliOptions } from "./cli";
import type { Invocation } from "./cli";
import { configCheck } from "./commands/config-check";
import { configPath } from "./commands/config-path";
import { AlreadyReported } from "./commands/failure";
import { keepList } from "./commands/keep-list";

const execute = Effect.fnUntraced(function* (invocation: Invocation) {
  switch (invocation.command) {
    case "config path":
      return yield* configPath(invocation);
    case "config check":
      return yield* configCheck(invocation);
    case "keep list":
      return yield* keepList(invocation);
  }
});

const program = Effect.sync(() => run(cli, cliOptions)).pipe(
  Effect.flatMap(execute),
  Effect.catchIf(
    (error) => error._tag !== "AlreadyReported",
    (error) => Console.error(error.message).pipe(Effect.andThen(AlreadyReported.make())),
  ),
  Effect.provide(BunServices.layer),
);

BunRuntime.runMain(program);
