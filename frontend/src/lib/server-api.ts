import { cookies } from 'next/headers';

/**
 * Server Component API client (Next.js App Router -> Express / Render / Cloud Run).
 * Eliminates direct Prisma imports from frontend Server Components while
 * forwarding HttpOnly session cookies cleanly on SSR requests.
 *
 * Netlify Free SSR cold-start policy:
 * - Defaults to 8000ms timeout and maxRetries=0 on Netlify so SSR never hangs
 *   waiting 40s+ for a Render cold start and returns a clean 503 fallback state.
 * - Configurable via SERVER_API_TIMEOUT_MS and SERVER_API_MAX_RETRIES.
 * - Mutations (POST/PUT/PATCH/DELETE) NEVER retry.
 */

const DEFAULT_SERVER_TIMEOUT_MS = 8000;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const SAFE_METHODS = new Set(['GET', 'HEAD']);

export function isNetlifyRuntime(env: Record<string, string | undefined> = process.env): boolean {
  return (
    env.NETLIFY === 'true' ||
    Boolean(env.SITE_ID?.trim()) ||
    Boolean(env.DEPLOY_ID?.trim())
  );
}

export function getServerApiBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const configured =
    env.API_INTERNAL_URL?.trim() ||
    env.NEXT_PUBLIC_API_URL?.trim() ||
    'http://127.0.0.1:5000';
  return configured.replace(/\/+$/, '');
}

export function getServerApiTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number(env.SERVER_API_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_SERVER_TIMEOUT_MS;
  }
  return Math.min(20000, Math.max(2000, Math.floor(parsed)));
}

export function getServerApiMaxRetries(env: Record<string, string | undefined> = process.env): number {
  if (isNetlifyRuntime(env)) {
    return 0;
  }
  const parsed = Number(env.SERVER_API_MAX_RETRIES);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.min(1, Math.floor(parsed));
}

export interface ServerApiResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  backendWaking?: boolean;
}

export interface ServerApiFetchOptions {
  method?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  cookieHeaderOverride?: string;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function serverApiFetch<T = any>(
  path: string,
  options: ServerApiFetchOptions = {}
): Promise<ServerApiResult<T>> {
  const runtimeEnv = options.env || process.env;
  const {
    method = 'GET',
    timeoutMs = getServerApiTimeoutMs(runtimeEnv),
    maxRetries,
    retryDelayMs = 1000,
    cookieHeaderOverride,
    fetchImpl = fetch,
  } = options;

  const upperMethod = method.toUpperCase();
  const netlify = isNetlifyRuntime(runtimeEnv);
  // On Netlify SSR, force maxRetries=0 so SSR fails fast within ~8s instead of stalling.
  // Mutations ALWAYS get 0 retries regardless of environment.
  const defaultRetries = getServerApiMaxRetries(runtimeEnv);
  const allowedRetries =
    !SAFE_METHODS.has(upperMethod) || netlify
      ? 0
      : Math.min(1, Math.max(0, maxRetries ?? defaultRetries));

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${getServerApiBaseUrl(runtimeEnv)}${normalizedPath}`;

  let cookieHeader = cookieHeaderOverride ?? '';
  if (cookieHeaderOverride === undefined) {
    try {
      const cookieStore = await cookies();
      cookieHeader = cookieStore
        .getAll()
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
    } catch {
      // Static / build-time rendering where request cookies are unavailable
    }
  }

  let attempt = 0;
  while (attempt <= allowedRetries) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(url, {
        method: upperMethod,
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
      });

      if (RETRYABLE_STATUSES.has(res.status) && attempt < allowedRetries) {
        clearTimeout(timer);
        attempt += 1;
        await waitMs(retryDelayMs * attempt);
        continue;
      }

      let data: T | null = null;
      try {
        data = (await res.json()) as T;
      } catch {
        data = null;
      }

      return {
        ok: res.ok,
        status: res.status,
        data,
        ...(RETRYABLE_STATUSES.has(res.status) ? { backendWaking: true } : {}),
      };
    } catch {
      if (attempt < allowedRetries) {
        attempt += 1;
        await waitMs(retryDelayMs * attempt);
        continue;
      }
      return { ok: false, status: 503, data: null, backendWaking: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, status: 503, data: null, backendWaking: true };
}
