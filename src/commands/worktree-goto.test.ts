import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, git, gitSandbox } from "../testing/git";
import { worktreeGoto } from "./worktree-goto";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

it.effect("prints the path for the shell function", () =>
  Effect.gen(function* () {
    const { proj } = cloneProject(sandbox.root);
    const linked = join(sandbox.root, "linked");
    git(proj, "worktree", "add", "-q", "-b", "x", linked);
    vi.spyOn(process, "cwd").mockReturnValue(proj);
    yield* worktreeGoto({ branch: "x", isTerminal: false });
    const missing = yield* Effect.flip(worktreeGoto({ branch: "y", isTerminal: false }));
    expect(missing.message).toContain("twig worktree add y");
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([linked]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect.each([
  ["/bin/zsh", 'add this to ~/.zshrc: eval "$(twig shell-init zsh)"'],
  ["/usr/local/bin/bash", 'add this to ~/.bashrc: eval "$(twig shell-init bash)"'],
  ["/bin/tcsh", "see `twig shell-init --help`"],
  ["", "see `twig shell-init --help`"],
] as const)("says how to set up %s if the function isn't loaded", ([shell, setup]) =>
  Effect.gen(function* () {
    const env = ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SHELL: shell }));
    const error = yield* Effect.flip(worktreeGoto({ branch: "x", isTerminal: true })).pipe(
      Effect.provide(env),
    );
    expect(error.message).toBe(`goto needs shell integration; ${setup}`);
    const logged = yield* TestConsole.logLines;
    expect(logged).toEqual([]);
  }).pipe(Effect.provide(TestLayer)),
);
