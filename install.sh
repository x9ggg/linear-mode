#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${LINEAR_MODE_REPO_URL:-https://github.com/x9ggg/linear-mode.git}"
REF="${LINEAR_MODE_REF:-main}"
INSTALL_HOME="${LINEAR_MODE_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/linear-mode}"
BIN_DIR="${LINEAR_MODE_BIN_DIR:-$HOME/.local/bin}"
MANIFEST_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/linear-mode/install-manifest.json"
MIN_NODE_MAJOR=26

die() {
  printf 'linear-mode installer error: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command '$1' not found in PATH."
}

check_node_version() {
  require_cmd node
  local raw_ver major
  raw_ver="$(node -v 2>/dev/null || true)"
  major="${raw_ver#v}"
  major="${major%%.*}"
  if ! [[ "$major" =~ ^[0-9]+$ ]] || [ "$major" -lt "$MIN_NODE_MAJOR" ]; then
    die "Node.js >= ${MIN_NODE_MAJOR} is required (found '${raw_ver:-none}'). Upgrade Node.js and re-run."
  fi
}

print_usage() {
  cat <<'EOF'
Linear Mode one-line installer & upgrader

Usage:
  curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- [options]

Options:
  --ref <branch|tag>      Install or upgrade to a specific Git ref (default: main)
  --agents <csv>          Target Agents (claude,codex,cursor,agy,gemini,opencode,kimi,agents,detected,all)
  --all                   Install skills into all supported Agents
  --yes                   Non-interactive: install into all detected Agents
  --reconfigure           Re-open interactive Agent selection when upgrading
  --scope global|project  Install globally (default) or into a single project
  --mode symlink|copy     Deployment strategy (default: symlink)
  --list-agents           List detected Agents without modifying disk
  --force                 Overwrite unmanaged skill directories or CLI shim
  -h, --help              Show this help text

Environment overrides:
  LINEAR_MODE_REPO_URL    Git repository URL (default: https://github.com/x9ggg/linear-mode.git)
  LINEAR_MODE_REF         Default Git ref (default: main)
  LINEAR_MODE_HOME        Managed clone directory (default: ~/.local/share/linear-mode)
  LINEAR_MODE_BIN_DIR     Global CLI shim directory (default: ~/.local/bin)
EOF
}

FORWARD_ARGS=()
USE_RECONFIGURE=0
NON_INTERACTIVE=0

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      print_usage
      exit 0
      ;;
    --ref)
      [ $# -ge 2 ] || die "Missing value for --ref"
      REF="$2"
      shift 2
      ;;
    --reconfigure)
      USE_RECONFIGURE=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    --agents|--skills|--scope|--project-dir|--mode|--repo-dir|--bin-dir)
      [ $# -ge 2 ] || die "Missing value for $1"
      if [ "$1" = "--agents" ]; then
        NON_INTERACTIVE=1
      fi
      FORWARD_ARGS+=("$1" "$2")
      shift 2
      ;;
    --all|--yes|--list-agents|--json)
      NON_INTERACTIVE=1
      FORWARD_ARGS+=("$1")
      shift
      ;;
    *)
      FORWARD_ARGS+=("$1")
      shift
      ;;
  esac
done

require_cmd git
check_node_version

IS_EXISTING_INSTALL=0
if [ -d "$INSTALL_HOME/.git" ]; then
  IS_EXISTING_INSTALL=1
  if [ -n "$(git -C "$INSTALL_HOME" status --porcelain)" ]; then
    die "Managed repo at '$INSTALL_HOME' has uncommitted changes. Commit or stash them before upgrading."
  fi
  PREV_SHA="$(git -C "$INSTALL_HOME" rev-parse --short HEAD 2>/dev/null || printf 'unknown')"
  printf 'Updating Linear Mode in %s (ref: %s)...\n' "$INSTALL_HOME" "$REF"
  git -C "$INSTALL_HOME" fetch --tags origin
  if git -C "$INSTALL_HOME" rev-parse --verify "refs/remotes/origin/$REF" >/dev/null 2>&1; then
    if git -C "$INSTALL_HOME" show-ref --verify --quiet "refs/heads/$REF"; then
      git -C "$INSTALL_HOME" checkout "$REF" >/dev/null
      git -C "$INSTALL_HOME" merge --ff-only "refs/remotes/origin/$REF" >/dev/null
    else
      git -C "$INSTALL_HOME" checkout -B "$REF" "refs/remotes/origin/$REF" >/dev/null
    fi
  else
    git -C "$INSTALL_HOME" checkout --detach "$REF" >/dev/null
  fi
  NEXT_SHA="$(git -C "$INSTALL_HOME" rev-parse --short HEAD 2>/dev/null || printf 'unknown')"
  if [ "$PREV_SHA" = "$NEXT_SHA" ]; then
    printf 'Repository already up to date (%s).\n' "$NEXT_SHA"
  else
    printf 'Updated repository: %s -> %s.\n' "$PREV_SHA" "$NEXT_SHA"
  fi
else
  if [ -e "$INSTALL_HOME" ] && [ -n "$(ls -A "$INSTALL_HOME" 2>/dev/null || true)" ]; then
    die "Install directory '$INSTALL_HOME' exists and is not a Linear Mode git repo. Set LINEAR_MODE_HOME to another path."
  fi
  mkdir -p "$(dirname "$INSTALL_HOME")"
  printf 'Cloning Linear Mode (%s) into %s...\n' "$REF" "$INSTALL_HOME"
  git clone --branch "$REF" "$REPO_URL" "$INSTALL_HOME"
fi

CLI_ENTRY="$INSTALL_HOME/bin/linear-mode.ts"
[ -f "$CLI_ENTRY" ] || die "CLI entrypoint not found at '$CLI_ENTRY'."

SUBCOMMAND="install"
EXTRA_CMD_ARGS=("--repo-dir" "$INSTALL_HOME" "--bin-dir" "$BIN_DIR")
if [ "$USE_RECONFIGURE" -eq 1 ]; then
  SUBCOMMAND="upgrade"
  EXTRA_CMD_ARGS=("--skip-pull" "--repo-dir" "$INSTALL_HOME" "--bin-dir" "$BIN_DIR")
elif [ "$IS_EXISTING_INSTALL" -eq 1 ] && [ -f "$MANIFEST_PATH" ] && [ "${#FORWARD_ARGS[@]}" -eq 0 ]; then
  SUBCOMMAND="upgrade"
  EXTRA_CMD_ARGS=("--skip-pull" "--repo-dir" "$INSTALL_HOME" "--bin-dir" "$BIN_DIR")
  NON_INTERACTIVE=1
fi

if [ "$NON_INTERACTIVE" -eq 0 ] && [ ! -t 0 ] && (exec < /dev/tty) 2>/dev/null; then
  exec node "$CLI_ENTRY" "$SUBCOMMAND" "${EXTRA_CMD_ARGS[@]}" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"} < /dev/tty
else
  exec node "$CLI_ENTRY" "$SUBCOMMAND" "${EXTRA_CMD_ARGS[@]}" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}
fi
