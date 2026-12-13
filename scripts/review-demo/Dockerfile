ARG BASE_IMAGE
# The review Host needs Pi, E2E, Host and the portal's dev dependencies.
# Start at the full install stage, not the production Relay runtime.
FROM ${BASE_IMAGE} AS review-build
COPY tsconfig.json tsconfig.base.json LICENSE THIRD-PARTY-NOTICES.md ./
COPY packages ./packages
RUN npx --no-install tsc -b
COPY scripts/build-relay-web.mjs ./scripts/build-relay-web.mjs
RUN node scripts/build-relay-web.mjs

FROM review-build
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/review-demo /app/scripts/review-demo
RUN mkdir /data && chown node:node /data
USER node
ARG ORBIS_RELEASE_COMMIT
ENV HOME=/data/home \
    ORBIS_RELEASE_COMMIT=$ORBIS_RELEASE_COMMIT \
    NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    ORBIS_DEFAULT_STATE_FILE=/data/relay-state.json
WORKDIR /data/workspace
CMD ["node", "/app/scripts/review-demo/host.mjs"]
