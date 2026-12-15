import express from 'express';
import { extractAuthToken, verifySessionJwt, createRequireAuthMiddleware } from '../lib/express-auth.mjs';

export function createNotificationsRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware(env);

  router.get('/', async (req, res) => {
    try {
      const user = await verifySessionJwt(extractAuthToken(req), env);
      if (!user) {
        return res.json({ success: true, notifications: [], unreadCount: 0 });
      }

      const notifications = await prisma.notification.findMany({
        where: {
          OR: [{ userId: user.id }, { guestEmail: user.email }],
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      const unreadCount = notifications.filter((n) => !n.isRead).length;
      return res.json({ success: true, notifications, unreadCount });
    } catch (err) {
      return handleError(res, req, err, 'Failed to load notifications');
    }
  });

  router.patch('/:id/read', requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await prisma.notification.findUnique({ where: { id } });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Notification not found' });
      }
      const isOwner = existing.userId === req.user.id || existing.guestEmail === req.user.email;
      if (!isOwner && req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, error: 'Access denied' });
      }

      await prisma.notification.update({ where: { id }, data: { isRead: true } });
      return res.json({ success: true });
    } catch (err) {
      return handleError(res, req, err, 'Failed to mark notification as read');
    }
  });

  return router;
}
