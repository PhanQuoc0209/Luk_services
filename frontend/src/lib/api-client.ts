/**
 * Centralized Frontend API Client for LUK Services (Next.js 15 -> Express / Cloud Run).
 *
 * - Reads NEXT_PUBLIC_API_URL when configured (Cloud Run / standalone Express).
 * - Falls back to same-origin relative paths when unset (preserves legacy Vercel deployment).
 * - Always sends credentials: 'include' for HttpOnly cookie sessions (never uses localStorage JWT).
 * - Never retries mutations automatically; applies safe request timeouts.
 */

export function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

export function resolveApiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

/**
 * Drop-in Response-returning fetch wrapper pointing to Express/Cloud Run (NEXT_PUBLIC_API_URL)
 * with credentials: 'include' for HttpOnly cookie authentication.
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
}

export interface ApiResponse<T = any> {
  ok: boolean;
  status: number;
  data: T;
}

export async function apiFetch<T = any>(
  path: string,
  options: ApiFetchOptions = {}
): Promise<ApiResponse<T>> {
  const { body, timeoutMs = 15000, headers: customHeaders, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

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

  try {
    const res = await fetch(resolveApiUrl(path), {
      ...rest,
      headers,
      credentials: 'include',
      signal: options.signal || controller.signal,
      body: isFormData ? (body as FormData) : body !== undefined ? JSON.stringify(body) : undefined,
    });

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
  } finally {
    clearTimeout(timer);
  }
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
  const useExpressSignedUpload = Boolean(getApiBaseUrl());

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
  if (!getApiBaseUrl()) {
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
