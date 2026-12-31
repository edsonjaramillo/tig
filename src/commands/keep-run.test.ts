import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Layer, Runtime } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, createRemote, gitSandbox } from "../testing/git";
import { keepRun } from "./keep-run";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();

/** Keeps me/a and me/b, which are cloned, me/missing, and me/broken, which is a plain directory. */
const setup = (words: ReadonlyArray<string>, names: ReadonlyArray<string>) => {
  const { root } = sandbox;
  const entries = ["a", "b", "missing", "broken"].map((name) => {
    const { url, bare } = createRemote({ root, name: `me/${name}` });
    if (name === "a" || name === "b") {
      cloneRemote({ bare, dir: join(root, name) });
    }
    return `    - repo: ${url}\n      destination: ${root}/${name}\n`;
  });
  mkdirSync(join(root, "broken"));
  const config = join(root, "twig.yaml");
  writeFileSync(config, `keep:\n  repos:\n${entries.join("")}`, { mode: 0o600 });
  return { config, names, words, jobs: 4, shell: false, dryRun: false, all: false, json: false };
};

const printed = TestConsole.logLines.pipe(Effect.map((lines) => lines.join("\n")));

it.effect("prints output in config order, with the TWIG_* variables set", () =>
  Effect.gen(function* () {
    const script =
      '[ "$TWIG_REPO_NAME" = me/a ] && /bin/sleep 0.2; echo "$TWIG_REPO_NAME $TWIG_DEFAULT_BRANCH"; echo err >&2; [ "$PWD" = "$TWIG_DESTINATION" ]';
    yield* keepRun(setup(["sh", "-c", script], ["a", "b", "missing"]));
    const output = yield* printed;
    expect(output).toBe(
      [
        "==> me/a\nme/a main\nerr",
        "==> me/b\nme/b main\nerr",
        "==> me/missing (skipped: missing)",
        "ran 2 · skipped 1",
      ].join("\n"),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("passes words on untouched, or joins them with --shell", () =>
  Effect.gen(function* () {
    const options = setup(["/bin/echo", "$TWIG_REPO_NAME", "|", "/usr/bin/tr a-z A-Z"], ["a"]);
    yield* keepRun(options);
    yield* keepRun({ ...options, shell: true });
    const output = yield* printed;
    expect(output).toBe(
      "==> me/a\n$TWIG_REPO_NAME | /usr/bin/tr a-z A-Z\nran 1\n==> me/a\nME/A\nran 1",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("only counts silent successes, unless --all is given", () =>
  Effect.gen(function* () {
    const options = setup(["sh", "-c", ":"], ["a", "b"]);
    yield* keepRun(options);
    yield* keepRun({ ...options, all: true });
    const output = yield* printed;
    expect(output).toBe("ran 2\n==> me/a\n==> me/b\nran 2");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("runs nothing in a dry run", () =>
  Effect.gen(function* () {
    yield* keepRun({ ...setup(["false"], ["a", "missing"]), dryRun: true });
    const output = yield* printed;
    expect(output).toBe(
      "==> me/a (would run: false)\n==> me/missing (skipped: missing)\nwould run 1 · skipped 1",
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  ["the command's code if one checkout ran", "exit 7", ["a"], 7],
  ["the command's code if the others were skipped", "exit 7", ["a", "missing"], 7],
  ["1 if several ran", "exit 7", ["a", "b"], 1],
  ["1 if another repo failed too", "exit 7", ["a", "broken"], 1],
  ["1 if only another repo failed", "exit 0", ["a", "broken"], 1],
  ["1 if the command was killed", "kill -9 $$", ["a"], 1],
] as const)("exits with %s", ([, script, names, code]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(keepRun({ ...setup([script], names), shell: true }));
    expect(error._tag).toBe("AlreadyReported");
    expect(Runtime.getErrorExitCode(error)).toBe(code);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("reports a command that doesn't exist", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(keepRun(setup(["no-such-command"], ["a"])));
    expect(Runtime.getErrorExitCode(error)).toBe(127);
    const output = yield* printed;
    expect(output).toMatch(/^==> me\/a \(exited with code 127\)\n.*no-such-command.*not found/);
  }).pipe(Effect.provide(TestLayer)),
);

it.live("prints finished results on interruption", () =>
  Effect.gen(function* () {
    const script =
      'echo "$TWIG_REPO_NAME"; [ "$TWIG_REPO_NAME" = me/b ] || exec /bin/sleep 30; echo > done';
    const fiber = yield* Effect.forkChild(keepRun(setup(["sh", "-c", script], ["a", "b"])));
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(existsSync(join(sandbox.root, "b", "done"))).toBe(true), {
        timeout: 4000,
      }),
    );
    // Give twig a moment to notice that the command ended.
    yield* Effect.sleep("300 millis");
    yield* Fiber.interrupt(fiber);
    const output = yield* printed;
    expect(output).toBe("==> me/a (interrupted)\n==> me/b\nme/b\nran 1 · interrupted 1");
  }).pipe(Effect.provide(Layer.merge(TestLayer, TestConsole.layer))),
);

it.effect("prints only JSON with --json", () =>
  Effect.gen(function* () {
    yield* keepRun({ ...setup(["/bin/echo", "hi"], ["a", "missing"]), json: true });
    const output = yield* printed;
    expect(JSON.parse(output)).toMatchObject([
      { name: "me/a", outcome: "ran", output: "hi\n", exitCode: 0, note: null },
      { name: "me/missing", outcome: "skipped", note: "missing", exitCode: null },
    ]);
  }).pipe(Effect.provide(TestLayer)),
);
