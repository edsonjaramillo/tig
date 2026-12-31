import { layer as BunFileSystemLayer } from "@effect/platform-bun/BunFileSystem";
import { layer as BunPathLayer } from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import { loadConfig, parseConfig, permissionWarning } from "./load";

const TestLayer = Layer.mergeAll(
  BunFileSystemLayer,
  BunPathLayer,
  ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ HOME: "/home/me", CODE_DIR: "/code", EMPTY: "" }),
  ),
);

const entry = (repo: string, destination: string, extra = ""): string =>
  `    - repo: ${repo}\n      destination: ${destination}\n${extra}`;
const keep = (...entries: ReadonlyArray<string>): string => `keep:\n  repos:\n${entries.join("")}`;

describe("parseConfig accepts", () => {
  it.effect.each([
    ["an empty file", "", 0],
    ["only comments", "# nothing\n", 0],
    ["an empty keep section", "keep:\n", 0],
    ["the starter block", "keep:\n  repos:\n    # - repo: owner/repo\n", 0],
    ["empty optional keys", keep(entry("a/b", "/x", "      branch:\n      post_clone:\n")), 1],
    ["siblings sharing a prefix", keep(entry("a/b", "/x/b"), entry("c/d", "/x/bb")), 2],
    ["one name on two hosts", keep(entry("a/b", "/x"), entry("gitlab.com/a/b", "/y")), 2],
  ] as const)("%s", ([, yaml, count]) =>
    Effect.gen(function* () {
      const config = yield* parseConfig(yaml, "twig.yaml");
      expect(config.keep).toHaveLength(count);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a full entry", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(
        `keep:
  protocol: ssh
  repos:
    - repo: Owner/Repo
      destination: ~/code/repo/
      branch: 1.0
      post_clone: [task build]
      post_pull: [go mod download, task build]
`,
        "twig.yaml",
      );
      expect(config.keep).toEqual([
        {
          id: "github.com/owner/repo",
          name: "Owner/Repo",
          cloneUrl: "git@github.com:Owner/Repo.git",
          destination: "/home/me/code/repo",
          branch: "1.0",
          postClone: ["task build"],
          postPull: ["go mod download", "task build"],
        },
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("anchors and merge keys", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(
        `keep:
  repos:
    - &base
      repo: a/b
      destination: /x
      branch: dev
    - <<: *base
      repo: c/d
      destination: /y
`,
        "twig.yaml",
      );
      expect(config.keep.map(({ name, branch }) => [name, branch])).toEqual([
        ["a/b", "dev"],
        ["c/d", "dev"],
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );
});

describe("parseConfig rejects", () => {
  it.effect.each([
    ["an unknown top-level key", "kep:\n", "twig.yaml:1:1: kep: unknown key (known keys: keep)"],
    [
      "an unknown nested key",
      keep(entry("a/b", "/x", "      dir: /y\n")),
      ":5:7: keep.repos[0].dir",
    ],
    ["a non-mapping root", "- a\n", ":1:1: the config must be a mapping"],
    ["a non-mapping keep", "keep: [1]\n", ":1:1: keep: must be a mapping"],
    ["a non-list repos", "keep:\n  repos:\n    repo: a/b\n", ":2:3: keep.repos: must be a list"],
    [
      "non-list hooks",
      keep(entry("a/b", "/x", "      post_pull: a\n")),
      "must be a list of commands",
    ],
    ["an empty hook", keep(entry("a/b", "/x", '      post_pull: [" "]\n')), "non-empty command"],
    ["an empty list item", "keep:\n  repos:\n    -\n", "keep.repos[0]: must be a mapping"],
    ["a bad protocol", "keep:\n  protocol: git\n", ":2:3: keep.protocol: must be https or ssh"],
    ["a bad branch", keep(entry("a/b", "/x", "      branch: -x\n")), "not a valid branch name"],
    [
      "a missing destination",
      "keep:\n  repos:\n    - repo: a/b\n",
      ":3:7: keep.repos[0].destination: required",
    ],
    ["a bad repo", keep(entry("just-a-name", "/x")), ":3:7: keep.repos[0].repo: "],
    ["a relative destination", keep(entry("a/b", "code/b")), "is not an absolute path"],
    ["an undefined variable", keep(entry("a/b", "$NOPE/b")), "variable $NOPE"],
    ["an empty variable", keep(entry("a/b", "$EMPTY/b")), "variable $EMPTY"],
    [
      "a duplicate repo",
      keep(entry("a/b", "/x"), entry("A/B", "/y")),
      "github.com/a/b is already listed",
    ],
    [
      "a duplicate destination",
      keep(entry("a/b", "/x/T"), entry("c/d", "/x/t/")),
      "is the same as",
    ],
    ["a nested destination", keep(entry("a/b", "/x/T"), entry("c/d", "/x/t/d")), "is inside"],
    ["a parent destination", keep(entry("a/b", "/x/d"), entry("c/d", "/x")), "contains"],
    ["a second document", "keep: {}\n---\n", ":2:1: only one YAML document"],
    ["a duplicate key", "keep: {}\nkeep: {}\n", ":2:1: "],
    ["broken YAML", "keep: [1", "twig.yaml:1:"],
    ["an undefined alias", "keep: *nope\n", ":1:7: "],
    ["a self-referencing alias", "keep: &a\n  repos: *a\n", ":2:10: alias *a"],
  ] as const)("%s", ([, yaml, expected]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(parseConfig(yaml, "twig.yaml"));
      expect(error.message).toContain(expected);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("several problems at once, in file order", () =>
    Effect.gen(function* () {
      const yaml = keep(entry("nope", "rel"), entry("a/b", "~you/x"));
      const error = yield* Effect.flip(parseConfig(yaml, "f"));
      expect(error.message.split("\n").map((line) => line.split(" ")[0])).toEqual([
        "f:3:7:",
        "f:4:7:",
        "f:6:7:",
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );
});

it.effect("locates problems in reused entries where they are used, not at the anchor", () =>
  Effect.gen(function* () {
    const yaml = `keep:
  repos:
    - &base
      repo: a/b
      destination: /x
    - <<: *base
      destination: /y
    - *base
`;
    const error = yield* Effect.flip(parseConfig(yaml, "f"));
    expect(error.message.split("\n")).toEqual([
      "f:6:7: keep.repos[1].repo: github.com/a/b is already listed as keep.repos[0]",
      "f:8:7: keep.repos[2].destination: /x is the same as the destination of keep.repos[0]",
      "f:8:7: keep.repos[2].repo: github.com/a/b is already listed as keep.repos[0]",
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("locates a missing key at the entry that merges, not at the anchor", () =>
  Effect.gen(function* () {
    const yaml =
      "keep:\n  repos:\n    - &base\n      repo: a/b\n    - <<: *base\n      branch: x\n";
    const error = yield* Effect.flip(parseConfig(yaml, "f"));
    expect(error.message).toContain("f:5:7: keep.repos[1].destination: required");
  }).pipe(Effect.provide(TestLayer)),
);

describe("loadConfig", () => {
  it.effect("reports a missing file", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(loadConfig("/nope/twig.yaml"));
      expect(error.message).toBe("/nope/twig.yaml: file not found");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("reports a directory", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(loadConfig("/"));
      expect(error.message).toBe("/: is a directory");
    }).pipe(Effect.provide(TestLayer)),
  );

  it("warns only when others can write to the file", () => {
    expect(permissionWarning({ file: "f", mode: 0o10_0600 })).toBeUndefined();
    expect(permissionWarning({ file: "f", mode: 0o10_0664 })).toContain("mode 0664");
  });
});
