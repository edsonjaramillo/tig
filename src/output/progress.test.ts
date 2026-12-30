import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { makeProgress } from "./progress";

const run = (isTTY: boolean) => {
  const written: Array<string> = [];
  const stream = { isTTY, columns: 20, write: (text: string) => written.push(text) > 0 };
  return Effect.gen(function* () {
    const progress = yield* makeProgress(stream, 2);
    yield* progress.update("me/a", "fetching\nmore than fits");
    yield* progress.finish("me/a");
  }).pipe(Effect.scoped, Effect.as(written));
};

it.effect("rewrites one line that fits, then erases it", () =>
  Effect.gen(function* () {
    const clear = "\r\u001B[2K";
    const written = yield* run(true);
    expect(written).toEqual([`${clear}0/2 me/a: fetching `, `${clear}1/2 `, clear]);
  }),
);

it.effect("makes way for other output, then comes back", () =>
  Effect.gen(function* () {
    const clear = "\r\u001B[2K";
    const written: Array<string> = [];
    const write = (text: string) => written.push(text) > 0;
    const progress = yield* makeProgress({ isTTY: true, columns: 20, write }, 2);
    yield* progress.interrupt(Effect.sync(() => write("output\n")));
    expect(written).toEqual([clear, "output\n", `${clear}0/2 `]);
  }).pipe(Effect.scoped),
);

it.effect("writes nothing when not on a terminal", () =>
  Effect.gen(function* () {
    const written = yield* run(false);
    expect(written).toEqual([]);
  }),
);
