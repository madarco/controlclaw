#!/bin/bash
grep -q "^hello from " "$CC_WORKSPACE/greeting.txt" 2>/dev/null || { echo "greeting.txt is not there"; exit 1; }
