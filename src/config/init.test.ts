import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { addStarter } from "./init";
import { loadConfig } from "./load";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.effect("creates a valid, private config and its directory, once", () =>
  Effect.gen(function* () {
    const file = join(root, "a", "b", "twig.yaml");
    const result = yield* addStarter(file);
    expect(result).toEqual({ created: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const config = yield* loadConfig(file);
    expect(config).toEqual({ keep: [], protocol: "https" });

    const before = readFileSync(file, "utf8");
    const error = yield* Effect.flip(addStarter(file));
    expect(error.message).toBe(`${file} already has a keep section`);
    expect(readFileSync(file, "utf8")).toBe(before);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect("appends through a symlink, keeping the text and mode", () =>
  Effect.gen(function* () {
    const target = join(root, "real.yaml");
    const file = join(root, "twig.yaml");
    writeFileSync(target, "# mine");
    chmodSync(target, 0o640);
    symlinkSync(target, file);
    const result = yield* addStarter(file);
    expect(result).toEqual({ created: false });
    expect(readFileSync(target, "utf8")).toMatch(/^# mine\n\n# Repositories .*\nkeep:\n/);
    expect(statSync(target).mode & 0o777).toBe(0o640);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect.each([
  ["an empty keep section", "keep:\n", "already has a keep section"],
  ["an unknown key", "kep:\n", "twig.yaml:1:1: kep: unknown key"],
  ["a flow mapping", "{}\n", "can't append a keep section"],
  ["broken YAML", 'a: "\n', "twig.yaml:"],
] as const)("leaves a config with %s alone", ([, text, message]) =>
  Effect.gen(function* () {
    const file = join(root, "twig.yaml");
    writeFileSync(file, text);
    const error = yield* Effect.flip(addStarter(file));
    expect(error.message).toContain(message);
    expect(readFileSync(file, "utf8")).toBe(text);
  }).pipe(Effect.provide(BunServices.layer)),
);
