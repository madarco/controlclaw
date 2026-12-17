#!/bin/bash
# Stands in for installing a tool: writes one file in the workspace.
set -euo pipefail
echo "writing the greeting"
echo "hello from the sample template" > "$CC_WORKSPACE/greeting.txt"
