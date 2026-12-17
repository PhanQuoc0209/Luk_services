import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import express from 'express';
import { SignJWT } from 'jose';
import {
  SupabaseStorageProvider,
  createStorageProvider,
} from '../src/lib/storage-provider.mjs';
import {
  validateUploadRequest,
  generateSafeObjectKey,
} from '../src/lib/upload-policy.mjs';
import { createUploadsRouter } from '../src/routes/uploads.mjs';
import { getAuthCookieOptions } from '../src/lib/cookies.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const requireFromRoot = createRequire(path.join(REPO_ROOT, 'package.json'));
const ts = requireFromRoot('typescript');

/**
 * Loads a frontend TypeScript module in-memory for real behavioral runtime tests
 * without modifying any build artifacts.
 */
function loadFrontendTsModule(relPath, mockModules = {}) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  const customRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(mockModules, specifier)) {
      return mockModules[specifier];
    }
    return requireFromRoot(specifier);
  };
  const fn = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: fullPath }
  );
  fn(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

const SUPABASE_TEST_ENV = {
  NODE_ENV: 'production',
  JWT_SECRET: 'test_supabase_jwt_secret_key_minimum_32_characters_ok',
  STORAGE_PROVIDER: 'supabase',
  SUPABASE_URL: 'https://demo-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test_service_role_secret_never_expose_to_client',
  SUPABASE_STORAGE_BUCKET: 'luk-private-uploads',
  UPLOAD_URL_TTL_SECONDS: '300',
  DOWNLOAD_URL_TTL_SECONDS: '240',
};

function createMockSupabaseFetch() {
  const objects = new Map();
  const requests = [];

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    requests.push({ url, method, headers: init.headers || {}, body: init.body });

    // 1. POST /storage/v1/object/upload/sign/:bucket/:key
    const uploadSignMatch = parsed.pathname.match(/^\/storage\/v1\/object\/upload\/sign\/([^/]+)\/(.+)$/);
    if (method === 'POST' && uploadSignMatch) {
      const bucket = decodeURIComponent(uploadSignMatch[1]);
      const key = uploadSignMatch[2].split('/').map(decodeURIComponent).join('/');
      return new Response(
        JSON.stringify({
          url: `/object/upload/sign/${bucket}/${key}?token=signed-upload-token-123`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 2. GET /storage/v1/object/info/authenticated/:bucket/:key
    const infoMatch = parsed.pathname.match(/^\/storage\/v1\/object\/info\/authenticated\/([^/]+)\/(.+)$/);
    if (method === 'GET' && infoMatch) {
      const key = infoMatch[2].split('/').map(decodeURIComponent).join('/');
      if (!objects.has(key)) {
        return new Response(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const obj = objects.get(key);
      return new Response(
        JSON.stringify({
          id: 'obj-1',
          name: key,
          size: obj.size,
          contentType: obj.contentType,
          eTag: '"etag-supa-1"',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 3. POST /storage/v1/object/sign/:bucket/:key
    const downloadSignMatch = parsed.pathname.match(/^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/);
    if (method === 'POST' && downloadSignMatch) {
      const bucket = decodeURIComponent(downloadSignMatch[1]);
      const key = downloadSignMatch[2].split('/').map(decodeURIComponent).join('/');
      return new Response(
        JSON.stringify({
          signedURL: `/object/sign/${bucket}/${key}?token=signed-download-token-456`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 4. DELETE /storage/v1/object/:bucket
    const deleteMatch = parsed.pathname.match(/^\/storage\/v1\/object\/([^/]+)$/);
    if (method === 'DELETE' && deleteMatch) {
      const parsedBody = JSON.parse(init.body || '{}');
      for (const prefix of parsedBody.prefixes || []) {
        objects.delete(prefix);
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'unexpected_mock_route' }), { status: 500 });
  };

  return { fetchImpl, objects, requests };
}

async function makeUserToken(user) {
  const secret = new TextEncoder().encode(SUPABASE_TEST_ENV.JWT_SECRET);
  return new SignJWT(user)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);
}

test('SupabaseStorageProvider: fails fast on missing or invalid credentials/bucket', () => {
  assert.throws(
    () => new SupabaseStorageProvider({ env: { NODE_ENV: 'production' } }),
    /SUPABASE_URL/
  );
  assert.throws(
    () =>
      new SupabaseStorageProvider({
        supabaseUrl: 'http://insecure.supabase.co',
        serviceRoleKey: 'secret',
        bucketName: 'luk-private-uploads',
        env: { NODE_ENV: 'production' },
      }),
    /https:\/\//
  );
  assert.throws(
    () =>
      new SupabaseStorageProvider({
        supabaseUrl: 'https://demo-project.supabase.co',
        bucketName: 'luk-private-uploads',
        env: { NODE_ENV: 'production' },
      }),
    /SUPABASE_SERVICE_ROLE_KEY/
  );
  assert.throws(
    () =>
      new SupabaseStorageProvider({
        supabaseUrl: 'https://demo-project.supabase.co',
        serviceRoleKey: 'secret',
        bucketName: '../bad-bucket',
        env: { NODE_ENV: 'production' },
      }),
    /SUPABASE_STORAGE_BUCKET/
  );
});

test('SupabaseStorageProvider: signed upload, metadata verification, signed download, and delete via REST API', async () => {
  const { fetchImpl, objects, requests } = createMockSupabaseFetch();
  const provider = createStorageProvider(SUPABASE_TEST_ENV, { fetchImpl });

  assert.equal(provider.providerName, 'supabase');
  assert.ok(provider instanceof SupabaseStorageProvider);

  const objectKey = generateSafeObjectKey({
    category: 'ORDER_ATTACHMENT',
    scopeId: 'user-42',
    extension: '.pdf',
  });

  // 1. Signed upload URL
  const upload = await provider.createSignedUploadUrl({
    objectKey,
    contentType: 'application/pdf',
    maxBytes: 10 * 1024 * 1024,
  });

  assert.equal(upload.provider, 'supabase');
  assert.equal(upload.method, 'PUT');
  assert.ok(upload.uploadUrl.startsWith('https://demo-project.supabase.co/storage/v1/object/upload/sign/'));
  assert.equal(upload.requiredHeaders['Content-Type'], 'application/pdf');
  // Service role key must NEVER appear in returned upload payload
  assert.ok(!JSON.stringify(upload).includes(SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY));

  // Verify backend sent service-role auth headers to Supabase REST API
  assert.equal(requests[0].headers.apikey, SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(requests[0].headers.Authorization, `Bearer ${SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY}`);

  // 2. Metadata before upload (404 -> exists: false)
  const missingMeta = await provider.getObjectMetadata(objectKey);
  assert.equal(missingMeta.exists, false);

  // 3. Simulate browser direct PUT upload, then verify metadata
  objects.set(objectKey, { size: 4096, contentType: 'application/pdf' });
  const meta = await provider.getObjectMetadata(objectKey);
  assert.equal(meta.exists, true);
  assert.equal(meta.size, 4096);
  assert.equal(meta.contentType, 'application/pdf');

  // 4. Signed download URL with attachment filename
  const download = await provider.createSignedDownloadUrl({
    objectKey,
    downloadFileName: 'report "final".pdf',
  });
  assert.equal(download.provider, 'supabase');
  assert.equal(download.ttlSeconds, 240);
  assert.ok(download.downloadUrl.includes('/storage/v1/object/sign/'));
  assert.ok(download.downloadUrl.includes('download=report+_final_.pdf'));
  assert.ok(!JSON.stringify(download).includes(SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY));

  // 5. Delete object
  await provider.deleteObject(objectKey);
  assert.equal(objects.has(objectKey), false);
});

test('SupabaseStorageProvider + Uploads Router: rejects invalid MIME/size and cleans up mismatched objects on finalize', async () => {
  // Policy check: SVG blocked and >50MB blocked
  assert.throws(
    () =>
      validateUploadRequest({
        category: 'ORDER_ATTACHMENT',
        userRole: 'USER',
        fileName: 'xss.svg',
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
        fileName: 'huge.mp4',
        mimeType: 'video/mp4',
        fileSize: 51 * 1024 * 1024,
      }),
    /FILE_TOO_LARGE/
  );

  // End-to-end router check: finalize detects tampered MIME and deletes object from Supabase
  const { fetchImpl, objects } = createMockSupabaseFetch();
  const provider = createStorageProvider(SUPABASE_TEST_ENV, { fetchImpl });
  const mockPrisma = {
    order: { findUnique: async () => null },
    orderFile: { findFirst: async () => null },
    draftVersion: { findFirst: async () => null },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/uploads',
    createUploadsRouter({ prisma: mockPrisma, storageProvider: provider, env: SUPABASE_TEST_ENV })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = await makeUserToken({ id: 'user-1', role: 'USER', email: 'u1@test.com' });

  try {
    const signRes = await fetch(`${baseUrl}/api/uploads/signed-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `luk_token=${token}`,
      },
      body: JSON.stringify({
        category: 'ORDER_ATTACHMENT',
        fileName: 'brief.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
      }),
    });
    assert.equal(signRes.status, 200);
    const signedBody = await signRes.json();
    assert.equal(signedBody.provider, 'supabase');

    // Simulate attacker uploading text/html instead of application/pdf
    objects.set(signedBody.objectKey, { size: 2048, contentType: 'text/html' });

    const finalRes = await fetch(`${baseUrl}/api/uploads/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `luk_token=${token}`,
      },
      body: JSON.stringify({
        objectKey: signedBody.objectKey,
        uploadToken: signedBody.uploadToken,
      }),
    });

    assert.equal(finalRes.status, 400);
    // Mismatched object MUST be deleted automatically from Supabase Storage
    assert.equal(objects.has(signedBody.objectKey), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('First-party cookie policy & Netlify same-origin proxy configuration have no routing conflicts', () => {
  // 1. Verify first-party Safari/iOS + SSR compatible cookie options when COOKIE_SAME_SITE=lax
  const prodLaxCookie = getAuthCookieOptions({
    NODE_ENV: 'production',
    COOKIE_SAME_SITE: 'lax',
  });
  assert.equal(prodLaxCookie.httpOnly, true);
  assert.equal(prodLaxCookie.secure, true);
  assert.equal(prodLaxCookie.sameSite, 'lax');
  assert.equal(prodLaxCookie.path, '/');

  // 2. Verify netlify.toml defines root monorepo build (no base="frontend" conflict) + forced edge proxy /api/* -> Render
  const netlifyTomlPath = path.join(REPO_ROOT, 'netlify.toml');
  assert.ok(fs.existsSync(netlifyTomlPath), 'netlify.toml must exist at repository root');
  const toml = fs.readFileSync(netlifyTomlPath, 'utf8');
  assert.match(toml, /base\s*=\s*""/);
  assert.match(toml, /command\s*=\s*"npx prisma generate --schema=frontend\/prisma\/schema\.prisma && npm run build:frontend"/);
  assert.match(toml, /publish\s*=\s*"frontend\/\.next"/);
  assert.match(toml, /NODE_VERSION\s*=\s*"20\.19\.0"/);
  assert.match(toml, /package\s*=\s*"@netlify\/plugin-nextjs"/);
  assert.match(toml, /from\s*=\s*"\/api\/\*"/);
  assert.match(toml, /to\s*=\s*"https:\/\/luk-services-api\.onrender\.com\/api\/:splat"/);
  assert.ok(!toml.includes('REPLACE_WITH_RENDER_BACKEND_URL'));
  assert.match(toml, /status\s*=\s*200/);
  assert.match(toml, /force\s*=\s*true/);
  // Never store a real secret in netlify.toml
  assert.ok(!toml.includes('SUPABASE_SERVICE_ROLE_KEY'));
});

test('SupabaseStorageProvider: rejects signed URLs with mismatched hostname or protocol', async () => {
  const objectKey = generateSafeObjectKey({
    category: 'ORDER_ATTACHMENT',
    scopeId: 'user-99',
    extension: '.pdf',
  });

  // 1. Spoofed hostname on signed upload URL
  const spoofedHostFetch = async () =>
    new Response(
      JSON.stringify({ url: 'https://evil-attacker.example.com/storage/v1/object/upload/sign/x?token=1' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  const provider1 = new SupabaseStorageProvider({
    ...SUPABASE_TEST_ENV,
    supabaseUrl: SUPABASE_TEST_ENV.SUPABASE_URL,
    serviceRoleKey: SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
    bucketName: SUPABASE_TEST_ENV.SUPABASE_STORAGE_BUCKET,
    fetchImpl: spoofedHostFetch,
    env: SUPABASE_TEST_ENV,
  });
  await assert.rejects(
    () =>
      provider1.createSignedUploadUrl({
        objectKey,
        contentType: 'application/pdf',
        maxBytes: 1024,
      }),
    /protocol or hostname does not match/
  );

  // 2. Downgraded HTTP protocol on signed download URL
  const downgradedProtoFetch = async () =>
    new Response(
      JSON.stringify({ signedURL: 'http://demo-project.supabase.co/storage/v1/object/sign/x?token=1' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  const provider2 = new SupabaseStorageProvider({
    supabaseUrl: SUPABASE_TEST_ENV.SUPABASE_URL,
    serviceRoleKey: SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
    bucketName: SUPABASE_TEST_ENV.SUPABASE_STORAGE_BUCKET,
    fetchImpl: downgradedProtoFetch,
    env: SUPABASE_TEST_ENV,
  });
  await assert.rejects(
    () => provider2.createSignedDownloadUrl({ objectKey, downloadFileName: 'a.pdf' }),
    /protocol or hostname does not match/
  );
});

test('SupabaseStorageProvider + Uploads Router: rejects missing/invalid metadata and reports cleanup failure honestly', async () => {
  const objectKey = generateSafeObjectKey({
    category: 'ORDER_ATTACHMENT',
    scopeId: 'user-77',
    extension: '.pdf',
  });

  // 1. Missing size & MIME in metadata -> metadataInvalid: true
  const incompleteMetaFetch = async () =>
    new Response(JSON.stringify({ id: 'obj-incomplete', name: objectKey }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  const metaProvider = new SupabaseStorageProvider({
    supabaseUrl: SUPABASE_TEST_ENV.SUPABASE_URL,
    serviceRoleKey: SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
    bucketName: SUPABASE_TEST_ENV.SUPABASE_STORAGE_BUCKET,
    fetchImpl: incompleteMetaFetch,
    env: SUPABASE_TEST_ENV,
  });
  const badMeta = await metaProvider.getObjectMetadata(objectKey);
  assert.equal(badMeta.exists, true);
  assert.equal(badMeta.metadataInvalid, true);

  // 2. Finalize with missing metadata where deleteObject FAILS -> HTTP 500 + cleanupFailed: true + safe log (no secrets)
  const loggedEvents = [];
  const failingCleanupFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    if (method === 'POST' && parsed.pathname.includes('/object/upload/sign/')) {
      return new Response(
        JSON.stringify({ url: `/object/upload/sign/luk-private-uploads/${objectKey}?token=secret-tok` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'GET' && parsed.pathname.includes('/object/info/authenticated/')) {
      return new Response(JSON.stringify({ id: 'obj-bad' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'DELETE') {
      return new Response(JSON.stringify({ error: 'storage_unavailable' }), { status: 503 });
    }
    return new Response('{}', { status: 500 });
  };

  const provider = createStorageProvider(SUPABASE_TEST_ENV, { fetchImpl: failingCleanupFetch });
  const mockPrisma = {
    order: { findUnique: async () => null },
    orderFile: { findFirst: async () => null },
    draftVersion: { findFirst: async () => null },
  };
  const app = express();
  app.use(express.json());
  app.use(
    '/api/uploads',
    createUploadsRouter({
      prisma: mockPrisma,
      storageProvider: provider,
      env: SUPABASE_TEST_ENV,
      logger: (severity, message, meta) => loggedEvents.push({ severity, message, meta }),
    })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = await makeUserToken({ id: 'user-77', role: 'USER', email: 'u77@test.com' });

  try {
    const signRes = await fetch(`${baseUrl}/api/uploads/signed-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `luk_token=${token}` },
      body: JSON.stringify({
        category: 'ORDER_ATTACHMENT',
        fileName: 'doc.pdf',
        mimeType: 'application/pdf',
        fileSize: 1024,
      }),
    });
    assert.equal(signRes.status, 200);
    const signedBody = await signRes.json();

    const finalRes = await fetch(`${baseUrl}/api/uploads/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `luk_token=${token}` },
      body: JSON.stringify({
        objectKey: signedBody.objectKey,
        uploadToken: signedBody.uploadToken,
      }),
    });
    assert.equal(finalRes.status, 500);
    const finalBody = await finalRes.json();
    assert.equal(finalBody.success, false);
    assert.equal(finalBody.cleanupFailed, true);

    const errLog = loggedEvents.find((e) => e.severity === 'ERROR' && e.message.includes('cleanup'));
    assert.ok(errLog, 'Cleanup failure must be logged');
    const serializedLogs = JSON.stringify(loggedEvents);
    assert.ok(!serializedLogs.includes(SUPABASE_TEST_ENV.SUPABASE_SERVICE_ROLE_KEY));
    assert.ok(!serializedLogs.includes('secret-tok'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Behavioral SSR & Browser Cold-Start Tests: Netlify 8s/0-retry SSR, browser GET retry, mutation 0-retry, AbortSignal+timeout', async () => {
  const apiClient = loadFrontendTsModule('frontend/src/lib/api-client.ts');
  const serverApi = loadFrontendTsModule('frontend/src/lib/server-api.ts', {
    'next/headers': {
      cookies: async () => ({
        getAll: () => [{ name: 'luk_token', value: 'ssr-cookie-val' }],
      }),
    },
  });

  // 1. SSR on Netlify: 8000ms default timeout, 0 retries, forwards Cookie, returns backendWaking=true on 503
  const netlifyEnv = { NETLIFY: 'true', API_INTERNAL_URL: 'https://render-api.example.com' };
  assert.equal(serverApi.getServerApiTimeoutMs(netlifyEnv), 8000);
  assert.equal(serverApi.getServerApiMaxRetries(netlifyEnv), 0);

  let ssrCalls = 0;
  let capturedSsrCookie = '';
  const ssrRes = await serverApi.serverApiFetch('/api/services', {
    env: netlifyEnv,
    maxRetries: 1, // Even if caller asks for 1, Netlify forces 0
    fetchImpl: async (_url, init) => {
      ssrCalls += 1;
      capturedSsrCookie = init.headers?.Cookie || '';
      return new Response('waking', { status: 503 });
    },
  });
  assert.equal(ssrCalls, 1);
  assert.equal(capturedSsrCookie, 'luk_token=ssr-cookie-val');
  assert.equal(ssrRes.ok, false);
  assert.equal(ssrRes.status, 503);
  assert.equal(ssrRes.backendWaking, true);

  // 2. Browser GET retries once on 503 and succeeds
  let getCalls = 0;
  const getRes = await apiClient.apiFetch('/api/services', {
    method: 'GET',
    retryDelayMs: 5,
    fetchImpl: async () => {
      getCalls += 1;
      if (getCalls === 1) {
        return new Response('cold start', { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(getCalls, 2);
  assert.equal(getRes.ok, true);

  // 3. Browser POST/PUT/PATCH/DELETE NEVER retries even on 503
  for (const mutMethod of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    let mutCalls = 0;
    const mutRes = await apiClient.apiFetch('/api/checkout', {
      method: mutMethod,
      body: { test: true },
      maxRetries: 2, // Must be ignored for mutations
      retryDelayMs: 5,
      fetchImpl: async () => {
        mutCalls += 1;
        return new Response(JSON.stringify({ error: 'unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(mutCalls, 1, `${mutMethod} must NEVER retry`);
    assert.equal(mutRes.status, 503);
  }

  // 4. Caller AbortSignal aborts immediately without retrying
  const callerAbort = new AbortController();
  let abortCalls = 0;
  callerAbort.abort(new Error('user_cancelled'));
  await assert.rejects(() =>
    apiClient.apiFetch('/api/services', {
      method: 'GET',
      signal: callerAbort.signal,
      retryDelayMs: 5,
      fetchImpl: async (_url, init) => {
        abortCalls += 1;
        if (init.signal?.aborted) {
          throw new Error('aborted_by_caller');
        }
        return new Response('{}', { status: 200 });
      },
    })
  );
  assert.equal(abortCalls, 1);

  // 5. Caller passes un-aborted AbortSignal, internal timeout STILL enforces abort
  const liveCaller = new AbortController();
  await assert.rejects(
    () =>
      apiClient.apiFetch('/api/services', {
        method: 'GET',
        signal: liveCaller.signal,
        timeoutMs: 30,
        maxRetries: 0,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('timeout_enforced')), {
              once: true,
            });
          }),
      }),
    /timeout_enforced/
  );
});

test('Docs, bucket private/50MB requirements, and staging migration host allowlist guard are enforced', () => {
  const backendEnvExample = fs.readFileSync(path.join(REPO_ROOT, 'backend/.env.example'), 'utf8');
  assert.match(backendEnvExample, /PRIVATE/i);
  assert.match(backendEnvExample, /50MB/);
  assert.match(backendEnvExample, /Allowed MIME types/i);

  const migrateWorkflow = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/migrate-staging.yml'),
    'utf8'
  );

  // Structural YAML assertions:
  // 1. Trigger exclusivity: `on:` contains ONLY `workflow_dispatch` (no push, pull_request, schedule)
  const onBlockMatch = migrateWorkflow.match(/^on:\r?\n((?:[ \t]+.*\r?\n|\r?\n)+?)(?=^[a-zA-Z0-9_-]+:)/m);
  assert.ok(onBlockMatch, 'migrate-staging.yml must have an on: block');
  const triggerKeys = onBlockMatch[1]
    .split(/\r?\n/)
    .map((line) => line.match(/^  ([a-zA-Z0-9_-]+):/))
    .filter(Boolean)
    .map((m) => m[1]);
  assert.deepEqual(triggerKeys, ['workflow_dispatch'], 'Only workflow_dispatch trigger is allowed');
  assert.match(onBlockMatch[1], /default:\s*'status'/);
  assert.match(onBlockMatch[1], /-\s*status/);
  assert.match(onBlockMatch[1], /-\s*deploy/);

  // 2. All third-party actions in migrate-staging.yml are pinned to full 40-char commit SHAs
  const usesMatches = [...migrateWorkflow.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 2, 'Expected at least checkout and setup-node actions');
  for (const actionRef of usesMatches) {
    assert.match(
      actionRef,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/,
      `Action "${actionRef}" must be pinned to a full 40-char commit SHA`
    );
  }

  // 3. Step ordering: validate_staging_db guard MUST appear strictly before every DB-touching step
  const stepsSectionMatch = migrateWorkflow.match(/^    steps:\r?\n([\s\S]+)$/m);
  assert.ok(stepsSectionMatch, 'migrate-staging.yml must define job steps');
  const stepBlocks = stepsSectionMatch[1].split(/\r?\n(?=      - name: )/).map((s) => s.trim());
  const guardStepIdx = stepBlocks.findIndex((b) => b.includes('id: validate_staging_db'));
  assert.ok(guardStepIdx >= 0, 'validate_staging_db guard step must exist');

  for (let i = 0; i < stepBlocks.length; i += 1) {
    const block = stepBlocks[i];
    const touchesDb =
      block.includes('db:validate:pg') ||
      block.includes('db:migrate:status') ||
      block.includes('db:migrate:deploy') ||
      (i !== guardStepIdx && block.includes('secrets.DIRECT_URL'));
    if (touchesDb) {
      assert.ok(
        guardStepIdx < i,
        `Guard step (index ${guardStepIdx}) must precede DB-touching step (index ${i})`
      );
    }
  }

  assert.match(migrateWorkflow, /ALLOWED_STAGING_DB_HOST:\s*\$\{\{\s*vars\.ALLOWED_STAGING_DB_HOST\s*\}\}/);
  assert.match(migrateWorkflow, /-pooler\./);
  assert.match(migrateWorkflow, /prod\|production/);

  // Extract the exact embedded Node.js validation script from migrate-staging.yml and test all cases
  const match = migrateWorkflow.match(/node - <<'EOF'\r?\n([\s\S]*?)\r?\n\s*EOF/);
  assert.ok(match, 'migrate-staging.yml must contain the embedded Node.js host validation script');
  const guardScript = match[1];

  const runGuard = (directUrl, allowedHost) =>
    spawnSync(process.execPath, ['-e', guardScript], {
      env: {
        DIRECT_URL: directUrl ?? '',
        ALLOWED_STAGING_DB_HOST: allowedHost ?? '',
      },
      encoding: 'utf8',
    });

  const STAGING_HOST = 'ep-staging-test-12345.ap-southeast-1.aws.neon.tech';
  const SECRET_PASS = 'Sup3rS3cretP@ssword999';
  const SECRET_QUERY = 'sslmode=require&secret_token=never_log_me';

  // 1. Exact hostname match -> PASS (and zero secret leakage in output)
  const okRes = runGuard(
    `postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?${SECRET_QUERY}`,
    STAGING_HOST
  );
  assert.equal(okRes.status, 0, `Expected exact match to pass, got stderr: ${okRes.stderr}`);
  const combinedOk = `${okRes.stdout}\n${okRes.stderr}`;
  assert.ok(!combinedOk.includes(SECRET_PASS), 'Password must never appear in stdout/stderr');
  assert.ok(!combinedOk.includes('never_log_me'), 'Query params must never appear in stdout/stderr');

  // 2. Uppercase hostname normalization -> PASS
  const upperRes = runGuard(
    `postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST.toUpperCase()}/neondb?sslmode=require`,
    STAGING_HOST.toUpperCase()
  );
  assert.equal(upperRes.status, 0, `Expected uppercase hostname to normalize and pass, got: ${upperRes.stderr}`);

  // 3. Different hostname -> FAIL
  const diffHostRes = runGuard(
    `postgresql://luk_user:${SECRET_PASS}@ep-other-99999.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`,
    STAGING_HOST
  );
  assert.notEqual(diffHostRes.status, 0);
  assert.ok(!`${diffHostRes.stdout}${diffHostRes.stderr}`.includes(SECRET_PASS));

  // 4. Spoofed prefix/suffix containing allowed hostname -> FAIL
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}.evil.example.com/neondb?sslmode=require`, STAGING_HOST).status,
    0
  );
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@attacker.${STAGING_HOST}/neondb?sslmode=require`, STAGING_HOST).status,
    0
  );

  // 5. Trailing-dot hostname -> FAIL
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}./neondb?sslmode=require`, STAGING_HOST).status,
    0
  );
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require`, `${STAGING_HOST}.`).status,
    0
  );

  // 6. Missing or invalid allowlist (wildcard, port, scheme) -> FAIL
  assert.notEqual(runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require`, '').status, 0);
  assert.notEqual(runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require`, '*.ap-southeast-1.aws.neon.tech').status, 0);
  assert.notEqual(runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require`, `${STAGING_HOST}:5432`).status, 0);
  assert.notEqual(runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require`, `https://${STAGING_HOST}`).status, 0);

  // 7. Missing or invalid URL / protocol -> FAIL
  assert.notEqual(runGuard('', STAGING_HOST).status, 0);
  assert.notEqual(runGuard('not-a-valid-url', STAGING_HOST).status, 0);
  assert.notEqual(runGuard(`https://${STAGING_HOST}/neondb`, STAGING_HOST).status, 0);

  // 8. Pooler hostname & pgbouncer=true / PGBOUNCER=TRUE -> FAIL
  const poolerHost = 'ep-staging-test-12345-pooler.ap-southeast-1.aws.neon.tech';
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${poolerHost}/neondb?sslmode=require`, poolerHost).status,
    0
  );
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require&pgbouncer=true`, STAGING_HOST).status,
    0
  );
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/neondb?sslmode=require&PGBOUNCER=TRUE`, STAGING_HOST).status,
    0
  );

  // 9. Production hostname or DB name -> FAIL
  const prodHost = 'ep-prod-main-12345.ap-southeast-1.aws.neon.tech';
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${prodHost}/neondb?sslmode=require`, prodHost).status,
    0
  );
  assert.notEqual(
    runGuard(`postgresql://luk_user:${SECRET_PASS}@${STAGING_HOST}/luk_production?sslmode=require`, STAGING_HOST).status,
    0
  );
});
