import { Api, Auth, layer as apiLayer, Repository } from "@timmo001/effect-gh";
import type { GitHubError } from "@timmo001/effect-gh";
import { layer as ghLayer } from "@timmo001/effect-gh/cli";
import { Context, Effect, Layer, Schema } from "effect";
import type { FileSystem, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { envVar } from "../config/path";
import { parseOrigin } from "../keep/remote";
import type { Remote } from "../keep/remote";
import { cachedRepos } from "./repo-cache";
import type { OwnRepo } from "./repo-cache";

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
    /** Adds the account, and the host if it isn't github.com, to the name of a repo. */
    ownName(name: string): Effect.Effect<string, GitHubAccountError>;
    /**
     * Repos the account itself owns, except archived ones, last pushed first. May be a few minutes
     * old.
     */
    readonly ownRepos: Effect.Effect<ReadonlyArray<typeof OwnRepo.Type>, GitHubAccountError>;
  }
>()("twig/services/github/GitHubAccount") {}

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

const accountError = (error: GitHubError) =>
  GitHubAccountError.make({ message: `GitHub: ${describeError(error)}` });

/** Adds the host to `owner/repo` where `parseRepo` needs it. */
const qualify = (hostname: string, fullName: string): string =>
  hostname === "github.com" ? fullName : `${hostname}/${fullName}`;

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
  Effect.mapError((error) => (error._tag === "GitHubAccountError" ? error : accountError(error))),
);

/** `GitHubAccount.ownName` on top of the API client. */
export const ownName = Effect.fnUntraced(function* (hostname: string, name: string) {
  const { login } = yield* Api.json(
    { method: "GET", endpoint: "user" },
    Schema.Struct({ login: Schema.String }),
  );
  return qualify(hostname, `${login}/${name}`);
}, Effect.mapError(accountError));

const RepoPage = Schema.Array(
  Schema.Struct({
    full_name: Schema.String,
    description: Schema.NullOr(Schema.String),
    archived: Schema.Boolean,
  }),
);

/** Asks the API for `GitHubAccount.ownRepos`. */
export const fetchOwnRepos = Effect.fnUntraced(function* (hostname: string) {
  const pages = yield* Api.pages(
    {
      method: "GET",
      endpoint: "user/repos",
      query: { affiliation: "owner", sort: "pushed", per_page: 100 },
    },
    RepoPage,
  );
  return pages
    .flat()
    .filter(({ archived }) => !archived)
    .map((repo) => ({
      name: qualify(hostname, repo.full_name),
      description: repo.description ?? "",
    }));
}, Effect.mapError(accountError));

/** Gets the token of the account `gh` currently uses. */
const signIn = Effect.fnUntraced(
  function* () {
    // Always name the host: otherwise gh could pick the token of an Enterprise server, which
    // would then be sent to github.com.
    const hostname = (yield* envVar("GH_HOST")) ?? "github.com";
    const token = yield* Auth.Token.fromGhCli({ hostname });
    const baseUrl = Auth.baseUrl(hostname);
    const api = apiLayer({
      token,
      timeout: "30 seconds",
      ...(baseUrl !== undefined && { baseUrl }),
    });
    return { hostname, token, api };
  },
  Effect.provide(ghLayer()),
  Effect.mapError((error) =>
    GitHubAccountError.make({
      message:
        error._tag === "GhCommandError"
          ? `gh auth token: ${error.stderr.trim() || `exited with code ${error.exitCode}`}; run \`gh auth login\` first`
          : "can't run the GitHub CLI (gh); is it installed and on $PATH? See https://cli.github.com",
    }),
  ),
);

export const layer = Layer.effect(
  GitHubAccount,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    return GitHubAccount.of({
      createRepo: Effect.fnUntraced(function* (options) {
        const { api } = yield* signIn();
        return yield* createRepo(options).pipe(Effect.provide(api));
      }, Effect.provideContext(services)),
      ownName: Effect.fnUntraced(function* (name) {
        const { hostname, api } = yield* signIn();
        return yield* ownName(hostname, name).pipe(Effect.provide(api));
      }, Effect.provideContext(services)),
      ownRepos: Effect.gen(function* () {
        const { hostname, token, api } = yield* signIn();
        // Someone is waiting at a prompt. Not around signIn: interrupting gh while it refreshes a
        // token can lose the login.
        const fetch = fetchOwnRepos(hostname).pipe(
          Effect.provide(api),
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => GitHubAccountError.make({ message: "GitHub: no response after 5s" }),
          }),
        );
        return yield* cachedRepos({ hostname, token, fetch });
      }).pipe(Effect.provideContext(services)),
    });
  }),
);
