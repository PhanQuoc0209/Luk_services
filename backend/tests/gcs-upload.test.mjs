import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { SignJWT } from 'jose';
import {
  validateUploadRequest,
  generateSafeObjectKey,
  validateObjectKey,
  getUploadTtlSeconds,
  getDownloadTtlSeconds,
} from '../src/lib/upload-policy.mjs';
import {
  LocalStorageProvider,
  GcsStorageProvider,
  createStorageProvider,
} from '../src/lib/storage-provider.mjs';
import { createUploadsRouter } from '../src/routes/uploads.mjs';

const TEST_ENV = {
  NODE_ENV: 'test',
  JWT_SECRET: 'test_gcs_upload_jwt_secret_key_minimum_32_characters_ok',
  GCS_BUCKET_NAME: 'luk-test-private-bucket',
  GCS_UPLOAD_URL_TTL_SECONDS: '300',
  GCS_DOWNLOAD_URL_TTL_SECONDS: '240',
};

async function makeUserToken(user) {
  const secret = new TextEncoder().encode(TEST_ENV.JWT_SECRET);
  return new SignJWT(user)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);
}

function createMockGcsStorage() {
  const objects = new Map();
  const signedCalls = [];
  const deletedKeys = [];

  const storageClient = {
    bucket(bucketName) {
      return {
        file(objectKey) {
          return {
            async getSignedUrl(opts) {
              signedCalls.push({ bucketName, objectKey, ...opts });
              const action = opts.action === 'read' ? 'read' : 'write';
              return [`https://storage.googleapis.com/${bucketName}/${objectKey}?X-Goog-Algorithm=GOOG4-RSA-SHA256&action=${action}`];
            },
            async exists() {
              return [objects.has(objectKey)];
            },
            async getMetadata() {
              const obj = objects.get(objectKey);
              return [{ size: String(obj.size), contentType: obj.contentType, etag: 'etag-1' }];
            },
            async delete() {
              deletedKeys.push(objectKey);
              objects.delete(objectKey);
            },
          };
        },
      };
    },
  };

  return { storageClient, objects, signedCalls, deletedKeys };
}

function createMockPrisma() {
  const orders = new Map([
    ['ord-owner-1', { id: 'ord-owner-1', userId: 'user-1', orderCode: 'LUK-TEST-1001' }],
    ['ord-other-2', { id: 'ord-other-2', userId: 'user-2', orderCode: 'LUK-TEST-1002' }],
  ]);
  const orderFiles = [];
  const drafts = [
    {
      id: 'draft-locked',
      title: 'Preview Only Draft',
      fileName: 'preview.pdf',
      storagePath: 'uploads/draft-deliverables/ord-owner-1/1700000000000-0123456789abcdef0123456789abcdef.pdf',
      canDownload: false,
      order: { id: 'ord-owner-1', userId: 'user-1' },
    },
    {
      id: 'draft-open',
      title: 'Final Deliverable',
      fileName: 'final.pdf',
      storagePath: 'uploads/draft-deliverables/ord-owner-1/1700000000001-0123456789abcdef0123456789abcdef.pdf',
      canDownload: true,
      order: { id: 'ord-owner-1', userId: 'user-1' },
    },
  ];

  return {
    order: {
      async findUnique({ where }) {
        return orders.get(where.id) || null;
      },
    },
    orderFile: {
      async findFirst({ where }) {
        return orderFiles.find((f) => f.storagePath === where.storagePath) || null;
      },
      async findUnique({ where }) {
        const f = orderFiles.find((item) => item.id === where.id);
        if (!f) return null;
        return { ...f, order: orders.get(f.orderId) };
      },
      async create({ data }) {
        const rec = { id: `of-${orderFiles.length + 1}`, ...data };
        orderFiles.push(rec);
        return rec;
      },
    },
    draftVersion: {
      async findFirst({ where }) {
        return drafts.find((d) => d.storagePath === where.storagePath) || null;
      },
      async findUnique({ where }) {
        return drafts.find((d) => d.id === where.id) || null;
      },
    },
  };
}

async function sendJson(app, { method = 'POST', url, headers = {}, body = null }) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: parsed };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function buildTestApp() {
  const mockGcs = createMockGcsStorage();
  const mockPrisma = createMockPrisma();
  const provider = new GcsStorageProvider({
    bucketName: TEST_ENV.GCS_BUCKET_NAME,
    storageClient: mockGcs.storageClient,
    env: TEST_ENV,
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/uploads',
    createUploadsRouter({
      prisma: mockPrisma,
      storageProvider: provider,
      env: TEST_ENV,
      logger: () => {},
    })
  );

  return { app, mockGcs, mockPrisma, provider };
}

test('Upload Policy: blocks SVG, HTML, executables, extension mismatch, path traversal, and oversized files', () => {
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'ORDER_ATTACHMENT',
        userRole: 'USER',
        fileName: 'vector.svg',
        mimeType: 'image/svg+xml',
        fileSize: 1024,
      }),
    /UNSUPPORTED_MIME_TYPE/
  );
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'ORDER_ATTACHMENT',
        userRole: 'USER',
        fileName: 'payload.exe',
        mimeType: 'image/png',
        fileSize: 1024,
      }),
    /INVALID_EXTENSION/
  );
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'ORDER_ATTACHMENT',
        userRole: 'USER',
        fileName: '../../etc/passwd.pdf',
        mimeType: 'application/pdf',
        fileSize: 1024,
      }),
    /INVALID_FILENAME/
  );
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'PAYMENT_PROOF',
        userRole: 'USER',
        fileName: 'slip.png',
        mimeType: 'image/png',
        fileSize: 11 * 1024 * 1024, // exceeds 10MB limit
      }),
    /FILE_TOO_LARGE/
  );
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'DRAFT_DELIVERABLE',
        userRole: 'USER',
        fileName: 'draft.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
      }),
    /FORBIDDEN_CATEGORY/
  );

  // TTL clamping
  assert.equal(getUploadTtlSeconds({ GCS_UPLOAD_URL_TTL_SECONDS: '99999' }), 900);
  assert.equal(getUploadTtlSeconds({ GCS_UPLOAD_URL_TTL_SECONDS: '10' }), 60);
  assert.equal(getDownloadTtlSeconds({ GCS_DOWNLOAD_URL_TTL_SECONDS: '240' }), 240);
});

test('Upload API: requires authentication (401) and enforces role & order ownership (403)', async () => {
  const { app } = buildTestApp();
  const userToken = await makeUserToken({ id: 'user-1', email: 'u1@luk.vn', name: 'U1', role: 'USER' });

  // Unauthenticated
  const unauth = await sendJson(app, {
    url: '/api/uploads/signed-url',
    body: { category: 'ORDER_ATTACHMENT', fileName: 'brief.pdf', mimeType: 'application/pdf', fileSize: 1000 },
  });
  assert.equal(unauth.status, 401);

  // Non-admin attempting DRAFT_DELIVERABLE
  const nonAdminDraft = await sendJson(app, {
    url: '/api/uploads/signed-url',
    headers: { authorization: `Bearer ${userToken}` },
    body: {
      category: 'DRAFT_DELIVERABLE',
      orderId: 'ord-owner-1',
      fileName: 'draft.pdf',
      mimeType: 'application/pdf',
      fileSize: 1000,
    },
  });
  assert.equal(nonAdminDraft.status, 403);

  // User attempting upload on another user's order
  const wrongOwner = await sendJson(app, {
    url: '/api/uploads/signed-url',
    headers: { authorization: `Bearer ${userToken}` },
    body: {
      category: 'PAYMENT_PROOF',
      orderId: 'ord-other-2',
      fileName: 'receipt.png',
      mimeType: 'image/png',
      fileSize: 2048,
    },
  });
  assert.equal(wrongOwner.status, 403);

  // Client attempting to supply arbitrary objectKey
  const customKey = await sendJson(app, {
    url: '/api/uploads/signed-url',
    headers: { authorization: `Bearer ${userToken}` },
    body: {
      category: 'ORDER_ATTACHMENT',
      fileName: 'brief.pdf',
      mimeType: 'application/pdf',
      fileSize: 1000,
      objectKey: 'uploads/order-attachments/hack/evil.pdf',
    },
  });
  assert.equal(customKey.status, 400);
});

test('Upload API: full GCS Signed URL -> Finalize verification -> Missing / Metadata Mismatch / Duplicate replay checks', async () => {
  const { app, mockGcs } = buildTestApp();
  const userToken = await makeUserToken({ id: 'user-1', email: 'u1@luk.vn', name: 'U1', role: 'USER' });

  // 1. Request signed URL
  const signRes = await sendJson(app, {
    url: '/api/uploads/signed-url',
    headers: { authorization: `Bearer ${userToken}` },
    body: {
      category: 'ORDER_ATTACHMENT',
      orderId: 'ord-owner-1',
      fileName: 'project-video.mp4',
      mimeType: 'video/mp4',
      fileSize: 40 * 1024 * 1024, // 40MB — bypasses Cloud Run 32MB limit
    },
  });
  assert.equal(signRes.status, 200);
  assert.equal(signRes.body.provider, 'gcs');
  assert.equal(signRes.body.method, 'PUT');
  assert.ok(validateObjectKey(signRes.body.objectKey));
  assert.equal(signRes.body.requiredHeaders['Content-Type'], 'video/mp4');
  assert.equal(signRes.body.requiredHeaders['x-goog-content-length-range'], `1,${50 * 1024 * 1024}`);
  assert.equal(mockGcs.signedCalls[0].version, 'v4');
  assert.equal(mockGcs.signedCalls[0].action, 'write');

  // 2. Finalize BEFORE upload -> 404 Missing object
  const missingRes = await sendJson(app, {
    url: '/api/uploads/finalize',
    headers: { authorization: `Bearer ${userToken}` },
    body: { objectKey: signRes.body.objectKey, uploadToken: signRes.body.uploadToken },
  });
  assert.equal(missingRes.status, 404);

  // 3. Simulate client uploading wrong MIME (e.g., SVG disguised as mp4) -> 400 & auto-deleted
  mockGcs.objects.set(signRes.body.objectKey, { size: 5000, contentType: 'image/svg+xml' });
  const badMetaRes = await sendJson(app, {
    url: '/api/uploads/finalize',
    headers: { authorization: `Bearer ${userToken}` },
    body: { objectKey: signRes.body.objectKey, uploadToken: signRes.body.uploadToken },
  });
  assert.equal(badMetaRes.status, 400);
  assert.ok(mockGcs.deletedKeys.includes(signRes.body.objectKey), 'Rejected object must be deleted from GCS');

  // 4. Simulate valid direct upload to GCS -> 200 Finalize + persist OrderFile
  mockGcs.objects.set(signRes.body.objectKey, { size: 40 * 1024 * 1024, contentType: 'video/mp4' });
  const okRes = await sendJson(app, {
    url: '/api/uploads/finalize',
    headers: { authorization: `Bearer ${userToken}` },
    body: {
      objectKey: signRes.body.objectKey,
      uploadToken: signRes.body.uploadToken,
      persistToOrder: true,
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.success, true);
  assert.equal(okRes.body.file.storagePath, signRes.body.objectKey);
  assert.equal(okRes.body.file.fileSize, 40 * 1024 * 1024);

  // 5. Duplicate finalize -> 409 Conflict
  const dupRes = await sendJson(app, {
    url: '/api/uploads/finalize',
    headers: { authorization: `Bearer ${userToken}` },
    body: { objectKey: signRes.body.objectKey, uploadToken: signRes.body.uploadToken },
  });
  assert.equal(dupRes.status, 409);
});

test('Upload API: Signed Download URL enforces ownership and DraftVersion canDownload flag', async () => {
  const { app, mockGcs } = buildTestApp();
  const ownerToken = await makeUserToken({ id: 'user-1', email: 'u1@luk.vn', name: 'U1', role: 'USER' });
  const otherToken = await makeUserToken({ id: 'user-2', email: 'u2@luk.vn', name: 'U2', role: 'USER' });
  const adminToken = await makeUserToken({ id: 'admin-1', email: 'a@luk.vn', name: 'Admin', role: 'ADMIN' });

  // Owner blocked when canDownload = false
  const lockedForOwner = await sendJson(app, {
    method: 'GET',
    url: '/api/uploads/download/draft-locked',
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(lockedForOwner.status, 403);

  // Admin allowed even when canDownload = false
  const lockedForAdmin = await sendJson(app, {
    method: 'GET',
    url: '/api/uploads/download/draft-locked',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(lockedForAdmin.status, 200);
  assert.ok(lockedForAdmin.body.downloadUrl.includes('action=read'));
  assert.ok(mockGcs.signedCalls.some((c) => c.responseDisposition?.startsWith('attachment;')));

  // Other user blocked on open draft
  const otherBlocked = await sendJson(app, {
    method: 'GET',
    url: '/api/uploads/download/draft-open',
    headers: { authorization: `Bearer ${otherToken}` },
  });
  assert.equal(otherBlocked.status, 403);
});

test('LocalStorageProvider: supports local dev workflow cleanly and blocks traversal', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'luk-local-storage-'));
  try {
    const localProvider = createStorageProvider({ NODE_ENV: 'development', STORAGE_PROVIDER: 'local', STORAGE_DIR: tmpDir });
    assert.ok(localProvider instanceof LocalStorageProvider);

    const key = generateSafeObjectKey({ category: 'ORDER_ATTACHMENT', scopeId: 'dev-user', extension: '.pdf' });
    const signed = await localProvider.createSignedUploadUrl({ objectKey: key, contentType: 'application/pdf', maxBytes: 1024 });
    assert.equal(signed.provider, 'local');

    await localProvider.writeObject({ objectKey: key, buffer: Buffer.from('%PDF-1.4 test'), contentType: 'application/pdf' });
    const meta = await localProvider.getObjectMetadata(key);
    assert.equal(meta.exists, true);
    assert.equal(meta.contentType, 'application/pdf');
    assert.ok(meta.size > 0);

    await localProvider.deleteObject(key);
    const afterDelete = await localProvider.getObjectMetadata(key);
    assert.equal(afterDelete.exists, false);

    await assert.rejects(() => localProvider.getObjectMetadata('../escape.pdf'), /INVALID_OBJECT_KEY/);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
