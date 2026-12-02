#!/usr/bin/env bash
# Downloaded via curl | bash: keep the entire bootstrap in a function so Bash parses it before running it.
factory_install() {
  set -eu
  local factory_ref=main factory_repo='' factory_doctor=0 factory_project="$PWD"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --help|-h)
        cat <<'HELP'
Usage: curl -fsSL https://raw.githubusercontent.com/adamwardecki/agent-factory/main/install.sh | bash -s -- [options]
Run from your existing project. Requires Git, Node 22.18+, gh and a terminal.
  --repo owner/name  Target repository (default: your project's origin)
  --ref tag-or-sha   Factory revision to install (default: main, pinned to its resolved commit)
  --doctor          Check an installation; requires --repo, no prompts
HELP
        return 0 ;;
      --repo|--ref)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then echo "$1 requires a value" >&2; return 2; fi
        if [ "$1" = --repo ]; then factory_repo="$2"; else factory_ref="$2"; fi
        shift 2 ;;
      --doctor) factory_doctor=1; shift ;;
      *) echo "Unknown option: $1 (use --help)" >&2; return 2 ;;
    esac
  done
  if [ "$factory_doctor" = 1 ] && [ -z "$factory_repo" ]; then echo '--doctor requires --repo owner/name' >&2; return 2; fi
  case "$factory_ref" in -*|*[!a-zA-Z0-9._/-]*) echo 'Invalid --ref: use a Git tag, branch or commit SHA.' >&2; return 2 ;; esac
  local factory_tool
  for factory_tool in git node gh; do
    if ! command -v "$factory_tool" >/dev/null 2>&1; then
      echo "Missing $factory_tool. Install Git, Node 22.18+ and GitHub CLI (gh), then run setup again." >&2
      return 1
    fi
  done
  if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18) ? 0 : 1)'; then
    echo 'Use Node 22.18+ (22.x), 23.6+ (23.x), or 24+ to run TypeScript directly.' >&2
    return 1
  fi
  if [ "$factory_doctor" = 0 ]; then
    # curl owns stdin. Prompts and child authentication tools must read from the terminal instead.
    if ! { exec 3<>/dev/tty; } 2>/dev/null; then
      echo 'Interactive setup needs a terminal. Run this command from your terminal, or use cli/factory.ts init --plan, then init --yes, with flags.' >&2
      return 1
    fi
  fi
  factory_install_tmp=$(mktemp -d "${TMPDIR:-/tmp}/agent-factory.XXXXXXXX")
  trap 'rm -rf -- "$factory_install_tmp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  echo 'Downloading agent-factory...' >&2
  git init --quiet "$factory_install_tmp"
  git -C "$factory_install_tmp" remote add origin https://github.com/adamwardecki/agent-factory.git
  GIT_TERMINAL_PROMPT=0 git -C "$factory_install_tmp" fetch --quiet --depth 1 origin "$factory_ref"
  git -C "$factory_install_tmp" checkout --quiet --detach FETCH_HEAD
  if [ "$factory_doctor" = 1 ]; then
    node --no-warnings "$factory_install_tmp/cli/factory.ts" doctor --repo "$factory_repo"
  else
    local factory_args=(--project "$factory_project")
    if [ -n "$factory_repo" ]; then factory_args+=(--repo "$factory_repo"); fi
    node --no-warnings "$factory_install_tmp/cli/wizard-main.ts" "${factory_args[@]}" <&3 >&3
  fi
}
factory_install "$@"
