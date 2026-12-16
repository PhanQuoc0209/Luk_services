/**
 * Centralized Frontend API Client for LUK Services (Next.js 15 -> Express / Render / Cloud Run).
 *
 * - Reads NEXT_PUBLIC_API_URL when configured (standalone Express).
 * - Falls back to same-origin relative paths when unset (Netlify /api/* proxy or legacy Vercel).
 * - Always sends credentials: 'include' for HttpOnly cookie sessions (never uses localStorage JWT).
 * - Supports configurable cold-start timeouts (NEXT_PUBLIC_API_TIMEOUT_MS) and bounded single
 *   retry for safe idempotent GET/HEAD requests only; NEVER retries mutations (POST/PUT/PATCH/DELETE).
 */

const DEFAULT_API_TIMEOUT_MS = 45000;
const RETRYABLE_COLD_START_STATUSES = new Set([502, 503, 504]);
const SAFE_RETRY_METHODS = new Set(['GET', 'HEAD']);

export function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

export function getDefaultApiTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number(env.NEXT_PUBLIC_API_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_API_TIMEOUT_MS;
  }
  return Math.min(90000, Math.max(5000, Math.floor(parsed)));
}

export function shouldUseSignedUploads(env: Record<string, string | undefined> = process.env): boolean {
  if (env.NEXT_PUBLIC_USE_SIGNED_UPLOADS?.trim().toLowerCase() === 'true') {
    return true;
  }
  return Boolean(env.NEXT_PUBLIC_API_URL?.trim());
}

export function resolveApiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

/**
 * Drop-in Response-returning fetch wrapper pointing to Express/Render/Cloud Run
 * (or same-origin Netlify /api/* proxy) with credentials: 'include' for HttpOnly cookie auth.
 */
export function apiClientFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(resolveApiUrl(path), {
    ...init,
    credentials: 'include',
  });
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ApiResponse<T = any> {
  ok: boolean;
  status: number;
  data: T;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function apiFetch<T = any>(
  path: string,
  options: ApiFetchOptions = {}
): Promise<ApiResponse<T>> {
  const {
    body,
    timeoutMs = getDefaultApiTimeoutMs(),
    maxRetries,
    retryDelayMs = 1500,
    fetchImpl = fetch,
    headers: customHeaders,
    ...rest
  } = options;

  const method = (rest.method || 'GET').toUpperCase();
  const isSafeMethod = SAFE_RETRY_METHODS.has(method);
  // Strictly enforce zero retries for non-idempotent mutations (POST/PUT/PATCH/DELETE)
  const allowedRetries = isSafeMethod
    ? Math.min(2, Math.max(0, maxRetries ?? 1))
    : 0;

  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  const headers: Record<string, string> = {};

  if (!isFormData && body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (customHeaders) {
    const incoming = new Headers(customHeaders);
    incoming.forEach((value, key) => {
      headers[key] = value;
    });
  }

  let attempt = 0;
  let lastError: unknown = null;

  while (attempt <= allowedRetries) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Request timeout')), timeoutMs);

    const callerSignal = options.signal;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        controller.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    try {
      const res = await fetchImpl(resolveApiUrl(path), {
        ...rest,
        method,
        headers,
        credentials: 'include',
        signal: controller.signal,
        body: isFormData ? (body as FormData) : body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (RETRYABLE_COLD_START_STATUSES.has(res.status) && attempt < allowedRetries) {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        attempt += 1;
        await waitMs(retryDelayMs * attempt);
        continue;
      }

      const contentType = res.headers.get('content-type') || '';
      let data: any = null;
      if (contentType.includes('application/json')) {
        data = await res.json();
      } else {
        const text = await res.text();
        try {
          data = JSON.parse(text);
        } catch {
          data = { success: res.ok, message: text };
        }
      }

      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      lastError = err;
      if (attempt < allowedRetries && !callerSignal?.aborted) {
        attempt += 1;
        await waitMs(retryDelayMs * attempt);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  throw lastError || new Error('Request failed.');
}

export type UploadCategory = 'ORDER_ATTACHMENT' | 'PAYMENT_PROOF' | 'DRAFT_DELIVERABLE';

export interface UploadedFileMetadata {
  id?: string | null;
  fileName: string;
  originalName: string;
  fileSize: number;
  mimeType: string;
  storagePath: string;
  provider?: string;
}

/**
 * Unified file upload helper:
 * - When NEXT_PUBLIC_API_URL is configured (Express/Cloud Run), uses the 3-step
 *   GCS V4 Signed URL flow (signed-url -> direct PUT -> finalize), supporting
 *   guest checkout via short-lived scoped guest-upload-token.
 * - Otherwise preserves legacy FormData upload to /api/files/upload.
 */
export async function uploadFileViaApi(
  file: File,
  params: {
    category: UploadCategory;
    orderId?: string;
    orderItemId?: string;
    allowGuestCheckout?: boolean;
  }
): Promise<{ success: boolean; file?: UploadedFileMetadata; error?: string }> {
  const useExpressSignedUpload = shouldUseSignedUploads();

  if (!useExpressSignedUpload) {
    const formData = new FormData();
    formData.append('file', file);
    const res = await apiFetch<{ success: boolean; file?: UploadedFileMetadata; error?: string }>(
      '/api/files/upload',
      { method: 'POST', body: formData, timeoutMs: 60000 }
    );
    return res.data || { success: false, error: 'Upload failed.' };
  }

  // Express / Cloud Run GCS Signed URL flow
  const extraHeaders: Record<string, string> = {};
  if (params.allowGuestCheckout && params.category === 'ORDER_ATTACHMENT') {
    const guestTokenRes = await apiFetch<{ success: boolean; guestUploadToken?: string }>(
      '/api/checkout/guest-upload-token',
      { method: 'POST' }
    );
    if (guestTokenRes.ok && guestTokenRes.data?.guestUploadToken) {
      extraHeaders['X-Guest-Upload-Token'] = guestTokenRes.data.guestUploadToken;
    }
  }

  // Step 1: Request Signed Upload URL
  const signRes = await apiFetch<{
    success: boolean;
    uploadUrl?: string;
    objectKey?: string;
    requiredHeaders?: Record<string, string>;
    uploadToken?: string;
    error?: string;
  }>('/api/uploads/signed-url', {
    method: 'POST',
    headers: extraHeaders,
    body: {
      category: params.category,
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      fileSize: file.size,
      ...(params.orderId ? { orderId: params.orderId } : {}),
      ...(params.orderItemId ? { orderItemId: params.orderItemId } : {}),
    },
  });

  if (!signRes.ok || !signRes.data?.success || !signRes.data.uploadUrl || !signRes.data.objectKey) {
    return { success: false, error: signRes.data?.error || 'Không thể khởi tạo phiên tải file.' };
  }

  // Step 2: Direct PUT to GCS
  const putRes = await fetch(signRes.data.uploadUrl, {
    method: 'PUT',
    headers: signRes.data.requiredHeaders || { 'Content-Type': file.type },
    body: file,
  });

  if (!putRes.ok) {
    return { success: false, error: 'Tải file lên kho lưu trữ thất bại.' };
  }

  // Step 3: Finalize & verify metadata on backend
  const finalRes = await apiFetch<{ success: boolean; file?: UploadedFileMetadata; error?: string }>(
    '/api/uploads/finalize',
    {
      method: 'POST',
      headers: extraHeaders,
      body: {
        objectKey: signRes.data.objectKey,
        uploadToken: signRes.data.uploadToken,
      },
    }
  );

  if (!finalRes.ok || !finalRes.data?.success) {
    return { success: false, error: finalRes.data?.error || 'Xác minh file tải lên thất bại.' };
  }

  return finalRes.data;
}

/**
 * Unified file download helper:
 * - When NEXT_PUBLIC_API_URL is configured (Express/Cloud Run + GCS), fetches a
 *   short-lived V4 Signed Download URL via GET /api/uploads/download/:fileId
 *   (with credentials: 'include') and initiates download.
 * - Otherwise preserves legacy same-origin /api/files/:fileId download.
 */
export async function downloadFileViaApi(fileId: string): Promise<void> {
  if (!shouldUseSignedUploads()) {
    window.location.assign(`/api/files/${encodeURIComponent(fileId)}`);
    return;
  }

  const res = await apiFetch<{ success: boolean; downloadUrl?: string; error?: string }>(
    `/api/uploads/download/${encodeURIComponent(fileId)}`,
    { method: 'GET' }
  );

  if (res.ok && res.data?.success && res.data.downloadUrl) {
    window.open(res.data.downloadUrl, '_blank', 'noopener,noreferrer');
    return;
  }

  // Fallback to legacy route if file is a pre-GCS local path
  if (res.status === 400 && res.data?.error?.includes('Legacy')) {
    window.location.assign(`/api/files/${encodeURIComponent(fileId)}`);
    return;
  }

  throw new Error(res.data?.error || 'Không thể tải tệp này.');
}
