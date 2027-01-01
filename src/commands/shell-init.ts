import { Console } from "effect";

/** Works in both zsh and bash. Without `function`, an alias named twig would be a syntax error. */
const FUNCTION = `function twig {
  # Only these print a directory to go to.
  case "\${1-} \${2-}" in
    "worktree add" | "worktree remove" | "worktree goto") ;;
    *) command twig "$@"; return ;;
  esac
  # A script wants the path itself.
  if [ ! -t 1 ]; then
    command twig "$@"
    return
  fi
  local out code
  out="$(command twig "$@")"
  code=$?
  if [ ! -d "$out" ]; then
    [ -z "$out" ] || printf '%s\\n' "$out"
  elif [ "$2" != remove ] || [ ! -d "$PWD" ]; then
    cd "$out" || return
  fi
  return "$code"
}`;

export const SHELLS = ["zsh", "bash"] as const;

/** Says how to load the function, given `$SHELL`. */
export const describeSetup = (shell: string | undefined): string => {
  const name = SHELLS.find((known) => shell?.split("/").at(-1) === known);
  return name === undefined
    ? "see `twig shell-init --help`"
    : `add this to ~/.${name}rc: eval "$(twig shell-init ${name})"`;
};

/** Prints the function that lets twig change the directory of the shell. Runs for every new one. */
export const shellInit = Console.log(FUNCTION);
