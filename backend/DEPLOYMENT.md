# LUK Services Backend — Docker & Google Cloud Run Deployment Guide

> **Scope:** Phase 3 preparation guide (staging/production architecture). Do not run production deployments or migrations without explicit approval.

---

## 1. Architecture Overview

- **Runtime:** Node.js 20 LTS (`node:20.19.0-bookworm-slim`), Express 5 ESM (`backend/src/server.mjs`), Prisma 5.22.0.
- **Container User:** Non-root `node` (UID 1000).
- **Network Binding:** `HOST=0.0.0.0`, `PORT=${PORT:-8080}` (Cloud Run injects `PORT`).
- **Proxy Trust:** `app.set('trust proxy', 1)` for Cloud Run's Google Front End (GFE) single load balancer hop.
- **Graceful Shutdown:** Handles `SIGTERM` / `SIGINT` idempotently — closes HTTP server, disconnects Prisma (`prisma.$disconnect()`), and exits cleanly within 8 seconds (inside Cloud Run's 10-second grace period).
- **Logging:** Single-line structured JSON compatible with Google Cloud Logging (`severity`, `message`, `timestamp`), with automatic redaction of sensitive keys.

---

## 2. Health Probes (Cloud Run Startup / Liveness / Readiness)

| Endpoint | Purpose | DB Dependency | Success | Failure |
| :--- | :--- | :---: | :--- | :--- |
| `GET /health/live` | Liveness probe | None | `200 { status: "alive", uptime, timestamp }` | — |
| `GET /health/ready` | Readiness / Startup probe | `SELECT 1` | `200 { status: "ready", database: "connected", timestamp }` | `503 { status: "not_ready", database: "disconnected", timestamp }` |
| `GET /api/health` | Legacy diagnostics | `service.count()` | `200 { status: "ok", serviceCount, database: "connected", ... }` | `500` (sanitized in prod) |

All health endpoints are mounted before authentication middleware and never expose `DATABASE_URL`, secrets, or stack traces.

---

## 3. Local Docker Build & Verification

Build from the **monorepo root** so `package-lock.json` is used reproducibly:

```bash
docker build -f backend/Dockerfile -t luk-services-backend:staging .
```

Run locally against a disposable PostgreSQL database:

```bash
docker run --rm -p 8080:8080 \
  -e NODE_ENV=production \
  -e PORT=8080 \
  -e DATABASE_URL="postgresql://postgres:postgres@host.docker.internal:5432/luk_staging?connection_limit=5&pool_timeout=20" \
  -e JWT_SECRET="$(openssl rand -base64 32)" \
  -e CORS_ORIGIN="http://localhost:3000" \
  luk-services-backend:staging
```

Verify probes:
```bash
curl -i http://localhost:8080/health/live
curl -i http://localhost:8080/health/ready
```

---

## 4. Environment Variables & Google Secret Manager

Configure non-sensitive environment variables directly on the Cloud Run service, and mount all secrets from **Google Secret Manager** (`--set-secrets`):

| Variable | Source | Required in Prod | Notes |
| :--- | :--- | :---: | :--- |
| `NODE_ENV` | Plain Env | Yes | Must be `production` |
| `CORS_ORIGIN` | Plain Env | Yes | Comma-separated Vercel origins (no `*`) |
| `DATABASE_URL` | **Secret Manager** | Yes | Must be `postgresql://` or `postgres://` with `?connection_limit=5&pool_timeout=20` |
| `JWT_SECRET` | **Secret Manager** | Yes | Minimum 32 cryptographically random characters |

**Cloud SQL Unix Socket Connection String Pattern (Cloud Run):**
```text
postgresql://USER:PASSWORD@localhost/DATABASE?host=/cloudsql/PROJECT:REGION:INSTANCE&connection_limit=5&pool_timeout=20
```

**Startup Fail-Fast Behavior:**
- If `NODE_ENV=production` and `DATABASE_URL` is missing or uses `file:` (SQLite), the container exits immediately with a clear error (without printing credentials).
- If `NODE_ENV=production` and `JWT_SECRET` is missing or `< 32` characters, the container exits immediately.

---

## 5. Prisma Migration Workflow (Separate from Container Startup)

> **STRICT RULES:**
> - **NEVER** run `prisma db push` against staging or production.
> - **NEVER** run `prisma migrate deploy` or `seed.mjs` inside the container startup command (`CMD`).
> - Always run migrations as a dedicated CI/CD step or **Cloud Run Job** before shifting traffic to a new revision.

### Pre-Deployment Checklist Commands
```bash
# 1. Verify zero schema drift across backend, PostgreSQL schema, and frontend
npm run db:check-schema

# 2. Validate PostgreSQL schema (with PostgreSQL DATABASE_URL set)
npm run db:validate:pg

# 3. Inspect current migration status
npm run db:migrate:status

# 4. Apply versioned migrations (CI/CD or Cloud Run Job only)
npm run db:migrate:deploy
```

### Seeding Policy
- `backend/scripts/seed.mjs` is blocked in production unless `ALLOW_PRODUCTION_SEED=true`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` (>= 12 chars) are explicitly provided. Never run demo seed on an active production database.

---

## 6. Google Cloud Storage (GCS) Upload Architecture (Phase 4)

Direct-to-GCS V4 Signed URLs bypass Cloud Run's 32MB HTTP/1.1 request body limit and eliminate ephemeral local disk dependency:

```text
Browser (Vercel Frontend)
  1. POST /api/uploads/signed-url (JWT + file metadata) ──► Cloud Run Express API
     ◄── { uploadUrl (V4 PUT, 5m TTL), objectKey, requiredHeaders, uploadToken }
  2. PUT uploadUrl (direct binary upload, up to 50MB)   ──► Private GCS Bucket
  3. POST /api/uploads/finalize ({ objectKey, uploadToken }) ──► Cloud Run Express API
     (verifies object exists, actual size & contentType on GCS, anti-replay)
     ◄── { success: true, file: { storagePath: objectKey, ... } }
  4. GET /api/uploads/download/:fileId (JWT + ownership) ──► Cloud Run Express API
     ◄── { downloadUrl (V4 GET, 5m TTL, Content-Disposition: attachment) }
```

### Bucket & IAM Requirements (For Future Staging/Prod Provisioning)
- **Bucket Visibility:** Private bucket with **Uniform Bucket-Level Access** enabled and **Public Access Prevention = Enforced**. Never set `allUsers` or public-read ACLs.
- **Identity:** Use the Cloud Run Service Account (Application Default Credentials) with least-privilege roles: `roles/storage.objectCreator` + `roles/storage.objectViewer` + `roles/storage.objectAdmin` scoped strictly to the uploads bucket, plus `roles/iam.serviceAccountTokenCreator` on itself for V4 Signed URL signing. **Never bundle static JSON key files.**
- **Bucket CORS:** Allow `PUT` and `OPTIONS` from the exact Vercel frontend origin(s) with headers `Content-Type`, `x-goog-content-length-range`.
- **Upload Limits & Security Policy:**
  - `ORDER_ATTACHMENT`: max `50MB` (`USER`, `ADMIN`)
  - `PAYMENT_PROOF`: max `10MB`, raster images & PDF only (`USER`, `ADMIN`)
  - `DRAFT_DELIVERABLE`: max `50MB` (`ADMIN` only)
  - `image/svg+xml`, HTML, JS, and executables are **blocked by default**; extension must match MIME type; downloads always force `Content-Disposition: attachment`.
- **Orphan Cleanup & Retries:**
  - Configure a GCS Object Lifecycle rule to auto-delete incomplete multipart/unlinked temporary uploads or run a scheduled cleanup job matching GCS objects against `OrderFile.storagePath`, `DraftVersion.storagePath`, and `Payment.proofStoragePath` older than 24 hours.
  - On failed/interrupted `PUT` upload, the client requests a fresh signed URL and retries with exponential backoff (never reuses an expired URL or already-finalized `objectKey`).

