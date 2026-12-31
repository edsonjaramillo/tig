import { layer as BunPathLayer } from "@effect/platform-bun/BunPath";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import { locateConfig } from "./path";

const withEnv = (env: Record<string, string>) =>
  Layer.merge(BunPathLayer, ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)));

it.effect.each([
  ["the default", { HOME: "/h" }, undefined, "/h/.config/twig.yaml"],
  ["XDG_CONFIG_HOME", { HOME: "/h", XDG_CONFIG_HOME: "/xdg" }, undefined, "/xdg/twig.yaml"],
  [
    "a relative XDG_CONFIG_HOME",
    { HOME: "/h", XDG_CONFIG_HOME: "x" },
    undefined,
    "/h/.config/twig.yaml",
  ],
  [
    "TWIG_CONFIG being ignored",
    { HOME: "/h", TWIG_CONFIG: "/t.yaml" },
    undefined,
    "/h/.config/twig.yaml",
  ],
  ["--config", { XDG_CONFIG_HOME: "/xdg" }, "/flag.yaml", "/flag.yaml"],
] as const)("locates the config with %s", ([, env, flag, expected]) =>
  Effect.gen(function* () {
    expect((yield* locateConfig(flag)).path).toBe(expected);
  }).pipe(Effect.provide(withEnv(env))),
);

it.effect("fails without $HOME", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(locateConfig(undefined));
    expect(error.message).toContain("$HOME is not set");
  }).pipe(Effect.provide(withEnv({}))),
);
