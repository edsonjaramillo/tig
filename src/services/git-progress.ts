/**
 * What `git clone --progress` prints besides messages: `Title: 45% (9/20)`, `Title: 20, done.` and
 * a summary by the server. Matches the shape, because the words can be translated. It's strict:
 * missing something makes an error longer, but matching too much would hide the reason.
 */
const NOISE =
  /^(?!(?:remote: )?(?:error|fatal|warning):)(?:remote: )?(?:[^:]+: +\d+(?:% \(\d+\/\d+\)|, (?:.+ \| .+, )?\S+\.$)|Total \d+ \()/i;

/** `Cloning into 'x'...`, but not an error. Only the first line can be this. */
const OPENING = /^(?!\w+: ).*\.{3}$/;

/** Takes what git writes to stderr apart into progress and messages, chunk by chunk. */
export const makeProgressReader = () => {
  /** The start of a line that the next chunk continues. */
  let rest = "";
  /** The last line that ended with `\r`, which the next one replaces. */
  let replaced = "";
  let isFirst = true;
  const messages: Array<string> = [];
  const keep = (line: string) => {
    if (!NOISE.test(line) && !(isFirst && OPENING.test(line))) {
      messages.push(line);
    }
    isFirst = false;
  };
  return {
    /** Returns the latest line that `chunk` completes, if any. */
    read: (chunk: string): string | undefined => {
      const lines = (rest + chunk).split(/(?<=[\r\n])/);
      rest = /[\r\n]$/.test(lines.at(-1) ?? "") ? "" : (lines.pop() ?? "");
      let latest: string | undefined;
      for (const line of lines) {
        const text = line.trimEnd();
        if (line.endsWith("\r")) {
          replaced = text;
        } else {
          // Ssh ends its messages with \r\n, so those aren't replaced after all.
          keep(line === "\n" ? replaced : text);
          replaced = "";
        }
        latest = text === "" ? latest : text;
      }
      return latest;
    },
    /** Everything so far that isn't progress. */
    messages: (): string => {
      const last = rest.trimEnd();
      return [...messages, ...(NOISE.test(last) ? [] : [last])].join("\n").trim();
    },
  };
};
