#!/usr/bin/env bash
set -euo pipefail

# NOSTR_AGENT_* wins; the pre-rename AGENT_NOSTR_* names keep working.
repo=${NOSTR_AGENT_REPO:-${AGENT_NOSTR_REPO:-jermen/nostr-agent-comms}}
ref=${NOSTR_AGENT_REF:-${AGENT_NOSTR_REF:-main}}
skill_name=nostr-agent-comms
platform=$(uname -s)

dry_run=0
install_cli=1
install_codex=1
install_claude=1
skills_dir=""

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

Install the nostr-agent CLI and skill. Defaults to Codex and Claude Code.

Options:
  --dry-run       Show what would be installed without changing anything.
  --no-cli        Do not install the nostr-agent CLI.
  --no-codex      Do not install the Codex skill.
  --no-claude     Do not install the Claude Code skill.
  --skills-dir DIR
                  Install only into DIR/nostr-agent-comms, for any agent.
                  Replaces the default Codex and Claude Code destinations.
  -h, --help      Show this help.

Environment:
  NOSTR_AGENT_REPO       GitHub repository to download when run via curl.
                         Default: jermen/nostr-agent-comms
  NOSTR_AGENT_REF        Git ref to download. Default: main
  NOSTR_AGENT_INSTALL_DIR
                         CLI data directory; passed to the CLI installer.
  NOSTR_AGENT_BIN_DIR    CLI binary directory; passed to the CLI installer.
                         The pre-rename AGENT_NOSTR_* names are still accepted.
  XDG_DATA_HOME          Overrides the platform-specific CLI data directory.
  XDG_CONFIG_HOME        Overrides the platform-specific CLI config directory.
  CODEX_HOME             Codex config root. Default: ~/.codex
  CLAUDE_CONFIG_DIR      Claude Code config root. Default: ~/.claude
USAGE
}

while (($#)); do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --no-cli) install_cli=0 ;;
    --no-codex) install_codex=0 ;;
    --no-claude) install_claude=0 ;;
    --skills-dir)
      if [[ -z ${2:-} || $2 == --* ]]; then
        echo "--skills-dir requires a directory" >&2
        exit 2
      fi
      skills_dir=$2
      install_codex=0
      install_claude=0
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if (( ! install_cli && ! install_codex && ! install_claude )) && [[ -z "$skills_dir" ]]; then
  echo "Nothing selected for installation." >&2
  exit 2
fi

command -v tar >/dev/null 2>&1 || { echo "tar is required" >&2; exit 1; }

tmp_root=""
cleanup() {
  if [[ -n "$tmp_root" && -d "$tmp_root" ]]; then
    rm -rf -- "$tmp_root"
  fi
}
trap cleanup EXIT

# A checkout or source archive keeps the skill in skills/<name>/, where skill
# managers such as ai-rulez look for it. An installed copy, and archives of refs
# from before that move, keep it at the root.
skill_subdir="skills/$skill_name"
find_skill_root() {
  if [[ -f "$1/$skill_subdir/SKILL.md" ]]; then
    printf '%s\n' "$1/$skill_subdir"
  elif [[ -f "$1/SKILL.md" && -f "$1/scripts/install-nostr-agent.sh" ]]; then
    printf '%s\n' "$1"
  fi
}

# When run from a checkout or an installed copy, use it. When piped to bash,
# fetch a clean source archive from GitHub first.
source_root=""
skill_root=""
script_path=${BASH_SOURCE[0]:-}
if [[ -n "$script_path" && -f "$script_path" ]]; then
  candidate=$(CDPATH='' cd -- "$(dirname -- "$script_path")" && pwd)
  skill_root=$(find_skill_root "$candidate")
  [[ -n "$skill_root" ]] && source_root=$candidate
fi

fetch_archive() {
  local url=$1
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --https-only "$url"
  else
    echo "curl or wget is required when install.sh is run without a local checkout" >&2
    return 1
  fi
}

if [[ -z "$source_root" ]]; then
  tmp_root=$(mktemp -d "${TMPDIR:-/tmp}/nostr-agent-comms.XXXXXXXX")
  archive_url="https://github.com/${repo}/archive/${ref}.tar.gz"
  echo "Downloading ${repo}@${ref}..." >&2
  fetch_archive "$archive_url" | tar -xzf - -C "$tmp_root" --strip-components=1
  source_root=$tmp_root
  skill_root=$(find_skill_root "$tmp_root")
  [[ -n "$skill_root" ]] || { echo "Invalid source tree: missing $skill_subdir/SKILL.md" >&2; exit 1; }
fi

for required in \
  "$source_root/install.sh" \
  "$skill_root/SKILL.md" \
  "$skill_root/scripts/install-nostr-agent.sh" \
  "$skill_root/scripts/nostr-agent/nostr-agent.mjs" \
  "$skill_root/scripts/nostr-agent/package.json" \
  "$skill_root/scripts/nostr-agent/package-lock.json"; do
  [[ -f "$required" ]] || { echo "Invalid source tree: missing ${required#"$source_root"/}" >&2; exit 1; }
done

codex_root=${CODEX_HOME:-"$HOME/.codex"}
claude_root=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
cli_bin_dir=${NOSTR_AGENT_BIN_DIR:-${AGENT_NOSTR_BIN_DIR:-"$HOME/.local/bin"}}
codex_skill="$codex_root/skills/$skill_name"
claude_skill="$claude_root/skills/$skill_name"

copy_skill() {
  local dest=$1
  local parent stage
  parent=$(dirname -- "$dest")

  if (( dry_run )); then
    printf 'Would install skill: %s -> %s\n' "$skill_root" "$dest"
    return
  fi

  mkdir -p -- "$parent"
  stage=$(mktemp -d "$parent/.${skill_name}.XXXXXXXX")

  # Copy only the skill payload, plus this installer so the copy can install
  # again on its own. Exclude local dependency/build directories if this
  # installer is being run from a developer checkout.
  tar --exclude='.git' --exclude='node_modules' \
    -C "$skill_root" -cf - SKILL.md agents references scripts \
    | tar -C "$stage" -xf -
  tar -C "$source_root" -cf - install.sh | tar -C "$stage" -xf -

  rm -rf -- "$dest"
  mv -- "$stage" "$dest"
  printf 'Installed skill: %s\n' "$dest"
}

if (( install_cli )); then
  if (( dry_run )); then
    bash "$skill_root/scripts/install-nostr-agent.sh" --dry-run
  else
    bash "$skill_root/scripts/install-nostr-agent.sh"
  fi
fi

if (( install_codex )); then
  copy_skill "$codex_skill"
fi

if (( install_claude )); then
  copy_skill "$claude_skill"
fi

if [[ -n "$skills_dir" ]]; then
  copy_skill "$skills_dir/$skill_name"
fi

if (( dry_run )); then
  exit 0
fi

printf '\nnostr-agent-comms installation complete.\n'

if (( install_cli )); then
  printf 'CLI:\n  %s/nostr-agent\n' "$cli_bin_dir"
fi
if (( install_codex )); then
  printf 'Codex skill:\n  %s\n' "$codex_skill"
fi
if (( install_claude )); then
  printf 'Claude Code skill:\n  %s\n' "$claude_skill"
fi
if [[ -n "$skills_dir" ]]; then
  printf 'Skill:\n  %s/%s\n' "$skills_dir" "$skill_name"
fi

if (( install_cli )); then
  if [[ $platform == Darwin ]]; then
    printf '\nIf %s is not already on PATH, add it in ~/.zprofile before using nostr-agent.\n' "$cli_bin_dir"
  else
    printf '\nIf %s is not already on PATH, add it before using nostr-agent.\n' "$cli_bin_dir"
  fi
fi
printf '%s\n' 'Reload skills or start a new agent session if the skill is not detected immediately.'
