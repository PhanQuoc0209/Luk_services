import express from 'express';
import { SignJWT } from 'jose';
import { getExpressJwtSecretKey } from '../lib/express-auth.mjs';
import { getOrCreateExpressCart } from './cart.mjs';
import { checkoutSchema, logAudit, createNotification } from '../lib/domain-helpers.mjs';

function generateOrderCode() {
  const dateStr = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  return `LUK-${dateStr}-${randomSuffix}`;
}

/**
 * Signs a short-lived, strictly scoped guest checkout upload token.
 * Grants ONLY ORDER_ATTACHMENT upload for the specific active cart session (10 min TTL).
 * Cannot access ADMIN routes, user accounts, or other orders.
 */
async function signGuestCheckoutUploadToken({ cartId, sessionId }, env = process.env) {
  const secret = getExpressJwtSecretKey(env);
  return new SignJWT({
    typ: 'guest_checkout_upload',
    cartId,
    sessionId,
    allowedCategory: 'ORDER_ATTACHMENT',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(secret);
}

export function createCheckoutRouter({ prisma, env = process.env, handleError }) {
  const router = express.Router();

  /**
   * Issues a short-lived scoped upload token for guest checkout (requires non-empty active cart).
   * POST /api/checkout/guest-upload-token
   */
  router.post('/guest-upload-token', async (req, res) => {
    try {
      const { cart, sessionId } = await getOrCreateExpressCart(prisma, req, env);
      if (!cart || cart.items.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Giỏ hàng đang trống — không thể cấp phiên tải file.',
        });
      }

      const guestUploadToken = await signGuestCheckoutUploadToken(
        { cartId: cart.id, sessionId },
        env
      );

      return res.json({
        success: true,
        guestUploadToken,
        allowedCategory: 'ORDER_ATTACHMENT',
        expiresInSeconds: 600,
      });
    } catch (err) {
      return handleError(res, req, err, 'Failed to issue guest upload session');
    }
  });

  /**
   * Creates an order from the active cart (authenticated or guest) inside a Prisma transaction.
   * POST /api/checkout
   */
  router.post('/', async (req, res) => {
    try {
      const { cart, user } = await getOrCreateExpressCart(prisma, req, env);
      if (!cart || cart.items.length === 0) {
        return res.status(400).json({ success: false, error: 'Giỏ hàng của bạn đang trống.' });
      }

      const parsed = checkoutSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.format() });
      }

      const {
        guestName,
        guestEmail,
        guestPhone,
        requestedDeadline,
        generalNotes,
        itemDetails,
      } = parsed.data;

      const orderCode = generateOrderCode();

      const orderItemsData = cart.items.map((cartItem) => {
        const customDetail = itemDetails.find((d) => d.serviceId === cartItem.serviceId);
        return {
          serviceId: cartItem.serviceId,
          serviceTitleSnapshot: cartItem.service.title,
          unitPriceSnapshot: cartItem.service.startingPrice,
          quantity: cartItem.quantity,
          itemNotes: customDetail?.itemNotes || cartItem.itemNotes || null,
        };
      });

      const order = await prisma.$transaction(async (tx) => {
        const createdOrder = await tx.order.create({
          data: {
            orderCode,
            userId: user?.id || null,
            guestName,
            guestEmail,
            guestPhone,
            status: 'PENDING_REVIEW',
            requestedDeadline: requestedDeadline ? new Date(requestedDeadline) : null,
            generalNotes: generalNotes || null,
            items: { create: orderItemsData },
          },
          include: { items: true },
        });

        for (const detail of itemDetails) {
          if (detail.uploadedFiles && detail.uploadedFiles.length > 0) {
            const matchingOrderItem = createdOrder.items.find(
              (i) => i.serviceId === detail.serviceId
            );
            for (const f of detail.uploadedFiles) {
              await tx.orderFile.create({
                data: {
                  orderId: createdOrder.id,
                  orderItemId: matchingOrderItem?.id || null,
                  fileName: f.fileName,
                  originalName: f.originalName,
                  fileSize: f.fileSize,
                  mimeType: f.mimeType,
                  storagePath: f.storagePath,
                  uploadedByRole: 'CUSTOMER',
                },
              });
            }
          }
        }

        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        return createdOrder;
      });

      await logAudit(prisma, {
        orderId: order.id,
        entityType: 'ORDER',
        entityId: order.orderCode,
        action: 'ORDER_CREATED',
        actorId: user?.id || null,
        actorRole: 'CUSTOMER',
        ipAddress: req.ip,
        details: { itemCount: order.items.length, guestEmail, requestedDeadline },
      });

      await createNotification(prisma, {
        userId: user?.id || null,
        guestEmail,
        type: 'ORDER_RECEIVED',
        title: `Đã tiếp nhận đơn hàng #${order.orderCode}`,
        message: 'LUK Services đã nhận được hồ sơ yêu cầu dịch vụ của bạn. Admin sẽ xem xét và gửi báo giá sớm nhất.',
        linkUrl: `/orders/${order.orderCode}`,
      });

      const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
      if (adminUser) {
        await createNotification(prisma, {
          userId: adminUser.id,
          type: 'ORDER_RECEIVED',
          title: `Đơn hàng mới #${order.orderCode} từ ${guestName}`,
          message: `Có ${order.items.length} dịch vụ cần kiểm tra hồ sơ và báo giá.`,
          linkUrl: `/admin/orders/${order.id}`,
        });
      }

      return res.json({
        success: true,
        order: {
          id: order.id,
          orderCode: order.orderCode,
          trackingToken: order.trackingToken,
          status: order.status,
        },
      });
    } catch (err) {
      return handleError(res, req, err, 'Failed to create order');
    }
  });

  return router;
}
