import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestConsole } from "effect/testing";

import { shellInit, SHELLS } from "./shell-init";

let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-test-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const isInstalled = (program: string): boolean =>
  (process.env["PATH"] ?? "").split(delimiter).some((dir) => existsSync(join(dir, program)));

/** Writes the function for a shell to a file. */
const writeFunction = Effect.fnUntraced(function* (shell: (typeof SHELLS)[number]) {
  yield* shellInit;
  const file = join(root, `init.${shell}`);
  writeFileSync(file, (yield* TestConsole.logLines).join("\n"));
  return file;
});

/** Behaves like twig, as far as the function can tell. */
const STAND_IN = `#!/bin/sh
case "$*" in
  "worktree add feat/x") echo "creating it" >&2; echo "$ROOT/new tree" ;;
  "worktree goto feat/x") echo "$ROOT/new tree" ;;
  "worktree goto nope") echo "no such worktree" >&2; exit 3 ;;
  "worktree add --help") printf 'Usage:\\n  the help\\n' ;;
  "worktree add feat/x -n") echo "would create it" >&2 ;;
  "worktree remove feat/other") echo "$ROOT/main" ;;
  "worktree remove .") rm -r "$ROOT/new tree"; echo "$ROOT/main" ;;
  "worktree remove . --delete-branch") rm -r "$ROOT/new tree"; echo "$ROOT/main"; exit 1 ;;
  "branch list") echo "a branch"; exit 4 ;;
  "") echo "no arguments"; exit 5 ;;
esac
`;

/** Valid in every shell. Each step logs the exit code and the directory after a command. */
const STEPS = [
  ["twig worktree add feat/x", "0 new tree"],
  ['cd "$ROOT/main"; twig worktree goto feat/x', "0 new tree"],
  ["twig worktree remove feat/other", "0 new tree"],
  ["twig worktree goto nope", "3 new tree"],
  ["twig worktree add --help", "0 new tree"],
  ["twig worktree remove .", "0 main"],
  ["twig worktree add feat/x -n", "0 main"],
  ['mkdir "$ROOT/new tree"; twig worktree add feat/x >"$ROOT/redirected"', "0 main"],
  ['cd "$(twig worktree add feat/x)"', "0 new tree"],
  ["twig worktree remove . --delete-branch", "1 main"],
  ["twig branch list", "4 main"],
  ["twig", "5 main"],
  ['test -z "$out$code"', "0 main"],
] as const;

const REPORT = String.raw`report() { printf "%s %s\n" "$?" "$PWD" >>"$ROOT/log"; }`;

const NO_CONFIG = {
  zsh: ["-f"],
  bash: ["--noprofile", "--norc"],
} as const;

/** Runs a script in a pseudo-terminal and returns what it shows. */
const runInTerminal = (shell: (typeof SHELLS)[number], file: string): string => {
  const command = [shell, ...NO_CONFIG[shell], file];
  return execFileSync(
    "script",
    process.platform === "linux"
      ? ["-qec", command.join(" "), "/dev/null"]
      : ["-q", "/dev/null", ...command],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      cwd: join(root, "main"),
      env: {
        ...process.env,
        ROOT: root,
        HOME: root,
        TERM: "dumb",
        PATH: `${join(root, "bin")}${delimiter}${process.env["PATH"] ?? ""}`,
      },
    },
  );
};

describe.each(SHELLS)("in %s", (shell) => {
  it.effect.skipIf(!isInstalled(shell))("is valid", () =>
    Effect.gen(function* () {
      const file = yield* writeFunction(shell);
      execFileSync(shell, [...NO_CONFIG[shell], "-n", file], { stdio: "pipe" });
    }),
  );

  it.effect.skipIf(!isInstalled(shell) || !isInstalled("script"))(
    "goes where twig says, keeping its exit code and output",
    () =>
      Effect.gen(function* () {
        for (const dir of ["bin", "main", "new tree"]) {
          mkdirSync(join(root, dir));
        }
        writeFileSync(join(root, "bin", "twig"), STAND_IN);
        chmodSync(join(root, "bin", "twig"), 0o755);
        const init = yield* writeFunction(shell);
        const file = join(root, "steps");
        const steps = STEPS.map(([command]) => `${command}\nreport\n`);
        writeFileSync(file, `source ${init}\n${REPORT}\n${steps.join("")}`);

        const shown = runInTerminal(shell, file);
        const logged = readFileSync(join(root, "log"), "utf8").trimEnd().split("\n");
        const results = logged.map((line) => line.replace(`${root}/`, ""));
        expect(STEPS.map(([command], index) => [command, results[index]])).toEqual(STEPS);
        for (const text of [
          "creating it",
          "no such worktree",
          "Usage:\r\n  the help\r\n",
          "would create it",
          "a branch",
          "no arguments",
        ]) {
          expect(shown).toContain(text);
        }
        // Paths that were followed aren't shown.
        expect(shown).not.toContain(root);
        expect(readFileSync(join(root, "redirected"), "utf8")).toBe(`${root}/new tree\n`);
      }),
  );
});
