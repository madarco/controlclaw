#!/bin/bash
# Stands in for installing a tool: writes one file in the workspace, with the agent's name in it.
set -euo pipefail
echo "hello from $CC_AGENT_NAME" > "$CC_WORKSPACE/greeting.txt"
