import { Effect, FileSystem, Path, Result, Schema } from "effect";

import { parseConfig, readError } from "./load";
import { parseYaml } from "./yaml";

class ConfigInitError extends Schema.TaggedError<
  ConfigInitError,
  { readonly brand: unique symbol }
>()("ConfigInitError", { message: Schema.String }) {}

const STARTER = `# Repositories tig keeps on this machine. Run \`keep sync\` after editing.
keep:
  # protocol: https # https | ssh; default https; applies to shorthand repos
  repos:
    # - repo: owner/repo # owner/repo | host/owner/repo | full URL
    #   destination: ~/code/repo # required
    #   branch: main # optional; default: the remote's HEAD branch
    #   post_clone: [task build] # optional; run after a fresh clone
    #   post_pull: [go mod download] # optional; run after a pull that moved HEAD
`;

const hasKeepSection = (text: string): boolean => {
  const source = parseYaml(text);
  if (Result.isFailure(source)) {
    return false;
  }
  const { value } = source.success;
  return typeof value === "object" && "keep" in value;
};

/**
 * Appends a commented starter `keep:` section to the config, creating the file if needed. Fails
 * without touching anything if there already is one, or if the result would be invalid.
 */
export const addStarter = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const existing = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(readError(file)),
  );
  const text = existing ?? "";
  if (hasKeepSection(text)) {
    return yield* ConfigInitError.make({ message: `${file} already has a keep section` });
  }
  const separator = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const addition = separator + STARTER;
  yield* parseConfig(text, file);
  yield* parseConfig(text + addition, file).pipe(
    Effect.mapError(() =>
      ConfigInitError.make({
        message: `${file}: can't append a keep section to this file; add it by hand`,
      }),
    ),
  );

  yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
    // Appending leaves the existing text and permissions alone, and follows symlinks.
    Effect.andThen(fs.writeFileString(file, addition, { flag: "a", mode: 0o600 })),
    Effect.mapError((error) =>
      ConfigInitError.make({ message: `${file}: can't write the file: ${error.message}` }),
    ),
  );
  return { created: existing === undefined };
});
