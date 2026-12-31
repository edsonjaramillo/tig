import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestConsole } from "effect/testing";

import { layer as GitLayer } from "../services/git";
import { cloneProject, commitFile, git, gitSandbox } from "../testing/git";
import { worktreeList } from "./worktree-list";

const sandbox = gitSandbox();
afterEach(() => vi.restoreAllMocks());

/** Lists the worktrees and returns the cells of each row, without the header. */
const list = Effect.fnUntraced(
  function* (cwd: string) {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    yield* worktreeList({ json: false });
    const table = String((yield* TestConsole.logLines).at(-1));
    return table
      .split("\n")
      .slice(1)
      .map((line) => [line.slice(0, 1), ...line.slice(2).split(/ {2,}/)]);
  },
  Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))),
);

const currentOf = (rows: ReadonlyArray<ReadonlyArray<string>>) =>
  rows.flatMap(([mark, branch]) => (mark === "*" ? [branch] : []));

it.effect("shows the state of each worktree, the main one first", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    const add = (name: string, ...args: ReadonlyArray<string>): string => {
      const dir = join(root, name);
      git(proj, "worktree", "add", "-q", ...args, dir);
      return dir;
    };
    const changed = add("changed", "-b", "changed");
    writeFileSync(join(changed, "README"), "changed");
    const untracked = add("with space", "-b", "untracked");
    writeFileSync(join(untracked, "new"), "");
    const detached = add("detached", "--detach", "--lock");
    const gone = add("gone", "-b", "gone");
    rmSync(gone, { recursive: true });
    const goneLocked = add("gone-locked", "-b", "gone-locked", "--lock");
    rmSync(goneLocked, { recursive: true });
    const broken = add("broken", "-b", "broken");
    writeFileSync(join(broken, ".git"), "gitdir: /nowhere");
    const bare = add("without-git", "-b", "without-git");
    rmSync(join(bare, ".git"));

    const rows = yield* list(proj);
    expect(rows[0]).toEqual(["*", "main", proj, "main, clean"]);
    // Git doesn't promise an order for the linked ones.
    const linked = rows.slice(1).toSorted((a, b) => (a[1] ?? "").localeCompare(b[1] ?? ""));
    expect(linked).toEqual([
      [" ", "(detached)", detached, "clean, locked"],
      [" ", "broken", broken, "unknown"],
      [" ", "changed", changed, "dirty"],
      [" ", "gone", gone, "gone"],
      [" ", "gone-locked", goneLocked, "gone"],
      [" ", "untracked", untracked, "dirty"],
      [" ", "without-git", bare, "unknown"],
    ]);
  }),
);

it.effect("marks the innermost worktree that contains the current directory", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    const nested = join(proj, "trees", "x");
    git(proj, "worktree", "add", "-q", "-b", "x", nested);
    // Its path starts with that of another one.
    git(proj, "worktree", "add", "-q", "-b", "xy", `${nested}y`);
    mkdirSync(join(nested, "sub"));
    const link = join(root, "link");
    symlinkSync(join(nested, "sub"), link);
    for (const [cwd, branch] of [
      [join(proj, "trees"), "main"],
      [join(nested, "sub"), "x"],
      [link, "x"],
      [`${nested}y`, "xy"],
    ] as const) {
      const rows = yield* list(cwd);
      expect(currentOf(rows)).toEqual([branch]);
      expect(rows[0]?.slice(1, 3)).toEqual(["main", proj]);
    }
  }),
);

it.effect("lists the worktrees of a bare repo", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { bare } = cloneProject(root);
    const linked = join(root, "linked");
    git(bare, "worktree", "add", "-q", linked, "main");
    const rows = yield* list(linked);
    expect(rows).toEqual([
      [" ", "(bare)", bare, "main"],
      ["*", "main", linked, "clean"],
    ]);
  }),
);

it.effect("shows the root of a submodule instead of its git directory", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj, url } = cloneProject(root);
    git(proj, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", url, "sub");
    const sub = join(proj, "sub");
    const linked = join(root, "linked");
    git(sub, "worktree", "add", "-q", "-b", "x", linked);
    for (const cwd of [sub, linked]) {
      const rows = yield* list(cwd);
      expect(rows[0]?.slice(1)).toEqual(["main", sub, "main, clean"]);
    }
  }),
);

it.effect("prints separate fields as JSON, with full paths", () =>
  Effect.gen(function* () {
    const { root } = sandbox;
    const { proj } = cloneProject(root);
    commitFile({ dir: proj, file: "a" });
    vi.stubEnv("HOME", root);
    const linked = join(root, "linked");
    git(proj, "worktree", "add", "-q", "--lock", "--detach", linked);
    vi.spyOn(process, "cwd").mockReturnValue(proj);
    yield* worktreeList({ json: true }).pipe(
      Effect.provide(GitLayer.pipe(Layer.provideMerge(BunServices.layer))),
    );
    const [printed] = yield* TestConsole.logLines;
    expect(JSON.parse(String(printed))).toEqual([
      {
        branch: "main",
        path: proj,
        current: true,
        main: true,
        bare: false,
        state: "clean",
        locked: false,
      },
      {
        branch: null,
        path: linked,
        current: false,
        main: false,
        bare: false,
        state: "clean",
        locked: true,
      },
    ]);
  }),
);
