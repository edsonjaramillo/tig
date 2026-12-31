import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { keepAdd } from "./keep-add";
import { keepRemove } from "./keep-remove";

const TestLayer = GitLayer.pipe(
  Layer.provideMerge(BunServices.layer),
  // The default provider remembers the environment of the first test.
  Layer.provideMerge(
    ConfigProvider.layer(Effect.sync(() => ConfigProvider.fromEnvRecord({ ...process.env }))),
  ),
);

let root = "";
let config = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
  config = join(root, "twig.yaml");
  vi.stubEnv("HOME", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const KEPT = `keep:
  repos:
    - repo: me/a
      destination: ~/a
    # b
    - repo: me/b
      destination: ~/b
    - repo: you/b
      destination: ~/you-b
`;

it.effect("removes repos by name, leaving their checkouts alone", () =>
  Effect.gen(function* () {
    writeFileSync(config, KEPT);
    mkdirSync(join(root, "a"));
    yield* keepRemove({ config, names: ["ME/B", "a", "me/a"] });
    expect(readFileSync(config, "utf8")).toBe(
      "keep:\n  repos:\n    - repo: you/b\n      destination: ~/you-b\n",
    );
    expect(existsSync(join(root, "a"))).toBe(true);
    const progress = yield* TestConsole.errorLines;
    expect(progress).toEqual([
      "removed me/a from ~/twig.yaml",
      "the checkout at ~/a is still there",
      "removed me/b from ~/twig.yaml",
    ]);
    yield* keepRemove({ config, names: ["b"] });
    expect(readFileSync(config, "utf8")).toBe("keep:\n  repos:\n");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("undoes keep add", () =>
  Effect.gen(function* () {
    writeFileSync(config, KEPT);
    yield* keepAdd({ config, target: "you/new" });
    expect(readFileSync(config, "utf8")).not.toBe(KEPT);
    yield* keepRemove({ config, names: ["new"] });
    expect(readFileSync(config, "utf8")).toBe(KEPT);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  ["an unknown name", KEPT, ["a", "nope"], '"nope" matches no kept repo'],
  ["an ambiguous name", KEPT, ["b"], '"b" is ambiguous: use one of me/b, you/b'],
  [
    "a flow list",
    "keep:\n  repos: [{repo: me/a, destination: /a}]\n",
    ["a"],
    "can't remove me/a automatically; remove it by hand under keep.repos",
  ],
  [
    "an anchor that another entry uses",
    "keep:\n  repos:\n    - repo: me/a\n      destination: /a\n      post_pull: &p [x]\n    - repo: me/b\n      destination: /b\n      post_pull: *p\n",
    ["a"],
    "can't remove me/a automatically",
  ],
] as const)("refuses %s, leaving the config alone", ([, text, names, message]) =>
  Effect.gen(function* () {
    writeFileSync(config, text);
    const error = yield* Effect.flip(keepRemove({ config, names }));
    expect(error.message).toContain(message);
    expect(readFileSync(config, "utf8")).toBe(text);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("removes nothing from a config that doesn't exist", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(keepRemove({ config, names: ["a"] }));
    expect(error.message).toContain('"a" matches no kept repo');
    expect(existsSync(config)).toBe(false);
  }).pipe(Effect.provide(TestLayer)),
);
