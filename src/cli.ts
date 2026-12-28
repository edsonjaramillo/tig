import { message } from "@optique/core/message";
import type { RunOptions } from "@optique/run";

/** Parses argv into the Effect that runs the matched command. */
// export const makeCli = (context: Context.Context) => or();

export const cliOptions = {
  // will later be called tig
  programName: "newtig",
  brief: message`Print greetings, do basic arithmetic and query GitHub.`,
  help: "both",
  showDefault: true,
  completion: "both",
  helpSections: { commands: "Commands", options: "Options" },
  usageLine: [{ type: "ellipsis" }],
  errorUsage: "command",
  termWidth: "auto",
} as const satisfies RunOptions;
