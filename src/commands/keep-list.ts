import { Console, Effect } from "effect";

import { envVar } from "../config/path";
import type { KeptRepo } from "../keep/resolve";
import { tildePath } from "../output/path";
import { formatTable } from "../output/table";
import { selectKept } from "./select-kept";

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
  const { repos, nameOf } = yield* selectKept(options);
  if (repos.length === 0) {
    return;
  }
  const home = yield* envVar("HOME");
  yield* Console.log(
    formatTable([
      ["REPO", "URL", "DESTINATION", "BRANCH", "HOOKS"],
      ...repos.map((repo) => [
        nameOf(repo),
        repo.cloneUrl,
        tildePath({ path: repo.destination, home }),
        repo.branch ?? "(remote HEAD)",
        describeHooks(repo),
      ]),
    ]),
  );
});
