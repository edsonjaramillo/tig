import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { writeConfig } from "./write";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.effect.each([
  ["was edited", "old"],
  ["was created", undefined],
] as const)("doesn't overwrite a file that %s in the meantime", ([, previous]) =>
  Effect.gen(function* () {
    const file = join(root, "twig.yaml");
    writeFileSync(file, "theirs");
    const error = yield* Effect.flip(writeConfig({ file, previous, text: "mine" }));
    expect(error.message).toContain("can't write the file");
    expect(readFileSync(file, "utf8")).toBe("theirs");
    expect(readdirSync(root)).toEqual(["twig.yaml"]);
  }).pipe(Effect.provide(BunServices.layer)),
);

it.effect("lets only one of several writers win", () =>
  Effect.gen(function* () {
    const file = join(root, "twig.yaml");
    writeFileSync(file, "old");
    const texts = ["a", "b", "c", "d"];
    const results = yield* Effect.forEach(
      texts,
      (text) => Effect.result(writeConfig({ file, previous: "old", text })),
      { concurrency: "unbounded" },
    );
    const winners = texts.filter((_text, index) => results[index]?._tag === "Success");
    expect(winners).toEqual([readFileSync(file, "utf8")]);
    expect(readdirSync(root)).toEqual(["twig.yaml"]);
  }).pipe(Effect.provide(BunServices.layer)),
);
