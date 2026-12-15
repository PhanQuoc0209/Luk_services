import express from 'express';
import crypto from 'node:crypto';
import { extractAuthToken, verifySessionJwt } from '../lib/express-auth.mjs';
import { parseCookies, getAuthCookieOptions } from '../lib/cookies.mjs';
import { addToCartSchema, updateCartItemSchema } from '../lib/domain-helpers.mjs';

const CART_COOKIE_NAME = 'luk_cart_session';
const CART_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function getOrGenerateCartSessionId(req) {
  const cookies = parseCookies(req);
  if (cookies[CART_COOKIE_NAME]) {
    return cookies[CART_COOKIE_NAME];
  }
  return `guest_${crypto.randomBytes(12).toString('hex')}`;
}

export async function getOrCreateExpressCart(prisma, req, env = process.env) {
  const token = extractAuthToken(req);
  const user = await verifySessionJwt(token, env);
  const sessionId = getOrGenerateCartSessionId(req);

  const includeItems = {
    items: {
      include: { service: true },
      orderBy: { createdAt: 'desc' },
    },
  };

  if (user) {
    let cart = await prisma.cart.findFirst({
      where: { userId: user.id },
      include: includeItems,
    });

    if (!cart) {
      cart = await prisma.cart.create({
        data: { userId: user.id },
        include: includeItems,
      });
    }

    // Merge guest cart if existed prior to login
    const guestCart = await prisma.cart.findUnique({
      where: { sessionId },
      include: { items: true },
    });

    if (guestCart && guestCart.items.length > 0) {
      for (const item of guestCart.items) {
        const existingInUserCart = cart.items.find((i) => i.serviceId === item.serviceId);
        if (existingInUserCart) {
          await prisma.cartItem.update({
            where: { id: existingInUserCart.id },
            data: { quantity: existingInUserCart.quantity + item.quantity },
          });
        } else {
          await prisma.cartItem.create({
            data: {
              cartId: cart.id,
              serviceId: item.serviceId,
              quantity: item.quantity,
              itemNotes: item.itemNotes,
            },
          });
        }
      }
      await prisma.cart.delete({ where: { id: guestCart.id } });
      cart = await prisma.cart.findUniqueOrThrow({
        where: { id: cart.id },
        include: includeItems,
      });
    }

    return { cart, sessionId, user };
  }

  let cart = await prisma.cart.findUnique({
    where: { sessionId },
    include: includeItems,
  });

  if (!cart) {
    cart = await prisma.cart.create({
      data: { sessionId },
      include: includeItems,
    });
  }

  return { cart, sessionId, user: null };
}

export function createCartRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const { cart, sessionId } = await getOrCreateExpressCart(prisma, req, env);
      res.cookie(CART_COOKIE_NAME, sessionId, getAuthCookieOptions(env, CART_COOKIE_MAX_AGE_MS));
      return res.json({ success: true, cart });
    } catch (err) {
      return handleError(res, req, err, 'Failed to load cart');
    }
  });

  router.post('/', async (req, res) => {
    try {
      const parsed = addToCartSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { serviceId, quantity, itemNotes } = parsed.data;
      const { cart, sessionId } = await getOrCreateExpressCart(prisma, req, env);

      const existingItem = cart.items.find((item) => item.serviceId === serviceId);
      let item;
      if (existingItem) {
        item = await prisma.cartItem.update({
          where: { id: existingItem.id },
          data: {
            quantity: existingItem.quantity + quantity,
            itemNotes: itemNotes ?? existingItem.itemNotes,
          },
          include: { service: true },
        });
      } else {
        item = await prisma.cartItem.create({
          data: {
            cartId: cart.id,
            serviceId,
            quantity: Math.max(1, quantity),
            itemNotes: itemNotes || null,
          },
          include: { service: true },
        });
      }

      res.cookie(CART_COOKIE_NAME, sessionId, getAuthCookieOptions(env, CART_COOKIE_MAX_AGE_MS));
      return res.json({ success: true, item });
    } catch (err) {
      return handleError(res, req, err, 'Failed to add item to cart');
    }
  });

  router.patch('/:itemId', async (req, res) => {
    try {
      const { itemId } = req.params;
      const parsed = updateCartItemSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { cart } = await getOrCreateExpressCart(prisma, req, env);
      const item = cart.items.find((i) => i.id === itemId);
      if (!item) {
        return res.status(404).json({ success: false, error: 'CART_ITEM_NOT_FOUND' });
      }

      if (parsed.data.quantity <= 0) {
        await prisma.cartItem.delete({ where: { id: itemId } });
        return res.json({ success: true, item: null });
      }

      const updated = await prisma.cartItem.update({
        where: { id: itemId },
        data: {
          quantity: parsed.data.quantity,
          itemNotes: parsed.data.itemNotes !== undefined ? parsed.data.itemNotes : item.itemNotes,
        },
        include: { service: true },
      });

      return res.json({ success: true, item: updated });
    } catch (err) {
      return handleError(res, req, err, 'Failed to update cart item');
    }
  });

  router.delete('/:itemId', async (req, res) => {
    try {
      const { itemId } = req.params;
      const { cart } = await getOrCreateExpressCart(prisma, req, env);
      const item = cart.items.find((i) => i.id === itemId);
      if (!item) {
        return res.status(404).json({ success: false, error: 'CART_ITEM_NOT_FOUND' });
      }

      await prisma.cartItem.delete({ where: { id: itemId } });
      return res.json({ success: true, removed: true });
    } catch (err) {
      return handleError(res, req, err, 'Failed to remove cart item');
    }
  });

  return router;
}
