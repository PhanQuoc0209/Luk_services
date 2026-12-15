# syntax=docker/dockerfile:1.7
# ==============================================================================
# LUK Services Backend — Production Multi-Stage Dockerfile (Google Cloud Run)
# Build from monorepo root:
#   docker build -f backend/Dockerfile -t luk-services-backend:staging .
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
  && npx prisma generate --schema=backend/prisma/schema.postgresql.prisma

# ------------------------------------------------------------------------------
# Stage 3: Minimal non-root production runtime image for Google Cloud Run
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
