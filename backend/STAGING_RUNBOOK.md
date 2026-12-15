# LUK-SERVICES — STAGING DEPLOYMENT RUNBOOK & ENVIRONMENT MATRIX

> **Status:** Preparation & documentation ONLY. Do **not** provision Google Cloud resources, run production migrations, or deploy without explicit human approval at each checkpoint below.

---

## 1. Environment Variable Matrix (Placeholders Only — Never Commit Real Secrets)

| Variable | Scope | Classification | Local Dev | CI (GitHub Actions) | Cloud Run Staging | Vercel Staging | Production (Doc Only) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | Backend | Required / Private | `development` | `test` | `production` | N/A | `production` |
| `PORT` | Backend | Optional / Env-specific | `5000` | ephemeral | Injected (`8080`) | N/A | Injected (`8080`) |
| `HOST` | Backend | Optional / Private | `0.0.0.0` | `127.0.0.1` | `0.0.0.0` | N/A | `0.0.0.0` |
| `DATABASE_URL` | Backend | **Required / Secret** | `file:./prisma/dev.db` | Disposable PG container | Secret Manager (Cloud SQL socket + `?connection_limit=5&pool_timeout=20`) | Transitional only (retire post-cutover) | Secret Manager (Cloud SQL socket + pooling) |
| `JWT_SECRET` | Backend | **Required / Secret** | Dev fallback (32+ chars) | CI test string (32+ chars) | Secret Manager (32+ random bytes) | Must match backend during transition | Secret Manager (32+ random bytes) |
| `CORS_ORIGIN` | Backend | Required / Env-specific | `http://localhost:3000` | `http://localhost:3000` | `https://<vercel-staging-domain>` | N/A | `https://<prod-domain>` |
| `COOKIE_SAME_SITE` | Backend | Optional / Env-specific | `lax` | `lax` | `none` (cross-origin `*.vercel.app` ↔ `*.run.app`) | N/A | `none` (or `lax` if same parent domain) |
| `COOKIE_DOMAIN` | Backend | Optional / Env-specific | unset | unset | unset (unless shared custom domain) | N/A | `.yourdomain.com` (if shared parent domain) |
| `STORAGE_PROVIDER` | Backend | Optional / Env-specific | `local` | `local` / mocked GCS | `gcs` | N/A | `gcs` |
| `GCS_BUCKET_NAME` | Backend | Required in GCS / Private | unset | mocked | `<project>-luk-uploads-staging` | N/A | `<project>-luk-uploads-prod` |
| `GCP_PROJECT_ID` | Backend | Optional / Private | unset | unset | `<gcp-staging-project-id>` | N/A | `<gcp-prod-project-id>` |
| `GCS_UPLOAD_URL_TTL_SECONDS` | Backend | Optional / Private | `300` | `300` | `300` (clamped 60–900) | N/A | `300` |
| `GCS_DOWNLOAD_URL_TTL_SECONDS` | Backend | Optional / Private | `300` | `300` | `300` (clamped 60–600) | N/A | `300` |
| `NEXT_PUBLIC_API_URL` | Frontend | **Public** / Env-specific | unset (legacy) or `http://localhost:5000` | unset | N/A | `https://<cloud-run-staging-url>` | `https://api.<prod-domain>` |
| `API_INTERNAL_URL` | Frontend SSR | Optional / Private (Server-only) | `http://127.0.0.1:5000` | unset | N/A | `https://<cloud-run-staging-url>` | `https://api.<prod-domain>` |

> **Google Cloud Identity (ADC):** Cloud Run must run under a dedicated least-privilege Service Account (no static JSON key files). Grant `roles/cloudsql.client`, bucket-scoped `roles/storage.objectAdmin` on the uploads bucket, `roles/secretmanager.secretAccessor` on required secrets, and `roles/iam.serviceAccountTokenCreator` on itself for V4 Signed URLs.

---

## 2. Cross-Origin Cookie & Safari/Chrome Risk Notes

- When Vercel (`*.vercel.app`) and Cloud Run (`*.run.app`) are on **different eTLD+1 domains**, `SameSite=None; Secure; HttpOnly` cookies are treated as **third-party cookies** and may be blocked by Safari ITP / Firefox ETP / Chrome third-party cookie restrictions.
- **Recommended Production Mitigation:** Map both services under the **same parent domain** (e.g., `https://lukservices.vn` on Vercel and `https://api.lukservices.vn` on Cloud Run) with `COOKIE_SAME_SITE=lax` and `COOKIE_DOMAIN=.lukservices.vn`. This makes `luk_token` and `luk_cart_session` strictly **first-party** across all browsers.

---

## 3. Staging Deployment Runbook (With Explicit Approval Checkpoints)

### Checkpoint A — Approval Required Before Creating Cloud Resources
1. Provision Cloud SQL PostgreSQL 16 instance (staging) with automated daily backups enabled.
2. Provision private GCS bucket (`Uniform Bucket-Level Access = ON`, `Public Access Prevention = Enforced`).
   - Configure bucket CORS allowing `PUT` and `OPTIONS` from `https://<vercel-staging-domain>` with headers `Content-Type`, `x-goog-content-length-range`.
   - Configure Object Lifecycle rule to delete incomplete/temporary objects older than 1 day.
3. Store `DATABASE_URL` and `JWT_SECRET` in Google Secret Manager (never in Git or plaintext CLI logs).
4. Create Artifact Registry repository for immutable SHA-tagged images (`<region>-docker.pkg.dev/<project>/luk-backend/api:<git-sha>`).

### Checkpoint B — Approval Required Before Building Image & Running Staging Migration
1. Build & push immutable image tagged by commit SHA (never `:latest`):
   ```bash
   docker build -f backend/Dockerfile -t <registry>/luk-backend:<GIT_SHA> .
   docker push <registry>/luk-backend:<GIT_SHA>
   ```
2. Take a pre-migration Cloud SQL on-demand backup (if staging DB already contains data).
3. Review `backend/prisma/migrations/*/migration.sql` and execute migration as a **one-off Cloud Run Job** (NEVER on container startup, NEVER `prisma db push`):
   ```bash
   npm run db:migrate:deploy
   npm run db:migrate:status
   ```

### Checkpoint C — Approval Required Before Deploying Cloud Run Staging & Vercel Preview
1. Deploy Cloud Run service (`--allow-unauthenticated` for public API, `--port=8080`, `--max-instances=5`, `--add-cloudsql-instances=<PROJECT:REGION:INSTANCE>`, `--set-secrets=DATABASE_URL=...,JWT_SECRET=...`, `--set-env-vars=NODE_ENV=production,STORAGE_PROVIDER=gcs,GCS_BUCKET_NAME=...,CORS_ORIGIN=https://<vercel-staging-domain>,COOKIE_SAME_SITE=none`).
2. Configure Cloud Run probes:
   - Startup / Readiness probe: `GET /health/ready`
   - Liveness probe: `GET /health/live`
3. Set `NEXT_PUBLIC_API_URL` and `API_INTERNAL_URL` on Vercel Preview/Staging environment only.

### Post-Deploy Smoke Tests
- `GET /health/live` → HTTP `200` (`status: "alive"`)
- `GET /health/ready` → HTTP `200` (`status: "ready"`, `database: "connected"`)
- Disallowed `Origin: https://evil.example.com` → NO `Access-Control-Allow-Origin` header
- Login / Register → verify `Set-Cookie: luk_token=...; HttpOnly; Secure`
- Guest Cart → Guest Checkout Upload Token → Direct GCS `PUT` → Finalize → Checkout
- Admin Quote → Payment Proof Upload + Download (verify 403 for non-owner) → Confirm → Draft (`canDownload`) → Final → Verified Review

### Monitoring, Orphan Cleanup & Rollback
- **Monitoring:** Alert on Cloud Run 5xx rate, `/health/ready` failures, Cloud SQL active connections > 70% of `max_connections`, and P95 latency.
- **Orphan GCS Cleanup:** Run a scheduled Cloud Run Job (daily) listing GCS keys under `uploads/` older than 24h not referenced in `OrderFile.storagePath`, `DraftVersion.storagePath`, or `Payment.proofStoragePath` and deleting orphans.
- **Instant Rollback:**
  - **Backend:** Route 100% Cloud Run traffic back to the previous healthy immutable revision SHA.
  - **Frontend:** Unset `NEXT_PUBLIC_API_URL` on Vercel Preview to immediately fall back to retained legacy Next.js API routes.
  - **Database:** Restore pre-migration Cloud SQL backup if a destructive schema change ever occurs.
