#!/usr/bin/env bash
# Install herdr-dsh as a DSH bundle into one or more DSH profiles (default: tui, headless).
set -euo pipefail

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
dsh_home=${DSH_HOME:-"$HOME/.dsh"}

if [ "$#" -gt 0 ]; then
  profiles=("$@")
else
  profiles=()
  for p in tui headless; do
    [ -d "$dsh_home/profiles/$p" ] && profiles+=("$p")
  done
  if [ "${#profiles[@]}" -eq 0 ]; then
    echo "error: no tui or headless profile found under $dsh_home/profiles" >&2
    exit 1
  fi
fi

for profile in "${profiles[@]}"; do
  dsh plugin --profile "$profile" add "link:$repo_dir"
  dsh --profile "$profile" --dump-config | grep -q 'herdr-dsh'
  echo "installed herdr-dsh bundle into profile '$profile'"
done
