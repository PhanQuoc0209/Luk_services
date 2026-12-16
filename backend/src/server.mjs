import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { createStorageProvider } from './lib/storage-provider.mjs';
import { createUploadsRouter } from './routes/uploads.mjs';
import { createAuthRouter } from './routes/auth.mjs';
import { createCartRouter } from './routes/cart.mjs';
import { createCheckoutRouter } from './routes/checkout.mjs';
import { createOrdersRouter } from './routes/orders.mjs';
import { createAdminRouter } from './routes/admin.mjs';
import { createNotificationsRouter } from './routes/notifications.mjs';
import { containsInsensitive } from './lib/domain-helpers.mjs';
import { extractAuthToken, verifySessionJwt } from './lib/express-auth.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
];

const SENSITIVE_LOG_KEYS = new Set([
  'password',
  'passwordhash',
  'secret',
  'jwt_secret',
  'cookie_secret',
  'database_url',
  'direct_url',
  'supabase_service_role_key',
  'apikey',
  'authorization',
  'cookie',
  'token',
  'uploadtoken',
  'uploadurl',
  'downloadurl',
  'signedurl',
  'trackingtoken',
]);

/**
 * Redacts sensitive keys before writing structured logs.
 */
function sanitizeLogMetadata(metadata = {}) {
  const sanitized = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (SENSITIVE_LOG_KEYS.has(key.toLowerCase())) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Emits Google Cloud Logging-compatible single-line JSON logs.
 */
export function logStructured(severity, message, metadata = {}) {
  const entry = {
    severity,
    message,
    timestamp: new Date().toISOString(),
    ...sanitizeLogMetadata(metadata),
  };
  const line = JSON.stringify(entry);
  if (severity === 'ERROR') {
    console.error(line);
  } else if (severity === 'WARNING') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Resolves DATABASE_URL without overwriting an explicitly configured connection string.
 * Fails fast in production when DATABASE_URL is missing.
 */
export function resolveDatabaseUrl(env = process.env, baseDir = __dirname) {
  const configured = env.DATABASE_URL?.trim();
  if (configured) {
    return configured;
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'CRITICAL: DATABASE_URL environment variable is required in production.'
    );
  }

  return `file:${path.resolve(baseDir, '../prisma/dev.db')}`;
}

/**
 * Validates database URL protocol and connection pooling hints for PostgreSQL production.
 * Never logs or includes credential values in errors or warnings.
 */
export function validateDatabaseConfig(env = process.env, logger = logStructured) {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    if (env.NODE_ENV === 'production') {
      throw new Error('CRITICAL: DATABASE_URL environment variable is required in production.');
    }
    return { provider: 'sqlite', warnings: [] };
  }

  const isPg = url.startsWith('postgresql://') || url.startsWith('postgres://');
  const isSqlite = url.startsWith('file:');

  if (env.NODE_ENV === 'production' && !isPg) {
    throw new Error(
      'CRITICAL: Production DATABASE_URL must use postgresql:// or postgres:// protocol (SQLite is not supported in production).'
    );
  }

  const warnings = [];
  if (isPg && env.NODE_ENV === 'production') {
    const hasConnectionLimit = /[?&]connection_limit=\d+/.test(url);
    const hasPoolTimeout = /[?&]pool_timeout=\d+/.test(url);
    if (!hasConnectionLimit) {
      warnings.push('Missing connection_limit query parameter (recommended: connection_limit=5 for Cloud Run)');
    }
    if (!hasPoolTimeout) {
      warnings.push('Missing pool_timeout query parameter (recommended: pool_timeout=20)');
    }
    if (warnings.length > 0 && typeof logger === 'function') {
      logger('WARNING', 'PostgreSQL connection pooling parameters recommended for Cloud Run', {
        recommendations: warnings,
      });
    }
  }

  return { provider: isPg ? 'postgresql' : isSqlite ? 'sqlite' : 'unknown', warnings };
}

/**
 * Validates required production environment variables without leaking secret values.
 */
export function validateProductionConfig(env = process.env) {
  if (env.NODE_ENV !== 'production') {
    return { valid: true };
  }

  const missing = [];
  if (!env.DATABASE_URL?.trim()) {
    missing.push('DATABASE_URL');
  }
  if (!env.JWT_SECRET?.trim()) {
    missing.push('JWT_SECRET');
  }

  if (missing.length > 0) {
    throw new Error(
      `CRITICAL: Missing required production environment variable(s): ${missing.join(', ')}.`
    );
  }

  if (env.JWT_SECRET.trim().length < 32) {
    throw new Error(
      'CRITICAL: JWT_SECRET must be at least 32 characters long in production.'
    );
  }

  validateDatabaseConfig(env);

  return { valid: true };
}

/**
 * Parses the strict CORS origin allowlist from CORS_ORIGIN.
 * Wildcard "*" is ignored when credentials are enabled.
 */
export function parseAllowedOrigins(env = process.env) {
  const raw = env.CORS_ORIGIN?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0 && origin !== '*');
  }

  if (env.NODE_ENV === 'production') {
    return [];
  }

  return [...DEFAULT_DEV_ORIGINS];
}

export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) {
    return true;
  }
  return allowedOrigins.includes(origin);
}

/**
 * Builds a production-safe error payload without leaking internal stack traces,
 * filesystem paths, or Prisma/SQL details.
 */
export function formatErrorResponse(publicMessage, err, isProd = process.env.NODE_ENV === 'production') {
  return {
    success: false,
    error: isProd ? publicMessage : (err?.message || publicMessage),
  };
}

/**
 * Creates an idempotent graceful shutdown handler for Cloud Run SIGTERM/SIGINT.
 */
export function createGracefulShutdown({
  serverInstance,
  prismaClient,
  logger = logStructured,
  exit = (code) => process.exit(code),
  timeoutMs = 8000,
}) {
  let shuttingDown = false;

  return async function shutdown(signal = 'SIGTERM') {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger('INFO', 'Received shutdown signal, closing server gracefully', { signal });

    const forceTimer = setTimeout(() => {
      logger('ERROR', 'Graceful shutdown timed out, forcing exit', { signal, timeoutMs });
      exit(1);
    }, timeoutMs);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    try {
      if (serverInstance && typeof serverInstance.close === 'function') {
        await new Promise((resolve, reject) => {
          serverInstance.close((err) => (err ? reject(err) : resolve()));
        });
      }

      if (prismaClient && typeof prismaClient.$disconnect === 'function') {
        await prismaClient.$disconnect();
      }

      clearTimeout(forceTimer);
      logger('INFO', 'Graceful shutdown completed cleanly', { signal });
      exit(0);
    } catch (err) {
      clearTimeout(forceTimer);
      logger('ERROR', 'Error during graceful shutdown', {
        signal,
        errorName: err?.name || 'Error',
      });
      exit(1);
    }
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

// Validate production config strictly on direct server startup (allows test runner imports against local SQLite)
if (isDirectRun) {
  validateProductionConfig(process.env);
}
const resolvedDatabaseUrl = resolveDatabaseUrl(process.env, __dirname);
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = resolvedDatabaseUrl;
}

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: resolvedDatabaseUrl,
    },
  },
  log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
});

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';

// Trust exactly 1 proxy hop (Google Cloud Run / GFE load balancer) to prevent IP spoofing
app.set('trust proxy', 1);
app.disable('x-powered-by');

// 1. Security Headers Middleware (Helmet-equivalent, zero extra dependencies)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// 2. Strict CORS Allowlist Middleware
const allowedOrigins = parseAllowedOrigins(process.env);

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin, allowedOrigins)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Guest-Upload-Token'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// 3. Structured Request Logging (skipped during automated tests to keep output clean)
app.use((req, res, next) => {
  if (process.env.NODE_ENV === 'test') {
    return next();
  }
  const start = Date.now();
  res.on('finish', () => {
    logStructured('INFO', 'HTTP Request', {
      method: req.method,
      path: req.originalUrl || req.url,
      status: res.statusCode,
      durationMs: Date.now() - start,
      ip: req.ip,
    });
  });
  next();
});

function handleRouteError(res, req, err, publicMessage = 'Internal server error', status = 500) {
  logStructured('ERROR', 'Route execution failed', {
    method: req.method,
    path: req.originalUrl || req.url,
    status,
    errorName: err?.name || 'Error',
    errorCode: err?.code || undefined,
    errorMessage: err?.message,
  });
  return res.status(status).json(formatErrorResponse(publicMessage, err));
}

// 4. Health & Root Info Endpoints (mounted before any auth middleware)
app.get('/health/live', (req, res) => {
  res.status(200).json({
    status: 'alive',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

app.get('/health/ready', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      status: 'ready',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    logStructured('ERROR', 'Readiness probe database check failed', {
      errorName: err?.name || 'Error',
      errorCode: err?.code || undefined,
    });
    res.status(503).json({
      status: 'not_ready',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/', (req, res) => {
  res.json({
    name: 'LUK Services Backend API',
    version: '1.0.0',
    status: 'online',
    framework: 'Express + Prisma',
    endpoints: {
      liveness: '/health/live',
      readiness: '/health/ready',
      health: '/api/health',
      services: '/api/services',
      categories: '/api/categories',
      debate: '/api/debate',
      orderTracking: '/api/orders/track/:orderCode',
      uploadsSignedUrl: '/api/uploads/signed-url',
      uploadsFinalize: '/api/uploads/finalize',
      uploadsDownload: '/api/uploads/download/:fileId',
    },
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/health', async (req, res) => {
  try {
    const serviceCount = await prisma.service.count();
    res.json({
      status: 'ok',
      serviceCount,
      database: 'connected',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    logStructured('ERROR', 'Health check database connectivity failed', {
      errorName: err?.name || 'Error',
      errorCode: err?.code || undefined,
    });
    res.status(500).json({
      status: 'error',
      database: 'disconnected',
      message: isProduction ? 'Database unavailable' : err.message,
      timestamp: new Date().toISOString(),
    });
  }
});

// 5. Services Catalog API
app.get('/api/services', async (req, res) => {
  try {
    const { cat, featured, popular, q } = req.query;
    const where = { isActive: true };

    if (cat && typeof cat === 'string' && cat !== 'ALL') {
      where.category = cat;
    }
    if (featured === 'true') {
      where.isFeatured = true;
    }
    if (popular === 'true') {
      where.isPopular = true;
    }
    if (q && typeof q === 'string' && q.trim()) {
      const term = q.trim();
      where.OR = [
        { title: containsInsensitive(term) },
        { shortDescription: containsInsensitive(term) },
        { description: containsInsensitive(term) },
      ];
    }

    const services = await prisma.service.findMany({
      where,
      orderBy: { sortOrder: 'asc' },
    });

    res.json({
      success: true,
      count: services.length,
      services,
    });
  } catch (err) {
    handleRouteError(res, req, err, 'Failed to fetch services');
  }
});

app.get('/api/services/:idOrSlug', async (req, res) => {
  try {
    const { idOrSlug } = req.params;
    const service = await prisma.service.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
        isActive: true,
      },
      include: {
        reviews: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!service) {
      return res.status(404).json({ success: false, error: 'Service not found' });
    }

    const relatedServices = await prisma.service.findMany({
      where: {
        category: service.category,
        isActive: true,
        NOT: { id: service.id },
      },
      take: 4,
    });

    res.json({ success: true, service, relatedServices });
  } catch (err) {
    handleRouteError(res, req, err, 'Failed to fetch service details');
  }
});

// 6. Categories Summary API
app.get('/api/categories', async (req, res) => {
  try {
    const services = await prisma.service.findMany({
      where: { isActive: true },
      select: { category: true },
    });

    const counts = services.reduce((acc, curr) => {
      acc[curr.category] = (acc[curr.category] || 0) + 1;
      return acc;
    }, {});

    res.json({
      success: true,
      categories: Object.entries(counts).map(([key, count]) => ({
        key,
        count,
      })),
    });
  } catch (err) {
    handleRouteError(res, req, err, 'Failed to fetch categories');
  }
});

// 7. Debate & Academic Hub API
app.get('/api/debate', async (req, res) => {
  try {
    const { q, format, topic, difficulty, language } = req.query;
    const where = {};
    if (q && typeof q === 'string' && q.trim()) {
      const term = q.trim();
      where.OR = [
        { title: containsInsensitive(term) },
        { description: containsInsensitive(term) },
        { tags: containsInsensitive(term) },
      ];
    }
    if (format && typeof format === 'string' && format !== 'ALL') {
      where.format = format;
    }
    if (topic && typeof topic === 'string' && topic !== 'ALL') {
      where.topic = topic;
    }
    if (difficulty && typeof difficulty === 'string' && difficulty !== 'ALL') {
      where.difficulty = difficulty;
    }
    if (language && typeof language === 'string' && language !== 'ALL') {
      where.language = language;
    }

    const resources = await prisma.debateResource.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });

    res.json({ success: true, count: resources.length, resources });
  } catch (err) {
    handleRouteError(res, req, err, 'Failed to fetch debate resources');
  }
});

app.get('/api/debate/:id/download', async (req, res) => {
  try {
    const { id } = req.params;
    const resource = await prisma.debateResource.findUnique({ where: { id } });
    if (!resource) {
      return res.status(404).json({ success: false, error: 'Tài liệu debate không tồn tại.' });
    }
    if (resource.isPremium) {
      const user = await verifySessionJwt(extractAuthToken(req), process.env);
      if (!user) {
        return res.status(401).json({
          success: false,
          error: 'Vui lòng đăng nhập để truy cập và tải tài liệu chuyên sâu này.',
        });
      }
    }

    await prisma.debateResource.update({
      where: { id },
      data: { downloadsCount: { increment: 1 } },
    });

    if (resource.downloadUrl && resource.downloadUrl.startsWith('http')) {
      return res.redirect(resource.downloadUrl);
    }

    const content = `LUK SERVICES — TÀI LIỆU TRANH BIỆN: ${resource.title.toUpperCase()}\nChủ đề: ${resource.topic} | Định dạng: ${resource.format}\n\n${resource.description}\n`;
    const filename = `${resource.slug || 'debate-resource'}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    return res.send(content);
  } catch (err) {
    handleRouteError(res, req, err, 'Failed to download debate resource');
  }
});

// 8. Full Domain Routers (Auth, Cart, Checkout, Orders, Admin, Notifications, Uploads)
const routeDeps = {
  prisma,
  env: process.env,
  handleError: handleRouteError,
};

app.use('/api/auth', createAuthRouter(routeDeps));
app.use('/api/cart', createCartRouter(routeDeps));
app.use('/api/checkout', createCheckoutRouter(routeDeps));
app.use('/api/orders', createOrdersRouter(routeDeps));
app.use('/api/admin', createAdminRouter(routeDeps));
app.use('/api/notifications', createNotificationsRouter(routeDeps));

// 8b. Authenticated Cloud Storage Signed URL Upload Routes
const storageProvider = createStorageProvider(process.env);
app.use(
  '/api/uploads',
  createUploadsRouter({
    prisma,
    storageProvider,
    env: process.env,
    logger: logStructured,
  })
);

// 9. 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found on LUK backend server',
    path: req.originalUrl,
  });
});

// 10. Global Error Handler
app.use((err, req, res, next) => {
  const status = err?.status && Number.isInteger(err.status) ? err.status : 500;
  logStructured('ERROR', 'Unhandled Express error', {
    method: req.method,
    path: req.originalUrl || req.url,
    status,
    errorName: err?.name || 'Error',
    errorCode: err?.code || undefined,
    errorMessage: err?.message,
  });
  res.status(status).json(formatErrorResponse('Internal server error', err));
});

// 11. Startup & Graceful Shutdown when executed directly (not when imported in tests)
let server = null;

if (isDirectRun) {
  server = app.listen(PORT, HOST, () => {
    logStructured('INFO', 'LUK Backend Express server listening', {
      host: HOST,
      port: PORT,
      env: process.env.NODE_ENV || 'development',
    });
  });

  const shutdown = createGracefulShutdown({
    serverInstance: server,
    prismaClient: prisma,
  });

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

export { app, server, prisma };
export default app;
