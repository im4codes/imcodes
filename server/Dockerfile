# The Node base image for every stage. CI passes the first registry that is
# currently reachable (authenticated Docker Hub, then mirror.gcr.io, then
# public.ecr.aws): anonymous public.ecr.aws pulls hit "toomanyrequests: Data
# limit exceeded" and blocked releases. Local builds keep this default.
ARG NODE_BASE_IMAGE=public.ecr.aws/docker/library/node:24-bookworm-slim

# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS builder

RUN apt-get update \
 && apt-get install -y --no-install-recommends zip python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Preserve the root package boundary so NodeNext compiles /app/src as ESM.
COPY package.json ./

# Install deps for server
COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm ci --ignore-scripts

# Install deps for web
COPY web/package.json web/package-lock.json* web/.npmrc* ./web/
RUN cd web && npm ci --ignore-scripts

# Copy server + shared sources and build server TypeScript before BUILD_TIME
COPY server/ ./server/
COPY src/repo/ ./src/repo/
COPY src/agent/repository-identity-service.ts ./src/agent/repository-identity-service.ts
COPY src/shared/ ./src/shared/
COPY shared/ ./shared/
# shared/openspec-prompt-templates.ts imports ../web/src/i18n/locales/en.json at compile time
COPY web/src/i18n/locales/en.json ./web/src/i18n/locales/en.json
RUN ln -s /app/server/node_modules /app/node_modules \
 && cd server && npm run build \
 && rm /app/node_modules

# Copy web source and build web (BUILD_TIME arg ensures cache is busted on each CI run)
COPY web/ ./web/
ARG BUILD_TIME
ENV BUILD_TIME=${BUILD_TIME}
ARG IMC_PERF_SOURCEMAP=0
ENV IMC_PERF_SOURCEMAP=$IMC_PERF_SOURCEMAP
RUN cd web && npm run build

# Generate OTA update bundle + manifest
ARG OTA_VERSION=0
RUN set -eu; \
    mkdir -p /app/updates; \
    (cd web/dist && zip -r /app/updates/bundle.zip .); \
    test -s /app/updates/bundle.zip; \
    SHA=$(sha256sum /app/updates/bundle.zip | cut -d' ' -f1); \
    printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{64}$'; \
    if printf '%s' "${OTA_VERSION}" | grep -Eq '^[1-9][0-9]*$'; then \
      EFFECTIVE_OTA_VERSION="${OTA_VERSION}"; \
      VERSION_SOURCE="ci"; \
    else \
      EFFECTIVE_OTA_VERSION=$(date -u +%s); \
      VERSION_SOURCE="fallback"; \
    fi; \
    BUILD_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ); \
    printf '{"version":%s,"versionSource":"%s","sha256":"%s","url":"/api/updates/bundle.zip","buildTime":"%s","edition":"public"}\n' \
      "${EFFECTIVE_OTA_VERSION}" "${VERSION_SOURCE}" "${SHA}" "${BUILD_TS}" \
      > /app/updates/manifest.json.tmp; \
    mv /app/updates/manifest.json.tmp /app/updates/manifest.json

# ── Stage 1.5: Stable embedding-model cache ──────────────────────────────────
# The 73MB @huggingface/transformers model layer used to invalidate on every
# unrelated server dep bump because this stage COPY'd server/package.json +
# package-lock.json wholesale. Keep the preload inputs minimal so the cache
# only busts when something that actually affects the model download changes:
#   • HF_TRANSFORMERS_VERSION (pinned here in lock-step with server/package.json)
#   • server/scripts/preload-embedding-model.mjs
#   • shared/embedding-config.ts (model name / dtype)
FROM ${NODE_BASE_IMAGE} AS embedding-model

WORKDIR /app

ENV IMCODES_EMBEDDING_CACHE_DIR=/app/embedding-cache

# Pinned explicitly (NOT via ^4.3.2) so `npm install` can't silently resolve
# to a later patch and invalidate this layer. Bump this in tandem with the
# version in server/package.json whenever transformers upgrades.
ARG HF_TRANSFORMERS_VERSION=4.3.2
RUN npm init -y >/dev/null \
 && npm install --omit=dev --ignore-scripts --no-audit --no-fund \
      "@huggingface/transformers@${HF_TRANSFORMERS_VERSION}"

COPY server/scripts/preload-embedding-model.mjs ./scripts/preload-embedding-model.mjs
COPY shared/embedding-config.ts ./shared/embedding-config.ts

ARG PRELOAD_EMBEDDING_MODEL=1
ARG IMCODES_EMBEDDING_PRELOAD_ATTEMPTS=3
ARG IMCODES_EMBEDDING_PRELOAD_RETRY_DELAY_MS=2000
ARG IMCODES_EMBEDDING_PRELOAD_SOFT_FAIL=0
ENV IMCODES_EMBEDDING_PRELOAD_ATTEMPTS=${IMCODES_EMBEDDING_PRELOAD_ATTEMPTS}
ENV IMCODES_EMBEDDING_PRELOAD_RETRY_DELAY_MS=${IMCODES_EMBEDDING_PRELOAD_RETRY_DELAY_MS}
ENV IMCODES_EMBEDDING_PRELOAD_SOFT_FAIL=${IMCODES_EMBEDDING_PRELOAD_SOFT_FAIL}
RUN mkdir -p /app/embedding-cache \
 && if [ "$PRELOAD_EMBEDDING_MODEL" = "1" ]; then node ./scripts/preload-embedding-model.mjs; fi

# ── Stage 2: Runtime ──────────────────────────────────────────────────────────
FROM ${NODE_BASE_IMAGE} AS runtime

WORKDIR /app

# Install SHA-256 verified OfficeCLI (Apache-2.0) for unified OOXML inspection/editing
ARG TARGETARCH
ARG OFFICECLI_VERSION=1.0.163
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    case "${TARGETARCH:-amd64}" in \
      amd64) ASSET="officecli-linux-x64"; SHA="ba4d75d293aefee222659793074d569a3f94a34a28e2894bfe6d018015cffa95" ;; \
      arm64) ASSET="officecli-linux-arm64"; SHA="94dd4e1e5db095d2eec691a74c6fd508bf4b651432aade07d41a217cf997ff83" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/iOfficeAI/OfficeCLI/releases/download/v${OFFICECLI_VERSION}/${ASSET}" -o /usr/local/bin/officecli; \
    echo "${SHA}  /usr/local/bin/officecli" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/officecli; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*
ENV OFFICECLI_BIN=/usr/local/bin/officecli

ENV IMCODES_EMBEDDING_CACHE_DIR=/app/embedding-cache

# Install production deps only
COPY server/package.json server/package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts

# Copy preloaded embedding cache from the stable pre-app layer so normal code/web
# changes do not invalidate the model artifacts.
COPY --from=embedding-model /app/embedding-cache ./embedding-cache

# Copy compiled server (rootDir=".." puts output under dist/server/src/ and dist/shared/)
COPY --from=builder /app/server/dist ./dist

# Copy server src/db/migrations (needed at runtime for runMigrations)
COPY --from=builder /app/server/src/db/migrations ./dist/server/src/db/migrations

# Copy web static files
COPY --from=builder /app/web/dist ./web/dist

# Controlled-node SEA binaries are built on their native OS runners, merged by
# CI, and copied into the production image for the versioned v2 ticket/download flow.
COPY server/controlled-node-artifacts/ ./controlled-node-executables/
COPY scripts/node-exe-artifacts.mjs ./scripts/node-exe-artifacts.mjs
COPY shared/controlled-node-abi-profiles.json ./shared/controlled-node-abi-profiles.json
COPY scripts/remote-desktop-worker-artifacts.mjs ./scripts/remote-desktop-worker-artifacts.mjs
COPY shared/remote-desktop-macos-identity.json ./shared/remote-desktop-macos-identity.json
COPY shared/remote-desktop-native-pins.json ./shared/remote-desktop-native-pins.json

# Copy landing page
COPY landing/ ./landing/

# Copy OTA update bundle
COPY --from=builder /app/updates ./updates

EXPOSE 3000

ARG APP_VERSION=0.0.0
ARG SOURCE_COMMIT=unknown
ENV NODE_ENV=production
ENV APP_VERSION=${APP_VERSION}
# Do not bake IMCODES_DISABLE_AUTO_UPGRADE into the published image. Deployers
# may set this environment variable explicitly as an emergency opt-out; the
# normal production image must allow the daemon's auto-upgrade gate to run.
ENV WEB_DIST_PATH=/app/web/dist
ENV LANDING_DIST_PATH=/app/landing
ENV UPDATES_DIST_PATH=/app/updates
ENV IMCODES_NODE_EXE_DIR=/app/controlled-node-executables
LABEL org.opencontainers.image.version=${APP_VERSION} \
      org.opencontainers.image.revision=${SOURCE_COMMIT}

CMD ["node", "dist/server/src/index.js"]
