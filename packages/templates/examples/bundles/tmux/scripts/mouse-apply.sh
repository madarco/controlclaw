#!/bin/bash
set -euo pipefail
FILE="$HOME/.tmux.conf"
touch "$FILE"
grep -v '^set -g mouse' "$FILE" > "$FILE.tmp" || true
printf '%s\n' 'set -g mouse on' >> "$FILE.tmp"
mv "$FILE.tmp" "$FILE"
