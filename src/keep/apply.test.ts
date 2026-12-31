import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { describe, expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";

import { layer as GitLayer } from "../services/git";
import { cloneRemote, commitFile, createRemote, git, gitSandbox } from "../testing/git";
import { keptRepo } from "../testing/kept";
import { applyRepo } from "./apply";
import type { Operation } from "./plan";
import type { KeptRepo } from "./resolve";

const TestLayer = GitLayer.pipe(Layer.provideMerge(BunServices.layer));
const sandbox = gitSandbox();

const apply = (
  repo: KeptRepo,
  operation: Operation,
  options: { readonly dryRun?: boolean; readonly hookTimeout?: number } = {},
) =>
  applyRepo(repo, {
    operation,
    dryRun: false,
    hookTimeout: undefined,
    onStep: () => Effect.void,
    ...options,
  }).pipe(Effect.provide(TestLayer));

const expectReport =
  (...args: Parameters<typeof apply>) =>
  (expected: object) =>
    apply(...args).pipe(Effect.map((actual) => expect(actual).toMatchObject(expected)));

const clone = { type: "clone", noHooks: false } as const;
const pull = { type: "pull", noHooks: false } as const;
const sync = { type: "sync", noHooks: false } as const;

const setup = (options: Partial<KeptRepo> = {}) => {
  const { root } = sandbox;
  const remote = createRemote({ root, name: "me/proj" });
  const repo = keptRepo({ root, url: remote.url, ...options });
  const read = (file: string) => readFileSync(join(repo.destination, file), "utf8");
  /** Pushes a commit that changes `file`. */
  const push = (file: string, content = file) => {
    writeFileSync(join(remote.work, file), content);
    git(remote.work, "add", file);
    git(remote.work, "commit", "-q", "-m", "update");
    git(remote.work, "push", "-q", "origin", "HEAD");
  };
  return { remote, repo, dir: repo.destination, read, push };
};

/** Like `setup`, with an up-to-date checkout. */
const setupCloned = (options?: Partial<KeptRepo>) => {
  const result = setup(options);
  cloneRemote({ bare: result.remote.bare, dir: result.dir });
  return result;
};

/** Waits until the hook has written the PID of its child, then returns it. */
const childPid = (dir: string) =>
  Effect.promise(() =>
    vi.waitFor(
      () => {
        const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 4000 },
    ),
  );
const expectDead = (pid: number) => {
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
};

describe("clone", () => {
  it.effect("clones and runs hooks once", () =>
    Effect.gen(function* () {
      const { repo, read } = setup({
        postClone: ['echo "$TWIG_REPO_NAME $TWIG_DESTINATION $TWIG_DEFAULT_BRANCH" >> hooked'],
      });
      yield* expectReport(repo, clone)({ outcome: "cloned", notes: [] });
      yield* expectReport(repo, clone)({ outcome: "present", hookRuns: [] });
      expect(read("hooked")).toBe(`me/proj ${repo.destination} main\n`);
    }),
  );

  it.effect("checks out the configured branch and can skip hooks", () =>
    Effect.gen(function* () {
      const { remote, repo, dir } = setup({ branch: "dev", postClone: ["touch hooked"] });
      git(remote.work, "push", "-q", "origin", "main:dev");
      yield* expectReport(repo, { type: "sync", noHooks: true })({
        outcome: "cloned",
      });
      expect(git(dir, "branch", "--show-current")).toBe("dev");
      expect(existsSync(join(dir, "hooked"))).toBe(false);
    }),
  );

  it.effect("ignores the user's clone.defaultRemoteName", () =>
    Effect.gen(function* () {
      const { repo } = setup();
      const config = join(sandbox.root, "gitconfig");
      writeFileSync(config, "[clone]\n\tdefaultRemoteName = upstream\n");
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      yield* apply(repo, clone);
      yield* expectReport(repo, clone)({ outcome: "present" });
    }),
  );

  it.effect("refuses an existing directory, even an empty one", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup();
      mkdirSync(dir);
      yield* expectReport(
        repo,
        clone,
      )({
        outcome: "failed",
        notes: ["destination is not a git checkout"],
      });
    }),
  );

  it.effect("reports a clone that fails", () =>
    Effect.gen(function* () {
      const repo = keptRepo({ root: sandbox.root, url: `file://${sandbox.root}/me/none.git` });
      const { outcome, notes } = yield* apply(repo, clone);
      expect(outcome).toBe("failed");
      expect(notes.join("")).toContain("git clone: fatal:");
      expect(existsSync(repo.destination)).toBe(false);
    }),
  );

  it.effect("says so when only checking out the files failed", () =>
    Effect.gen(function* () {
      const { repo, push } = setup({ postClone: ["touch hooked"] });
      push(".gitattributes", "README filter=broken");
      const config = join(sandbox.root, "gitconfig");
      writeFileSync(config, '[filter "broken"]\n\tsmudge = exit 1\n\trequired = true\n');
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      const { outcome, notes, retry } = yield* apply(repo, clone);
      expect(outcome).toBe("failed");
      expect(notes.join("")).toContain("cloned, but the checkout is incomplete");
      expect(retry).toBe("post-clone");
    }),
  );

  it.effect("uses an ssh command configured for the destination", () =>
    Effect.gen(function* () {
      const { root } = sandbox;
      const repo = keptRepo({ root, url: "ssh://git@example.invalid/me/proj.git" });
      const work = join(root, "work.config");
      writeFileSync(work, `[core]\n\tsshCommand = "echo used > ${root}/used; exit 1;"\n`);
      const config = join(root, "gitconfig");
      writeFileSync(config, `[includeIf "gitdir:${root}/"]\n\tpath = ${work}\n`);
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      yield* expectReport(repo, clone)({ outcome: "failed" });
      expect(existsSync(join(root, "used"))).toBe(true);
    }),
  );

  it.effect("keeps the checkout when a hook fails, and stops there", () =>
    Effect.gen(function* () {
      const { repo, dir } = setup({ postClone: ["echo out; echo err >&2; exit 3", "touch no"] });
      yield* expectReport(
        repo,
        clone,
      )({
        outcome: "failed",
        notes: ['cloned, but hook "echo out; echo err >&2; exit 3" exited with code 3'],
        hookRuns: [{ output: "out\nerr\n", problem: "exited with code 3" }],
        retry: "post-clone",
      });
      expect(existsSync(join(dir, "README"))).toBe(true);
      expect(existsSync(join(dir, "no"))).toBe(false);
    }),
  );
});

describe("pull", () => {
  it.effect("fast-forwards, running hooks only when HEAD moved", () =>
    Effect.gen(function* () {
      const { repo, read, push } = setupCloned({ postPull: ["echo x >> hooked"] });
      yield* expectReport(repo, pull)({ outcome: "up-to-date" });
      push("a");
      push("b");
      yield* expectReport(repo, sync)({ outcome: "pulled", notes: ["2 commits"] });
      yield* expectReport(repo, pull)({ outcome: "up-to-date" });
      expect(read("b")).toBe("b");
      expect(read("hooked")).toBe("x\n");
    }),
  );

  it.effect("keeps unrelated local changes", () =>
    Effect.gen(function* () {
      const { repo, read, push } = setupCloned();
      push("new");
      writeFileSync(join(repo.destination, "README"), "local");
      yield* expectReport(repo, pull)({ outcome: "pulled", notes: ["1 commit"] });
      expect(read("README")).toBe("local");
      expect(read("new")).toBe("new");
    }),
  );

  it.effect.each([
    ["unstaged", "README", false],
    ["staged", "README", true],
    ["untracked", "new", false],
  ] as const)("fails if %s changes are in the way, even with autostash", ([, file, staged]) =>
    Effect.gen(function* () {
      const { repo, dir, read, push } = setupCloned({ postPull: ["touch hooked"] });
      git(dir, "config", "merge.autoStash", "true");
      const head = git(dir, "rev-parse", "HEAD");
      push(file, "remote");
      writeFileSync(join(dir, file), "local");
      if (staged) {
        git(dir, "add", file);
      }
      const before = git(dir, "status", "--porcelain");
      yield* expectReport(
        repo,
        pull,
      )({
        outcome: "failed",
        notes: [`local changes are in the way of incoming commits: ${file}`],
        hookRuns: [],
      });
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
      expect(git(dir, "status", "--porcelain")).toBe(before);
      expect(read(file)).toBe("local");
    }),
  );

  it.live("finishes a fast-forward before it can be interrupted", () =>
    Effect.gen(function* () {
      const { repo, dir, push } = setupCloned();
      push("new");
      const file = (name: string) => join(dir, name);
      mkdirSync(file(".git/hooks"), { recursive: true });
      writeFileSync(
        file(".git/hooks/post-merge"),
        "#!/bin/sh\n: > started\n/bin/sleep 0.5\n: > finished\n",
        { mode: 0o755 },
      );
      const fiber = yield* Effect.forkChild(apply(repo, pull));
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(existsSync(file("started"))).toBe(true), { timeout: 4000 }),
      );
      yield* Fiber.interrupt(fiber);
      expect(existsSync(file("finished"))).toBe(true);
    }),
  );

  it.effect("fails when diverged and skips other branches", () =>
    Effect.gen(function* () {
      const { repo, dir, push } = setupCloned();
      push("new");
      commitFile({ dir, file: "local" });
      yield* expectReport(
        repo,
        pull,
      )({
        outcome: "failed",
        notes: ["diverged: 1 ahead, 1 behind"],
      });
      git(dir, "switch", "-q", "-c", "x");
      yield* expectReport(
        repo,
        pull,
      )({
        outcome: "skipped",
        notes: ["on x, not main"],
      });
    }),
  );

  it.effect("notices a renamed default branch", () =>
    Effect.gen(function* () {
      const { remote, repo } = setupCloned();
      git(remote.work, "push", "-q", "origin", "main:trunk");
      git(remote.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      yield* expectReport(
        repo,
        pull,
      )({
        outcome: "skipped",
        notes: ["on main, not trunk"],
        warnings: ["default branch renamed: main -> trunk"],
      });
    }),
  );

  it.effect("doesn't need the network off the configured branch", () =>
    Effect.gen(function* () {
      const { remote, repo } = setupCloned({ branch: "dev" });
      rmSync(remote.bare, { recursive: true });
      yield* expectReport(repo, pull)({ notes: ["on main, not dev"] });
    }),
  );
});

describe("dry run", () => {
  it.effect("changes nothing and stays offline", () =>
    Effect.gen(function* () {
      const { remote, repo, dir, push } = setup({
        postClone: ["touch hooked"],
        postPull: ["deps"],
      });
      const dryRun = { dryRun: true };
      yield* expectReport(
        repo,
        sync,
        dryRun,
      )({
        outcome: "would clone",
        notes: ["hooks: touch hooked"],
      });
      expect(existsSync(dir)).toBe(false);

      cloneRemote({ bare: remote.bare, dir });
      push("new");
      yield* expectReport(repo, sync, dryRun)({ outcome: "would fetch" });
      git(dir, "fetch", "-q");
      yield* expectReport(
        repo,
        sync,
        dryRun,
      )({
        outcome: "would pull",
        notes: ["1 commit", "hooks: deps"],
      });
      expect(existsSync(join(dir, "new"))).toBe(false);
      yield* expectReport(
        repo,
        { type: "hooks", kind: "post-clone" },
        dryRun,
      )({
        outcome: "would run hooks",
      });
      expect(existsSync(join(dir, "hooked"))).toBe(false);
    }),
  );
});

describe("hooks", () => {
  const postClone = { type: "hooks", kind: "post-clone" } as const;

  const slow = "/bin/sleep 30 & echo $! > pid; echo waiting; wait";

  it.effect("runs them again, without the git environment of a surrounding hook", () =>
    Effect.gen(function* () {
      const { repo, dir } = setupCloned({ postClone: ["git rev-parse --show-toplevel"] });
      vi.stubEnv("GIT_DIR", "/nowhere");
      const report = yield* apply(repo, postClone);
      vi.stubEnv("GIT_DIR", undefined);
      expect(report).toMatchObject({ outcome: "hooks ran", hookRuns: [{ output: `${dir}\n` }] });
    }),
  );

  it.live("ends the hook's children on interruption", () =>
    Effect.gen(function* () {
      const { repo, dir } = setupCloned({ postClone: [slow] });
      const fiber = yield* Effect.forkChild(apply(repo, postClone));
      const pid = yield* childPid(dir);
      yield* Fiber.interrupt(fiber);
      expectDead(pid);
    }),
  );

  it.live("ends the hook's children on timeout, keeping the output", () =>
    Effect.gen(function* () {
      const { repo, dir } = setupCloned({ postClone: [slow] });
      yield* expectReport(repo, postClone, { hookTimeout: 1 })({
        outcome: "failed",
        notes: [`hook "${slow}" timed out after 1s`],
        hookRuns: [{ output: "waiting\n" }],
      });
      const pid = yield* childPid(dir);
      expectDead(pid);
    }),
  );
});
