import fs from 'node:fs';
import path from 'node:path';
import { Storage } from '@google-cloud/storage';
import {
  getUploadTtlSeconds,
  getDownloadTtlSeconds,
  validateObjectKey,
} from './upload-policy.mjs';

/**
 * Local filesystem storage provider for local development and tests.
 * Keeps existing local development workflow working without cloud credentials.
 */
export class LocalStorageProvider {
  constructor({ rootDir, baseUrl = 'http://localhost:5000', env = process.env } = {}) {
    this.providerName = 'local';
    this.rootDir = path.resolve(
      rootDir || env.STORAGE_DIR || path.resolve(process.cwd(), 'uploads/private')
    );
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.env = env;
  }

  _resolveSafePath(objectKey) {
    if (!validateObjectKey(objectKey)) {
      throw new Error('INVALID_OBJECT_KEY: Object key failed security validation.');
    }
    const targetPath = path.resolve(this.rootDir, objectKey);
    const relative = path.relative(this.rootDir, targetPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('INVALID_OBJECT_KEY: Path traversal detected.');
    }
    return targetPath;
  }

  async createSignedUploadUrl({ objectKey, contentType, maxBytes }) {
    this._resolveSafePath(objectKey);
    const ttlSeconds = getUploadTtlSeconds(this.env);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    return {
      provider: this.providerName,
      uploadUrl: `${this.baseUrl}/api/uploads/local-put`,
      method: 'PUT',
      objectKey,
      expiresAt,
      ttlSeconds,
      requiredHeaders: {
        'Content-Type': contentType,
        'x-upload-max-bytes': String(maxBytes),
      },
    };
  }

  async writeObject({ objectKey, buffer, contentType }) {
    const targetPath = this._resolveSafePath(objectKey);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, buffer);
    // Write lightweight sidecar metadata so local finalize verifies contentType accurately
    await fs.promises.writeFile(
      `${targetPath}.meta.json`,
      JSON.stringify({ contentType, size: buffer.length }),
      'utf8'
    );
    return { size: buffer.length, contentType };
  }

  async getObjectMetadata(objectKey) {
    const targetPath = this._resolveSafePath(objectKey);
    try {
      const stat = await fs.promises.stat(targetPath);
      let contentType = 'application/octet-stream';
      try {
        const metaRaw = await fs.promises.readFile(`${targetPath}.meta.json`, 'utf8');
        const parsed = JSON.parse(metaRaw);
        if (typeof parsed.contentType === 'string') {
          contentType = parsed.contentType;
        }
      } catch {
        // Sidecar optional for legacy files
      }
      return {
        exists: true,
        size: stat.size,
        contentType,
      };
    } catch {
      return { exists: false, size: 0, contentType: null };
    }
  }

  async createSignedDownloadUrl({ objectKey, downloadFileName }) {
    this._resolveSafePath(objectKey);
    const ttlSeconds = getDownloadTtlSeconds(this.env);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    return {
      provider: this.providerName,
      downloadUrl: `${this.baseUrl}/api/uploads/local-get?key=${encodeURIComponent(objectKey)}&name=${encodeURIComponent(downloadFileName || 'file')}`,
      expiresAt,
      ttlSeconds,
    };
  }

  async deleteObject(objectKey) {
    const targetPath = this._resolveSafePath(objectKey);
    await fs.promises.rm(targetPath, { force: true });
    await fs.promises.rm(`${targetPath}.meta.json`, { force: true });
  }
}

/**
 * Google Cloud Storage provider using official @google-cloud/storage SDK.
 * Uses Application Default Credentials (Cloud Run Service Account IAM) — never embeds keys.
 */
export class GcsStorageProvider {
  constructor({ bucketName, storageClient = null, env = process.env } = {}) {
    const resolvedBucket = (bucketName || env.GCS_BUCKET_NAME || '').trim();
    if (!resolvedBucket) {
      throw new Error('CRITICAL: GCS_BUCKET_NAME environment variable is required for GCS storage provider.');
    }
    this.providerName = 'gcs';
    this.bucketName = resolvedBucket;
    this.env = env;
    this.storage = storageClient || new Storage({
      projectId: env.GCP_PROJECT_ID?.trim() || undefined,
    });
  }

  _getFile(objectKey) {
    if (!validateObjectKey(objectKey)) {
      throw new Error('INVALID_OBJECT_KEY: Object key failed security validation.');
    }
    return this.storage.bucket(this.bucketName).file(objectKey);
  }

  async createSignedUploadUrl({ objectKey, contentType, maxBytes }) {
    const file = this._getFile(objectKey);
    const ttlSeconds = getUploadTtlSeconds(this.env);
    const expiresMs = Date.now() + ttlSeconds * 1000;
    const contentLengthRange = `1,${Math.floor(maxBytes)}`;

    const [uploadUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: expiresMs,
      contentType,
      extensionHeaders: {
        'x-goog-content-length-range': contentLengthRange,
      },
    });

    return {
      provider: this.providerName,
      uploadUrl,
      method: 'PUT',
      objectKey,
      expiresAt: new Date(expiresMs).toISOString(),
      ttlSeconds,
      requiredHeaders: {
        'Content-Type': contentType,
        'x-goog-content-length-range': contentLengthRange,
      },
    };
  }

  async getObjectMetadata(objectKey) {
    const file = this._getFile(objectKey);
    const [exists] = await file.exists();
    if (!exists) {
      return { exists: false, size: 0, contentType: null };
    }
    const [metadata] = await file.getMetadata();
    return {
      exists: true,
      size: Number(metadata.size || 0),
      contentType: typeof metadata.contentType === 'string'
        ? metadata.contentType.split(';')[0].trim().toLowerCase()
        : null,
      etag: metadata.etag || null,
      generation: metadata.generation || null,
    };
  }

  async createSignedDownloadUrl({ objectKey, downloadFileName }) {
    const file = this._getFile(objectKey);
    const ttlSeconds = getDownloadTtlSeconds(this.env);
    const expiresMs = Date.now() + ttlSeconds * 1000;
    const safeName = (downloadFileName || 'download').replace(/["\r\n\\]/g, '_');

    const [downloadUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: expiresMs,
      responseDisposition: `attachment; filename="${safeName}"`,
    });

    return {
      provider: this.providerName,
      downloadUrl,
      expiresAt: new Date(expiresMs).toISOString(),
      ttlSeconds,
    };
  }

  async deleteObject(objectKey) {
    const file = this._getFile(objectKey);
    await file.delete({ ignoreNotFound: true });
  }
}

/**
 * Supabase Storage provider using native fetch against the Supabase Storage REST API.
 * Keeps SUPABASE_SERVICE_ROLE_KEY strictly server-side; never exposes it to clients.
 * Does NOT require AWS SDK or S3 protocol.
 */
export class SupabaseStorageProvider {
  constructor({
    supabaseUrl,
    serviceRoleKey,
    bucketName,
    fetchImpl = globalThis.fetch,
    env = process.env,
  } = {}) {
    const resolvedUrl = (supabaseUrl || env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const resolvedKey = (serviceRoleKey || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const resolvedBucket = (bucketName || env.SUPABASE_STORAGE_BUCKET || '').trim();

    if (!resolvedUrl) {
      throw new Error('CRITICAL: SUPABASE_URL environment variable is required for Supabase storage provider.');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(resolvedUrl);
    } catch {
      throw new Error('CRITICAL: SUPABASE_URL must be a valid URL.');
    }
    const isLocalHttp =
      parsedUrl.protocol === 'http:' &&
      (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1');
    if (parsedUrl.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && isLocalHttp)) {
      throw new Error('CRITICAL: SUPABASE_URL must use https:// protocol.');
    }

    if (!resolvedKey) {
      throw new Error(
        'CRITICAL: SUPABASE_SERVICE_ROLE_KEY environment variable is required for Supabase storage provider.'
      );
    }

    if (!resolvedBucket || !/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(resolvedBucket)) {
      throw new Error(
        'CRITICAL: SUPABASE_STORAGE_BUCKET must be a valid bucket name for Supabase storage provider.'
      );
    }

    if (typeof fetchImpl !== 'function') {
      throw new Error('CRITICAL: Native fetch implementation is required for SupabaseStorageProvider.');
    }

    this.providerName = 'supabase';
    this.supabaseUrl = resolvedUrl;
    this.expectedOrigin = parsedUrl.origin;
    this.expectedProtocol = parsedUrl.protocol;
    this.expectedHost = parsedUrl.host;
    this.serviceRoleKey = resolvedKey;
    this.bucketName = resolvedBucket;
    this.fetchImpl = fetchImpl;
    this.env = env;
  }

  _assertObjectKey(objectKey) {
    if (!validateObjectKey(objectKey)) {
      throw new Error('INVALID_OBJECT_KEY: Object key failed security validation.');
    }
  }

  _encodeObjectPath(objectKey) {
    return objectKey
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
  }

  _authHeaders(extra = {}) {
    return {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      ...extra,
    };
  }

  _resolveStorageUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('SUPABASE_STORAGE_ERROR: Storage API returned an empty signed URL.');
    }
    const trimmed = rawUrl.trim();
    let candidate;
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      candidate = trimmed;
    } else if (trimmed.startsWith('/storage/v1/')) {
      candidate = `${this.supabaseUrl}${trimmed}`;
    } else {
      const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      candidate = `${this.supabaseUrl}/storage/v1${normalized}`;
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error('SUPABASE_STORAGE_ERROR: Storage API returned a malformed signed URL.');
    }

    if (parsed.protocol !== this.expectedProtocol || parsed.host !== this.expectedHost) {
      throw new Error(
        'SUPABASE_STORAGE_ERROR: Signed URL protocol or hostname does not match configured Supabase project.'
      );
    }

    return parsed.toString();
  }

  /**
   * Issues a short-lived signed upload URL against a PRIVATE Supabase Storage bucket.
   * NOTE: Supabase Storage's signed upload REST endpoint does NOT enforce per-URL `maxBytes`.
   * Size enforcement is backed by:
   *   1. Supabase bucket-level file size limit (configured <= 50MB on the private bucket).
   *   2. Post-upload verification + cleanup in POST /api/uploads/finalize.
   */
  async createSignedUploadUrl({ objectKey, contentType, maxBytes }) {
    this._assertObjectKey(objectKey);
    const normalizedContentType =
      typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
    if (!normalizedContentType) {
      throw new Error('INVALID_CONTENT_TYPE: Content type is required for signed upload URL.');
    }
    const numericMaxBytes = Number(maxBytes);
    if (!Number.isFinite(numericMaxBytes) || numericMaxBytes <= 0) {
      throw new Error('INVALID_FILE_SIZE: maxBytes must be a positive number.');
    }

    const ttlSeconds = getUploadTtlSeconds(this.env);
    const endpoint = `${this.supabaseUrl}/storage/v1/object/upload/sign/${encodeURIComponent(
      this.bucketName
    )}/${this._encodeObjectPath(objectKey)}`;

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: this._authHeaders({
        'Content-Type': 'application/json',
        'x-upsert': 'false',
      }),
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      throw new Error(`SUPABASE_STORAGE_ERROR: Failed to create signed upload URL (HTTP ${res.status}).`);
    }

    const payload = await res.json();
    const uploadUrl = this._resolveStorageUrl(payload?.url || payload?.signedUrl || payload?.signedURL);

    return {
      provider: this.providerName,
      uploadUrl,
      method: 'PUT',
      objectKey,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      ttlSeconds,
      requiredHeaders: {
        'Content-Type': normalizedContentType,
      },
    };
  }

  async getObjectMetadata(objectKey) {
    this._assertObjectKey(objectKey);
    const endpoint = `${this.supabaseUrl}/storage/v1/object/info/authenticated/${encodeURIComponent(
      this.bucketName
    )}/${this._encodeObjectPath(objectKey)}`;

    const res = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: this._authHeaders({ Accept: 'application/json' }),
    });

    if (res.status === 404) {
      return { exists: false, size: 0, contentType: null };
    }

    if (res.status === 400) {
      let bodyText = '';
      try {
        bodyText = (await res.text()).toLowerCase();
      } catch {
        bodyText = '';
      }
      if (bodyText.includes('not found') || bodyText.includes('not_found')) {
        return { exists: false, size: 0, contentType: null };
      }
      throw new Error(`SUPABASE_STORAGE_ERROR: Failed to fetch object metadata (HTTP ${res.status}).`);
    }

    if (!res.ok) {
      throw new Error(`SUPABASE_STORAGE_ERROR: Failed to fetch object metadata (HTTP ${res.status}).`);
    }

    let payload;
    try {
      payload = await res.json();
    } catch {
      return { exists: true, size: 0, contentType: null, metadataInvalid: true };
    }

    const rawSize = payload?.size ?? payload?.metadata?.size;
    const numericSize = Number(rawSize);
    const hasValidSize = Number.isFinite(numericSize) && numericSize > 0;

    const rawMime = payload?.contentType ?? payload?.content_type ?? payload?.metadata?.mimetype ?? null;
    const normalizedMime =
      typeof rawMime === 'string' && rawMime.trim()
        ? rawMime.split(';')[0].trim().toLowerCase()
        : null;
    const hasValidMime = Boolean(
      normalizedMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(normalizedMime)
    );

    if (!hasValidSize || !hasValidMime) {
      return {
        exists: true,
        size: hasValidSize ? Math.floor(numericSize) : 0,
        contentType: hasValidMime ? normalizedMime : null,
        metadataInvalid: true,
      };
    }

    return {
      exists: true,
      size: Math.floor(numericSize),
      contentType: normalizedMime,
      etag: payload?.eTag || payload?.etag || payload?.metadata?.eTag || null,
    };
  }

  async createSignedDownloadUrl({ objectKey, downloadFileName }) {
    this._assertObjectKey(objectKey);
    const ttlSeconds = getDownloadTtlSeconds(this.env);
    const safeName = (downloadFileName || 'download').replace(/["\r\n\\]/g, '_');

    const endpoint = `${this.supabaseUrl}/storage/v1/object/sign/${encodeURIComponent(
      this.bucketName
    )}/${this._encodeObjectPath(objectKey)}`;

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: this._authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ expiresIn: ttlSeconds }),
    });

    if (!res.ok) {
      throw new Error(`SUPABASE_STORAGE_ERROR: Failed to create signed download URL (HTTP ${res.status}).`);
    }

    const payload = await res.json();
    const baseSignedUrl = this._resolveStorageUrl(
      payload?.signedURL || payload?.signedUrl || payload?.url
    );
    const urlObj = new URL(baseSignedUrl);
    urlObj.searchParams.set('download', safeName);

    return {
      provider: this.providerName,
      downloadUrl: urlObj.toString(),
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      ttlSeconds,
    };
  }

  async deleteObject(objectKey) {
    this._assertObjectKey(objectKey);
    const endpoint = `${this.supabaseUrl}/storage/v1/object/${encodeURIComponent(this.bucketName)}`;

    const res = await this.fetchImpl(endpoint, {
      method: 'DELETE',
      headers: this._authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: [objectKey] }),
    });

    if (!res.ok && res.status !== 404) {
      throw new Error(`SUPABASE_STORAGE_ERROR: Failed to delete object (HTTP ${res.status}).`);
    }
  }
}

/**
 * Factory that selects Supabase Storage or GCS in staging/production when configured,
 * and LocalStorageProvider for local development.
 */
export function createStorageProvider(env = process.env, options = {}) {
  const mode = (env.STORAGE_PROVIDER || '').trim().toLowerCase();
  const hasGcsBucket = Boolean(env.GCS_BUCKET_NAME?.trim());
  const hasSupabaseConfig = Boolean(
    env.SUPABASE_URL?.trim() &&
      env.SUPABASE_SERVICE_ROLE_KEY?.trim() &&
      env.SUPABASE_STORAGE_BUCKET?.trim()
  );

  if (mode === 'supabase' || (mode !== 'local' && mode !== 'gcs' && env.NODE_ENV === 'production' && hasSupabaseConfig)) {
    return new SupabaseStorageProvider({
      supabaseUrl: env.SUPABASE_URL,
      serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
      bucketName: env.SUPABASE_STORAGE_BUCKET,
      fetchImpl: options.fetchImpl || globalThis.fetch,
      env,
    });
  }

  if (mode === 'gcs' || (mode !== 'local' && env.NODE_ENV === 'production' && hasGcsBucket)) {
    return new GcsStorageProvider({
      bucketName: env.GCS_BUCKET_NAME,
      storageClient: options.storageClient || null,
      env,
    });
  }

  return new LocalStorageProvider({
    rootDir: options.rootDir || env.STORAGE_DIR,
    baseUrl: options.baseUrl || `http://localhost:${Number(env.PORT) || 5000}`,
    env,
  });
}
