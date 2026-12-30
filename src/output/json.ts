import { Console } from "effect";

/** Prints a value as JSON for scripts. Fields that are `undefined` become null, not left out. */
export const printJson = (value: unknown) =>
  Console.log(JSON.stringify(value, (_key, field: unknown) => field ?? null, 2));
