import { execFileSync } from "node:child_process";
import {
  cpSync,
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

import { afterAll, afterEach, beforeEach, vi } from "@effect/vitest";

/** Runs git and returns its trimmed output. */
export const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

/** Writes `file` and commits it. */
export const commitFile = ({
  dir,
  file,
}: {
  readonly dir: string;
  readonly file: string;
}): void => {
  writeFileSync(join(dir, file), file);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", `update ${file}`);
};

/** Gives each test in the file a temporary directory and a git free of the user's config. */
export const gitSandbox = (): { readonly root: string } => {
  const sandbox = { root: "" };
  beforeEach(() => {
    sandbox.root = realpathSync(mkdtempSync(join(tmpdir(), "twig-test-")));
    // Node looks up commands slowly when $PATH is long; keep only the directory git is in and the
    // system ones. In a git hook the former is git's libexec directory, which doesn't have `sh`.
    const path = process.env["PATH"] ?? "";
    const gitDir = path.split(delimiter).find((dir) => existsSync(join(dir, "git")));
    vi.stubEnv(
      "PATH",
      [gitDir, "/usr/bin", "/bin"].filter((dir) => dir !== undefined).join(delimiter),
    );
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const role of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv(`GIT_${role}_NAME`, "Test");
      vi.stubEnv(`GIT_${role}_EMAIL`, "test@example.com");
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox.root, { recursive: true, force: true });
  });
  afterAll(() => {
    if (template !== undefined) {
      rmSync(template, { recursive: true, force: true });
      template = undefined;
    }
  });
  return sandbox;
};

let template: string | undefined;

/**
 * Returns a directory with a `bare` remote, the `work` clone that pushed its only commit, and a
 * fresh `clone`. Copying these is much faster than running git to create them for every test.
 */
const getTemplate = (): string => {
  if (template !== undefined) {
    return template;
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twig-template-")));
  try {
    buildTemplate(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  template = root;
  return root;
};

const buildTemplate = (root: string): void => {
  const bare = join(root, "bare");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "remote", "add", "origin", bare);
  commitFile({ dir: work, file: "README" });
  git(work, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", `file://${bare}`, "clone");
  // The sample hooks are half of the files to copy.
  for (const hooks of ["bare/hooks", "work/.git/hooks", "clone/.git/hooks"]) {
    rmSync(join(root, hooks), { recursive: true, force: true });
    mkdirSync(join(root, hooks));
  }
};

/** Copies a checkout from the template to `dir`, with `bare` as its origin. */
const copyCheckout = ({
  from,
  dir,
  bare,
}: {
  readonly from: "work" | "clone";
  readonly dir: string;
  readonly bare: string;
}): void => {
  const root = getTemplate();
  cpSync(join(root, from), dir, { recursive: true });
  const config = join(dir, ".git", "config");
  writeFileSync(config, readFileSync(config, "utf8").replaceAll(join(root, "bare"), bare));
};

/**
 * Clones a remote made by `createRemote` to `dir`. The clone only knows the remote's first commit;
 * use `git clone` if something was pushed since.
 */
export const cloneRemote = ({ bare, dir }: { readonly bare: string; readonly dir: string }): void =>
  copyCheckout({ from: "clone", dir, bare });

/** Clones a new remote to `<root>/proj`, with helpers to push what the clone doesn't know yet. */
export const cloneProject = (root: string) => {
  const { url, work, bare } = createRemote({ root, name: "proj" });
  const proj = join(root, "proj");
  cloneRemote({ bare, dir: proj });
  /** Pushes a commit to a branch, created from main if needed, and returns its hash. */
  const push = (branch: string, file = branch.replaceAll("/", "-")): string => {
    const exists = git(work, "branch", "--list", branch) !== "";
    git(work, "switch", "-q", ...(exists ? [branch] : ["-c", branch, "main"]));
    commitFile({ dir: work, file });
    git(work, "push", "-q", "origin", branch);
    return git(work, "rev-parse", "HEAD");
  };
  return { proj, url, bare, push };
};

/**
 * Creates a bare remote with one commit on `main`, and a clone to push more from. All remotes in a
 * test file start with the same commit.
 */
export const createRemote = ({ root, name }: { readonly root: string; readonly name: string }) => {
  const bare = join(root, "remotes", `${name}.git`);
  const work = join(root, "work", name);
  cpSync(join(getTemplate(), "bare"), bare, { recursive: true });
  copyCheckout({ from: "work", dir: work, bare });
  return { url: `file://${bare}`, bare, work };
};
