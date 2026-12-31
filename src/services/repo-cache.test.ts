import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";

import { cachedRepos } from "./repo-cache";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cacheFiles = () => readdirSync(join(root, "twig", "repos"));

/** Lists repos named after the account and the number of requests so far. */
const setup = () => {
  let requests = 0;
  return (account: string, hostname = "github.com") =>
    cachedRepos({
      hostname,
      token: Redacted.make(`token-of-${account}`),
      fetch: Effect.sync(() => {
        requests += 1;
        return [{ name: `${account}/${requests}`, description: "" }];
      }),
    }).pipe(
      Effect.map((repos) => repos[0]?.name),
      Effect.provide(
        Layer.merge(
          BunServices.layer,
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({ XDG_CACHE_HOME: root })),
        ),
      ),
    );
};

it.effect("keeps accounts and hosts apart", () =>
  Effect.gen(function* () {
    const list = setup();
    const names = yield* Effect.all(
      [list("alice"), list("bob"), list("alice"), list("bob"), list("alice", "ghe.test")],
      { concurrency: 1 },
    );
    expect(names).toEqual(["alice/1", "bob/2", "alice/1", "bob/2", "alice/3"]);
  }),
);

it.effect("asks again after five minutes, and deletes expired lists", () =>
  Effect.gen(function* () {
    const list = setup();
    yield* list("alice");
    yield* list("bob");
    yield* TestClock.adjust("5 minutes");
    const again = yield* list("alice");
    expect(again).toBe("alice/3");
    expect(cacheFiles()).toHaveLength(1);
  }),
);

it.effect("is private, and survives a broken file", () =>
  Effect.gen(function* () {
    const list = setup();
    yield* list("alice");
    const [name = ""] = cacheFiles();
    const file = join(root, "twig", "repos", name);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(name).not.toContain("alice");
    writeFileSync(file, "{");
    const again = yield* list("alice");
    expect(again).toBe("alice/2");
  }),
);
