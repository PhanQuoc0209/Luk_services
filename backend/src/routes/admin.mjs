import express from 'express';
import { createRequireAuthMiddleware } from '../lib/express-auth.mjs';
import {
  containsInsensitive,
  createQuoteSchema,
  confirmPaymentSchema,
  createDraftSchema,
  orderStatusSchema,
  updateBankSettingSchema,
  formatVND,
  logAudit,
  createNotification,
} from '../lib/domain-helpers.mjs';

function requireAdminRole(req, res, next) {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({
      success: false,
      error: 'Yêu cầu quyền Quản trị viên (Admin).',
    });
  }
  return next();
}

export function createAdminRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware(env);

  // Protect ALL admin routes with authentication + ADMIN role check
  router.use(requireAuth, requireAdminRole);

  // 1. Admin Dashboard Overview
  router.get('/overview', async (req, res) => {
    try {
      const [
        totalOrders,
        pendingReviewOrders,
        quotedOrders,
        inProgressOrders,
        completedOrders,
        payments,
        recentOrders,
      ] = await Promise.all([
        prisma.order.count(),
        prisma.order.count({ where: { status: 'PENDING_REVIEW' } }),
        prisma.order.count({ where: { status: { in: ['QUOTED', 'AWAITING_PAYMENT'] } } }),
        prisma.order.count({
          where: {
            status: {
              in: [
                'PAYMENT_CONFIRMED',
                'IN_PROGRESS',
                'DRAFT_DELIVERED',
                'AWAITING_FEEDBACK',
                'REVISING',
              ],
            },
          },
        }),
        prisma.order.count({ where: { status: 'COMPLETED' } }),
        prisma.payment.findMany({ where: { paymentStatus: 'CONFIRMED' } }),
        prisma.order.findMany({
          orderBy: { createdAt: 'desc' },
          take: 6,
          include: {
            items: true,
            quotes: { orderBy: { createdAt: 'desc' }, take: 1 },
            payments: { orderBy: { createdAt: 'desc' }, take: 1 },
          },
        }),
      ]);

      const totalRevenue = payments.reduce((sum, p) => sum + p.amount, 0);

      return res.json({
        success: true,
        stats: {
          totalOrders,
          pendingReviewOrders,
          quotedOrders,
          inProgressOrders,
          completedOrders,
          totalRevenue,
        },
        recentOrders,
      });
    } catch (err) {
      return handleError(res, req, err, 'Failed to load admin overview');
    }
  });

  // 2. Admin Orders List
  router.get('/orders', async (req, res) => {
    try {
      const { status, q } = req.query;
      const where = {};

      if (status && typeof status === 'string' && status !== 'ALL') {
        where.status = status;
      }
      if (q && typeof q === 'string' && q.trim()) {
        const term = q.trim();
        where.OR = [
          { orderCode: containsInsensitive(term, env) },
          { guestName: containsInsensitive(term, env) },
          { guestEmail: containsInsensitive(term, env) },
          { guestPhone: containsInsensitive(term, env) },
        ];
      }

      const orders = await prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          items: true,
          quotes: { orderBy: { createdAt: 'desc' }, take: 1 },
          payments: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      });

      return res.json({ success: true, orders });
    } catch (err) {
      return handleError(res, req, err, 'Failed to fetch admin orders');
    }
  });

  // 3. Admin Order Detail
  router.get('/orders/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const [order, bankSetting] = await Promise.all([
        prisma.order.findUnique({
          where: { id },
          include: {
            items: true,
            files: true,
            quotes: { orderBy: { createdAt: 'desc' } },
            payments: { orderBy: { createdAt: 'desc' } },
            drafts: {
              orderBy: { versionNumber: 'desc' },
              include: { feedbacks: { orderBy: { createdAt: 'asc' } } },
            },
            feedbacks: { orderBy: { createdAt: 'asc' } },
            auditLogs: { orderBy: { createdAt: 'desc' }, take: 20 },
          },
        }),
        prisma.bankSetting.findUnique({ where: { id: 'default' } }),
      ]);

      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }

      return res.json({ success: true, order, bankSetting });
    } catch (err) {
      return handleError(res, req, err, 'Failed to fetch order detail');
    }
  });

  // 4. Issue Quote
  router.post('/orders/:id/quote', async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = createQuoteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { totalPrice, depositAmount, confirmedDeadline, paymentNotes } = parsed.data;
      const order = await prisma.order.findUnique({ where: { id } });
      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }

      const [quote, updatedOrder] = await prisma.$transaction([
        prisma.quote.create({
          data: {
            orderId: order.id,
            totalPrice,
            depositAmount,
            confirmedDeadline: new Date(confirmedDeadline),
            paymentNotes: paymentNotes || null,
            status: 'SENT',
            createdByAdminId: req.user.id,
          },
        }),
        prisma.order.update({
          where: { id: order.id },
          data: {
            status: 'QUOTED',
            quotedPrice: totalPrice,
            depositRequired: depositAmount > 0 ? depositAmount : null,
          },
        }),
      ]);

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'QUOTE',
        entityId: quote.id,
        action: 'QUOTE_ISSUED',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { totalPrice, depositAmount, confirmedDeadline, paymentNotes },
      });

      await createNotification(prisma, {
        userId: order.userId,
        guestEmail: order.guestEmail,
        type: 'QUOTE_ISSUED',
        title: `Báo giá chính thức cho đơn #${order.orderCode}: ${formatVND(totalPrice)}`,
        message: `Admin đã gửi báo giá chính thức: ${formatVND(totalPrice)}.`,
        linkUrl: `/orders/${order.orderCode}`,
      });

      return res.json({ success: true, quote, order: updatedOrder });
    } catch (err) {
      return handleError(res, req, err, 'Failed to issue quote');
    }
  });

  // 5. Confirm / Reject Payment
  router.post('/orders/:id/payment/confirm', async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = confirmPaymentSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { paymentId, confirmed, adminNotes } = parsed.data;
      const [order, payment] = await Promise.all([
        prisma.order.findUnique({ where: { id } }),
        prisma.payment.findUnique({ where: { id: paymentId } }),
      ]);

      if (!order) return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      if (!payment || payment.orderId !== order.id) {
        return res.status(404).json({ success: false, error: 'Bản ghi thanh toán không tồn tại' });
      }

      const newPaymentStatus = confirmed ? 'CONFIRMED' : 'REJECTED';
      const updatedPayment = await prisma.payment.update({
        where: { id: paymentId },
        data: {
          paymentStatus: newPaymentStatus,
          confirmedAt: confirmed ? new Date() : null,
          confirmedByUserId: confirmed ? req.user.id : null,
          adminNotes: adminNotes || null,
        },
      });

      let newOrderStatus = order.status;
      if (confirmed) {
        newOrderStatus = 'PAYMENT_CONFIRMED';
        await prisma.order.update({ where: { id: order.id }, data: { status: newOrderStatus } });
      }

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'PAYMENT',
        entityId: payment.id,
        action: confirmed ? 'CONFIRM_PAYMENT_MANUAL' : 'REJECT_PAYMENT',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { paymentId: payment.id, amount: payment.amount, confirmed, adminNotes },
      });

      if (confirmed) {
        await createNotification(prisma, {
          userId: order.userId,
          guestEmail: order.guestEmail,
          type: 'PAYMENT_CONFIRMED',
          title: `Đã xác nhận thanh toán đơn #${order.orderCode} (${formatVND(payment.amount)})`,
          message: 'Admin đã đối soát tài khoản và xác nhận thanh toán thành công.',
          linkUrl: `/orders/${order.orderCode}`,
        });
      }

      return res.json({ success: true, payment: updatedPayment, orderStatus: newOrderStatus });
    } catch (err) {
      return handleError(res, req, err, 'Failed to confirm payment');
    }
  });

  // 6. Upload / Deliver Draft or Final Version
  router.post('/orders/:id/draft', async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = createDraftSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const {
        versionNumber,
        versionType,
        title,
        notes,
        previewUrl,
        canDownload,
        isFinal,
        uploadedFile,
      } = parsed.data;

      const order = await prisma.order.findUnique({ where: { id } });
      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }

      const isDeliverFinal = isFinal || versionType === 'FINAL';
      const newOrderStatus = isDeliverFinal ? 'COMPLETED' : 'DRAFT_DELIVERED';

      const [draft] = await prisma.$transaction([
        prisma.draftVersion.create({
          data: {
            orderId: order.id,
            versionNumber,
            versionType,
            title,
            notes: notes || null,
            previewUrl: previewUrl || null,
            fileName: uploadedFile?.fileName || null,
            fileSize: uploadedFile?.fileSize || null,
            mimeType: uploadedFile?.mimeType || null,
            storagePath: uploadedFile?.storagePath || null,
            canDownload,
            isFinal: isDeliverFinal,
            createdByAdminId: req.user.id,
          },
        }),
        prisma.order.update({ where: { id: order.id }, data: { status: newOrderStatus } }),
      ]);

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'DRAFT',
        entityId: draft.id,
        action: isDeliverFinal ? 'DELIVER_FINAL_VERSION' : 'UPLOAD_DRAFT_VERSION',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { versionNumber, versionType, isFinal: isDeliverFinal, canDownload, title },
      });

      await createNotification(prisma, {
        userId: order.userId,
        guestEmail: order.guestEmail,
        type: isDeliverFinal ? 'ORDER_COMPLETED' : 'DRAFT_DELIVERED',
        title: isDeliverFinal
          ? `Đã bàn giao bản hoàn thiện cho đơn #${order.orderCode}`
          : `Bản thảo v${versionNumber} sẵn sàng cho đơn #${order.orderCode}`,
        message: title,
        linkUrl: `/orders/${order.orderCode}`,
      });

      return res.json({ success: true, draft, orderStatus: newOrderStatus });
    } catch (err) {
      return handleError(res, req, err, 'Failed to create draft version');
    }
  });

  // 7. Update Order Status
  router.patch('/orders/:id/status', async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = orderStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const { status, notes } = parsed.data;
      const order = await prisma.order.findUnique({ where: { id } });
      if (!order) {
        return res.status(404).json({ success: false, error: 'Đơn hàng không tồn tại' });
      }

      const updated = await prisma.order.update({ where: { id }, data: { status } });

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'ORDER',
        entityId: order.orderCode,
        action: 'UPDATE_STATUS',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { from: order.status, to: status, notes },
      });

      await createNotification(prisma, {
        userId: order.userId,
        guestEmail: order.guestEmail,
        type: status === 'COMPLETED' ? 'ORDER_COMPLETED' : 'ORDER_RECEIVED',
        title: `Cập nhật tiến độ đơn #${order.orderCode}: ${status}`,
        message: notes || `Đơn hàng đã chuyển sang trạng thái "${status}".`,
        linkUrl: `/orders/${order.orderCode}`,
      });

      return res.json({ success: true, order: updated });
    } catch (err) {
      return handleError(res, req, err, 'Failed to update order status');
    }
  });

  // 8. Admin Services CRUD
  router.get('/services', async (req, res) => {
    try {
      const { category, q } = req.query;
      const where = {};
      if (category && typeof category === 'string' && category !== 'ALL') {
        where.category = category;
      }
      if (q && typeof q === 'string' && q.trim()) {
        const term = q.trim();
        where.OR = [
          { title: containsInsensitive(term, env) },
          { shortDescription: containsInsensitive(term, env) },
        ];
      }

      const services = await prisma.service.findMany({
        where,
        orderBy: { sortOrder: 'asc' },
        include: { _count: { select: { orderItems: true, reviews: true } } },
      });

      return res.json({ success: true, services });
    } catch (err) {
      return handleError(res, req, err, 'Failed to fetch admin services');
    }
  });

  router.post('/services', async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.title || !body.slug || !body.category) {
        return res.status(400).json({ success: false, error: 'Thiếu thông tin bắt buộc (title, slug, category).' });
      }
      const existing = await prisma.service.findUnique({ where: { slug: body.slug } });
      if (existing) {
        return res.status(400).json({ success: false, error: 'Đường dẫn (slug) dịch vụ này đã tồn tại.' });
      }

      const service = await prisma.service.create({
        data: {
          title: String(body.title).trim(),
          slug: String(body.slug).trim().toLowerCase(),
          shortDescription: String(body.shortDescription || '').trim(),
          description: String(body.description || body.shortDescription || '').trim(),
          category: String(body.category),
          startingPrice: Number(body.startingPrice) || 0,
          turnaround: String(body.turnaround || '24-48 giờ').trim(),
          deliveryFormat: String(body.deliveryFormat || 'File kỹ thuật số').trim(),
          imageUrl: String(body.imageUrl || '/images/services/edit-video-project-nhom.jpg').trim(),
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
          isFeatured: Boolean(body.isFeatured),
          isPopular: Boolean(body.isPopular),
          tags: body.tags ? String(body.tags) : null,
          isDemo: false,
        },
      });

      await logAudit(prisma, {
        entityType: 'ORDER',
        entityId: service.id,
        action: 'ADMIN_CREATE_SERVICE',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { title: service.title, slug: service.slug },
      });

      return res.status(201).json({ success: true, service });
    } catch (err) {
      return handleError(res, req, err, 'Failed to create service');
    }
  });

  router.put('/services/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const body = req.body || {};

      const service = await prisma.service.update({
        where: { id },
        data: {
          title: body.title !== undefined ? String(body.title).trim() : undefined,
          shortDescription: body.shortDescription !== undefined ? String(body.shortDescription).trim() : undefined,
          description: body.description !== undefined ? String(body.description).trim() : undefined,
          category: body.category !== undefined ? String(body.category) : undefined,
          startingPrice: body.startingPrice !== undefined ? Number(body.startingPrice) : undefined,
          turnaround: body.turnaround !== undefined ? String(body.turnaround).trim() : undefined,
          deliveryFormat: body.deliveryFormat !== undefined ? String(body.deliveryFormat).trim() : undefined,
          imageUrl: body.imageUrl !== undefined ? String(body.imageUrl).trim() : undefined,
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : undefined,
          isFeatured: body.isFeatured !== undefined ? Boolean(body.isFeatured) : undefined,
          isPopular: body.isPopular !== undefined ? Boolean(body.isPopular) : undefined,
          tags: body.tags !== undefined ? body.tags : undefined,
        },
      });

      await logAudit(prisma, {
        entityType: 'ORDER',
        entityId: service.id,
        action: 'ADMIN_UPDATE_SERVICE',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { title: service.title, isActive: service.isActive },
      });

      return res.json({ success: true, service });
    } catch (err) {
      return handleError(res, req, err, 'Failed to update service');
    }
  });

  router.delete('/services/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const orderCount = await prisma.orderItem.count({ where: { serviceId: id } });
      if (orderCount > 0) {
        const service = await prisma.service.update({
          where: { id },
          data: { isActive: false },
        });
        await logAudit(prisma, {
          entityType: 'ORDER',
          entityId: id,
          action: 'ADMIN_DEACTIVATE_SERVICE',
          actorId: req.user.id,
          actorRole: 'ADMIN',
          ipAddress: req.ip,
          details: { reason: 'Has order items, deactivated instead of hard deleted' },
        });
        return res.json({
          success: true,
          message: 'Dịch vụ đã có đơn hàng trong lịch sử nên được chuyển sang trạng thái Ngừng kinh doanh.',
          service,
        });
      }

      const service = await prisma.service.delete({ where: { id } });
      await logAudit(prisma, {
        entityType: 'ORDER',
        entityId: id,
        action: 'ADMIN_DELETE_SERVICE',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { title: service.title },
      });

      return res.json({ success: true, message: 'Đã xóa dịch vụ thành công.' });
    } catch (err) {
      return handleError(res, req, err, 'Failed to delete service');
    }
  });

  // 9. Admin Bank Settings
  router.get('/settings', async (req, res) => {
    try {
      const setting = await prisma.bankSetting.findUnique({ where: { id: 'default' } });
      return res.json({ success: true, setting });
    } catch (err) {
      return handleError(res, req, err, 'Failed to fetch bank settings');
    }
  });

  router.put('/settings', async (req, res) => {
    try {
      const parsed = updateBankSettingSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const d = parsed.data;
      const setting = await prisma.bankSetting.upsert({
        where: { id: 'default' },
        update: {
          bankName: d.bankName,
          bankCode: d.bankCode,
          accountNumber: d.accountNumber,
          accountHolder: d.accountHolder,
          branch: d.branch || null,
          isDepositAllowed: d.isDepositAllowed,
          defaultDepositPercent: d.defaultDepositPercent,
        },
        create: {
          id: 'default',
          bankName: d.bankName,
          bankCode: d.bankCode,
          accountNumber: d.accountNumber,
          accountHolder: d.accountHolder,
          branch: d.branch || null,
          isDepositAllowed: d.isDepositAllowed,
          defaultDepositPercent: d.defaultDepositPercent,
        },
      });

      await logAudit(prisma, {
        entityType: 'SETTINGS',
        entityId: 'bank_config',
        action: 'UPDATE_BANK_SETTINGS',
        actorId: req.user.id,
        actorRole: 'ADMIN',
        ipAddress: req.ip,
        details: { bankName: d.bankName, bankCode: d.bankCode },
      });

      return res.json({ success: true, setting });
    } catch (err) {
      return handleError(res, req, err, 'Failed to update bank settings');
    }
  });

  return router;
}
