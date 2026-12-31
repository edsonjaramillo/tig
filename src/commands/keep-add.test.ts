import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { beforeEach, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { commitFile, git, gitSandbox } from "../testing/git";
import { keepAdd } from "./keep-add";

const TestLayer = GitLayer.pipe(
  Layer.provideMerge(BunServices.layer),
  // The default provider remembers the environment of the first test.
  Layer.provideMerge(
    ConfigProvider.layer(Effect.sync(() => ConfigProvider.fromEnvRecord({ ...process.env }))),
  ),
);
const sandbox = gitSandbox();
beforeEach(() => vi.stubEnv("HOME", sandbox.root));

/** Creates `~/<name>`, a git repo with the given origin. */
const checkout = (name: string, origin?: string): string => {
  const dir = join(sandbox.root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (origin !== undefined) {
    git(dir, "remote", "add", "origin", origin);
  }
  return dir;
};

const configFile = () => join(sandbox.root, "conf", "twig.yaml");
const writeConfigText = (text: string): void => {
  mkdirSync(join(sandbox.root, "conf"));
  writeFileSync(configFile(), text, { mode: 0o600 });
};

it.effect("creates a private config, then adds to it", () =>
  Effect.gen(function* () {
    const config = configFile();
    yield* keepAdd({ config, target: checkout("a", "https://github.com/me/a.git") });
    yield* keepAdd({ config, target: "you/not-cloned" });
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(readFileSync(config, "utf8")).toBe(
      `keep:
  repos:
    - repo: me/a
      destination: ~/a
    - repo: you/not-cloned
      destination: ${process.cwd()}/not-cloned
`,
    );
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([
      "added me/a at ~/a to ~/conf/twig.yaml",
      `added you/not-cloned at ${process.cwd()}/not-cloned to ~/conf/twig.yaml`,
      "clone it with `twig keep clone you/not-cloned`",
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("registers the whole checkout when given a subdirectory", () =>
  Effect.gen(function* () {
    const dir = join(checkout("a", "git@github.com:me/a.git"), "sub");
    mkdirSync(dir);
    yield* keepAdd({ config: configFile(), target: dir });
    expect(readFileSync(configFile(), "utf8")).toContain(
      "- repo: git@github.com:me/a.git\n      destination: ~/a\n",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses a linked worktree, pointing at the main one", () =>
  Effect.gen(function* () {
    const main = checkout("a", "https://github.com/me/a");
    commitFile({ dir: main, file: "README" });
    const linked = join(sandbox.root, "a.x");
    git(main, "worktree", "add", "-q", linked);
    const error = yield* Effect.flip(keepAdd({ config: configFile(), target: linked }));
    expect(error.message).toContain("is a linked worktree");
    expect(error.message).toContain(`add the main one instead: ${main}`);
    expect(existsSync(configFile())).toBe(false);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("expands insteadOf shortcuts, and never stores credentials", () =>
  Effect.gen(function* () {
    const config = configFile();
    const short = checkout("short", "gh:me/short");
    git(short, "config", "url.https://github.com/.insteadOf", "gh:");
    yield* keepAdd({ config, target: short });
    yield* keepAdd({ config, target: checkout("s", "https://me:hunter2@example.com/me/s.git") });
    const text = readFileSync(config, "utf8");
    expect(text).toContain("- repo: me/short\n");
    expect(text).toContain("- repo: example.com/me/s\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("keeps the mode and a symlink, and leaves no draft behind", () =>
  Effect.gen(function* () {
    writeConfigText("# mine\nkeep:\n");
    chmodSync(configFile(), 0o640);
    const link = join(sandbox.root, "link.yaml");
    symlinkSync(configFile(), link);
    yield* keepAdd({ config: link, target: "me/a" });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(statSync(configFile()).mode & 0o777).toBe(0o640);
    expect(readFileSync(configFile(), "utf8")).toMatch(/^# mine\nkeep:\n {2}repos:\n/);
    expect(readdirSync(join(sandbox.root, "conf"))).toEqual(["twig.yaml"]);
  }).pipe(Effect.provide(TestLayer)),
);

const KEPT = "keep:\n  repos:\n    - repo: me/a\n      destination: ~/a\n";

it.effect.each([
  [
    "a repo that is already kept",
    KEPT,
    "b",
    "git@github.com:Me/A.git",
    "me/a is already kept at ~/a",
  ],
  [
    "a nested checkout",
    KEPT,
    "a/b",
    "https://github.com/me/b",
    "is inside the destination of me/a",
  ],
  ["a checkout without origin", KEPT, "b", undefined, "has no origin remote"],
  ["a local origin", KEPT, "b", "/srv/b.git", "origin is a local path"],
  ["an invalid config", "kep:\n", "b", "https://github.com/me/b", "unknown key"],
  [
    "a layout it can't edit",
    "keep: {}\n",
    "b",
    "https://github.com/me/b",
    "add it by hand under keep.repos:\n- repo: me/b\n  destination: ~/b",
  ],
  // The config would expand it.
  ["a path with a variable", KEPT, "$HOME", "https://github.com/me/b", "add it by hand"],
] as const)("refuses %s, leaving the config alone", ([, text, name, origin, message]) =>
  Effect.gen(function* () {
    writeConfigText(text);
    const error = yield* Effect.flip(
      keepAdd({ config: configFile(), target: checkout(name, origin) }),
    );
    expect(error.message).toContain(message);
    expect(readFileSync(configFile(), "utf8")).toBe(text);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses something that is neither a directory nor a repo", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(keepAdd({ config: configFile(), target: "nope" }));
    expect(error.message).toBe(
      '"nope" is not owner/repo, host/owner/repo or a full URL, nor an existing directory',
    );
  }).pipe(Effect.provide(TestLayer)),
);
