#!/usr/bin/env bash
# Runs every end-to-end check and keeps the output in ~/e2e-one.log
export PATH=/opt/node/bin:$PATH
cd "$(dirname "$0")/e2e" || exit 1
timeout 1700 node run.mjs "$@" > ~/e2e-one.log 2>&1 < /dev/null
echo FINISHED >> ~/e2e-one.log
