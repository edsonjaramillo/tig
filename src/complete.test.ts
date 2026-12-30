import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { completeOwnRepos, completeRepos } from "./complete";
import { GitHubAccount } from "./services/github";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tig-test-"));
  const repos = ["me/tig", "me/dotfiles", "you/dotfiles", "org/api", "gitlab.com/org/api"];
  const entries = repos.map((repo, index) => `    - {repo: ${repo}, destination: /${index}}\n`);
  writeFileSync(join(root, "tig.yaml"), `keep:\n  repos:\n${entries.join("")}`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.effect.each([
  [
    "every repo",
    "",
    [],
    ["me/tig", "me/dotfiles", "you/dotfiles", "github.com/org/api", "gitlab.com/org/api"],
  ],
  ["full names", "me/", [], ["me/tig", "me/dotfiles"]],
  ["short names if unambiguous", "t", [], ["tig"]],
  ["nothing for ambiguous short names", "dot", [], []],
  ["repos not given yet", "me/", ["TIG"], ["me/dotfiles"]],
] as const)("completes %s", ([, prefix, given, expected]) =>
  Effect.gen(function* () {
    const config = join(root, "tig.yaml");
    const spaced = yield* completeRepos({
      prefix,
      words: ["--config", config, "keep", "pull", ...given],
    });
    const joined = yield* completeRepos({
      prefix,
      words: ["keep", "pull", `--config=${config}`, ...given],
    });
    expect(spaced.map(({ text }) => text)).toEqual(expected);
    expect(joined).toEqual(spaced);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect.each([
  ["the command of keep run", ["keep", "run", "tig", "--"]],
  ["the value of an option", ["keep", "pull", "--jobs"]],
  ["the kind of hooks", ["keep", "hooks"]],
] as const)("offers no repos for %s", ([, words]) =>
  Effect.gen(function* () {
    const config = `--config=${join(root, "tig.yaml")}`;
    const found = yield* completeRepos({
      prefix: "",
      words: [...words.slice(0, 2), config, ...words.slice(2)],
    });
    expect(found).toEqual([]);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect.each([
  ["everything", "", ["me/tig", "me/api"]],
  ["full names", "me/t", ["me/tig"]],
  ["names alone", "a", ["api"]],
  ["nothing of others", "you/", []],
] as const)("completes own repos: %s", ([, prefix, expected]) =>
  Effect.gen(function* () {
    const found = yield* completeOwnRepos(prefix);
    expect(found.map(({ text }) => text)).toEqual(expected);
  }).pipe(
    Effect.provideService(
      GitHubAccount,
      GitHubAccount.of({
        createRepo: () => Effect.die("not used"),
        ownName: () => Effect.die("not used"),
        ownRepos: Effect.succeed([
          { name: "me/tig", description: "" },
          { name: "me/api", description: "An API" },
        ]),
      }),
    ),
  ),
);
