import express from 'express';
import bcrypt from 'bcryptjs';
import { SignJWT } from 'jose';
import {
  getExpressJwtSecretKey,
  extractAuthToken,
  verifySessionJwt,
} from '../lib/express-auth.mjs';
import { getAuthCookieOptions, getClearCookieOptions } from '../lib/cookies.mjs';
import { loginSchema, registerSchema } from '../lib/domain-helpers.mjs';

async function signUserSession(user, env = process.env) {
  const secret = getExpressJwtSecretKey(env);
  return new SignJWT({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(env.JWT_EXPIRES_IN || '7d')
    .sign(secret);
}

export function createAuthRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();

  router.post('/login', async (req, res) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Email hoặc mật khẩu không hợp lệ.' });
      }

      const { email, password } = parsed.data;
      const user = await prisma.user.findUnique({
        where: { email: email.toLowerCase().trim() },
      });

      if (!user) {
        return res.status(401).json({ success: false, error: 'Email hoặc mật khẩu không chính xác.' });
      }

      const isValid = await bcrypt.compare(password, user.passwordHash);
      if (!isValid) {
        return res.status(401).json({ success: false, error: 'Email hoặc mật khẩu không chính xác.' });
      }

      const token = await signUserSession(user, env);
      res.cookie('luk_token', token, getAuthCookieOptions(env));

      return res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
      });
    } catch (err) {
      return handleError(res, req, err, 'Đăng nhập thất bại.');
    }
  });

  router.post('/register', async (req, res) => {
    try {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { email, password, name, phone } = parsed.data;
      const cleanEmail = email.toLowerCase().trim();

      const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (existing) {
        return res.status(400).json({ success: false, error: 'Email này đã được sử dụng.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const user = await prisma.user.create({
        data: {
          email: cleanEmail,
          passwordHash,
          name: name.trim(),
          role: 'USER',
          phone: phone?.trim() || null,
        },
      });

      const token = await signUserSession(user, env);
      res.cookie('luk_token', token, getAuthCookieOptions(env));

      return res.json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
      });
    } catch (err) {
      return handleError(res, req, err, 'Đăng ký thất bại.');
    }
  });

  router.post('/logout', (req, res) => {
    res.clearCookie('luk_token', getClearCookieOptions(env));
    return res.json({ success: true });
  });

  router.get('/me', async (req, res) => {
    try {
      const token = extractAuthToken(req);
      const user = await verifySessionJwt(token, env);
      return res.json({ success: true, user: user || null });
    } catch {
      return res.json({ success: true, user: null });
    }
  });

  return router;
}
