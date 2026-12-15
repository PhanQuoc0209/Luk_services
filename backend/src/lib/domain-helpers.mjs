import { z } from 'zod';

export function formatVND(amount) {
  if (!amount || amount <= 0) return 'Liên hệ báo giá';
  return `${new Intl.NumberFormat('vi-VN').format(amount)}₫`;
}

export function isPostgresUrl(url = process.env.DATABASE_URL) {
  const trimmed = (url || '').trim();
  return trimmed.startsWith('postgresql://') || trimmed.startsWith('postgres://');
}

export function containsInsensitive(value, env = process.env) {
  return isPostgresUrl(env.DATABASE_URL)
    ? { contains: value, mode: 'insensitive' }
    : { contains: value };
}

export async function logAudit(prisma, params) {
  try {
    await prisma.auditLog.create({
      data: {
        orderId: params.orderId || null,
        entityType: params.entityType,
        entityId: params.entityId,
        action: params.action,
        actorId: params.actorId || null,
        actorRole: params.actorRole,
        detailsJson: params.details ? JSON.stringify(params.details) : null,
        ipAddress: params.ipAddress || null,
      },
    });
  } catch (err) {
    // Non-blocking audit logging
  }
}

export async function createNotification(prisma, params) {
  try {
    await prisma.notification.create({
      data: {
        userId: params.userId || null,
        guestEmail: params.guestEmail || null,
        type: params.type,
        title: params.title,
        message: params.message,
        linkUrl: params.linkUrl,
      },
    });
  } catch (err) {
    // Non-blocking notifications
  }
}

// Shared Zod validation schemas matching frontend/src/lib/validation.ts
export const loginSchema = z.object({
  email: z.string().email('Email không đúng định dạng'),
  password: z.string().min(6, 'Mật khẩu tối thiểu 6 ký tự'),
});

export const registerSchema = z.object({
  email: z.string().email('Email không đúng định dạng'),
  password: z.string().min(6, 'Mật khẩu tối thiểu 6 ký tự'),
  name: z.string().min(2, 'Họ tên tối thiểu 2 ký tự'),
  phone: z.string().optional(),
});

export const addToCartSchema = z.object({
  serviceId: z.string().min(1),
  quantity: z.number().int().min(1).default(1),
  itemNotes: z.string().optional(),
});

export const updateCartItemSchema = z.object({
  quantity: z.number().int().min(0),
  itemNotes: z.string().optional(),
});

export const checkoutSchema = z.object({
  guestName: z.string().min(2, 'Vui lòng nhập họ và tên'),
  guestEmail: z.string().email('Vui lòng nhập email hợp lệ'),
  guestPhone: z.string().min(8, 'Vui lòng nhập số điện thoại hợp lệ'),
  requestedDeadline: z.string().optional(),
  generalNotes: z.string().optional(),
  itemDetails: z
    .array(
      z.object({
        serviceId: z.string(),
        itemNotes: z.string().optional(),
        uploadedFiles: z
          .array(
            z.object({
              fileName: z.string(),
              originalName: z.string(),
              fileSize: z.number(),
              mimeType: z.string(),
              storagePath: z.string(),
            })
          )
          .optional(),
      })
    )
    .default([]),
});

export const createQuoteSchema = z.object({
  totalPrice: z.number().int().min(0, 'Giá báo phải lớn hơn hoặc bằng 0'),
  depositAmount: z.number().int().min(0).default(0),
  confirmedDeadline: z.string().min(1, 'Vui lòng chọn deadline xác nhận'),
  paymentNotes: z.string().optional(),
});

export const submitPaymentProofSchema = z.object({
  amount: z.number().int().min(1000, 'Số tiền thanh toán tối thiểu 1.000₫'),
  paymentType: z.enum(['FULL', 'DEPOSIT', 'REMAINDER']).default('FULL'),
  proofNotes: z.string().optional(),
  proofFileName: z.string().optional(),
  proofStoragePath: z.string().optional(),
});

export const confirmPaymentSchema = z.object({
  paymentId: z.string().min(1),
  confirmed: z.boolean(),
  adminNotes: z.string().optional(),
});

export const createDraftSchema = z.object({
  versionNumber: z.number().int().min(1).default(1),
  versionType: z.enum(['DRAFT', 'FINAL']).default('DRAFT'),
  title: z.string().min(2, 'Vui lòng nhập tiêu đề bản thảo'),
  notes: z.string().optional(),
  previewUrl: z.string().url().optional().or(z.literal('')),
  canDownload: z.boolean().default(true),
  isFinal: z.boolean().default(false),
  uploadedFile: z
    .object({
      fileName: z.string(),
      originalName: z.string(),
      fileSize: z.number(),
      mimeType: z.string(),
      storagePath: z.string(),
    })
    .optional(),
});

export const submitFeedbackSchema = z.object({
  draftVersionId: z.string().optional(),
  content: z.string().min(3, 'Vui lòng nhập nội dung phản hồi'),
  revisionRequested: z.boolean().default(false),
});

export const orderStatusSchema = z.object({
  status: z.enum([
    'PENDING_REVIEW',
    'IN_REVIEW',
    'QUOTED',
    'AWAITING_PAYMENT',
    'PAYMENT_CONFIRMED',
    'IN_PROGRESS',
    'DRAFT_DELIVERED',
    'AWAITING_FEEDBACK',
    'REVISING',
    'COMPLETED',
    'CANCELLED',
  ]),
  notes: z.string().optional(),
});

export const updateBankSettingSchema = z.object({
  bankName: z.string().min(2),
  bankCode: z.string().min(2),
  accountNumber: z.string().min(4),
  accountHolder: z.string().min(2),
  branch: z.string().optional(),
  isDepositAllowed: z.boolean().default(true),
  defaultDepositPercent: z.number().int().min(0).max(100).default(50),
});
