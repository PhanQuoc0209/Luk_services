import { cookies } from 'next/headers';

/**
 * Server Component API client (Next.js App Router -> Express / Cloud Run).
 * Eliminates direct Prisma imports from frontend Server Components while
 * forwarding HttpOnly session cookies cleanly on SSR requests.
 */

export function getServerApiBaseUrl(): string {
  const configured =
    process.env.API_INTERNAL_URL?.trim() ||
    process.env.NEXT_PUBLIC_API_URL?.trim() ||
    'http://127.0.0.1:5000';
  return configured.replace(/\/+$/, '');
}

export interface ServerApiResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
}

export async function serverApiFetch<T = any>(
  path: string,
  options: { method?: string; timeoutMs?: number } = {}
): Promise<ServerApiResult<T>> {
  const { method = 'GET', timeoutMs = 8000 } = options;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${getServerApiBaseUrl()}${normalizedPath}`;

  let cookieHeader = '';
  try {
    const cookieStore = await cookies();
    cookieHeader = cookieStore
      .getAll()
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  } catch {
    // Static / build-time rendering where request cookies are unavailable
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });

    let data: T | null = null;
    try {
      data = (await res.json()) as T;
    } catch {
      data = null;
    }

    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 503, data: null };
  } finally {
    clearTimeout(timer);
  }
}
