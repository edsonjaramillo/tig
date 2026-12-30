import { Console, Effect, Result } from "effect";

import { loadConfig } from "../config/load";
import { locateConfig } from "../config/path";
import { formatSummary } from "../output/summary";
import { AlreadyReported } from "./failure";

export const configCheck = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly files: ReadonlyArray<string>;
  readonly all: boolean;
}) {
  const files =
    options.files.length > 0 ? options.files : [(yield* locateConfig(options.config)).path];
  let invalid = 0;
  for (const file of files) {
    const result = yield* Effect.result(loadConfig(file));
    if (Result.isFailure(result)) {
      invalid++;
      yield* Console.error(result.failure.message);
      continue;
    }
    if (options.all) {
      yield* Console.log(`${file}: valid`);
    }
  }

  const valid = files.length - invalid;
  yield* Console.log(formatSummary({ valid, invalid }));
  if (invalid > 0) {
    return yield* AlreadyReported.make();
  }
});
