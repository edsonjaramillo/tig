import { Console, Effect, FileSystem, Result, Schema, SchemaIssue } from "effect";
import type { PlatformError } from "effect";

import { resolveKeepSection } from "../keep/resolve";
import { ConfigFile } from "./schema";
import { parseYaml } from "./yaml";
import type { Problem } from "./yaml";

class ConfigReadError extends Schema.TaggedError<
  ConfigReadError,
  { readonly brand: unique symbol }
>()("ConfigReadError", {
  message: Schema.String,
}) {}

class InvalidConfig extends Schema.TaggedError<InvalidConfig, { readonly brand: unique symbol }>()(
  "InvalidConfig",
  {
    /** One `file:line:column: problem` per line. */
    message: Schema.String,
  },
) {}

const invalidConfig = (file: string, problems: ReadonlyArray<Problem>): InvalidConfig =>
  InvalidConfig.make({
    message: problems
      .toSorted((a, b) => a.line - b.line || a.column - b.column)
      .map(({ line, column, message }) => `${file}:${line}:${column}: ${message}`)
      .join("\n"),
  });

/** Formats a path the way users write it, e.g. `keep.repos[0].branch`. */
const formatPath = (path: ReadonlyArray<string | number>): string =>
  path
    .map((part, index) =>
      typeof part === "number" ? `[${part}]` : index === 0 ? part : `.${part}`,
    )
    .join("");

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();
const decodeConfigFile = Schema.decodeUnknownResult(ConfigFile, {
  errors: "all",
  onExcessProperty: "error",
});

/** Decodes and validates config text. `file` is only used in errors. */
export const parseConfig = Effect.fnUntraced(function* (text: string, file: string) {
  const source = parseYaml(text);
  if (Result.isFailure(source)) {
    return yield* invalidConfig(file, source.failure);
  }
  const { value, problemAt } = source.success;
  const locate = (path: ReadonlyArray<string | number>, message: string): Problem =>
    problemAt(path, path.length === 0 ? message : `${formatPath(path)}: ${message}`);

  const decoded = decodeConfigFile(value ?? {});
  if (Result.isFailure(decoded)) {
    const problems = formatIssue(decoded.failure.issue).issues.map((issue) => {
      const path = (issue.path ?? []).map((part) => {
        const key = typeof part === "object" ? part.key : part;
        return typeof key === "number" ? key : String(key);
      });
      return locate(path, issue.message);
    });
    return yield* invalidConfig(file, problems);
  }

  const { repos, problems } = yield* resolveKeepSection(decoded.success.keep ?? {});
  if (problems.length > 0) {
    return yield* invalidConfig(
      file,
      problems.map(({ path, message }) => locate(["keep", "repos", ...path], message)),
    );
  }
  return { keep: repos, protocol: decoded.success.keep?.protocol ?? "https" };
});

/** Hooks run shell commands, so a config others can write to deserves a warning. */
export const permissionWarning = ({
  file,
  mode,
}: {
  readonly file: string;
  readonly mode: number;
}): string | undefined =>
  (mode & 0o022) === 0
    ? undefined
    : `${file} is group- or world-writable (mode ${(mode & 0o777).toString(8).padStart(4, "0")}); its hooks run shell commands. Consider: chmod 600 ${file}`;

const readError = (file: string) => (error: PlatformError.PlatformError) =>
  ConfigReadError.make({
    message:
      error.reason._tag === "NotFound"
        ? `${file}: file not found`
        : `${file}: can't read the file: ${error.message}`,
  });

/** Reads a config that may not exist yet. */
export const readIfExists = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(readError(file)),
  );
});

/** Reads and validates the config at `file`, warning on stderr about unsafe permissions. */
export const loadConfig = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file).pipe(Effect.mapError(readError(file)));
  if (info.type === "Directory") {
    return yield* ConfigReadError.make({ message: `${file}: is a directory` });
  }
  const text = yield* fs.readFileString(file).pipe(Effect.mapError(readError(file)));
  const warning = permissionWarning({ file, mode: info.mode });
  if (warning !== undefined) {
    yield* Console.error(`warning: ${warning}`);
  }
  return yield* parseConfig(text, file);
});
