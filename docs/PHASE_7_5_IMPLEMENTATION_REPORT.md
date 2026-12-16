# LUK-SERVICES — PHASE 7.5 + 7.5.1 IMPLEMENTATION & HARDENING REPORT

- **Date:** 2026-12-16
- **Repository:** `https://github.com/PhanQuoc0209/Luk_services.git`
- **Branch:** `main` (local uncommitted changes on top of `3b545ce2ea9202a52aee1710fc5028d6f94ec619`)
- **Target Free-Tier Architecture:** Netlify Free + Render Free + Neon Free PostgreSQL + Supabase Free Storage (REST API) + GitHub Actions

---

## 1. Changed & Added Files

### Modified Tracked Files (8)
1. `backend/src/lib/storage-provider.mjs` — Added `SupabaseStorageProvider` via native `fetch` (Supabase Storage REST API, zero AWS SDK/S3):
   - Validates `SUPABASE_URL` (HTTPS), `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_STORAGE_BUCKET`.
   - Validates returned signed upload/download URLs against the configured Supabase project protocol & hostname (blocks spoofed hosts / protocol downgrades).
   - Explicitly documents that Supabase signed upload URLs do not enforce per-URL `maxBytes` (size enforcement relies on private bucket <= 50 MB limit + finalize verification).
   - Strictly validates metadata (`size > 0` and valid MIME syntax); marks missing/malformed metadata with `metadataInvalid: true`.
2. `backend/src/routes/uploads.mjs` — Hardened finalize mismatch cleanup: rejects `metadataInvalid` objects, attempts `storageProvider.deleteObject(objectKey)`, and if deletion fails, logs safely (no secrets/tokens/URLs) and returns HTTP `500` with `cleanupFailed: true` instead of falsely reporting cleanup success.
3. `backend/src/lib/upload-policy.mjs` — Added provider-neutral `UPLOAD_URL_TTL_SECONDS` and `DOWNLOAD_URL_TTL_SECONDS` env support (preserving `GCS_*` fallbacks).
4. `backend/src/server.mjs` — Added `direct_url`, `supabase_service_role_key`, and `apikey` to `SENSITIVE_LOG_KEYS`.
5. `frontend/src/lib/api-client.ts` — Configurable browser cold-start timeout (`NEXT_PUBLIC_API_TIMEOUT_MS`, default 45s), bounded 1x retry for safe `GET`/`HEAD` only (`0` retries for `POST`/`PUT`/`PATCH`/`DELETE`), combined caller `AbortSignal` + internal timeout enforcement, and `NEXT_PUBLIC_USE_SIGNED_UPLOADS=true` for same-origin Netlify proxy mode.
6. `frontend/src/lib/server-api.ts` — Netlify-aware SSR policy (`isNetlifyRuntime`): defaults to **8000ms timeout** and **`maxRetries=0`** on Netlify (never stalls 40s+ on Render cold start), returns `{ ok: false, status: 503, data: null, backendWaking: true }` for clean fallback/loading UI, preserves `Cookie` forwarding, and enforces `0` retries on mutations.
7. `backend/.env.example` — Added `MODE C: NO-CARD FREE TIER` placeholders documenting private Supabase bucket (`Public = OFF`), bucket-level <= 50 MB file size limit, and bucket Allowed MIME types matching `upload-policy.mjs`.
8. `frontend/.env.example` — Documented Netlify same-origin `/api/*` proxy, `NEXT_PUBLIC_USE_SIGNED_UPLOADS="true"`, `NEXT_PUBLIC_API_TIMEOUT_MS="45000"`, `API_INTERNAL_URL`, and `SERVER_API_TIMEOUT_MS="8000"`.

### New Files (4)
9. `netlify.toml` — Next.js 15 Netlify monorepo config (`base = "frontend"`, `@netlify/plugin-nextjs`) + forced edge proxy `/api/*` → Render (`status = 200`, `force = true`), plus SSR env var documentation.
10. `.github/workflows/migrate-staging.yml` — Manual `workflow_dispatch`-only Neon migration workflow: defaults to read-only `status`, requires explicit `deploy` selection, validates `DIRECT_URL` is non-pooler (`*-pooler.*` blocked), and blocks production DB targets (`prod|production` guard).
11. `backend/tests/phase7-free-tier.test.mjs` — 8 comprehensive unit & behavioral tests (including in-memory execution of TypeScript `api-client.ts` and `server-api.ts`) covering all Phase 7.5 + 7.5.1 requirements.
12. `docs/PHASE_7_5_IMPLEMENTATION_REPORT.md` — This report.

---

## 2. Verification & Test Results

| Check / Command | Result | Details |
|---|---|---|
| `npm run test:backend` | **PASS** (exit `0`) | **53 passed, 0 failed, 1 skipped** (live PG integration skipped without local PG `DATABASE_URL`; all 8 Phase 7.5/7.5.1 tests passed) |
| `npm run build:frontend` | **PASS** (exit `0`) | Next.js 15.5.28 compiled & typechecked cleanly; 22/22 pages generated |
| `npm run db:check-schema` | **PASS** (exit `0`) | All 3 Prisma schemas in sync (14 models verified) |
| `npm run db:validate:pg` | **PASS** (exit `0`) | `backend/prisma/schema.postgresql.prisma` valid |
| YAML validation (`ci.yml`, `migrate-staging.yml`) | **PASS** (exit `0`) | `ALL_YAML_OK` |
| `git diff --check` | **PASS** (exit `0`) | Zero whitespace or conflict-marker errors |

### Behavioral Test Coverage Verified (`backend/tests/phase7-free-tier.test.mjs`)
- Missing/invalid `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET` fail fast.
- Signed upload URL, metadata verification, signed download URL (`?download=`), and delete via native `fetch` REST API (zero AWS SDK).
- Spoofed signed URL hostname and downgraded HTTP protocol rejected.
- Invalid MIME/size (>50 MB, SVG) rejected; tampered upload auto-deleted on finalize.
- Incomplete metadata (`metadataInvalid: true`) rejected; failing `deleteObject` during finalize logs safely (zero secret/token leakage) and returns HTTP `500` + `cleanupFailed: true`.
- SSR on Netlify (`NETLIFY=true`): 8000ms default timeout, `maxRetries=0`, forwards `Cookie` header, returns `backendWaking: true` on 503.
- Browser `GET` retries once on 503 and succeeds; `POST`/`PUT`/`PATCH`/`DELETE` NEVER retry (`calls === 1`).
- Caller `AbortSignal` aborts immediately without retrying, AND an un-aborted caller `AbortSignal` still honors internal `timeoutMs`.
- Private bucket / <= 50 MB docs and staging migration `prod|production` guard verified.

---

## 3. Financial & Execution Boundary Confirmation

- **No credit/debit card** was added.
- **No payment, billing activation, or paid resources** occurred.
- **No cloud resources** (GCP, Netlify, Render, Neon, Supabase, DNS) were created or modified.
- **No real secrets** were placed in repository files.
- **No remote database migration** was executed.
- **No `git commit`, `git push`, or deployment** was performed.

---

## 4. Git Status & Diff Summary

```text
 M backend/.env.example
 M backend/src/lib/storage-provider.mjs
 M backend/src/lib/upload-policy.mjs
 M backend/src/routes/uploads.mjs
 M backend/src/server.mjs
 M frontend/.env.example
 M frontend/src/lib/api-client.ts
 M frontend/src/lib/server-api.ts
?? .github/workflows/migrate-staging.yml
?? backend/tests/phase7-free-tier.test.mjs
?? docs/
?? netlify.toml
```

```text
 backend/.env.example                 |  38 +++++
 backend/src/lib/storage-provider.mjs | 305 ++++++++++++++++++++++++++++++++++-
 backend/src/lib/upload-policy.mjs    |  14 +-
 backend/src/routes/uploads.mjs       |  33 +++-
 backend/src/server.mjs               |   3 +
 frontend/.env.example                |  14 +-
 frontend/src/lib/api-client.ts       | 143 ++++++++++++----
 frontend/src/lib/server-api.ts       | 175 +++++++++++++++-----
 8 files changed, 638 insertions(+), 87 deletions(-)
```
