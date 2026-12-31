import { Console, Effect, FileSystem, Path, Result } from "effect";

import { envVar } from "../config/path";
import { isRemoteUrl, isRepoName, parseOrigin, parseRepo } from "../keep/remote";
import { tildePath } from "../output/path";
import { makeProgress } from "../output/progress";
import { Git } from "../services/git";
import { GitHubAccount } from "../services/github";
import { CommandError } from "./failure";

/** Finds the URL to clone. Only a bare name needs GitHub, to look up whose it is. */
const resolveUrl = Effect.fnUntraced(function* (repo: string, ssh: boolean) {
  // Git also takes host:path without a user, where the host can be an insteadOf shortcut.
  if (isRemoteUrl(repo) || /^[^/:]+:./.test(repo)) {
    return repo;
  }
  const github = yield* GitHubAccount;
  const parsed = parseRepo({
    repo: isRepoName(repo) ? yield* github.ownName(repo) : repo,
    protocol: ssh ? "ssh" : "https",
  });
  return Result.isFailure(parsed)
    ? yield* CommandError.make({ message: parsed.failure })
    : parsed.success.cloneUrl;
});

/** Clones any repo, by default into a new directory in the current one. */
export const repoClone = Effect.fnUntraced(function* (options: {
  readonly repo: string;
  readonly directory: string | undefined;
  readonly ssh: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git;
  const url = yield* resolveUrl(options.repo, options.ssh);
  const name = path.basename(parseOrigin(url)?.remote.path ?? "");
  if (options.directory === undefined && !isRepoName(name)) {
    return yield* CommandError.make({
      message: "can't tell the directory from the URL; add one after it",
    });
  }
  const destination = path.resolve(options.directory ?? name);
  const shown = tildePath({ path: destination, home: yield* envVar("HOME") });
  if (yield* fs.exists(destination)) {
    return yield* CommandError.make({ message: `${shown} already exists` });
  }
  yield* Console.log(`cloning into ${shown}`);
  yield* Effect.gen(function* () {
    const progress = yield* makeProgress(process.stderr, 1);
    yield* git.clone({
      url,
      destination,
      branch: undefined,
      onProgress: process.stderr.isTTY
        ? (line) => progress.update(path.basename(destination), line)
        : undefined,
    });
  }).pipe(
    // Erases the progress before anything else is printed.
    Effect.scoped,
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        // Git keeps the repo if only checking out the files failed.
        const isCloned = yield* fs.exists(path.join(destination, ".git"));
        return yield* CommandError.make({
          message: isCloned
            ? `cloned, but the checkout is incomplete: ${error.message}`
            : error.message,
        });
      }),
    ),
  );
  yield* Console.log("done");
});
