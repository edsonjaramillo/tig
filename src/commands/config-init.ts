import { Console, Effect } from "effect";

import { addStarter } from "../config/init";
import { locateConfig } from "../config/path";

export const configInit = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
}) {
  const { path } = yield* locateConfig(options.config);
  const { created } = yield* addStarter(path);
  yield* Console.log(
    created ? `created ${path} with a starter keep section` : `added a keep section to ${path}`,
  );
});
