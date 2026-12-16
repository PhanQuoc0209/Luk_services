import express from 'express';
import path from 'node:path';
import {
  validateUploadRequest,
  generateSafeObjectKey,
  validateObjectKey,
  UPLOAD_CATEGORIES,
} from '../lib/upload-policy.mjs';
import {
  createRequireAuthMiddleware,
  extractAuthToken,
  verifySessionJwt,
  verifyGuestCheckoutUploadToken,
  signUploadTicket,
  verifyUploadTicket,
} from '../lib/express-auth.mjs';

/**
 * Checks whether an authenticated user owns or has admin access to an order.
 */
async function verifyOrderOwnership(prisma, orderId, user) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, userId: true, orderCode: true },
  });
  if (!order) {
    return { ok: false, status: 404, error: 'Order not found.' };
  }
  const isAdmin = user.role === 'ADMIN';
  const isOwner = Boolean(order.userId && order.userId === user.id);
  if (!isAdmin && !isOwner) {
    return { ok: false, status: 403, error: 'You do not have permission to access this order.' };
  }
  return { ok: true, order };
}

/**
 * Builds the Express Router for direct-to-GCS (and local dev) Signed URL uploads.
 * Accepts injectable storageProvider, prisma, and env for clean unit & integration testing.
 */
export function createUploadsRouter({
  prisma,
  storageProvider,
  env = process.env,
  logger = () => {},
}) {
  const router = express.Router();
  const requireAuth = createRequireAuthMiddleware(env);
  // Allows either authenticated USER/ADMIN OR a strictly scoped guest_checkout_upload token
  const requireAuthOrGuestCheckout = async (req, res, next) => {
    const sessionToken = extractAuthToken(req);
    const user = await verifySessionJwt(sessionToken, env);
    if (user) {
      req.user = user;
      return next();
    }
    const guestHeader = req.headers?.['x-guest-upload-token'];
    const guestToken = typeof guestHeader === 'string' && guestHeader.trim() ? guestHeader.trim() : sessionToken;
    const guest = await verifyGuestCheckoutUploadToken(guestToken, env);
    if (guest) {
      req.user = guest;
      return next();
    }
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  };
  // In-process anti-replay set supplemented by DB storagePath uniqueness checks
  const finalizedKeys = new Set();

  /**
   * 1. Request a short-lived Signed Upload URL (V4)
   * POST /api/uploads/signed-url
   */
  router.post('/signed-url', requireAuthOrGuestCheckout, async (req, res) => {
    try {
      const { category, fileName, mimeType, fileSize, orderId, orderItemId } = req.body || {};

      // Enforce strict guest checkout scope: ORDER_ATTACHMENT only, no arbitrary orderId access
      const isGuestCheckout = req.user.role === 'GUEST_CHECKOUT';
      if (isGuestCheckout && (category !== 'ORDER_ATTACHMENT' || orderId)) {
        return res.status(403).json({
          success: false,
          error: 'Guest checkout upload token is strictly limited to ORDER_ATTACHMENT without orderId.',
        });
      }

      // Reject any attempt by client to specify an arbitrary objectKey
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'objectKey')) {
        return res.status(400).json({
          success: false,
          error: 'Clients may not specify objectKey directly.',
        });
      }

      // 1. Validate category, role, MIME allowlist, extension match, and per-category size limit
      let validated;
      try {
        validated = validateUploadRequest({
          category,
          userRole: isGuestCheckout ? 'USER' : req.user.role,
          fileName,
          mimeType,
          fileSize,
        });
      } catch (validationErr) {
        const msg = validationErr.message || 'Invalid upload metadata.';
        const status = msg.startsWith('FORBIDDEN_CATEGORY') ? 403 : 400;
        return res.status(status).json({ success: false, error: msg });
      }

      // 2. Verify order ownership when orderId is provided (required for DRAFT_DELIVERABLE / PAYMENT_PROOF)
      let scopeId = req.user.id;
      if (category === 'DRAFT_DELIVERABLE' || category === 'PAYMENT_PROOF') {
        if (!orderId || typeof orderId !== 'string') {
          return res.status(400).json({
            success: false,
            error: `orderId is required for ${category} uploads.`,
          });
        }
      }

      if (orderId) {
        const access = await verifyOrderOwnership(prisma, orderId, req.user);
        if (!access.ok) {
          return res.status(access.status).json({ success: false, error: access.error });
        }
        scopeId = access.order.id;
      }

      // 3. Generate immutable server-side object key
      const objectKey = generateSafeObjectKey({
        category,
        scopeId,
        extension: validated.extension,
      });

      // 4. Generate V4 signed upload URL (never log signed URL or ticket!)
      const signed = await storageProvider.createSignedUploadUrl({
        objectKey,
        contentType: validated.mimeType,
        maxBytes: validated.policy.maxBytes,
      });

      // 5. Issue signed upload ticket binding finalize to requester & expected metadata
      const ticketTtl = Math.min(900, (signed.ttlSeconds || 300) + 120);
      const uploadToken = await signUploadTicket(
        {
          sub: req.user.id,
          role: req.user.role,
          objectKey,
          category,
          originalName: validated.originalName,
          expectedMimeType: validated.mimeType,
          maxBytes: validated.policy.maxBytes,
          orderId: orderId || null,
          orderItemId: orderItemId || null,
        },
        ticketTtl,
        env
      );

      logger('INFO', 'Issued upload signed URL', {
        provider: signed.provider,
        category,
        actorId: req.user.id,
        actorRole: req.user.role,
        objectKey,
        ttlSeconds: signed.ttlSeconds,
      });

      return res.status(200).json({
        success: true,
        provider: signed.provider,
        uploadUrl: signed.uploadUrl,
        method: signed.method,
        objectKey,
        expiresAt: signed.expiresAt,
        requiredHeaders: signed.requiredHeaders,
        uploadToken,
      });
    } catch (err) {
      logger('ERROR', 'Failed to generate signed upload URL', {
        errorName: err?.name || 'Error',
      });
      return res.status(500).json({
        success: false,
        error: 'Failed to prepare upload URL.',
      });
    }
  });

  /**
   * 2. Verify & Finalize Uploaded Object
   * POST /api/uploads/finalize
   */
  router.post('/finalize', requireAuthOrGuestCheckout, async (req, res) => {
    try {
      const { objectKey, uploadToken, persistToOrder = false } = req.body || {};

      if (!validateObjectKey(objectKey)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid objectKey format.',
        });
      }

      // 1. Verify upload ticket & requester binding
      const ticket = await verifyUploadTicket(uploadToken, env);
      if (!ticket) {
        return res.status(400).json({
          success: false,
          error: 'Invalid or expired uploadToken.',
        });
      }

      if (ticket.sub !== req.user.id || ticket.objectKey !== objectKey) {
        return res.status(403).json({
          success: false,
          error: 'Upload ticket does not match authenticated user or objectKey.',
        });
      }

      // 2. Duplicate finalize / replay protection (in-memory + DB check)
      if (finalizedKeys.has(objectKey)) {
        return res.status(409).json({
          success: false,
          error: 'This upload has already been finalized.',
        });
      }

      const [existingOrderFile, existingDraft] = await Promise.all([
        prisma.orderFile.findFirst({ where: { storagePath: objectKey }, select: { id: true } }),
        prisma.draftVersion.findFirst({ where: { storagePath: objectKey }, select: { id: true } }),
      ]);
      if (existingOrderFile || existingDraft) {
        finalizedKeys.add(objectKey);
        return res.status(409).json({
          success: false,
          error: 'This upload has already been finalized.',
        });
      }

      // 3. Re-verify order ownership if scoped to an order
      if (ticket.orderId) {
        const access = await verifyOrderOwnership(prisma, String(ticket.orderId), req.user);
        if (!access.ok) {
          return res.status(access.status).json({ success: false, error: access.error });
        }
      }

      // 4. Verify actual stored object metadata directly from GCS / Local storage
      const metadata = await storageProvider.getObjectMetadata(objectKey);
      if (!metadata.exists) {
        return res.status(404).json({
          success: false,
          error: 'Uploaded object not found in storage.',
        });
      }

      const policy = UPLOAD_CATEGORIES[String(ticket.category)];
      const maxBytes = policy ? policy.maxBytes : Number(ticket.maxBytes || 0);
      const actualSize = Number(metadata.size || 0);
      const actualMime = (metadata.contentType || '').split(';')[0].trim().toLowerCase();

      const rejectAndCleanup = async (reasonMessage) => {
        try {
          await storageProvider.deleteObject(objectKey);
        } catch (cleanupErr) {
          logger('ERROR', 'Failed to delete rejected upload object during finalize cleanup', {
            provider: storageProvider.providerName,
            objectKey,
            errorName: cleanupErr?.name || 'Error',
          });
          return res.status(500).json({
            success: false,
            error: `${reasonMessage} Automatic storage cleanup failed and requires manual cleanup.`,
            cleanupFailed: true,
          });
        }
        return res.status(400).json({
          success: false,
          error: reasonMessage,
        });
      };

      if (metadata.metadataInvalid) {
        return rejectAndCleanup('Uploaded object metadata is incomplete or invalid and has been rejected.');
      }

      if (actualSize <= 0 || actualSize > maxBytes) {
        return rejectAndCleanup('Uploaded object size violates policy limits and has been rejected.');
      }

      if (
        !actualMime ||
        actualMime !== String(ticket.expectedMimeType) ||
        (policy && !policy.allowedMimeTypes.has(actualMime))
      ) {
        return rejectAndCleanup('Uploaded object content type does not match policy and has been rejected.');
      }

      // 5. Mark finalized and optionally persist OrderFile record
      finalizedKeys.add(objectKey);

      const storedFileName = path.posix.basename(objectKey);
      let persistedRecord = null;

      if (persistToOrder && ticket.orderId && ticket.category === 'ORDER_ATTACHMENT') {
        persistedRecord = await prisma.orderFile.create({
          data: {
            orderId: String(ticket.orderId),
            orderItemId: ticket.orderItemId ? String(ticket.orderItemId) : null,
            fileName: storedFileName,
            originalName: String(ticket.originalName || storedFileName),
            fileSize: actualSize,
            mimeType: actualMime,
            storagePath: objectKey,
            uploadedByRole: req.user.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
          },
        });
      }

      logger('INFO', 'Finalized upload object', {
        provider: storageProvider.providerName,
        category: ticket.category,
        actorId: req.user.id,
        objectKey,
        fileSize: actualSize,
        persistedOrderFileId: persistedRecord?.id || null,
      });

      return res.status(200).json({
        success: true,
        file: {
          id: persistedRecord?.id || null,
          fileName: storedFileName,
          originalName: String(ticket.originalName || storedFileName),
          fileSize: actualSize,
          mimeType: actualMime,
          storagePath: objectKey,
          provider: storageProvider.providerName,
        },
      });
    } catch (err) {
      logger('ERROR', 'Failed to finalize upload', {
        errorName: err?.name || 'Error',
      });
      return res.status(500).json({
        success: false,
        error: 'Failed to finalize upload.',
      });
    }
  });

  /**
   * 3. Issue a short-lived Signed Download URL for an authorized file
   * GET /api/uploads/download/:fileId
   */
  router.get('/download/:fileId', requireAuth, async (req, res) => {
    try {
      const { fileId } = req.params;
      if (!fileId || typeof fileId !== 'string') {
        return res.status(400).json({ success: false, error: 'Invalid fileId.' });
      }

      // Check OrderFile first
      const orderFile = await prisma.orderFile.findUnique({
        where: { id: fileId },
        include: { order: { select: { id: true, userId: true } } },
      });

      if (orderFile) {
        const isAdmin = req.user.role === 'ADMIN';
        const isOwner = Boolean(orderFile.order.userId && orderFile.order.userId === req.user.id);
        if (!isAdmin && !isOwner) {
          return res.status(403).json({ success: false, error: 'Access denied.' });
        }

        if (!validateObjectKey(orderFile.storagePath)) {
          return res.status(400).json({
            success: false,
            error: 'Legacy local file path requires legacy download endpoint.',
          });
        }

        const signed = await storageProvider.createSignedDownloadUrl({
          objectKey: orderFile.storagePath,
          downloadFileName: orderFile.originalName,
        });

        return res.status(200).json({
          success: true,
          downloadUrl: signed.downloadUrl,
          expiresAt: signed.expiresAt,
        });
      }

      // Check DraftVersion next
      const draft = await prisma.draftVersion.findUnique({
        where: { id: fileId },
        include: { order: { select: { id: true, userId: true } } },
      });

      if (draft && draft.storagePath) {
        const isAdmin = req.user.role === 'ADMIN';
        const isOwner = Boolean(draft.order.userId && draft.order.userId === req.user.id);
        if (!isAdmin && !isOwner) {
          return res.status(403).json({ success: false, error: 'Access denied.' });
        }
        if (!isAdmin && !draft.canDownload) {
          return res.status(403).json({
            success: false,
            error: 'Download is not enabled for this draft version.',
          });
        }

        if (!validateObjectKey(draft.storagePath)) {
          return res.status(400).json({
            success: false,
            error: 'Legacy local file path requires legacy download endpoint.',
          });
        }

        const signed = await storageProvider.createSignedDownloadUrl({
          objectKey: draft.storagePath,
          downloadFileName: draft.fileName || draft.title,
        });

        return res.status(200).json({
          success: true,
          downloadUrl: signed.downloadUrl,
          expiresAt: signed.expiresAt,
        });
      }

      // Check Payment proofStoragePath (private payment receipt — owner or ADMIN only)
      const payment = prisma.payment?.findUnique
        ? await prisma.payment.findUnique({
            where: { id: fileId },
            include: { order: { select: { id: true, userId: true } } },
          })
        : null;

      if (payment && payment.proofStoragePath) {
        const isAdmin = req.user.role === 'ADMIN';
        const isOwner = Boolean(payment.order.userId && payment.order.userId === req.user.id);
        if (!isAdmin && !isOwner) {
          return res.status(403).json({ success: false, error: 'Access denied.' });
        }

        if (!validateObjectKey(payment.proofStoragePath)) {
          return res.status(400).json({
            success: false,
            error: 'Legacy local file path requires legacy download endpoint.',
          });
        }

        const signed = await storageProvider.createSignedDownloadUrl({
          objectKey: payment.proofStoragePath,
          downloadFileName: payment.proofFileName || `payment-proof-${payment.id}`,
        });

        return res.status(200).json({
          success: true,
          downloadUrl: signed.downloadUrl,
          expiresAt: signed.expiresAt,
        });
      }

      return res.status(404).json({ success: false, error: 'File not found.' });
    } catch (err) {
      logger('ERROR', 'Failed to generate signed download URL', {
        errorName: err?.name || 'Error',
      });
      return res.status(500).json({
        success: false,
        error: 'Failed to prepare download URL.',
      });
    }
  });

  return router;
}
