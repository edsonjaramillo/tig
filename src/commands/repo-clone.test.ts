import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { layer as GitLayer } from "../services/git";
import { GitHubAccount } from "../services/github";
import { createRemote, git, gitSandbox } from "../testing/git";
import { recordStderr } from "../testing/stderr";
import { repoClone } from "./repo-clone";

const sandbox = gitSandbox();

/** Clones as alice, with every supported address of alice/proj leading to a local remote. */
const setup = () => {
  const { root } = sandbox;
  const { url } = createRemote({ root, name: "alice/proj" });
  const base = url.slice(0, -"alice/proj.git".length);
  const config = join(root, "gitconfig");
  for (const prefix of ["https://github.com/", "git@github.com:", "gh:"]) {
    git(root, "config", "--file", config, "--add", `url.${base}.insteadOf`, prefix);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  const account = GitHubAccount.of({
    createRepo: () => Effect.die("not used"),
    ownName: (name) => Effect.succeed(`alice/${name}`),
    ownRepos: Effect.die("not used"),
  });
  const clone = (options: Partial<Parameters<typeof repoClone>[0]>) =>
    Effect.suspend(() => {
      vi.spyOn(process, "cwd").mockReturnValue(root);
      return repoClone({ repo: "proj", directory: undefined, ssh: false, ...options });
    }).pipe(
      Effect.provide(
        Layer.succeed(GitHubAccount, account).pipe(
          Layer.merge(GitLayer),
          Layer.provideMerge(BunServices.layer),
        ),
      ),
      Effect.ensuring(Effect.sync(() => vi.restoreAllMocks())),
    );
  return { root, url, clone };
};

it.effect.each([
  ["an own repo by name", { repo: "proj" }, "https://github.com/alice/proj.git"],
  ["owner/repo", { repo: "alice/proj" }, "https://github.com/alice/proj.git"],
  ["over SSH", { repo: "alice/proj", ssh: true }, "git@github.com:alice/proj.git"],
  ["a URL", { repo: "https://github.com/alice/proj" }, "https://github.com/alice/proj"],
  ["an insteadOf shortcut", { repo: "gh:alice/proj" }, "gh:alice/proj"],
] as const)("clones %s", ([, options, origin]) =>
  Effect.gen(function* () {
    const { root, clone } = setup();
    yield* clone(options);
    const dir = join(root, "proj");
    expect(existsSync(join(dir, "README"))).toBe(true);
    expect(git(dir, "config", "--get", "remote.origin.url")).toBe(origin);
  }),
);

it.effect("clones into the given directory", () =>
  Effect.gen(function* () {
    const { root, clone } = setup();
    yield* clone({ directory: "some/where" });
    expect(existsSync(join(root, "some", "where", "README"))).toBe(true);
  }),
);

it.effect.each([
  ["the directory exists", { repo: "alice/proj" }, "already exists"],
  ["the repo is invalid", { repo: "a/b/c/d" }, "is not owner/repo"],
  ["the URL has no name", { repo: "https://github.com" }, "can't tell the directory"],
  ["git fails", { repo: "alice/missing" }, "git clone:"],
] as const)("fails if %s", ([, options, message]) =>
  Effect.gen(function* () {
    const { root, clone } = setup();
    mkdirSync(join(root, "proj"));
    const error = yield* Effect.flip(clone(options));
    expect(error.message).toContain(message);
  }),
);

it.effect("shows git's progress in a terminal, and erases it", () =>
  Effect.gen(function* () {
    const { clone } = setup();
    const { written } = recordStderr({ isTTY: true });
    yield* clone({});
    expect(written.join("")).toContain("0/1 proj: Receiving objects: 100%");
    expect(written.at(-1)).toBe("\r\u001B[2K");
  }),
);

it.effect("fails with the same message in a terminal as without one", () =>
  Effect.gen(function* () {
    const { clone } = setup();
    const piped = recordStderr({ isTTY: false });
    const expected = yield* Effect.flip(clone({ repo: "alice/missing" }));
    expect(piped.written).toEqual([]);
    recordStderr({ isTTY: true });
    const error = yield* Effect.flip(clone({ repo: "alice/missing" }));
    expect(error.message).toMatch(/^git clone: fatal: /);
    expect(error.message).toBe(expected.message);
  }),
);
