import { Console, Effect } from "effect";

import { envVar } from "../config/path";
import type { KeptRepo } from "../keep/resolve";
import { makeColors, styleTable } from "../output/color";
import { printJson } from "../output/json";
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
  readonly json: boolean;
}) {
  const { repos, nameOf, identify } = yield* selectKept(options);
  if (options.json) {
    return yield* printJson(
      repos.map((repo) => ({
        ...identify(repo),
        url: repo.cloneUrl,
        branch: repo.branch,
        postClone: repo.postClone,
        postPull: repo.postPull,
      })),
    );
  }
  if (repos.length === 0) {
    return;
  }
  const home = yield* envVar("HOME");
  yield* Console.log(
    formatTable({
      rows: [
        ["REPO", "URL", "DESTINATION", "BRANCH", "HOOKS"],
        ...repos.map((repo) => [
          nameOf(repo),
          repo.cloneUrl,
          tildePath({ path: repo.destination, home }),
          repo.branch ?? "(remote HEAD)",
          describeHooks(repo),
        ]),
      ],
      style: styleTable({
        colors: makeColors({ stream: process.stdout, env: process.env }),
        stateColumns: [],
      }),
    }),
  );
});
