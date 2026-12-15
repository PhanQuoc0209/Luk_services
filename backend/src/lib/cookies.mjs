/**
 * Zero-dependency HTTP Cookie parsing and cross-origin Cloud Run <-> Vercel cookie helpers.
 */
export function parseCookies(req) {
  const header = req.headers?.cookie;
  const cookies = {};
  if (typeof header !== 'string' || header.length === 0) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    const rawVal = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

/**
 * Returns cookie attributes compatible with both local dev (SameSite=Lax, non-secure)
 * and cross-origin Vercel Frontend -> Cloud Run Backend (SameSite=None; Secure; HttpOnly).
 */
export function getAuthCookieOptions(env = process.env, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const isProd = env.NODE_ENV === 'production';
  const sameSite = isProd
    ? (env.COOKIE_SAME_SITE?.trim().toLowerCase() || 'none')
    : 'lax';
  const domain = env.COOKIE_DOMAIN?.trim() || undefined;

  return {
    httpOnly: true,
    secure: isProd || sameSite === 'none',
    sameSite,
    maxAge: maxAgeMs,
    path: '/',
    ...(domain ? { domain } : {}),
  };
}

export function getClearCookieOptions(env = process.env) {
  const opts = getAuthCookieOptions(env, 0);
  const { maxAge, ...rest } = opts;
  return rest;
}
