FROM node:22-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/e2e/package.json ./packages/e2e/
COPY packages/host/package.json ./packages/host/
COPY packages/relay/package.json ./packages/relay/
COPY packages/runtime-bridge/package.json ./packages/runtime-bridge/
COPY packages/remote-interaction-sdk/package.json ./packages/remote-interaction-sdk/
COPY packages/pi-extension/package.json ./packages/pi-extension/
COPY packages/claude-mod/package.json ./packages/claude-mod/
ARG NPM_REGISTRY=https://registry.npmjs.org

FROM manifests AS dependencies
RUN npm ci --ignore-scripts --no-audit --no-fund --registry=$NPM_REGISTRY

# CI-PERF-17: keep the locked workspace layout (including any nested dependencies)
# without shipping unrelated workspaces' sources, compilers or test runners.
FROM manifests AS production-dependencies
RUN npm ci --omit=dev --workspace=@orbis/relay --workspace=@orbis/protocol --ignore-scripts --no-audit --no-fund --registry=$NPM_REGISTRY

# Re-copy by content so web-only edits keep the TypeScript layer cached.
FROM manifests AS sources
COPY packages/relay/src ./packages/relay/src
RUN rm -rf packages/relay/src/web

FROM dependencies AS build
COPY tsconfig.base.json ./
COPY packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/protocol/src ./packages/protocol/src
COPY packages/relay/tsconfig.json ./packages/relay/
COPY --from=sources /app/packages/relay/src ./packages/relay/src
RUN npx --no-install tsc -b packages/relay
COPY packages/relay/src/web ./packages/relay/src/web
COPY scripts/build-relay-web.mjs ./scripts/build-relay-web.mjs
RUN node scripts/build-relay-web.mjs

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/WGooold/Orbis" \
    org.opencontainers.image.title="Orbis Relay"
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    ORBIS_DEFAULT_STATE_FILE=/data/relay-state.json
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=production-dependencies /app/ ./
COPY LICENSE THIRD-PARTY-NOTICES.md ./
COPY --from=build /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build /app/packages/relay/dist ./packages/relay/dist
ARG ORBIS_RELEASE_COMMIT
ENV ORBIS_RELEASE_COMMIT=$ORBIS_RELEASE_COMMIT
USER node
EXPOSE 8787
CMD ["node", "packages/relay/dist/main.js"]
