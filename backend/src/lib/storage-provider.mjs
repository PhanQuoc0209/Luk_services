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
 * Factory that selects GCS in staging/production when configured,
 * and LocalStorageProvider for local development.
 */
export function createStorageProvider(env = process.env, options = {}) {
  const mode = (env.STORAGE_PROVIDER || '').trim().toLowerCase();
  const hasBucket = Boolean(env.GCS_BUCKET_NAME?.trim());

  if (mode === 'gcs' || (mode !== 'local' && env.NODE_ENV === 'production' && hasBucket)) {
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
