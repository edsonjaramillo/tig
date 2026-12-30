import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { layerHttpClient } from "@timmo001/effect-gh";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { createRepo, fetchOwnRepos, ownName } from "./github";

const repoBody = (fullName: string) => ({
  full_name: fullName,
  html_url: `https://github.com/${fullName}`,
  private: false,
});

/** An API where alice is signed in. `existing` answers the lookup of alice/proj. */
const fakeApi = (
  existing: { readonly status: number; readonly body: object },
  creation: { readonly status: number; readonly body: object } = {
    status: 201,
    body: repoBody("alice/proj"),
  },
) => {
  const requests: Array<string> = [];
  const answers: Record<string, { readonly status: number; readonly body: object }> = {
    "GET /user": { status: 200, body: { login: "alice" } },
    "GET /repos/alice/proj": existing,
    "POST /user/repos": creation,
  };
  const client = HttpClient.make((request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const { body } = request;
    requests.push(
      body._tag === "Uint8Array" ? `${key} ${new TextDecoder().decode(body.body)}` : key,
    );
    const { status, body: answer } = answers[key] ?? { status: 500, body: {} };
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(JSON.stringify(answer), { status })),
    );
  });
  const layer = layerHttpClient({ token: Redacted.make("secret") }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(BunServices.layer),
  );
  return { layer, requests };
};

const notFound = { status: 404, body: { message: "Not Found" } };

it.effect.each([
  ["a public repo", false, notFound],
  ["a private repo", true, notFound],
  [
    "a repo with the old name of a renamed one",
    false,
    { status: 200, body: repoBody("alice/new") },
  ],
] as const)("creates %s", ([, isPrivate, existing]) =>
  Effect.gen(function* () {
    const { layer, requests } = fakeApi(existing);
    const remote = yield* createRepo({ name: "proj", private: isPrivate }).pipe(
      Effect.provide(layer),
    );
    expect(remote).toEqual({ host: "github.com", path: "alice/proj" });
    expect(requests.at(-1)).toBe(`POST /user/repos {"name":"proj","private":${isPrivate}}`);
  }),
);

it.effect.each([
  [
    "the repo exists",
    { status: 200, body: repoBody("Alice/Proj") },
    "Alice/Proj already exists on GitHub; to use it, run: git remote add origin https://github.com/Alice/Proj.git",
  ],
  [
    "the lookup fails",
    { status: 403, body: { message: "Forbidden" } },
    "GitHub: Forbidden (HTTP 403)",
  ],
] as const)("creates nothing if %s", ([, existing, message]) =>
  Effect.gen(function* () {
    const { layer, requests } = fakeApi(existing);
    const error = yield* createRepo({ name: "proj", private: false }).pipe(
      Effect.provide(layer),
      Effect.flip,
    );
    expect(error.message).toBe(message);
    expect(requests).toEqual(["GET /user", "GET /repos/alice/proj"]);
  }),
);

it.effect.each([
  ["refused", 422, "GitHub: Nope (HTTP 422)"],
  [
    "uncertain",
    502,
    "GitHub: Nope (HTTP 502)\nalice/proj may have been created anyway; run this again to find out",
  ],
] as const)("explains a creation that is %s", ([, status, message]) =>
  Effect.gen(function* () {
    const { layer } = fakeApi(notFound, { status, body: { message: "Nope" } });
    const error = yield* createRepo({ name: "proj", private: false }).pipe(
      Effect.provide(layer),
      Effect.flip,
    );
    expect(error.message).toBe(message);
  }),
);

it.effect("lists every page of the account's own repos, without archived ones", () =>
  Effect.gen(function* () {
    const urls: Array<URL> = [];
    const client = HttpClient.make((request, url) => {
      urls.push(url);
      const isFirst = urls.length === 1;
      const body = isFirst
        ? [
            { full_name: "alice/new", description: "Newest", archived: false },
            { full_name: "alice/old", description: null, archived: true },
          ]
        : [{ full_name: "alice/last", description: null, archived: false }];
      const headers: Record<string, string> = isFirst
        ? { link: '<https://ghe.test/api/v3/user/repos?page=2>; rel="next"' }
        : {};
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { headers })),
      );
    });
    const repos = yield* fetchOwnRepos("ghe.test").pipe(
      Effect.provide(
        layerHttpClient({
          token: Redacted.make("secret"),
          baseUrl: "https://ghe.test/api/v3",
        }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provide(BunServices.layer),
        ),
      ),
    );
    expect(repos).toEqual([
      { name: "ghe.test/alice/new", description: "Newest" },
      { name: "ghe.test/alice/last", description: "" },
    ]);
    expect(urls.map(({ href }) => href)).toEqual([
      "https://ghe.test/api/v3/user/repos?affiliation=owner&sort=pushed&per_page=100",
      "https://ghe.test/api/v3/user/repos?page=2",
    ]);
  }),
);

it.effect("adds the account to a name", () =>
  Effect.gen(function* () {
    const { layer } = fakeApi(notFound);
    const names = yield* Effect.all([ownName("github.com", "x"), ownName("ghe.test", "x")], {
      concurrency: 1,
    }).pipe(Effect.provide(layer));
    expect(names).toEqual(["alice/x", "ghe.test/alice/x"]);
  }),
);
