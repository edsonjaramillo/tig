import { Console, Effect, FileSystem, Path, Result } from "effect";

import { parseRepo } from "../keep/remote";
import { Git } from "../services/git";
import { GitHubAccount } from "../services/github";
import { CommandError } from "./failure";

const isValidName = (name: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== ".." && !name.endsWith(".git");

/** Refuses what would fail halfway, before anything is created. */
const checkCheckout = Effect.fnUntraced(function* (dir: string, push: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git;
  const topLevel = yield* git.topLevel(dir);
  if ((yield* fs.realPath(topLevel)) !== (yield* fs.realPath(dir))) {
    return yield* CommandError.make({
      message: `this is not the root of the git repo; run this in ${topLevel}`,
    });
  }
  // Don't print the URL, which may contain credentials.
  if ((yield* git.originUrls(dir)).length > 0) {
    return yield* CommandError.make({
      message: "origin is already set; see `git remote get-url origin`",
    });
  }
  if (!push) {
    return undefined;
  }
  const branch = yield* git.currentBranch(dir);
  if (branch === undefined || !(yield* git.hasCommits(dir))) {
    return yield* CommandError.make({
      message: `nothing to push: ${branch === undefined ? "HEAD is detached" : `${branch} has no commits`}`,
    });
  }
  return branch;
});

/** Creates a GitHub repo for the checkout in the current directory and makes it origin. */
export const repoCreate = Effect.fnUntraced(function* (options: {
  readonly name: string | undefined;
  readonly private: boolean;
  readonly ssh: boolean;
  readonly push: boolean;
}) {
  const path = yield* Path.Path;
  const git = yield* Git;
  const github = yield* GitHubAccount;
  const dir = path.resolve(".");
  const name = options.name ?? path.basename(dir);
  if (!isValidName(name)) {
    return yield* CommandError.make({
      message: `invalid repo name "${name}": use letters, digits, ".", "-" and "_", without an owner or .git`,
    });
  }
  const branch = yield* checkCheckout(dir, options.push);

  // Once the repo exists, an interruption must not keep origin from being set.
  yield* Effect.uninterruptibleMask(
    Effect.fnUntraced(function* (restore) {
      const remote = yield* restore(github.createRepo({ name, private: options.private }));
      yield* Console.log(
        `created ${options.private ? "private" : "public"} repo ${remote.path} on ${remote.host}`,
      );
      const parsed = parseRepo({
        repo: `${remote.host}/${remote.path}`,
        protocol: options.ssh ? "ssh" : "https",
      });
      if (Result.isFailure(parsed)) {
        return yield* CommandError.make({ message: `can't set origin: ${parsed.failure}` });
      }
      const url = parsed.success.cloneUrl;
      yield* git.addOrigin(dir, url).pipe(
        Effect.mapError((error) =>
          CommandError.make({
            message: `can't set origin: ${error.message}\nthe repo exists now, so finish with: git remote add origin ${url}`,
          }),
        ),
      );
      yield* Console.log(`set origin to ${url}`);
    }),
  );

  if (branch !== undefined) {
    yield* git.push(dir, branch).pipe(
      Effect.mapError((error) =>
        CommandError.make({
          message: `can't push: ${error.message}\nretry with: git push -u origin ${branch}`,
        }),
      ),
    );
    yield* Console.log(`pushed ${branch}`);
  }
});
