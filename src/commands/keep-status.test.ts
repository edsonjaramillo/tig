import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, commitFile, createRemote, gitSandbox } from "../testing/git";
import { recordStderr } from "../testing/stderr";
import { keepStatus } from "./keep-status";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();
afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process.stdout, "isTTY");
});

/** Keeps me/clean, me/dirty, me/ahead, me/missing and, if asked, me/failed. */
const setup = (withFailed: boolean): string => {
  const { root } = sandbox;
  const names = ["clean", "dirty", "ahead", "missing", ...(withFailed ? ["failed"] : [])];
  for (const name of ["clean", "dirty", "ahead"]) {
    const { bare } = createRemote({ root, name: `me/${name}` });
    cloneRemote({ bare, dir: join(root, name) });
  }
  writeFileSync(join(root, "dirty", "README"), "changed");
  commitFile({ dir: join(root, "ahead"), file: "local" });
  mkdirSync(join(root, "failed"));
  const config = join(root, "twig.yaml");
  const entries = names.map(
    (name) =>
      `    - repo: file://${root}/remotes/me/${name}.git\n      destination: ${root}/${name}\n`,
  );
  writeFileSync(config, `keep:\n  repos:\n${entries.join("")}`, { mode: 0o600 });
  return config;
};

const defaults = {
  names: [],
  jobs: 4,
  fetch: false,
  dirty: false,
  outOfSync: false,
  all: false,
  json: false,
};

it.effect.each([
  ["what needs attention", {}, ["dirty", "ahead", "missing"]],
  ["everything with --all", { all: true }, ["clean", "dirty", "ahead", "missing"]],
  ["only dirty", { dirty: true }, ["dirty"]],
  ["dirty or out of sync", { dirty: true, outOfSync: true }, ["dirty", "ahead"]],
  ["only the filtered rows, even with --all", { outOfSync: true, all: true }, ["ahead"]],
  ["nothing but the summary", { names: ["clean"] }, []],
] as const)("shows %s", ([, options, shown]) =>
  Effect.gen(function* () {
    const config = setup(false);
    yield* keepStatus(Object.assign({ config }, defaults, options));
    const logged = yield* TestConsole.logLines;
    const lines = logged.join("\n").split("\n");
    expect(lines.slice(1, -1).map((line) => line.split(" ")[0])).toEqual(
      shown.map((name) => `me/${name}`),
    );
    expect(lines.at(-1)).toBe("names" in options ? "clean 1" : "clean 2 · dirty 1 · missing 1");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  ["fetching", true],
  ["checking", false],
] as const)("shows progress while %s, and erases it", ([step, fetch]) =>
  Effect.gen(function* () {
    const config = setup(false);
    const { written } = recordStderr({ isTTY: true });
    const options = { fetch, names: ["clean", "missing"], jobs: 1 };
    yield* keepStatus(Object.assign({ config }, defaults, options));
    const clear = "\r\u001B[2K";
    expect(written).toEqual([
      `${clear}0/2 me/clean: ${step}`,
      `${clear}1/2 `,
      `${clear}1/2 me/missing: ${step}`,
      `${clear}2/2 `,
      clear,
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("shows no progress without a terminal", () =>
  Effect.gen(function* () {
    const config = setup(false);
    const { written } = recordStderr({ isTTY: false });
    yield* keepStatus(Object.assign({ config }, defaults));
    expect(written).toEqual([]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("always shows failed repos, and exits 1", () =>
  Effect.gen(function* () {
    const config = setup(true);
    const error = yield* Effect.flip(
      keepStatus(Object.assign({ config }, defaults, { dirty: true })),
    );
    const logged = yield* TestConsole.logLines;
    const output = logged.join("\n");
    expect(error._tag).toBe("AlreadyReported");
    expect(output).toContain("destination is not a git checkout");
    expect(output).toContain("clean 2 · dirty 1 · missing 1 · failed 1");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("shows the local status if fetching fails, and exits 1", () =>
  Effect.gen(function* () {
    const config = setup(false);
    for (const name of ["clean", "dirty"]) {
      rmSync(join(sandbox.root, "remotes", "me", `${name}.git`), { recursive: true });
    }
    // The clean one passes the filter too, because it may be outdated.
    const options = { fetch: true, dirty: true };
    const error = yield* Effect.flip(keepStatus(Object.assign({ config }, defaults, options)));
    expect(error._tag).toBe("AlreadyReported");
    const logged = yield* TestConsole.logLines;
    const lines = logged.join("\n").split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toMatch(/^me\/clean .* main +clean +up-to-date +can't fetch: git fetch: /);
    expect(lines[2]).toMatch(/^me\/dirty .* main +dirty +up-to-date +can't fetch: git fetch: /);
    expect(lines[3]).toBe("clean 2 · dirty 1 · missing 1");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("tells a failed fetch from an unreadable status in JSON", () =>
  Effect.gen(function* () {
    const config = setup(true);
    rmSync(join(sandbox.root, "remotes", "me", "dirty.git"), { recursive: true });
    const options = { fetch: true, json: true, names: ["clean", "dirty", "failed"] };
    yield* Effect.flip(keepStatus(Object.assign({ config }, defaults, options)));
    const logged = yield* TestConsole.logLines;
    expect(JSON.parse(logged.join("\n"))).toMatchObject([
      { name: "me/clean", error: null, fetchError: null },
      { name: "me/dirty", worktree: "dirty", error: null, fetchError: expect.any(String) },
      { name: "me/failed", error: "destination is not a git checkout", fetchError: null },
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("prints every repo as JSON, with the same fields for each", () =>
  Effect.gen(function* () {
    const config = setup(true);
    yield* Effect.flip(keepStatus(Object.assign({ config }, defaults, { json: true })));
    const logged = yield* TestConsole.logLines;
    const items: ReadonlyArray<object> = JSON.parse(logged.join("\n"));
    expect(items).toMatchObject([
      { name: "me/clean", worktree: "clean", branch: "main", sync: { state: "up-to-date" } },
      { name: "me/dirty", worktree: "dirty" },
      { name: "me/ahead", sync: { state: "ahead", ahead: 1, behind: 0 }, error: null },
      { name: "me/missing", worktree: "missing", branch: null, sync: null, error: null },
      { name: "me/failed", worktree: null, error: "destination is not a git checkout" },
    ]);
    const keys = items.map((item) => Object.keys(item).toSorted().join(" "));
    expect(new Set(keys).size).toBe(1);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  ["in a terminal", false, true],
  ["never in JSON", true, false],
] as const)("colors the output %s", ([, json, colored]) =>
  Effect.gen(function* () {
    const config = setup(false);
    vi.stubEnv("NO_COLOR", "");
    vi.stubEnv("TERM", "xterm");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    yield* keepStatus(Object.assign({ config }, defaults, { json }));
    const logged = yield* TestConsole.logLines;
    const output = logged.join("\n");
    expect(output.includes("\u001B[")).toBe(colored);
    // Only the state columns: not the name, path or branch.
    // oxlint-disable-next-line no-control-regex
    const dirty = /^me\/dirty +\S+\/dirty +main +\u001B\[33mdirty\u001B\[0m /m;
    expect(dirty.test(output)).toBe(colored);
  }).pipe(Effect.provide(TestLayer)),
);
