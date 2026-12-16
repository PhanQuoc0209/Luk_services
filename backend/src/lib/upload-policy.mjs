import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Strict MIME type -> allowed file extensions map.
 * NOTE: image/svg+xml, text/html, scripts, and executables are intentionally BLOCKED
 * to prevent stored XSS and arbitrary code execution.
 */
export const ALLOWED_MIME_EXTENSIONS = Object.freeze({
  // Images (raster only — SVG blocked by default)
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  // Documents
  'application/pdf': ['.pdf'],
  'application/msword': ['.doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.ms-powerpoint': ['.ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
  'application/vnd.ms-excel': ['.xls'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
  'text/plain': ['.txt', '.srt'],
  // Video & Audio (bypass Cloud Run 32MB limit via direct-to-GCS signed URLs)
  'video/mp4': ['.mp4'],
  'video/quicktime': ['.mov'],
  'audio/mpeg': ['.mp3'],
  'audio/mp3': ['.mp3'],
  'audio/wav': ['.wav'],
  // Archives
  'application/zip': ['.zip'],
  'application/x-zip-compressed': ['.zip'],
  'application/x-rar-compressed': ['.rar'],
});

export const BLOCKED_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
  'application/x-msdownload',
  'application/x-sh',
  'application/x-httpd-php',
]);

const PAYMENT_PROOF_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const ALL_ALLOWED_MIMES = new Set(Object.keys(ALLOWED_MIME_EXTENSIONS));

/**
 * Per-category upload policies.
 * Direct-to-GCS Signed URLs allow 50MB attachments/deliverables without hitting
 * Cloud Run's 32MB HTTP/1.1 request body limit.
 */
export const UPLOAD_CATEGORIES = Object.freeze({
  ORDER_ATTACHMENT: {
    keyPrefix: 'order-attachments',
    maxBytes: 50 * 1024 * 1024, // 50MB (project footage, slides, docs)
    allowedRoles: new Set(['USER', 'ADMIN']),
    allowedMimeTypes: ALL_ALLOWED_MIMES,
  },
  PAYMENT_PROOF: {
    keyPrefix: 'payment-proofs',
    maxBytes: 10 * 1024 * 1024, // 10MB (bank transfer screenshots / PDF receipts)
    allowedRoles: new Set(['USER', 'ADMIN']),
    allowedMimeTypes: PAYMENT_PROOF_MIMES,
  },
  DRAFT_DELIVERABLE: {
    keyPrefix: 'draft-deliverables',
    maxBytes: 50 * 1024 * 1024, // 50MB (admin draft / final deliverables)
    allowedRoles: new Set(['ADMIN']),
    allowedMimeTypes: ALL_ALLOWED_MIMES,
  },
});

const DEFAULT_UPLOAD_TTL_SECONDS = 300; // 5 minutes
const DEFAULT_DOWNLOAD_TTL_SECONDS = 300; // 5 minutes

export function resolveSignedUrlTtlSeconds(envValue, fallback = DEFAULT_UPLOAD_TTL_SECONDS, min = 60, max = 900) {
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function getUploadTtlSeconds(env = process.env) {
  return resolveSignedUrlTtlSeconds(
    env.UPLOAD_URL_TTL_SECONDS ?? env.GCS_UPLOAD_URL_TTL_SECONDS,
    DEFAULT_UPLOAD_TTL_SECONDS,
    60,
    900
  );
}

export function getDownloadTtlSeconds(env = process.env) {
  return resolveSignedUrlTtlSeconds(
    env.DOWNLOAD_URL_TTL_SECONDS ?? env.GCS_DOWNLOAD_URL_TTL_SECONDS,
    DEFAULT_DOWNLOAD_TTL_SECONDS,
    60,
    600
  );
}

/**
 * Validates filename against path traversal, null bytes, and control characters,
 * returning sanitized basename and lowercase extension.
 */
export function sanitizeOriginalFileName(rawName) {
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    throw new Error('INVALID_FILENAME: File name is required.');
  }
  if (rawName.includes('\0') || /[\r\n]/.test(rawName)) {
    throw new Error('INVALID_FILENAME: File name contains illegal control characters.');
  }
  if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
    throw new Error('INVALID_FILENAME: File name must not contain path separators or traversal segments.');
  }
  const baseName = path.basename(rawName.trim());
  if (!baseName || baseName.length > 180) {
    throw new Error('INVALID_FILENAME: File name length is invalid.');
  }
  const ext = path.extname(baseName).toLowerCase();
  if (!ext) {
    throw new Error('INVALID_FILENAME: File name must include a valid extension.');
  }
  return { baseName, ext };
}

/**
 * Validates category, role permission, filename/extension, MIME type, and file size.
 */
export function validateUploadRequest({ category, userRole, fileName, mimeType, fileSize }) {
  const policy = UPLOAD_CATEGORIES[category];
  if (!policy) {
    throw new Error('INVALID_CATEGORY: Unsupported upload category.');
  }

  if (!userRole || !policy.allowedRoles.has(userRole)) {
    throw new Error('FORBIDDEN_CATEGORY: Your role is not permitted to upload to this category.');
  }

  const normalizedMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  if (!normalizedMime || BLOCKED_MIME_TYPES.has(normalizedMime)) {
    throw new Error(`UNSUPPORTED_MIME_TYPE: Content type "${normalizedMime || 'unknown'}" is blocked for security.`);
  }

  if (!policy.allowedMimeTypes.has(normalizedMime)) {
    throw new Error(`UNSUPPORTED_MIME_TYPE: Content type "${normalizedMime}" is not allowed for ${category}.`);
  }

  const { baseName, ext } = sanitizeOriginalFileName(fileName);
  const allowedExts = ALLOWED_MIME_EXTENSIONS[normalizedMime] || [];
  if (!allowedExts.includes(ext)) {
    throw new Error(`INVALID_EXTENSION: Extension "${ext}" does not match content type "${normalizedMime}".`);
  }

  const size = Number(fileSize);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('INVALID_FILE_SIZE: File size must be a positive integer in bytes.');
  }
  if (size > policy.maxBytes) {
    const maxMb = Math.round(policy.maxBytes / (1024 * 1024));
    throw new Error(`FILE_TOO_LARGE: File exceeds the ${maxMb}MB limit for ${category}.`);
  }

  return {
    policy,
    originalName: baseName,
    extension: ext,
    mimeType: normalizedMime,
    fileSize: Math.floor(size),
  };
}

/**
 * Generates an immutable, unguessable GCS object key (never trusts client paths or names).
 */
export function generateSafeObjectKey({ category, scopeId = 'general', extension }) {
  const policy = UPLOAD_CATEGORIES[category];
  if (!policy) {
    throw new Error('INVALID_CATEGORY: Unsupported upload category.');
  }
  const safeScope = String(scopeId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'general';
  const safeExt = String(extension).toLowerCase().replace(/[^.a-z0-9]/g, '');
  if (!safeExt.startsWith('.') || safeExt.length < 2 || safeExt.length > 10) {
    throw new Error('INVALID_EXTENSION: Invalid sanitized extension.');
  }
  const randomId = crypto.randomBytes(16).toString('hex');
  return `uploads/${policy.keyPrefix}/${safeScope}/${Date.now()}-${randomId}${safeExt}`;
}

/**
 * Validates an existing object key before any read/finalize/delete operation.
 */
export function validateObjectKey(objectKey) {
  if (typeof objectKey !== 'string' || objectKey.length === 0 || objectKey.length > 300) {
    return false;
  }
  if (
    objectKey.startsWith('/') ||
    objectKey.includes('\\') ||
    objectKey.includes('..') ||
    objectKey.includes('\0') ||
    /[\r\n]/.test(objectKey)
  ) {
    return false;
  }
  return /^uploads\/(order-attachments|payment-proofs|draft-deliverables)\/[a-zA-Z0-9_-]+\/\d+-[a-f0-9]{32}\.[a-z0-9]{1,9}$/.test(
    objectKey
  );
}
