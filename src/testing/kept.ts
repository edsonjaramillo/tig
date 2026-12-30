import { join } from "node:path";

import { Result } from "effect";

import { parseRepo, remoteId } from "../keep/remote";
import type { KeptRepo } from "../keep/resolve";

/** A keep list entry named `me/proj`, with its destination at `<root>/proj`. */
export const keptRepo = ({
  root,
  url,
  ...rest
}: { readonly root: string; readonly url: string } & Partial<KeptRepo>): KeptRepo => {
  const { remote, cloneUrl } = Result.getOrThrow(parseRepo({ repo: url, protocol: "https" }));
  return {
    id: remoteId(remote),
    name: "me/proj",
    cloneUrl,
    destination: join(root, "proj"),
    branch: undefined,
    postClone: [],
    postPull: [],
    ...rest,
  };
};
