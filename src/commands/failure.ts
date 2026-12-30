import { Runtime, Schema } from "effect";

/** A failure whose message is ready to print to the user. */
export class CommandError extends Schema.TaggedError<
  CommandError,
  { readonly brand: unique symbol }
>()("CommandError", {
  message: Schema.String,
}) {}

/** Exits 1, or with `exitCode`, without printing: the command already reported what went wrong. */
export class AlreadyReported extends Schema.TaggedError<
  AlreadyReported,
  { readonly brand: unique symbol }
>()("AlreadyReported", { exitCode: Schema.optionalKey(Schema.Int) }) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = this.exitCode ?? 1;
}
