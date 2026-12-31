import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, createRemote, gitSandbox } from "../testing/git";
import { keepApply } from "./keep-apply";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();

/** Keeps me/present, which is cloned, and me/missing, whose post_clone hook is `hook`. */
const setup = (hook: string) => {
  const { root } = sandbox;
  const present = createRemote({ root, name: "me/present" });
  const missing = createRemote({ root, name: "me/missing" });
  cloneRemote({ bare: present.bare, dir: join(root, "present") });
  const config = join(root, "twig.yaml");
  writeFileSync(
    config,
    `keep:
  repos:
    - repo: ${present.url}
      destination: ${root}/present
    - repo: ${missing.url}
      destination: ${root}/missing
      post_clone: [${hook}]
`,
    { mode: 0o600 },
  );
  return {
    command: "keep sync",
    config,
    names: [],
    jobs: 4,
    noHooks: false,
    dryRun: false,
    verbose: false,
    hookTimeout: undefined,
    all: false,
    json: false,
  } as const;
};

/** Everything printed so far, with the temporary directory shortened to `<root>`. */
const printed = Effect.gen(function* () {
  const stdout = yield* TestConsole.logLines;
  const stderr = yield* TestConsole.errorLines;
  return {
    stdout: stdout.join("\n").replaceAll(sandbox.root, "<root>"),
    stderr: stderr.join("\n"),
  };
});

it.effect("shows only what changed", () =>
  Effect.gen(function* () {
    const options = setup("echo hi");
    yield* keepApply({ ...options, dryRun: true });
    yield* keepApply(options);
    yield* keepApply(options);
    const { stdout, stderr } = yield* printed;
    expect(stdout).toBe(
      [
        "REPO        RESULT       NOTE",
        "me/missing  would clone  into <root>/missing; hooks: echo hi",
        "would clone 1 · would fetch 1",
        "REPO        RESULT  NOTE",
        "me/missing  cloned",
        "cloned 1 · up-to-date 1",
        "up-to-date 2",
      ].join("\n"),
    );
    expect(stderr).toBe("");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("shows everything with --all, and hook output with --verbose", () =>
  Effect.gen(function* () {
    yield* keepApply({ ...setup("echo hi"), all: true, verbose: true });
    const { stdout, stderr } = yield* printed;
    expect(stdout).toContain("me/present  up-to-date");
    expect(stderr).toBe("==> me/missing: echo hi\nhi");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("explains a failed hook, and exits 1", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(keepApply(setup("echo oops; false")));
    expect(error._tag).toBe("AlreadyReported");
    const { stdout, stderr } = yield* printed;
    expect(stdout).toBe(
      [
        "REPO        RESULT  NOTE",
        'me/missing  failed  cloned, but hook "echo oops; false" exited with code 1; retry with `twig keep hooks post-clone me/missing`',
        "failed 1 · up-to-date 1",
      ].join("\n"),
    );
    expect(stderr).toBe("==> me/missing: echo oops; false (exited with code 1)\noops");
  }).pipe(Effect.provide(TestLayer)),
);

it.live("reports what was done and what was cut short on interruption", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      keepApply({ ...setup("echo > started; exec /bin/sleep 30"), jobs: 1, all: true }),
    );
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(existsSync(join(sandbox.root, "missing", "started"))).toBe(true), {
        timeout: 4000,
      }),
    );
    yield* Fiber.interrupt(fiber);
    const { stdout } = yield* printed;
    expect(stdout).toMatch(/me\/present +up-to-date/);
    expect(stdout).toMatch(
      /me\/missing +interrupted +during: .*twig keep hooks post-clone me\/missing/,
    );
    expect(stdout).toContain("interrupted 1 · up-to-date 1");
  }).pipe(Effect.provide(Layer.merge(TestLayer, TestConsole.layer))),
);

it.effect("prints only JSON with --json, including quiet repos and hook output", () =>
  Effect.gen(function* () {
    yield* Effect.flip(keepApply({ ...setup("echo oops; false"), json: true }));
    const { stdout, stderr } = yield* printed;
    expect(JSON.parse(stdout)).toMatchObject([
      { name: "me/present", outcome: "up-to-date", hookRuns: [], retry: null },
      {
        name: "me/missing",
        destination: "<root>/missing",
        outcome: "failed",
        hookRuns: [{ command: "echo oops; false", output: "oops\n" }],
        retry: "post-clone",
      },
    ]);
    expect(stderr).toBe("");
  }).pipe(Effect.provide(TestLayer)),
);
