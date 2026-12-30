import { Schema } from "effect";

/** A struct whose unknown-key error lists the keys it accepts. */
const strictStruct = <const Fields extends Schema.Struct.Fields>(fields: Fields, message: string) =>
  Schema.Struct(fields).annotate({
    message,
    messageUnexpectedKey: `unknown key (known keys: ${Object.keys(fields).join(", ")})`,
  });

const text = (message: string) =>
  Schema.String.annotate({ message }).check(
    Schema.makeFilter((value: string) => (value.trim() === "" ? message : undefined)),
  );

const required = text("required").pipe(Schema.annotateKey({ messageMissingKey: "required" }));

/** An optional key that may also be left empty. `message` replaces the generic type error. */
const optional = <S extends Schema.Top>(schema: S, message: string) =>
  Schema.optionalKey(Schema.UndefinedOr(schema).annotate({ message }));

// The parts of `git check-ref-format` worth catching before git runs.
const Branch = Schema.String.check(
  Schema.makeFilter((value: string) =>
    /[\s~^:?*[\\]|^-/.test(value) ? `"${value}" is not a valid branch name` : undefined,
  ),
);

const Hooks = Schema.Array(text("must be a non-empty command"));
const hooksMessage = 'must be a list of commands, e.g. [task build] or one "- command" per line';

const RepoEntry = strictStruct(
  {
    repo: required,
    destination: required,
    branch: optional(Branch, "must be a branch name"),
    post_clone: optional(Hooks, hooksMessage),
    post_pull: optional(Hooks, hooksMessage),
  },
  "must be a mapping with repo, destination, ...",
);

const KeepSection = strictStruct(
  {
    protocol: optional(
      Schema.Literals(["https", "ssh"]).annotate({ message: "must be https or ssh" }),
      "must be https or ssh",
    ),
    repos: optional(
      Schema.Array(RepoEntry),
      'must be a list of repos; start each one with "- ", e.g. "- repo: owner/repo"',
    ),
  },
  "must be a mapping with protocol and repos",
);

export type KeepSection = typeof KeepSection.Type;

/** The whole config file. Every feature adds its top-level key here. */
export const ConfigFile = strictStruct(
  { keep: optional(KeepSection, "must be a mapping with protocol and repos") },
  "the config must be a mapping",
);
