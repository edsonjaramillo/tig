import { Console, Effect, FileSystem } from "effect";

import { locateConfig } from "../config/path";

export const configPath = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly verbose: boolean;
}) {
  const { path, source } = yield* locateConfig(options.config);
  yield* Console.log(path);
  if (options.verbose) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false));
    yield* Console.error(`from ${source}; ${exists ? "exists" : "does not exist"}`);
  }
});
