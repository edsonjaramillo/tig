import { expect, it } from "@effect/vitest";

import { makeProgressReader } from "./git-progress";

it("splits on carriage returns and newlines, also if a chunk ends in the middle of a line", () => {
  const reader = makeProgressReader();
  const chunks = [
    "Cloning into 'x'...\nremote: Counting obj",
    "ects:  50% (1/2)        \rremote: Counting objects: 100% (2/2)        \r",
    "Receiving objects:  50%",
    " (1/2)\rReceiving",
    " objects: 100% (2/2), done.\n",
  ];
  expect(chunks.map((chunk) => reader.read(chunk))).toEqual([
    "Cloning into 'x'...",
    "remote: Counting objects: 100% (2/2)",
    undefined,
    "Receiving objects:  50% (1/2)",
    "Receiving objects: 100% (2/2), done.",
  ]);
  expect(reader.messages()).toBe("");
});

it("keeps messages apart from progress", () => {
  const reader = makeProgressReader();
  reader.read("Cloning into '/a: b/x'...\n");
  reader.read("remote: Enumerating objects: 5, done.        \nremote: Enumerating objects: 7\r");
  reader.read("remote: Total 5 (delta 0), reused 0 (delta 0), pack-reused 0 (from 0)        \n");
  reader.read("remote: moved to elsewhere\n");
  reader.read("Receiving objects:  45% (9/20), 1.20 MiB | 3.00 MiB/s\r");
  reader.read("error: 403\n\nfatal: early");
  reader.read(" EOF");
  expect(reader.messages()).toBe("remote: moved to elsewhere\nerror: 403\n\nfatal: early EOF");
});

it.each([
  "Your session expired, log in and retry...",
  "error: 429, too many requests",
  "error: 429, denied.",
  "remote: error: 50% (1/2)",
  "The requested URL returned error: 403",
])("keeps a message that looks like progress: %s", (message) => {
  const reader = makeProgressReader();
  reader.read(`Cloning into 'x'...\n${message}\n`);
  expect(reader.messages()).toBe(message);
});

it.each([["denied (publickey).\r\nfatal: x\n"], ["denied (publickey).\r", "\nfatal: x\n"]])(
  "keeps messages that end with both: %j",
  (...chunks) => {
    const reader = makeProgressReader();
    for (const chunk of chunks) {
      reader.read(chunk);
    }
    expect(reader.messages()).toBe("denied (publickey).\nfatal: x");
  },
);
