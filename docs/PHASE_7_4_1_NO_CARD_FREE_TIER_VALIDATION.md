# LUK-SERVICES — PHASE 7.4.1: STRICT NO-CARD FREE-TIER VALIDATION

- **Audit Date:** 2026-12-16
- **Repository:** `https://github.com/PhanQuoc0209/Luk_services.git`
- **Branch:** `main`
- **Approved Baseline Commit:** `3b545ce2ea9202a52aee1710fc5028d6f94ec619`
- **Audit Scope:** Strict read-only compatibility & financial-safety validation for a 100% no-card, zero-billing, commercial-compatible free-tier architecture.

---

## 1. Executive Summary & Final Verdict

**Verdict:** **GO (CONDITIONAL ON PHASE 7.5 CODE ADAPTATIONS & RENDER NO-CARD SIGNUP CHECK)**

All 5 proposed providers support **no-card signup**, **zero automatic overage billing without a card**, and **commercial use** on their Free plans — making this stack **strictly safer financially than Vercel Hobby (non-commercial only) and Cloudflare R2 (requires payment card activation)**.

However, **4 concrete repository adaptations** are required in Phase 7.5 before staging deployment, and **2 operational caveats** (Render anti-abuse card prompt possibility; Supabase 7-day inactivity auto-pause & 1 GB storage cap) must be accepted or mitigated.

---

## 2. Provider-by-Provider No-Card & Policy Comparison

| Provider & Role | Free-Tier Limits | Card Required at Signup? | Can Anti-Abuse Ask for Card? | Overages / Surprise Billing (No Card) | Behavior at Quota Limit | Commercial Use Allowed? | Repo Compatibility | Status |
|---|---|---|---|---|---|---|---|---|
| **Netlify Free** (Next.js 15 Frontend) | **300 credits/month** (15 credits/prod deploy; failed & preview deploys free; 20 credits/GB bandwidth ≈ 15 GB; 2 credits/10k requests; 10 credits/GB-hr compute) | **NO** | Rare (suspicious IP/VPN may trigger ID/verification check) | **\$0 — Impossible** (hard cap, no card) | Site enters **paused** state until next billing cycle | **YES** (explicitly permitted on Free plan) | **HIGH** (official Next.js 15 + React 19 Runtime via OpenNext; supports `/api/*` proxy) | **VERIFIED — NO-CARD SAFE** |
| **Render Free** (Express 5 Docker Backend) | **750 instance hrs/mo**, 512 MB RAM, 0.1 CPU, ephemeral disk, **15-min idle spin-down** (30–60s cold start) | **NO** | **YES — Possible** (automated anti-abuse may selectively prompt for card on flagged IPs/patterns) | **\$0 — Impossible** without card (note: adding a card enables metered bandwidth overages) | Service **suspended** until next monthly reset | **YES** (allowed, though Render advises against Free for SLA-critical prod) | **HIGH** (`backend/Dockerfile` `runner` works directly; frontend timeouts need increase) | **VERIFIED — WATCH ANTI-ABUSE** |
| **Neon Free** (PostgreSQL) | **100 CU-hrs/mo** (autoscale up to 2 CU, 5-min auto-suspend), **0.5–1 GB storage/project**, 5 GB egress/mo, 10 branches, 6h instant restore | **NO** | **NO** (card only needed for paid add-ons like AI Gateway) | **\$0 — Impossible** (hard cap) | Compute **suspended** at CU/egress cap; SQL writes **rejected** at storage cap (data NOT deleted) | **YES** | **VERY HIGH** (standard PG; needs pooled `DATABASE_URL` + direct `DIRECT_URL`) | **VERIFIED — NO-CARD SAFE** |
| **Supabase Free** (Object Storage) | **1 GB total storage**, **5 GB/mo egress**, **50 MB max single-file upload** | **NO** | **NO** | **\$0 — Impossible** (hard cap) | Requests **rejected/throttled** at quota; **project auto-pauses after 7 days of inactivity** (data preserved) | **YES** | **HIGH** (matches 50 MB policy; add `SupabaseStorageProvider` in `storage-provider.mjs`) | **VERIFIED — WATCH 7-DAY PAUSE & 1 GB CAP** |
| **GitHub Actions** (CI/CD + Manual Migrations) | **Public repo:** unlimited standard Linux runners. **Private repo:** 2,000 Linux mins/mo (\$12 credit) + 500 MB artifacts | **NO** | **NO** | **\$0 — Impossible** (default spending limit = \$0) | Workflow runs **blocked** until monthly reset | **YES** | **READY** (`.github/workflows/ci.yml` already 3/3 GREEN) | **VERIFIED — NO-CARD SAFE** |

### Official Documentation URLs (Accessed: 2026-12-16)
- **Netlify Pricing & Credit Limits:** `https://www.netlify.com/pricing/` · `https://docs.netlify.com/manage/accounts-and-billing/billing-faq/` · `https://docs.netlify.com/frameworks/next-js/overview/`
- **Render Free Tier & Spin-Down:** `https://render.com/docs/free` · `https://render.com/pricing`
- **Neon Free Plan & Limits:** `https://neon.com/docs/introduction/plans` · `https://neon.com/pricing`
- **Supabase Free Storage, S3 & Limits:** `https://supabase.com/pricing` · `https://supabase.com/docs/guides/storage/uploads/file-limits` · `https://supabase.com/docs/guides/storage/s3/authentication`
- **GitHub Actions Billing & Limits:** `https://docs.github.com/en/billing/managing-billing-for-products/managing-billing-for-github-actions/about-billing-for-github-actions`

---

## 3. Blocked Provider Policy & No-Card Alternatives

No provider in the 5-service stack is **hard-blocked** by a mandatory upfront card requirement (unlike **Cloudflare R2**, **Fly.io**, or **GCP Billing**, which are **BLOCKED** under strict no-card rules).

**Contingency if Render's anti-abuse system prompts for a card during signup:**
- **Rule:** **DO NOT add a credit/debit card.** Mark Render **BLOCKED** for your account and pivot to:
  1. **Alternative A (Zero extra backend host):** Deploy Express API routes or Next.js Route Handlers directly on **Netlify Functions** (within the same 300-credit no-card Free pool) + Neon + Supabase Storage. *(Note: Netlify Functions have a 10–26s execution timeout, which is fine because 50 MB file uploads bypass the API via Supabase signed URLs!)*
  2. **Alternative B (Alternative no-card container/Node host):** Evaluate **Koyeb** / **Hugging Face Spaces (Docker)** / **Oracle Always Free** only after confirming no card is required (note: Oracle and Koyeb typically require card verification, so **Alternative A on Netlify** is the cleanest strictly no-card fallback).

---

## 4. Repository Compatibility Audit (Actual Code Inspection)

### 4.1 Next.js 15 App Router Compatibility with Netlify
- **Inspected:** `frontend/package.json` (`next: ^15.1.12`, `react: 19.2.4`), `frontend/next.config.mjs`, `frontend/scripts/prepare-prisma.js`.
- **Finding:** Netlify's official Next.js Runtime (OpenNext-based) supports Next.js 15 App Router, React 19, Server Components, dynamic routes (`/services/[slug]`, `/orders/[orderCode]`, `/admin/orders/[id]`), and `next/headers` `cookies()`.
- **Build-time watch item:** `frontend/package.json` runs `postinstall: node scripts/prepare-prisma.js` (which invokes `npx prisma generate`). On Netlify builds, `DATABASE_URL` will be unset, so `prepare-prisma.js` will default to `sqlite` and generate Prisma Client cleanly (no live DB needed at build time).

### 4.2 Existing 24 Legacy Frontend API Routes (`frontend/src/app/api/**`)
- **Inspected:** All 24 route handlers under `frontend/src/app/api/**` and `frontend/src/lib/api-client.ts` / `server-api.ts`.
- **Finding:** Phase 5 already cut over all runtime frontend callers to Express (`0` non-legacy runtime Prisma imports, verified by CI). The 24 legacy routes remain only for backward compatibility.
- **Implication on Netlify:** If we configure a same-origin proxy rule in `netlify.toml` (`[[redirects]] from = "/api/*" to = "https://<render-service>.onrender.com/api/:splat" status = 200 force = true`), Netlify's edge CDN intercepts `/api/*` and forwards it directly to Render — **preserving the 24 legacy files untouched in Git without executing them in staging/production**.

### 4.3 Express Docker Runner Compatibility with Render
- **Inspected:** `backend/Dockerfile`, `backend/Dockerfile.dockerignore`, `backend/src/server.mjs`.
- **Finding:** **Directly compatible.**
  - Default target Stage 4 (`runner`) runs as non-root `USER node`, binds `0.0.0.0`, listens on `process.env.PORT`, exposes `/health/live` (for Render Health Check Path) and `/health/ready`, handles `SIGTERM` gracefully, and omits Prisma CLI.
  - Render supports specifying Dockerfile path (`backend/Dockerfile`) and Docker build context (`.` monorepo root), which automatically respects `backend/Dockerfile.dockerignore`.
  - **Trust Proxy:** Render sits behind a single reverse proxy hop; `app.set('trust proxy', 1)` in `backend/src/server.mjs` is already safe and compatible.

### 4.4 Neon PostgreSQL & Prisma Connection Compatibility
- **Inspected:** `backend/prisma/schema.postgresql.prisma`, `backend/src/server.mjs` (`validateDatabaseConfig`).
- **Finding:** **100% schema-compatible** (all 14 models + Phase 2 baseline migration).
- **Required configuration split:**
  - **Render Runtime (`DATABASE_URL`):** Use Neon's **pooled** endpoint:
    `postgresql://<user>:<pass>@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require&pgbouncer=true&connection_limit=5&pool_timeout=20`
  - **GitHub Actions Migrations (`DIRECT_URL`):** Use Neon's **direct** endpoint:
    `postgresql://<user>:<pass>@<endpoint>.<region>.aws.neon.tech/<db>?sslmode=require`
  - Passing `pgbouncer=true` on runtime `DATABASE_URL` prevents Prisma prepared-statement collisions (`42P05`) with Neon's PgBouncer pooler.

### 4.5 Supabase Storage Compatibility with `backend/src/lib/storage-provider.mjs`
- **Inspected:** `backend/src/lib/storage-provider.mjs`, `backend/src/routes/uploads.mjs`, `backend/src/lib/upload-policy.mjs`, `frontend/src/lib/api-client.ts`.
- **Finding:** `storage-provider.mjs` already exposes a clean 4-method provider interface (`createSignedUploadUrl`, `getObjectMetadata`, `createSignedDownloadUrl`, `deleteObject`) and `createStorageProvider(env)` factory.
- **Two implementation options for `SupabaseStorageProvider`:**
  1. **Recommended — Supabase Storage REST API (native `fetch`, zero new SDK bloat):**
     - Uses `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (server-side on Render ONLY, never in frontend), and `SUPABASE_STORAGE_BUCKET` (private bucket).
     - Calls native Supabase endpoints (`POST /storage/v1/object/upload/sign/{bucket}/{key}`, `POST /storage/v1/object/sign/{bucket}/{key}`, `HEAD`/`GET` object info, `DELETE`).
     - **Major advantage:** Native browser CORS support on direct `PUT` uploads without S3 `OPTIONS` preflight/signature mismatch headaches!
  2. **Alternative — Supabase S3 Protocol (`/storage/v1/s3`):**
     - Uses `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (`forcePathStyle: true`, SigV4).
     - Works, but adds heavy AWS SDK dependencies and is more sensitive to browser CORS preflight and `Content-Type` header mismatches.
- **Header alignment:** Neither Supabase REST nor S3 uses GCS's `x-goog-content-length-range` header; `uploadFileViaApi` in `frontend/src/lib/api-client.ts` already forwards whatever `requiredHeaders` the backend returns, and `/api/uploads/finalize` verifies actual object size & MIME type after upload and deletes invalid/oversized objects automatically.

### 4.6 Cookie, SSR, Same-Origin API Proxy & CORS Requirements
- **Inspected:** `backend/src/lib/cookies.mjs`, `frontend/src/lib/server-api.ts`, `frontend/src/lib/api-client.ts`, `backend/src/server.mjs`.
- **CRITICAL Architectural Finding:**
  - `*.netlify.app` and `*.onrender.com` are **different eTLD+1 sites** (both on the Public Suffix List).
  - Direct cross-origin calls (`NEXT_PUBLIC_API_URL=https://<app>.onrender.com`) will:
    1. Break `SameSite=None` cookies on Safari/iOS/Brave (third-party cookie blocking).
    2. Break SSR auth forwarding in `frontend/src/lib/server-api.ts` (`await cookies()` reads cookies from the **Netlify** origin, not the **Render** origin).
- **Recommended Zero-Cost Solution (Same-Origin Proxy):**
  - Configure `netlify.toml` to proxy `/api/*` → `https://<render-app>.onrender.com/api/:splat` (`status = 200`, `force = true`).
  - Set `NEXT_PUBLIC_API_URL=""` (same-origin relative paths) on Netlify browser builds, and `API_INTERNAL_URL=https://<render-app>.onrender.com` for SSR Server Components (`server-api.ts`).
  - Set `COOKIE_SAME_SITE=lax` on Render (`HttpOnly; Secure; SameSite=Lax`).
  - **Important detail for `uploadFileViaApi`:** Look at `frontend/src/lib/api-client.ts` line 121: `const useExpressSignedUpload = Boolean(getApiBaseUrl());`. When `NEXT_PUBLIC_API_URL=""` (same-origin proxy), we must add an explicit flag (e.g., `NEXT_PUBLIC_USE_SIGNED_UPLOADS=true`) so `uploadFileViaApi` and `downloadFileViaApi` STILL use the 3-step Signed URL flow (`/api/uploads/signed-url` → direct PUT to Supabase → `/api/uploads/finalize`) instead of falling back to legacy FormData `/api/files/upload`!

### 4.7 Render Cold-Start Timeout Handling
- **Inspected:** `frontend/src/lib/server-api.ts` (line 27: `timeoutMs = 8000`) and `frontend/src/lib/api-client.ts` (line 48: `timeoutMs = 15000`).
- **Conflict:** Render Free takes **30–60 seconds** to wake after 15 minutes of inactivity. Current 8s/15s timeouts will cause guaranteed failures on the first visitor after idle.
- **Required Phase 7.5 fix:**
  - Increase `api-client.ts` default timeout (e.g., `45000`–`65000` ms, configurable via env) and add 1 safe retry on network/502/503/504 for **idempotent `GET` requests only** (never retry `POST`/`PUT`/`PATCH`/`DELETE` mutations).
  - For SSR (`server-api.ts`), respect Netlify Function timeout limits (keep SSR timeout bounded, e.g. `20000` ms, with graceful fallback UI if Render is waking).

### 4.8 Database Migration Workflow (Neon Direct Connection)
- **Finding:** Render Free has no free one-off migration Job.
- **Recommended Safe Pattern:** Add a **manual `workflow_dispatch`** GitHub Actions workflow (`.github/workflows/migrate-staging.yml`) that runs `npx prisma migrate deploy --schema=backend/prisma/schema.postgresql.prisma` (or runs the `migrator` Docker image) using `DIRECT_URL` from a protected GitHub Environment secret.
- **Preserves strict safety rule:** Migrations NEVER run automatically on container startup or on every git push.

### 4.9 File Upload Size & Quota Constraints
- **Inspected:** `backend/src/lib/upload-policy.mjs`:
  - `ORDER_ATTACHMENT`: **50 MB**
  - `PAYMENT_PROOF`: **10 MB**
  - `DRAFT_DELIVERABLE`: **50 MB**
- **Alignment with Supabase Free:**
  - Single-file max: **50 MB** — **exact match** with current `upload-policy.mjs`!
  - Total storage: **1 GB** — **HIGH RISK if students upload large video files** (only ~20 × 50 MB videos fill the entire 1 GB quota!).
  - Monthly egress: **5 GB/month** — ~100 × 50 MB downloads/month.
- **Recommended Mitigation for Phase 7.5 / Operations:**
  - Keep 50 MB policy for testing, or advise customers to share raw multi-hundred-MB footage via Google Drive link while using built-in uploads for receipts, scripts, slides, and compressed previews.
  - Add an admin cleanup procedure or manual deletion of completed order files older than 30 days to stay well below 1 GB.

---

## 5. Exact Code Changes Needed for Phase 7.5 (When Approved)

| # | File | Change Required |
|---|---|---|
| 1 | `backend/src/lib/storage-provider.mjs` | Add `SupabaseStorageProvider` (native REST API or S3) implementing `createSignedUploadUrl`, `getObjectMetadata`, `createSignedDownloadUrl`, `deleteObject`; wire `STORAGE_PROVIDER=supabase` in `createStorageProvider()`. |
| 2 | `backend/tests/uploads.test.mjs` (or new test) | Add unit tests for `SupabaseStorageProvider` (signed upload, metadata verification, signed download, delete, error handling). |
| 3 | `frontend/src/lib/api-client.ts` | (a) Support `NEXT_PUBLIC_USE_SIGNED_UPLOADS=true` so same-origin proxy mode still uses Signed URL uploads/downloads; (b) raise default timeout for Render cold starts + optional single retry for idempotent `GET`s. |
| 4 | `frontend/src/lib/server-api.ts` | Make `timeoutMs` configurable via `SERVER_API_TIMEOUT_MS` (default bounded for Netlify Function limits). |
| 5 | `netlify.toml` (new) | Configure monorepo build for `frontend/`, Next.js runtime, and same-origin `/api/*` → Render proxy rewrite (`status = 200`, `force = true`). |
| 6 | `.github/workflows/migrate-staging.yml` (new) | Manual `workflow_dispatch`-only workflow running `prisma migrate deploy` against Neon `DIRECT_URL` secret (never auto-runs on push). |
| 7 | `backend/.env.example` & docs | Document `STORAGE_PROVIDER=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, `DIRECT_URL`, `COOKIE_SAME_SITE=lax`. |

---

## 6. Risks & Quota Summary

1. **Render 15-min spin-down (30–60s cold start):** Acceptable for testing with a few dozen visitors; UX will feel slow on first request after 15 min idle.
2. **Render anti-abuse card prompt:** Low-to-moderate probability depending on account/IP reputation. **Mitigation:** Test free signup first; if prompted for a card, do NOT enter one — pivot backend to Netlify Functions.
3. **Supabase 7-day inactivity pause:** If no visitor or admin hits Supabase Storage for 7 consecutive days, the project auto-pauses (data preserved; requires 1 click in Supabase Dashboard to unpause).
4. **Supabase 1 GB storage / 5 GB egress cap:** Video files can exhaust 1 GB quickly. Enforce file cleanup or external links for large raw video footage.
5. **Netlify 300 credits/month cap:** Each production deploy costs 15 credits (avoid pushing 20+ tiny commits/month to `main`; batch changes or use PR previews which cost 0 credits!).

---

## 7. Financial Safety Confirmation

Explicitly confirmed for this audit and the proposed architecture:
- **No credit/debit card** will be added to any provider.
- **No paid plan** will be activated.
- **No auto-recharge** or metered overage billing will be enabled.
- **No paid resources** will be created.
- **No Google Cloud resources** were or will be provisioned.
- **No DNS, Vercel, Netlify, Render, Neon, or Supabase changes** or deployments were performed.
- **No application source code** was modified, **no dependencies** were installed, **no migrations** were run, and **no Git commit/push** was executed.

---

**STOPPING HERE FOR REVIEW.** Please confirm:
1. Whether you approve this **Netlify Free + Render Free + Neon Free + Supabase Free Storage + GitHub Actions** architecture.
2. Whether you want `SupabaseStorageProvider` implemented via **Supabase Storage REST API (recommended, zero new AWS SDK deps, clean browser CORS)** or **S3 protocol**.
3. When you are ready to proceed to **Phase 7.5** (local code adaptations + tests only, before any account setup or deployment).
