# syntax=docker/dockerfile:1.7
# ==============================================================================
# LUK Services Backend — Production Multi-Stage Dockerfile (Google Cloud Run)
# Build from monorepo root:
#   Production runner (default):
#     docker build -f backend/Dockerfile -t luk-services-backend:<GIT_SHA> .
#   Dedicated Prisma migrator (Cloud Run Migration Job):
#     docker build -f backend/Dockerfile --target migrator -t luk-services-migrator:<GIT_SHA> .
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: Install production-only dependencies reproducibly from root lockfile
# ------------------------------------------------------------------------------
FROM node:20.19.0-bookworm-slim AS prod-deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json

RUN npm ci --omit=dev --workspace=@luk/backend --include-workspace-root=false --ignore-scripts

# ------------------------------------------------------------------------------
# Stage 2: Generate Prisma Client from PostgreSQL schema (uses prisma CLI devDep)
# ------------------------------------------------------------------------------
FROM node:20.19.0-bookworm-slim AS prisma-builder

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY backend/prisma/schema.postgresql.prisma ./backend/prisma/schema.postgresql.prisma

RUN npm ci --workspace=@luk/backend --include-workspace-root=false --ignore-scripts \
  && node node_modules/@prisma/engines/scripts/postinstall.js \
  && SCHEMA_ENGINE="$(find node_modules/@prisma/engines -maxdepth 2 -type f -name 'schema-engine-*' | head -n 1)" \
  && test -x "$SCHEMA_ENGINE" \
  && npx prisma generate --schema=backend/prisma/schema.postgresql.prisma

# ------------------------------------------------------------------------------
# Stage 3: Dedicated non-root Prisma Migrator image (Cloud Run Migration Job)
# Contains Prisma CLI (5.22.0) + PostgreSQL schema & migrations ONLY.
# Does NOT run migrations during build; expects DATABASE_URL at job runtime.
# ------------------------------------------------------------------------------
FROM node:20.19.0-bookworm-slim AS migrator

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production

# Copy workspace dependencies containing exact lockfile Prisma CLI (5.22.0) & engines
COPY --from=prisma-builder --chown=node:node /app/node_modules ./node_modules

# Copy only schema & migration assets (no frontend, no .env, no SQLite DBs, no app tests)
COPY --chown=node:node backend/package.json ./backend/package.json
COPY --chown=node:node backend/prisma/schema.postgresql.prisma ./backend/prisma/schema.postgresql.prisma
COPY --chown=node:node backend/prisma/migrations ./backend/prisma/migrations

USER node

# Supports `prisma migrate deploy` (default) or `prisma migrate status` / `--version` overrides.
ENTRYPOINT ["./node_modules/.bin/prisma"]
CMD ["migrate", "deploy", "--schema=backend/prisma/schema.postgresql.prisma"]

# ------------------------------------------------------------------------------
# Stage 4 (Default): Minimal non-root production runtime image for Cloud Run
# Production runner intentionally omits Prisma CLI devDependency.
# ------------------------------------------------------------------------------
FROM node:20.19.0-bookworm-slim AS runner

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

# Copy production dependencies & generated PostgreSQL Prisma Client only
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prisma-builder --chown=node:node /app/node_modules/.prisma ./node_modules/.prisma

# Copy only required backend runtime files (no frontend, no .env, no SQLite DBs, no tests)
COPY --chown=node:node backend/package.json ./backend/package.json
COPY --chown=node:node backend/src ./backend/src
COPY --chown=node:node backend/prisma/schema.postgresql.prisma ./backend/prisma/schema.postgresql.prisma
COPY --chown=node:node backend/prisma/migrations ./backend/prisma/migrations

USER node

EXPOSE 8080

# Direct Node ESM exec-form entrypoint so Cloud Run SIGTERM reaches PID 1 cleanly.
# Migrations and seeding are NEVER executed automatically on container startup.
CMD ["node", "backend/src/server.mjs"]
