import { SignJWT, jwtVerify } from 'jose';

/**
 * Resolves JWT signing key consistently with frontend/src/lib/auth.ts.
 * Fails fast in production if JWT_SECRET is missing or < 32 characters.
 */
export function getExpressJwtSecretKey(env = process.env) {
  const secret = env.JWT_SECRET?.trim();
  if (!secret) {
    if (env.NODE_ENV === 'production') {
      throw new Error('CRITICAL: JWT_SECRET environment variable is required in production.');
    }
    return new TextEncoder().encode('luk_dev_secret_development_key_do_not_use_in_production_32ch');
  }
  if (env.NODE_ENV === 'production' && secret.length < 32) {
    throw new Error('CRITICAL: JWT_SECRET must be at least 32 characters long in production.');
  }
  return new TextEncoder().encode(secret);
}

/**
 * Extracts luk_token from Authorization: Bearer <token> or Cookie header.
 */
export function extractAuthToken(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const cookieHeader = req.headers?.cookie;
  if (typeof cookieHeader === 'string' && cookieHeader.length > 0) {
    const pairs = cookieHeader.split(';');
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const key = pair.slice(0, idx).trim();
      if (key === 'luk_token') {
        const val = pair.slice(idx + 1).trim();
        if (val) return decodeURIComponent(val);
      }
    }
  }

  return null;
}

export async function verifySessionJwt(token, env = process.env) {
  if (!token) return null;
  try {
    const secret = getExpressJwtSecretKey(env);
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (!payload.id || !payload.role) return null;
    return {
      id: String(payload.id),
      email: String(payload.email || ''),
      name: String(payload.name || ''),
      role: payload.role === 'ADMIN' ? 'ADMIN' : 'USER',
    };
  } catch {
    return null;
  }
}

/**
 * Signs a short-lived upload verification token binding objectKey, category,
 * expected MIME type, max size, and requester identity to prevent tampering/replay.
 */
export async function signUploadTicket(claims, ttlSeconds = 900, env = process.env) {
  const secret = getExpressJwtSecretKey(env);
  return new SignJWT({ ...claims, typ: 'upload_ticket' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(secret);
}

export async function verifyUploadTicket(ticket, env = process.env) {
  if (!ticket || typeof ticket !== 'string') return null;
  try {
    const secret = getExpressJwtSecretKey(env);
    const { payload } = await jwtVerify(ticket, secret, { algorithms: ['HS256'] });
    if (payload.typ !== 'upload_ticket') return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Verifies a short-lived scoped guest checkout upload token.
 */
export async function verifyGuestCheckoutUploadToken(token, env = process.env) {
  if (!token || typeof token !== 'string') return null;
  try {
    const secret = getExpressJwtSecretKey(env);
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (payload.typ !== 'guest_checkout_upload' || !payload.cartId || payload.allowedCategory !== 'ORDER_ATTACHMENT') {
      return null;
    }
    return {
      id: `guest:${payload.cartId}`,
      cartId: String(payload.cartId),
      sessionId: String(payload.sessionId || ''),
      role: 'GUEST_CHECKOUT',
      allowedCategory: 'ORDER_ATTACHMENT',
    };
  } catch {
    return null;
  }
}

/**
 * Express authentication middleware (rejects unauthenticated requests with 401).
 */
export function createRequireAuthMiddleware(env = process.env) {
  return async function requireExpressAuth(req, res, next) {
    const token = extractAuthToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required.',
      });
    }

    const user = await verifySessionJwt(token, env);
    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired authentication token.',
      });
    }

    req.user = user;
    return next();
  };
}
