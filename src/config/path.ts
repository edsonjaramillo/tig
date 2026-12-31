import { Config, Effect, Option, Path, Schema } from "effect";

/** Reads an environment variable; unset and empty both count as missing. */
export const envVar = (name: string): Effect.Effect<string | undefined> =>
  Config.option(Config.NonEmptyString(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

class ConfigPathError extends Schema.TaggedError<
  ConfigPathError,
  { readonly brand: unique symbol }
>()("ConfigPathError", {
  message: Schema.String,
}) {}

interface ConfigLocation {
  readonly path: string;
  /** The rule that chose the path. */
  readonly source: string;
}

/** Finds the config: `--config`, then `$XDG_CONFIG_HOME/twig.yaml`, then `~/.config/twig.yaml`. */
export const locateConfig = Effect.fnUntraced(function* (flag: string | undefined) {
  const path = yield* Path.Path;
  if (flag !== undefined) {
    return { path: path.resolve(flag), source: "--config" } satisfies ConfigLocation;
  }

  const xdg = yield* envVar("XDG_CONFIG_HOME");
  if (xdg !== undefined && path.isAbsolute(xdg)) {
    return {
      path: path.join(xdg, "twig.yaml"),
      source: "$XDG_CONFIG_HOME",
    } satisfies ConfigLocation;
  }

  const home = yield* envVar("HOME");
  if (home === undefined) {
    return yield* ConfigPathError.make({
      message: "can't locate the twig config: $HOME is not set",
    });
  }
  return {
    path: path.join(home, ".config", "twig.yaml"),
    source:
      xdg === undefined
        ? "default"
        : "default; $XDG_CONFIG_HOME is ignored because it is not absolute",
  } satisfies ConfigLocation;
});
