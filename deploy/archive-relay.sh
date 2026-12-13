#!/usr/bin/env bash
# CI-PERF-12: ship the Docker build inputs and deployment helpers, not mobile apps,
# design assets or the documentation tree. Always read the committed snapshot.
set -euo pipefail
git archive --format=tar.gz --output="${1:?archive path required}" HEAD -- \
  .dockerignore Dockerfile package.json package-lock.json tsconfig.base.json \
  LICENSE THIRD-PARTY-NOTICES.md scripts/build-relay-web.mjs deploy \
  ':(glob)packages/*/package.json' packages/protocol/tsconfig.json packages/relay/tsconfig.json \
  packages/protocol/src packages/relay/src \
  ':(exclude,glob)packages/protocol/src/**/*.test.ts' ':(exclude,glob)packages/relay/src/**/*.test.ts'
