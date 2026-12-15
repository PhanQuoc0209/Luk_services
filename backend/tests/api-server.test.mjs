import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setupIsolatedSqliteTestDb } from './helpers/sqlite-test-db.mjs';

const testEnv = await setupIsolatedSqliteTestDb();
const {
  app,
  prisma,
  resolveDatabaseUrl,
  validateDatabaseConfig,
  validateProductionConfig,
  parseAllowedOrigins,
  isOriginAllowed,
  formatErrorResponse,
  createGracefulShutdown,
} = testEnv;

after(async () => {
  await testEnv.cleanup();
});

function executeAppRequest(app, { method = 'GET', url = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = { host: 'localhost:5000', ...headers };
    req.query = {};
    req.params = {};
    req.body = body;

    const resHeaders = {};
    let statusCode = 200;
    let bodyBuffer = '';

    const res = new EventEmitter();
    res.setHeader = (key, val) => {
      resHeaders[key.toLowerCase()] = val;
    };
    res.getHeader = (key) => resHeaders[key.toLowerCase()];
    res.get = (key) => resHeaders[key.toLowerCase()];
    res.status = (code) => {
      statusCode = code;
      return res;
    };
    res.writeHead = (code, headers) => {
      statusCode = code;
      if (headers) {
        Object.entries(headers).forEach(([k, v]) => {
          resHeaders[k.toLowerCase()] = v;
        });
      }
    };
    res.end = (chunk) => {
      if (chunk) bodyBuffer += chunk.toString();
      let parsed = null;
      try {
        parsed = JSON.parse(bodyBuffer);
      } catch {
        parsed = bodyBuffer;
      }
      resolve({
        status: statusCode,
        headers: resHeaders,
        body: parsed,
      });
    };

    try {
      app(req, res);
      if (body) {
        req.emit('data', JSON.stringify(body));
      }
      req.emit('end');
    } catch (err) {
      reject(err);
    }
  });
}

test('Test Isolation: backend API suite runs against disposable temp SQLite DB, never dev.db or production DB', () => {
  const tmpRoot = path.resolve(os.tmpdir());
  const resolvedDbPath = path.resolve(testEnv.dbFilePath);
  assert.ok(
    resolvedDbPath.startsWith(tmpRoot),
    `Expected disposable test DB inside ${tmpRoot}, got ${resolvedDbPath}`
  );
  assert.ok(!testEnv.databaseUrl.includes('prisma/dev.db'));
  assert.ok(!testEnv.databaseUrl.startsWith('postgresql://'));
  assert.ok(!testEnv.databaseUrl.startsWith('postgres://'));
});

test('Express API: Liveness probe /health/live returns 200 without exposing sensitive info', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/health/live' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'alive');
  assert.equal(typeof res.body.uptime, 'number');
  assert.equal(res.body.databaseUrl, undefined);
  assert.equal(res.body.DATABASE_URL, undefined);
});

test('Express API: Readiness probe /health/ready verifies database connectivity cleanly', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/health/ready' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ready');
  assert.equal(res.body.database, 'connected');
  assert.equal(res.body.databaseUrl, undefined);
  assert.equal(res.body.DATABASE_URL, undefined);
});

test('Express API: Health endpoint returns database status and service count', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/api/health' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
  assert.equal(res.body.database, 'connected');
  assert.equal(typeof res.body.serviceCount, 'number');
  // 11 authoritative active services + 1 inactive fixture record
  assert.equal(res.body.serviceCount, 12, 'Should match deterministic fixture service count (11 active + 1 inactive)');
});

test('Express API: CORS headers are properly returned on response', async () => {
  const res = await executeAppRequest(app, {
    method: 'GET',
    url: '/api/health',
    headers: { origin: 'http://localhost:3000' },
  });
  assert.equal(res.status, 200);
  assert.ok(
    res.headers['access-control-allow-origin'],
    'access-control-allow-origin header must be present'
  );
});

test('Express API: Services endpoint returns active service catalog with options', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/api/services' });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.services));
  // Authoritative catalog has 11 active services across 4 categories (inactive record excluded)
  assert.equal(res.body.services.length, 11);

  const first = res.body.services[0];
  assert.ok(first.title);
  assert.ok(first.slug);
  assert.ok(first.category);
  assert.equal(first.isActive, true);
});

test('Express API: Categories endpoint returns service distribution by category', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/api/categories' });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.categories));
  assert.equal(res.body.categories.length, 4);

  const keys = res.body.categories.map((c) => c.key);
  assert.ok(keys.includes('VIDEO_EDITING'));
  assert.ok(keys.includes('SLIDE_DESIGN'));
  assert.ok(keys.includes('TRANSCRIPT_EDITING'));
  assert.ok(keys.includes('DEBATE_RESOURCES'));
});

test('Express API: Unknown route returns structured 404 JSON', async () => {
  const res = await executeAppRequest(app, {
    method: 'GET',
    url: '/api/nonexistent-endpoint-xyz',
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.success, false);
  assert.ok(res.body.error.includes('not found'));
});

test('Express API: Disallowed CORS origin is NOT reflected and receives no ACAO header', async () => {
  const res = await executeAppRequest(app, {
    method: 'GET',
    url: '/api/health',
    headers: { origin: 'https://untrusted-evil.example.com' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
});

test('Express API: Security headers are applied and x-powered-by is disabled', async () => {
  const res = await executeAppRequest(app, { method: 'GET', url: '/api/health' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['x-powered-by'], undefined);
});

test('Express API: Order tracking endpoint uses valid Prisma fields and hides private customer data', async () => {
  const res = await executeAppRequest(app, {
    method: 'GET',
    url: '/api/orders/track/LUK-TEST-TRACK-001',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.order.orderCode, 'LUK-TEST-TRACK-001');
  assert.equal(res.body.order.status, 'IN_PROGRESS');
  assert.equal(res.body.order.items.length, 1);
  // Must never leak private customer fields
  assert.equal(res.body.order.guestEmail, undefined);
  assert.equal(res.body.order.guestPhone, undefined);
  assert.equal(res.body.order.guestName, undefined);
  assert.equal(res.body.order.trackingToken, undefined);

  const missing = await executeAppRequest(app, {
    method: 'GET',
    url: '/api/orders/track/LUK-NONEXISTENT-999999',
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.success, false);
});

test('Runtime Config: resolveDatabaseUrl preserves PostgreSQL URL and fails fast in production when missing', () => {
  const pgUrl = 'postgresql://user:pass@127.0.0.1:5432/luk_prod?sslmode=require';
  assert.equal(
    resolveDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL: pgUrl }),
    pgUrl
  );
  assert.throws(
    () => resolveDatabaseUrl({ NODE_ENV: 'production' }),
    /DATABASE_URL environment variable is required in production/
  );
  const devFallback = resolveDatabaseUrl({ NODE_ENV: 'development' });
  assert.ok(devFallback.startsWith('file:'));
});

test('Runtime Config: validateProductionConfig fails fast when required secrets are missing or too short', () => {
  assert.throws(
    () => validateProductionConfig({ NODE_ENV: 'production' }),
    /DATABASE_URL, JWT_SECRET/
  );
  assert.throws(
    () =>
      validateProductionConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_SECRET: 'too-short',
      }),
    /at least 32 characters/
  );
  assert.deepEqual(
    validateProductionConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      JWT_SECRET: 'a_very_secure_random_secret_key_for_prod_123456',
    }),
    { valid: true }
  );
});

test('CORS Config: parseAllowedOrigins ignores wildcard and defaults to empty in production', () => {
  assert.deepEqual(parseAllowedOrigins({ NODE_ENV: 'production' }), []);
  assert.deepEqual(
    parseAllowedOrigins({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://luk.vercel.app, *, https://admin.luk.vn',
    }),
    ['https://luk.vercel.app', 'https://admin.luk.vn']
  );
  assert.equal(isOriginAllowed('https://luk.vercel.app', ['https://luk.vercel.app']), true);
  assert.equal(isOriginAllowed('https://evil.com', ['https://luk.vercel.app']), false);
});

test('Production Error Handling: formatErrorResponse hides internal details in production', () => {
  const internalErr = new Error('PrismaClientKnownRequestError: SELECT * FROM /var/db/secret.db');
  const prodRes = formatErrorResponse('Failed to fetch services', internalErr, true);
  assert.deepEqual(prodRes, { success: false, error: 'Failed to fetch services' });
  assert.ok(!prodRes.error.includes('Prisma'));
  assert.ok(!prodRes.error.includes('/var/db'));
});

test('Runtime Config: validateDatabaseConfig rejects SQLite in production and checks PostgreSQL pooling params', () => {
  assert.throws(
    () => validateDatabaseConfig({ NODE_ENV: 'production', DATABASE_URL: 'file:./prisma/dev.db' }),
    /must use postgresql:\/\/ or postgres:\/\/ protocol/
  );
  const warnings = [];
  const resNoPool = validateDatabaseConfig(
    { NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@host:5432/db' },
    (_sev, _msg, meta) => warnings.push(...(meta?.recommendations || []))
  );
  assert.equal(resNoPool.provider, 'postgresql');
  assert.equal(resNoPool.warnings.length, 2);
  assert.equal(warnings.length, 2);

  const resWithPool = validateDatabaseConfig(
    {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@host:5432/db?connection_limit=5&pool_timeout=20',
    },
    () => {}
  );
  assert.equal(resWithPool.provider, 'postgresql');
  assert.equal(resWithPool.warnings.length, 0);
});

test('Graceful Shutdown: closes HTTP server, disconnects Prisma, and ignores duplicate signals', async () => {
  let serverCloseCount = 0;
  let prismaDisconnectCount = 0;
  let exitCodes = [];

  const mockServer = {
    close(cb) {
      serverCloseCount += 1;
      cb();
    },
  };
  const mockPrisma = {
    async $disconnect() {
      prismaDisconnectCount += 1;
    },
  };

  const shutdown = createGracefulShutdown({
    serverInstance: mockServer,
    prismaClient: mockPrisma,
    logger: () => {},
    exit: (code) => exitCodes.push(code),
  });

  await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

  assert.equal(serverCloseCount, 1);
  assert.equal(prismaDisconnectCount, 1);
  assert.deepEqual(exitCodes, [0]);
});
