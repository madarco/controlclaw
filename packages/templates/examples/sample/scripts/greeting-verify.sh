#!/bin/bash
# Tests the outcome, not the command: the file is there and says what it should.
grep -q "hello from the sample template" "$CC_WORKSPACE/greeting.txt" 2>/dev/null || { echo "greeting.txt is not there"; exit 1; }
