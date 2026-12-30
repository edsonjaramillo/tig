import { Api, Auth, Repository } from "@timmo001/effect-gh";
import type { GitHubError } from "@timmo001/effect-gh";
import { Context, Effect, Layer, Schema } from "effect";
import type { FileSystem } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { envVar } from "../config/path";
import { parseOrigin } from "../keep/remote";
import type { Remote } from "../keep/remote";

class GitHubAccountError extends Schema.TaggedError<
  GitHubAccountError,
  { readonly brand: unique symbol }
>()("GitHubAccountError", { message: Schema.String }) {}

interface NewRepo {
  /** Without an owner. */
  readonly name: string;
  readonly private: boolean;
}

/** GitHub as the account `gh` is signed in to. */
export class GitHubAccount extends Context.Service<
  GitHubAccount,
  {
    /** Creates an empty repo under the account. Fails if it already exists. */
    createRepo(options: NewRepo): Effect.Effect<Remote, GitHubAccountError>;
  }
>()("tig/services/github/GitHubAccount") {}

const describeError = (error: GitHubError): string => {
  switch (error._tag) {
    case "GitHubHttpError":
      return `${error.message} (HTTP ${error.status})`;
    case "GitHubNetworkError":
      return "can't reach the API; are you online?";
    case "GitHubTimeoutError":
      return `no response after ${error.timeoutMs / 1000}s`;
    case "GitHubDecodeError":
      return "unexpected response from the API";
    default:
      return error.message || error._tag;
  }
};

/** `GitHubAccount.createRepo` on top of the API client. */
export const createRepo = Effect.fnUntraced(
  function* (options: NewRepo) {
    const { login } = yield* Api.json(
      { method: "GET", endpoint: "user" },
      Schema.Struct({ login: Schema.String }),
    );
    const fullName = `${login}/${options.name}`;
    const existing = yield* Repository.view(fullName).pipe(
      Effect.catchIf(
        (error) => error._tag === "GitHubHttpError" && error.status === 404,
        () => Effect.undefined,
      ),
    );
    // GitHub redirects the old name of a renamed repo, but that name is free to use again.
    if (existing?.nameWithOwner.toLowerCase() === fullName.toLowerCase()) {
      return yield* GitHubAccountError.make({
        message: `${existing.nameWithOwner} already exists on GitHub; to use it, run: git remote add origin ${existing.url}.git`,
      });
    }
    const { url } = yield* Repository.create({
      name: options.name,
      visibility: options.private ? "private" : "public",
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "GitHubHttpError" && error.status < 500
          ? error
          : GitHubAccountError.make({
              message: `GitHub: ${describeError(error)}\n${fullName} may have been created anyway; run this again to find out`,
            }),
      ),
    );
    const created = parseOrigin(url);
    return created === undefined
      ? yield* GitHubAccountError.make({ message: `created a repo, but its URL is odd: ${url}` })
      : created.remote;
  },
  Effect.mapError((error) =>
    error._tag === "GitHubAccountError"
      ? error
      : GitHubAccountError.make({ message: `GitHub: ${describeError(error)}` }),
  ),
);

export const layer = Layer.effect(
  GitHubAccount,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
    >();
    return GitHubAccount.of({
      createRepo: Effect.fnUntraced(function* (options) {
        // Always name the host: otherwise gh could pick the token of an Enterprise server, which
        // would then be sent to github.com.
        const hostname = (yield* envVar("GH_HOST")) ?? "github.com";
        return yield* createRepo(options).pipe(
          Effect.provide(Auth.layerFromGhCli({ hostname, timeout: "30 seconds" })),
          Effect.provideContext(services),
          Effect.mapError((error) => {
            if (error._tag === "GitHubAccountError") {
              return error;
            }
            return GitHubAccountError.make({
              message:
                error._tag === "GhCommandError"
                  ? `gh auth token: ${error.stderr.trim() || `exited with code ${error.exitCode}`}; run \`gh auth login\` first`
                  : "can't run the GitHub CLI (gh); is it installed and on $PATH? See https://cli.github.com",
            });
          }),
        );
      }),
    });
  }),
);
