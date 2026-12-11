#!/usr/bin/env bash
# wt pre-merge gate (brw-zubjrr): the fast test lane. Made load-independent by
# brw-y1u0jv, so a red result here is a real failure, not machine load.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
bun scripts/test-lanes.ts fast
