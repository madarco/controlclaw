#!/bin/bash
grep -qxF 'set -g mouse on' "$HOME/.tmux.conf" 2>/dev/null
