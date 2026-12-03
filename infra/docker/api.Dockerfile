# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f infra/docker/api.Dockerfile -t forgeflow-api .
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS base
WORKDIR /app

# Workspace manifests only, so dependency layers stay cached until a package.json changes.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY packages/config/package.json packages/config/
COPY packages/contracts/package.json packages/contracts/
COPY packages/database/package.json packages/database/
COPY packages/workflow-engine/package.json packages/workflow-engine/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

FROM manifests AS build
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/api apps/api
RUN npx tsc -b apps/api

FROM manifests AS prod-deps
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace @forgeflow/api

FROM base AS runtime
# Servers prune old versions by this label (infra/production/scripts/deploy.sh).
LABEL org.opencontainers.image.title="forgeflow-api"
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
# Packages npm could not hoist (another version of them is at the root, for a dev tool) stay
# under the workspace: undici 8 is one.
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages/config/package.json ./packages/config/package.json
COPY --from=build /app/packages/config/dist ./packages/config/dist
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/packages/database/package.json ./packages/database/package.json
COPY --from=build /app/packages/database/dist ./packages/database/dist
COPY --from=build /app/packages/database/migrations ./packages/database/migrations
COPY --from=build /app/packages/workflow-engine/package.json ./packages/workflow-engine/package.json
COPY --from=build /app/packages/workflow-engine/dist ./packages/workflow-engine/dist
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
USER node
EXPOSE 4000
# Migrations run as a separate step before a new version takes traffic:
#   docker run --rm -e MIGRATION_DATABASE_URL=... forgeflow-api node packages/database/dist/scripts/migrate.js
# instrumentation.js turns tracing on when OTEL_EXPORTER_OTLP_ENDPOINT is set (compose.yml).
# The same image runs the workflow worker (compose service workflow-worker):
#   node --enable-source-maps --import ./apps/api/dist/instrumentation.js apps/api/dist/workflow-worker.js
CMD ["node", "--enable-source-maps", "--import", "./apps/api/dist/instrumentation.js", "apps/api/dist/main.js"]
