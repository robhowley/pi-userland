#!/usr/bin/env bash
set -euo pipefail

# Missing history (including a new branch) must not silently skip native checks.
if [[ -z "${BASE:-}" || "$BASE" =~ ^0+$ ]] ||
   ! git cat-file -e "$BASE^{commit}" 2>/dev/null ||
   ! git cat-file -e "$HEAD^{commit}" 2>/dev/null; then
  echo native=true
  exit 0
fi

# PRs use their merge base; pushes compare the entire before/after range.
if [[ "$EVENT_NAME" == pull_request ]]; then
  BASE=$(git merge-base "$BASE" "$HEAD") || { echo native=true; exit 0; }
fi
if git diff --quiet "$BASE" "$HEAD" -- packages/pi-structured-return/; then
  echo native=false
else
  status=$?
  if [[ "$status" != 1 ]]; then exit "$status"; fi
  echo native=true
fi
