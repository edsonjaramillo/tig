import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { GitHubAccount } from "../services/github";
import { commitFile, git, gitSandbox } from "../testing/git";
import { repoCreate } from "./repo-create";

const sandbox = gitSandbox();
const defaults = { name: undefined, private: false, ssh: false, push: false };

/** An empty checkout called proj, and a GitHub account called alice. */
const setup = () => {
  const dir = join(sandbox.root, "proj");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  const created: Array<object> = [];
  const account = GitHubAccount.of({
    createRepo: (options) =>
      Effect.sync(() => {
        created.push(options);
        return { host: "github.com", path: `alice/${options.name}` };
      }),
    ownName: () => Effect.die("not used"),
    ownRepos: Effect.die("not used"),
  });
  const create = (options: Partial<Parameters<typeof repoCreate>[0]> = {}, cwd = dir) =>
    Effect.suspend(() => {
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      return repoCreate({ ...defaults, ...options });
    }).pipe(
      Effect.provide(
        Layer.succeed(GitHubAccount, account).pipe(
          Layer.merge(GitLayer),
          Layer.provideMerge(BunServices.layer),
        ),
      ),
      Effect.ensuring(Effect.sync(() => vi.restoreAllMocks())),
    );
  return { dir, created, create };
};

it.effect.each([
  ["named after the directory", {}, "proj", "https://github.com/alice/proj.git"],
  ["with a name", { name: "x.y", private: true }, "x.y", "https://github.com/alice/x.y.git"],
  ["over SSH", { ssh: true }, "proj", "git@github.com:alice/proj.git"],
] as const)("creates a repo %s", ([, options, name, url]) =>
  Effect.gen(function* () {
    const { dir, created, create } = setup();
    yield* create(options);
    expect(created).toEqual([{ name, private: "private" in options }]);
    expect(git(dir, "remote", "get-url", "origin")).toBe(url);
    const lines = yield* TestConsole.logLines;
    expect(lines).toEqual([
      `created ${"private" in options ? "private" : "public"} repo alice/${name} on github.com`,
      `set origin to ${url}`,
    ]);
  }),
);

it.effect("pushes the current branch and tracks it", () =>
  Effect.gen(function* () {
    const { dir, create } = setup();
    commitFile({ dir, file: "README" });
    const bare = join(sandbox.root, "alice", "proj.git");
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare");
    git(dir, "config", `url.file://${sandbox.root}/.insteadOf`, "https://github.com/");
    yield* create({ push: true });
    expect(git(bare, "rev-parse", "main")).toBe(git(dir, "rev-parse", "HEAD"));
    expect(git(dir, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
  }),
);

it.effect.each([
  ["origin is set", {}, "origin is already set"],
  ["the name has an owner", { name: "org/x" }, "invalid repo name"],
  ["there is nothing to push", { push: true }, "nothing to push: main has no commits"],
  ["in a subdirectory", {}, "not the root of the git repo"],
  ["outside a git repo", {}, "not a git repository"],
] as const)("creates nothing if %s", ([reason, options, message]) =>
  Effect.gen(function* () {
    const { dir, created, create } = setup();
    let cwd = dir;
    if (reason === "origin is set") {
      git(dir, "remote", "add", "origin", "https://x/y.git");
    } else if (reason === "in a subdirectory") {
      cwd = join(dir, "sub");
      mkdirSync(cwd);
    } else if (reason === "outside a git repo") {
      cwd = sandbox.root;
    }
    const error = yield* Effect.flip(create({ name: "proj", ...options }, cwd));
    expect(error.message).toContain(message);
    expect(created).toEqual([]);
  }),
);

it.effect("says how to finish if setting origin or pushing fails", () =>
  Effect.gen(function* () {
    const { dir, create } = setup();
    commitFile({ dir, file: "README" });
    git(dir, "config", "url.file:///nowhere/.insteadOf", "https://github.com/");
    const pushError = yield* Effect.flip(create({ push: true }));
    expect(pushError.message).toContain("retry with: git push -u origin main");

    git(dir, "remote", "remove", "origin");
    writeFileSync(join(dir, ".git", "config.lock"), "");
    const originError = yield* Effect.flip(create());
    expect(originError.message).toContain(
      "finish with: git remote add origin https://github.com/alice/proj.git",
    );
  }),
);
