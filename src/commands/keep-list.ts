import { Console, Effect, Result } from "effect";

import { loadConfig } from "../config/load";
import { envVar, locateConfig } from "../config/path";
import type { KeptRepo } from "../keep/resolve";
import { displayName, selectRepos } from "../keep/select";
import { formatTable } from "../output/table";
import { CommandError } from "./failure";

const tildePath = (path: string, home: string | undefined): string =>
  home !== undefined && (path === home || path.startsWith(`${home}/`))
    ? `~${path.slice(home.length)}`
    : path;

const describeHooks = ({ postClone, postPull }: KeptRepo): string =>
  [
    postClone.length > 0 ? `post_clone ${postClone.length}` : "",
    postPull.length > 0 ? `post_pull ${postPull.length}` : "",
  ]
    .filter((part) => part !== "")
    .join(", ") || "-";

export const keepList = Effect.fnUntraced(function* (options: {
  readonly config: string | undefined;
  readonly names: ReadonlyArray<string>;
}) {
  const { path } = yield* locateConfig(options.config);
  const { keep } = yield* loadConfig(path);
  if (keep.length === 0 && options.names.length === 0) {
    return yield* Console.error(`the keep list is empty; add repos under keep.repos in ${path}`);
  }

  const selected = selectRepos({ repos: keep, names: options.names });
  if (Result.isFailure(selected)) {
    return yield* CommandError.make({ message: selected.failure.join("\n") });
  }
  const nameOf = displayName(keep);
  const home = yield* envVar("HOME");
  yield* Console.log(
    formatTable([
      ["REPO", "URL", "DESTINATION", "BRANCH", "HOOKS"],
      ...selected.success.map((repo) => [
        nameOf(repo),
        repo.cloneUrl,
        tildePath(repo.destination, home),
        repo.branch ?? "(remote HEAD)",
        describeHooks(repo),
      ]),
    ]),
  );
});
