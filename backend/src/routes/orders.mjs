import express from 'express';
import { extractAuthToken, verifySessionJwt, createRequireAuthMiddleware } from '../lib/express-auth.mjs';
import {
  submitPaymentProofSchema,
  submitFeedbackSchema,
  logAudit,
  createNotification,
} from '../lib/domain-helpers.mjs';

export function createOrdersRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware(env);

  // Authenticated user's own orders list (used by /account/orders)
  router.get('/my', requireAuth, async (req, res) => {
    try {
      const orders = await prisma.order.findMany({
        where: {
          OR: [{ userId: req.user.id }, { guestEmail: req.user.email }],
        },
        include: {
          items: true,
          quotes: { orderBy: { createdAt: 'desc' }, take: 1 },
          drafts: { orderBy: { versionNumber: 'desc' }, take: 1 },
        },
        orderBy: { createdAt: 'desc' },
      });
      return res.json({ success: true, orders });
    } catch (err) {
      return handleError(res, req, err, 'Failed to fetch user orders');
    }
  });

  // Public Order Tracking (non-sensitive status & items only — preserved from Phase 1)
  router.get('/track/:orderCode', async (req, res) => {
    try {
      const rawCode = req.params.orderCode;
      const orderCode = typeof rawCode === 'string' ? rawCode.trim() : '';
      if (!orderCode || orderCode.length > 64) {
        return res.status(400).json({ success: false, error: 'Invalid order code' });
      }

      const order = await prisma.order.findUnique({
        where: { orderCode },
        select: {
          orderCode: true,
          status: true,
          quotedPrice: true,
          depositRequired: true,
          requestedDeadline: true,
          createdAt: true,
          updatedAt: true,
          items: {
            select: {
              id: true,
              quantity: true,
              serviceTitleSnapshot: true,
              unitPriceSnapshot: true,
              service: {
                select: {
                  title: true,
                  slug: true,
                  category: true,
                  turnaround: true,
                },
              },
            },
          },
        },
      });

      if (!order) {
        return res.status(404).json({ success: false, error: 'Order not found' });
      }

      return res.json({ success: true, order });
    } catch (err) {
      return handleError(res, req, err, 'Failed to track order');
    }
  });

  // Full Order Detail (preserves existing Next.js GET /api/orders/[orderCode] contract)
  router.get('/:orderCode', async (req, res) => {
    try {
      const { orderCode } = req.params;
      const user = await verifySessionJwt(extractAuthToken(req), env);

      const order = await prisma.order.findUnique({
        where: { orderCode },
        include: {
          items: { include: { service: true } },
          files: true,
          quotes: {
            orderBy: { createdAt: 'desc' },
            include: { admin: { select: { name: true, email: true } } },
          },
          payments: { orderBy: { createdAt: 'desc' } },
          drafts: {
            orderBy: { versionNumber: 'desc' },
            include: { feedbacks: { orderBy: { createdAt: 'asc' } } },
          },
          feedbacks: { orderBy: { createdAt: 'asc' } },
          auditLogs: { orderBy: { createdAt: 'desc' } },
          review: true,
        },
      });

      if (!order) {
        return res.status(404).json({ success: false, error: 'Không tìm thấy đơn hàng' });
      }

      const bankSetting = await prisma.bankSetting.findUnique({ where: { id: 'default' } });

      return res.json({
        success: true,
        order,
        bankSetting,
        currentUserRole: user?.role || 'GUEST',
      });
    } catch (err) {
      return handleError(res, req, err, 'Failed to load order details');
    }
  });

  // Submit Payment Proof (never auto-confirms payment)
  router.post('/:orderCode/payment', async (req, res) => {
    try {
      const { orderCode } = req.params;
      const user = await verifySessionJwt(extractAuthToken(req), env);

      const order = await prisma.order.findUnique({
        where: { orderCode },
        include: { quotes: { orderBy: { createdAt: 'desc' } } },
      });

      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }
      if (!order.quotes[0]) {
        return res.status(400).json({
          success: false,
          error: 'Đơn hàng chưa có báo giá từ Admin, chưa thể thanh toán.',
        });
      }

      const parsed = submitPaymentProofSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const bankSetting = await prisma.bankSetting.findUnique({ where: { id: 'default' } });
      const transferContent = `${bankSetting?.transferNotePrefix || 'LUK'} ${order.orderCode}`;

      const payment = await prisma.payment.create({
        data: {
          orderId: order.id,
          amount: parsed.data.amount,
          paymentType: parsed.data.paymentType,
          paymentStatus: 'PENDING_CONFIRMATION',
          bankName: bankSetting?.bankName || 'MB Bank',
          accountNumber: bankSetting?.accountNumber || '0988888888',
          accountHolder: bankSetting?.accountHolder || 'LUK SERVICES',
          transferContent,
          proofFileName: parsed.data.proofFileName || null,
          proofStoragePath: parsed.data.proofStoragePath || null,
          proofNotes: parsed.data.proofNotes || null,
        },
      });

      if (order.status === 'QUOTED') {
        await prisma.order.update({
          where: { id: order.id },
          data: { status: 'AWAITING_PAYMENT' },
        });
      }

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'PAYMENT',
        entityId: payment.id,
        action: 'PAYMENT_PROOF_SUBMITTED',
        actorId: user?.id || null,
        actorRole: 'CUSTOMER',
        ipAddress: req.ip,
        details: {
          amount: parsed.data.amount,
          paymentType: parsed.data.paymentType,
          proofNotes: parsed.data.proofNotes,
        },
      });

      const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
      if (adminUser) {
        await createNotification(prisma, {
          userId: adminUser.id,
          type: 'PAYMENT_REQUIRED',
          title: `Khách hàng báo đã chuyển khoản đơn #${order.orderCode}`,
          message: `Số tiền: ${parsed.data.amount}₫. Vui lòng đối soát tài khoản và xác nhận.`,
          linkUrl: `/admin/orders/${order.id}`,
        });
      }

      return res.json({ success: true, payment });
    } catch (err) {
      return handleError(res, req, err, 'Failed to submit payment proof');
    }
  });

  // Submit Feedback / Revision Request
  router.post('/:orderCode/feedback', async (req, res) => {
    try {
      const { orderCode } = req.params;
      const user = await verifySessionJwt(extractAuthToken(req), env);

      const order = await prisma.order.findUnique({
        where: { orderCode },
        include: { drafts: { orderBy: { versionNumber: 'desc' } } },
      });

      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }

      const parsed = submitFeedbackSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { draftVersionId, content, revisionRequested } = parsed.data;

      const feedback = await prisma.feedback.create({
        data: {
          orderId: order.id,
          draftVersionId: draftVersionId || null,
          authorRole: user?.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
          authorName: user?.name || order.guestName,
          content,
          revisionRequested,
        },
      });

      if (revisionRequested && order.status !== 'COMPLETED') {
        await prisma.order.update({ where: { id: order.id }, data: { status: 'REVISING' } });
      } else if (order.status === 'DRAFT_DELIVERED') {
        await prisma.order.update({
          where: { id: order.id },
          data: { status: 'AWAITING_FEEDBACK' },
        });
      }

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'FEEDBACK',
        entityId: feedback.id,
        action: revisionRequested ? 'REVISION_REQUESTED' : 'FEEDBACK_SUBMITTED',
        actorId: user?.id || null,
        actorRole: user?.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
        ipAddress: req.ip,
        details: { draftVersionId, revisionRequested, feedbackLength: content.length },
      });

      const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
      if (adminUser) {
        await createNotification(prisma, {
          userId: adminUser.id,
          type: 'FEEDBACK_RECEIVED',
          title: revisionRequested
            ? `Yêu cầu chỉnh sửa mới cho đơn #${order.orderCode}`
            : `Phản hồi mới cho đơn #${order.orderCode}`,
          message: `${order.guestName}: "${content.substring(0, 80)}${content.length > 80 ? '...' : ''}"`,
          linkUrl: `/admin/orders/${order.id}`,
        });
      }

      return res.json({ success: true, feedback });
    } catch (err) {
      return handleError(res, req, err, 'Failed to submit feedback');
    }
  });

  // Submit Verified Review (COMPLETED orders only, single review per order)
  router.post('/:orderCode/review', async (req, res) => {
    try {
      const { orderCode } = req.params;
      const user = await verifySessionJwt(extractAuthToken(req), env);

      const order = await prisma.order.findUnique({
        where: { orderCode },
        include: { items: true, review: true },
      });

      if (!order) {
        return res.status(404).json({ success: false, error: 'Không tìm thấy đơn hàng.' });
      }

      const body = req.body || {};
      const token = body.trackingToken || req.query.token;
      const isOwner = Boolean(user && order.userId === user.id);
      const isAdmin = Boolean(user && user.role === 'ADMIN');
      const hasValidToken = Boolean(token && token === order.trackingToken);
      const isMatchingGuest = Boolean(
        !user && body.guestEmail && String(body.guestEmail).toLowerCase() === order.guestEmail.toLowerCase()
      );

      if (!isOwner && !isAdmin && !hasValidToken && !isMatchingGuest) {
        return res.status(403).json({ success: false, error: 'Bạn không có quyền đánh giá đơn hàng này.' });
      }

      if (order.status !== 'COMPLETED') {
        return res.status(400).json({
          success: false,
          error: 'Chỉ có thể đánh giá đơn hàng khi đã hoàn thành và nhận bàn giao sản phẩm cuối cùng.',
        });
      }

      if (order.review) {
        return res.status(400).json({
          success: false,
          error: 'Đơn hàng này đã được gửi đánh giá trước đó. Mỗi đơn hàng chỉ được gửi 1 lần đánh giá.',
        });
      }

      const rating = Number(body.rating);
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';

      if (!rating || rating < 1 || rating > 5) {
        return res.status(400).json({ success: false, error: 'Vui lòng chọn mức đánh giá từ 1 đến 5 sao.' });
      }
      if (!comment || comment.length < 5) {
        return res.status(400).json({ success: false, error: 'Vui lòng nhập nhận xét chi tiết (tối thiểu 5 ký tự).' });
      }

      const review = await prisma.review.create({
        data: {
          orderId: order.id,
          serviceId: order.items[0]?.serviceId || null,
          userId: user?.id || null,
          authorName: user?.name || order.guestName || 'Khách hàng LUK',
          rating,
          comment,
          isDemo: false,
        },
      });

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'ORDER',
        entityId: order.orderCode,
        action: 'CUSTOMER_REVIEW_SUBMITTED',
        actorId: user?.id || null,
        actorRole: 'CUSTOMER',
        ipAddress: req.ip,
        details: { rating, commentLength: comment.length },
      });

      return res.json({ success: true, message: 'Cảm ơn bạn đã gửi đánh giá dịch vụ!', review });
    } catch (err) {
      return handleError(res, req, err, 'Failed to submit review');
    }
  });

  return router;
}
