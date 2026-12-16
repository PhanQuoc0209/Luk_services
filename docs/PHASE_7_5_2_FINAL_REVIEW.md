# LUK-SERVICES — PHASE 7.5.2: FINAL READ-ONLY CODE REVIEW

- **Review Date:** 2026-12-16
- **Repository:** `https://github.com/PhanQuoc0209/Luk_services.git`
- **Branch:** `main` (uncommitted local changes from Phase 7.5 + 7.5.1 on top of `3b545ce2ea9202a52aee1710fc5028d6f94ec619`)
- **Review Mode:** Strict Read-Only Code Review (zero source code edits, zero commits/pushes, zero cloud/DB operations).

---

## Executive Verdict

**VERDICT: `READY FOR COMMIT`**

- **Critical Code Blockers:** **0**
- **Verified Local Checks:** Backend tests **53 passed / 0 failed / 1 skipped** (live PG integration), Frontend Next.js 15 production build **PASS** (22/22 routes), Prisma schema parity & PG validation **PASS**, GitHub Actions YAML validation **PASS**, `git diff --check` **PASS**, hardcoded secret scan **0 hits**.
- **Important Pre-Deployment Findings (Manual Config / Future Hardening):**
  1. **`JWT_SECRET` must be set identically on BOTH Render AND Netlify** (discovered by inspecting `frontend/src/lib/auth.ts:9-27, 74-80` — SSR `getCurrentUser()` / `requireAdmin()` verifies `luk_token` locally using `process.env.JWT_SECRET`).
  2. **Staging DB Hostname Allowlist Recommended:** Neon auto-generated hostnames (e.g. `ep-cool-river-123456.aws.neon.tech`) do not contain the substring `prod`/`production`. Before running `.github/workflows/migrate-staging.yml` against a real Neon DB, adding an exact `ALLOWED_STAGING_DB_HOST` environment variable check is strongly recommended.
  3. **Optional UX Polish (Non-Blocking):** `account/orders` and `admin/*` Server Components safely handle `503` without crashing (empty fallback state), but do not yet render a UI banner from `res.backendWaking`.

---

## Section-by-Section Audit Matrix

| # | Area | Status | Key File & Line References | Summary |
|---|---|---|---|---|
| 1 | **Netlify Routing & `/api/*` Proxy** | **PASS** *(+ NEEDS MANUAL CONFIG)* | `netlify.toml:1-35`, `backend/src/server.mjs:415-633`, `frontend/src/lib/server-api.ts:28-34` | `from = "/api/*"`, `status = 200`, `force = true` intercepts all `/api/*` at Netlify edge before 24 legacy Next.js routes. `/api/uploads/signed-url`, `/api/uploads/finalize`, `/api/uploads/download/:fileId` verified 1:1 in `backend/src/server.mjs:625-633`. `0` active Next.js API routes lost. Manual config needed: replace `REPLACE_WITH_RENDER_BACKEND_URL` in `netlify.toml` and set `API_INTERNAL_URL` + `JWT_SECRET` in Netlify Dashboard. |
| 2 | **Supabase Storage REST Hardening** | **PASS** *(+ NEEDS MANUAL CONFIG)* | `backend/src/lib/storage-provider.mjs:216-468`, `backend/src/routes/uploads.mjs:259-292`, `backend/src/server.mjs:26-44` | Protocol & hostname strictly validated against configured `SUPABASE_URL` (`storage-provider.mjs:291-323`). Missing/invalid `size` or `contentType` sets `metadataInvalid: true` (`storage-provider.mjs:390-427`) and is rejected (`uploads.mjs:281-283`). Cleanup failure logs safely (`provider`, `objectKey`, `errorName` only) and returns HTTP `500` + `cleanupFailed: true` (`uploads.mjs:264-279`). Zero `SUPABASE_SERVICE_ROLE_KEY` or signed tokens in responses/logs. Manual config needed on Supabase Dashboard (bucket not yet created). |
| 3 | **SSR & Browser Cold-Start Resilience** | **PASS** | `frontend/src/lib/server-api.ts:15-156`, `frontend/src/lib/api-client.ts:11-162`, `frontend/src/app/**` (8 call sites) | Netlify SSR defaults to **8000ms** timeout (`server-api.ts:15, 36-42`) and **`maxRetries = 0`** (`server-api.ts:44-52, 87-94`). Browser `GET`/`HEAD` retries at most 1x (`api-client.ts:85-90`); `POST`/`PUT`/`PATCH`/`DELETE` strictly `0` retries. Caller `AbortSignal` combined with internal timeout (`api-client.ts:108-120`). All 8 `serverApiFetch` call sites handle `503` without crashing. |
| 4 | **Neon Migration Workflow** | **PASS** *(+ RECOMMENDED HARDENING)* | `.github/workflows/migrate-staging.yml:1-85` | Triggered strictly via `workflow_dispatch`, default `action: 'status'`, explicit `deploy` choice, `permissions: contents: read`, blocks `*-pooler.*` and `prod|production`. Workflow NOT executed. Recommend adding exact `ALLOWED_STAGING_DB_HOST` allowlist check before live staging use. |
| 5 | **Security, Secrets & Consistency** | **PASS** | `backend/.env.example`, `frontend/.env.example`, all modified/added files | Regex scan confirmed **0 hardcoded secrets/tokens/credentials**. `.env.example` contains placeholders only. Docs accurately match actual code behavior. Upload authorization & ownership checks preserved. |

---

## Detailed Verification Notes

### 1. Netlify Routing & API Parity (`netlify.toml` vs. `backend/src/server.mjs`)
- **Verified Express mounts (`backend/src/server.mjs`):**
  - Public/Catalog/Debate: `/api/health` (L415), `/api/services` (L440), `/api/services/:idOrSlug` (L478), `/api/categories` (L511), `/api/debate` (L536), `/api/debate/:id/download` (L572).
  - Domain Routers: `/api/auth` (L616), `/api/cart` (L617), `/api/checkout` (L618), `/api/orders` (L619), `/api/admin` (L620), `/api/notifications` (L621).
  - Signed URL Uploads: `/api/uploads` (L625–L633) serving `POST /api/uploads/signed-url`, `POST /api/uploads/finalize`, `GET /api/uploads/download/:fileId`.
- **Legacy Next.js API routes (`frontend/src/app/api/**`):** All 24 routes are safely bypassed by `force = true` in `netlify.toml:30-34`; no Next.js-only `/api/*` route exists that would be broken.
- **SSR Internal Routing:** `serverApiFetch` resolves `API_INTERNAL_URL` first (`frontend/src/lib/server-api.ts:28-34`) so SSR calls Render directly rather than looping back through Netlify.

### 2. Supabase Storage: Code vs. Manual Dashboard Configuration
- **Enforced in Code (Verified):**
  - `SUPABASE_URL` must be HTTPS (`storage-provider.mjs:237-242`).
  - Returned signed upload/download URLs must match configured `protocol` and `host` (`storage-provider.mjs:313-317`).
  - `x-upsert: false` prevents silent object overwrite (`storage-provider.mjs:348`).
  - `getObjectMetadata` rejects missing/non-positive `size` or malformed MIME via `metadataInvalid: true` (`storage-provider.mjs:408-420`).
  - `uploads.mjs:264-279` deletes rejected objects and returns HTTP `500` + `cleanupFailed: true` if deletion fails.
  - `server.mjs:26-44` redacts `supabase_service_role_key`, `apikey`, `direct_url`, `uploadtoken`, `uploadurl`, `downloadurl`, `signedurl`.
- **NEEDS MANUAL CONFIG on Supabase Dashboard (NOT yet created/configured):**
  - Create the bucket (`luk-private-uploads` or chosen name) with **Public bucket = OFF (Private)**.
  - Set bucket-level **File size limit <= 50 MB** (`52428800` bytes) — required because Supabase signed upload URLs do not enforce per-URL `maxBytes`.
  - Set bucket-level **Allowed MIME types** to match `backend/src/lib/upload-policy.mjs:9-33` (blocking `image/svg+xml`, `text/html`, scripts, executables).

### 3. All 8 `serverApiFetch` Call Sites Audited
- `frontend/src/app/page.tsx:10` — Safe fallback to `getFallbackServices('ALL')`.
- `frontend/src/app/services/page.tsx:22` — Safe fallback to `getFallbackServices(...)`.
- `frontend/src/app/debate/page.tsx:16-17` — Safe fallback to `FALLBACK_DEBATE_RESOURCES` & `getFallbackServices('DEBATE_RESOURCES')`.
- `frontend/src/app/account/orders/page.tsx:19` — Safe empty `[]` fallback (no crash on 503).
- `frontend/src/app/admin/page.tsx:28` — Safe empty defaults (no crash on 503).
- `frontend/src/app/admin/orders/page.tsx:23` — Safe empty `[]` fallback (no crash on 503).
- `frontend/src/app/admin/services/page.tsx:12` — Safe empty `[]` fallback (no crash on 503).
- `frontend/src/app/admin/settings/page.tsx:9` — Safe `null` fallback (no crash on 503).

### 4. Proposed Exact Staging Hostname Allowlist for `.github/workflows/migrate-staging.yml` (Future Enhancement)
In addition to the existing `*-pooler.*` and `prod|production` guards, add a GitHub Environment variable `ALLOWED_STAGING_DB_HOST` (in `staging` Environment) and validate:
```bash
DB_HOST=$(node -e "console.log(new URL(process.env.DIRECT_URL).hostname)")
if [ -z "$ALLOWED_STAGING_DB_HOST" ] || [ "$DB_HOST" != "$ALLOWED_STAGING_DB_HOST" ]; then
  echo "ERROR: DIRECT_URL hostname does not match ALLOWED_STAGING_DB_HOST."
  exit 1
fi
```
This guarantees migrations can **only** execute against the exact verified Neon staging endpoint hostname, even when Neon uses random hostnames without `prod` in the string.

---

## Checklist of Manual Actions Required Before Any Future Deployment

1. **Netlify Dashboard:**
   - Replace `REPLACE_WITH_RENDER_BACKEND_URL` in `netlify.toml` with the actual Render Free hostname.
   - Set env vars: `NEXT_PUBLIC_API_URL=""`, `NEXT_PUBLIC_USE_SIGNED_UPLOADS="true"`, `NEXT_PUBLIC_API_TIMEOUT_MS="45000"`, `API_INTERNAL_URL="https://<render-host>"`, `SERVER_API_TIMEOUT_MS="8000"`, and **`JWT_SECRET`** (must match Render's `JWT_SECRET` so SSR `getCurrentUser()` / `requireAdmin()` verifies `luk_token`).
2. **Render Dashboard (No-Card Free Web Service):**
   - Point Docker build to `backend/Dockerfile` (context `.`).
   - Set env vars: `NODE_ENV=production`, `DATABASE_URL` (Neon `-pooler` with `sslmode=require&pgbouncer=true&connection_limit=5&pool_timeout=20`), `CORS_ORIGIN`, `COOKIE_SAME_SITE="lax"`, `JWT_SECRET`, `STORAGE_PROVIDER="supabase"`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`.
   - Set Health Check Path to `/health/live`.
3. **Supabase Dashboard (No-Card Free Storage):**
   - Create **PRIVATE** bucket (`Public = OFF`), file size limit `<= 50MB`, Allowed MIME types matching `upload-policy.mjs`.
4. **GitHub Actions `staging` Environment:**
   - Add `DIRECT_URL` secret (Neon **non-pooler** direct endpoint) and optionally `ALLOWED_STAGING_DB_HOST` variable.

---

## Safety & Execution Boundary Confirmation

- Read-only review only: **0 source code files modified**.
- No commit, push, deploy, remote migration, or workflow execution performed.
- No payment card added, no billing enabled, no cloud resources created, no real secrets used.
