import { onTestFinished, vi } from "@effect/vitest";

/** Records what the current test writes directly to stderr, as if that is a terminal or not. */
export const recordStderr = ({
  isTTY,
}: {
  readonly isTTY: boolean;
}): { readonly written: ReadonlyArray<string> } => {
  const { stderr } = process;
  const original = Object.getOwnPropertyDescriptor(stderr, "isTTY");
  const written: Array<string> = [];
  const write = vi.spyOn(stderr, "write").mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  Object.defineProperty(stderr, "isTTY", { value: isTTY, configurable: true });
  onTestFinished(() => {
    write.mockRestore();
    if (original === undefined) {
      Reflect.deleteProperty(stderr, "isTTY");
    } else {
      Object.defineProperty(stderr, "isTTY", original);
    }
  });
  return { written };
};
