#!/usr/bin/env bash
# wt pre-merge gate (brw-zubjrr): typecheck the worker/plugin source and the viewer.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
bun run typecheck
