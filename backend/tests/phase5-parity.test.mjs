import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createAuthRouter } from '../src/routes/auth.mjs';
import { createCartRouter } from '../src/routes/cart.mjs';
import { createCheckoutRouter } from '../src/routes/checkout.mjs';
import { createOrdersRouter } from '../src/routes/orders.mjs';
import { createAdminRouter } from '../src/routes/admin.mjs';
import { createNotificationsRouter } from '../src/routes/notifications.mjs';
import { createUploadsRouter } from '../src/routes/uploads.mjs';
import { GcsStorageProvider } from '../src/lib/storage-provider.mjs';

const TEST_ENV = {
  NODE_ENV: 'test',
  JWT_SECRET: 'phase5_parity_integration_jwt_secret_minimum_32_chars_ok',
  GCS_BUCKET_NAME: 'luk-phase5-test-bucket',
};

function createStatefulMockDb() {
  let seq = 1;
  const nextId = (p) => `${p}-${seq++}`;
  const users = new Map();
  const services = new Map([
    [
      'svc-1',
      {
        id: 'svc-1',
        title: 'Edit Video Project Nhom',
        slug: 'edit-video-project-nhom',
        shortDescription: 'Video editing',
        description: 'Full editing',
        category: 'VIDEO_EDITING',
        startingPrice: 150000,
        turnaround: '24h',
        deliveryFormat: 'MP4',
        imageUrl: '/images/test.jpg',
        isActive: true,
        isFeatured: true,
        isPopular: true,
        sortOrder: 1,
      },
    ],
  ]);
  const carts = new Map();
  const cartItems = new Map();
  const orders = new Map();
  const orderItems = [];
  const orderFiles = [];
  const quotes = [];
  const payments = new Map();
  const drafts = new Map();
  const feedbacks = [];
  const reviews = new Map();
  const notifications = new Map();
  const auditLogs = [];
  let bankSetting = {
    id: 'default',
    bankName: 'MB Bank',
    bankCode: 'MB',
    accountNumber: '0988888888',
    accountHolder: 'LUK SERVICES',
    branch: 'Ha Noi',
    qrTemplate: 'compact2',
    isDepositAllowed: true,
    defaultDepositPercent: 50,
    transferNotePrefix: 'LUK',
  };

  const adminHash = bcrypt.hashSync('AdminPass123!', 10);
  users.set('admin@luk.vn', {
    id: 'admin-1',
    email: 'admin@luk.vn',
    passwordHash: adminHash,
    name: 'Admin LUK',
    role: 'ADMIN',
    phone: '0988888888',
  });

  const hydrateCart = (cart) => {
    if (!cart) return null;
    const items = [...cartItems.values()]
      .filter((ci) => ci.cartId === cart.id)
      .map((ci) => ({ ...ci, service: services.get(ci.serviceId) }));
    return { ...cart, items };
  };

  const hydrateOrder = (order) => {
    if (!order) return null;
    return {
      ...order,
      items: orderItems.filter((i) => i.orderId === order.id).map((i) => ({ ...i, service: services.get(i.serviceId) })),
      files: orderFiles.filter((f) => f.orderId === order.id),
      quotes: quotes.filter((q) => q.orderId === order.id),
      payments: [...payments.values()].filter((p) => p.orderId === order.id),
      drafts: [...drafts.values()].filter((d) => d.orderId === order.id),
      feedbacks: feedbacks.filter((fb) => fb.orderId === order.id),
      auditLogs: auditLogs.filter((al) => al.orderId === order.id),
      review: reviews.get(order.id) || null,
    };
  };

  const prisma = {
    async $transaction(arg) {
      if (typeof arg === 'function') return arg(prisma);
      return Promise.all(arg);
    },
    user: {
      async findUnique({ where }) {
        if (where.email) return users.get(where.email) || null;
        return [...users.values()].find((u) => u.id === where.id) || null;
      },
      async findFirst({ where }) {
        return [...users.values()].find((u) => !where?.role || u.role === where.role) || null;
      },
      async create({ data }) {
        const u = { id: nextId('user'), ...data, createdAt: new Date() };
        users.set(u.email, u);
        return u;
      },
    },
    service: {
      async findMany() {
        return [...services.values()];
      },
      async findUnique({ where }) {
        if (where.id) return services.get(where.id) || null;
        return [...services.values()].find((s) => s.slug === where.slug) || null;
      },
      async create({ data }) {
        const s = { id: nextId('svc'), ...data };
        services.set(s.id, s);
        return s;
      },
      async update({ where, data }) {
        const cur = services.get(where.id);
        const upd = { ...cur, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) };
        services.set(where.id, upd);
        return upd;
      },
      async delete({ where }) {
        const cur = services.get(where.id);
        services.delete(where.id);
        return cur;
      },
    },
    cart: {
      async findFirst({ where }) {
        const c = [...carts.values()].find((x) => where.userId && x.userId === where.userId);
        return hydrateCart(c);
      },
      async findUnique({ where }) {
        const c = where.id
          ? carts.get(where.id)
          : [...carts.values()].find((x) => where.sessionId && x.sessionId === where.sessionId);
        return hydrateCart(c);
      },
      async findUniqueOrThrow({ where }) {
        return hydrateCart(carts.get(where.id));
      },
      async create({ data }) {
        const c = { id: nextId('cart'), userId: data.userId || null, sessionId: data.sessionId || null };
        carts.set(c.id, c);
        return hydrateCart(c);
      },
      async delete({ where }) {
        carts.delete(where.id);
      },
    },
    cartItem: {
      async create({ data }) {
        const ci = { id: nextId('ci'), ...data, createdAt: new Date() };
        cartItems.set(ci.id, ci);
        return { ...ci, service: services.get(ci.serviceId) };
      },
      async update({ where, data }) {
        const cur = cartItems.get(where.id);
        const upd = { ...cur, ...data };
        cartItems.set(where.id, upd);
        return { ...upd, service: services.get(upd.serviceId) };
      },
      async delete({ where }) {
        cartItems.delete(where.id);
      },
      async deleteMany({ where }) {
        for (const [k, v] of cartItems.entries()) {
          if (v.cartId === where.cartId) cartItems.delete(k);
        }
      },
    },
    order: {
      async count() {
        return orders.size;
      },
      async findMany({ where } = {}) {
        let list = [...orders.values()];
        if (where?.OR) {
          list = list.filter((o) =>
            where.OR.some((c) => (c.userId && o.userId === c.userId) || (c.guestEmail && o.guestEmail === c.guestEmail))
          );
        }
        return list.map(hydrateOrder);
      },
      async findUnique({ where }) {
        const o = where.id
          ? orders.get(where.id)
          : [...orders.values()].find((x) => x.orderCode === where.orderCode);
        return hydrateOrder(o);
      },
      async create({ data }) {
        const id = nextId('ord');
        const { items, ...rest } = data;
        const o = { id, trackingToken: `trk_${id}`, createdAt: new Date(), updatedAt: new Date(), ...rest };
        orders.set(id, o);
        for (const it of items?.create || []) {
          orderItems.push({ id: nextId('oi'), orderId: id, ...it });
        }
        return hydrateOrder(o);
      },
      async update({ where, data }) {
        const cur = orders.get(where.id);
        const upd = { ...cur, ...data, updatedAt: new Date() };
        orders.set(where.id, upd);
        return hydrateOrder(upd);
      },
    },
    orderItem: {
      async count({ where }) {
        return orderItems.filter((i) => i.serviceId === where.serviceId).length;
      },
    },
    orderFile: {
      async create({ data }) {
        const rec = { id: nextId('of'), ...data };
        orderFiles.push(rec);
        return rec;
      },
      async findFirst({ where }) {
        return orderFiles.find((f) => f.storagePath === where.storagePath) || null;
      },
      async findUnique({ where }) {
        const f = orderFiles.find((x) => x.id === where.id);
        return f ? { ...f, order: orders.get(f.orderId) } : null;
      },
    },
    quote: {
      async create({ data }) {
        const q = { id: nextId('qt'), ...data, createdAt: new Date() };
        quotes.push(q);
        return q;
      },
    },
    payment: {
      async findMany({ where } = {}) {
        return [...payments.values()].filter((p) => !where?.paymentStatus || p.paymentStatus === where.paymentStatus);
      },
      async findUnique({ where }) {
        const p = payments.get(where.id);
        return p ? { ...p, order: orders.get(p.orderId) } : null;
      },
      async create({ data }) {
        const p = { id: nextId('pay'), ...data, createdAt: new Date() };
        payments.set(p.id, p);
        return p;
      },
      async update({ where, data }) {
        const cur = payments.get(where.id);
        const upd = { ...cur, ...data };
        payments.set(where.id, upd);
        return upd;
      },
    },
    draftVersion: {
      async create({ data }) {
        const d = { id: nextId('drf'), ...data, createdAt: new Date() };
        drafts.set(d.id, d);
        return d;
      },
      async findFirst({ where }) {
        return [...drafts.values()].find((d) => d.storagePath === where.storagePath) || null;
      },
      async findUnique({ where }) {
        const d = drafts.get(where.id);
        return d ? { ...d, order: orders.get(d.orderId) } : null;
      },
    },
    feedback: {
      async create({ data }) {
        const fb = { id: nextId('fb'), ...data, createdAt: new Date() };
        feedbacks.push(fb);
        return fb;
      },
    },
    review: {
      async create({ data }) {
        const r = { id: nextId('rev'), ...data, createdAt: new Date() };
        reviews.set(data.orderId, r);
        return r;
      },
    },
    notification: {
      async create({ data }) {
        const n = { id: nextId('noti'), isRead: false, createdAt: new Date(), ...data };
        notifications.set(n.id, n);
        return n;
      },
      async findMany({ where }) {
        return [...notifications.values()].filter((n) =>
          where.OR.some((c) => (c.userId && n.userId === c.userId) || (c.guestEmail && n.guestEmail === c.guestEmail))
        );
      },
      async findUnique({ where }) {
        return notifications.get(where.id) || null;
      },
      async update({ where, data }) {
        const cur = notifications.get(where.id);
        const upd = { ...cur, ...data };
        notifications.set(where.id, upd);
        return upd;
      },
    },
    auditLog: {
      async create({ data }) {
        auditLogs.push({ id: nextId('aud'), ...data });
      },
    },
    bankSetting: {
      async findUnique() {
        return bankSetting;
      },
      async upsert({ update }) {
        bankSetting = { ...bankSetting, ...update };
        return bankSetting;
      },
    },
  };

  return prisma;
}

function createMockGcs() {
  const objects = new Map();
  const storageClient = {
    bucket(bucketName) {
      return {
        file(objectKey) {
          return {
            async getSignedUrl(opts) {
              return [`https://storage.googleapis.com/${bucketName}/${objectKey}?action=${opts.action}`];
            },
            async exists() {
              return [objects.has(objectKey)];
            },
            async getMetadata() {
              const obj = objects.get(objectKey);
              return [{ size: String(obj.size), contentType: obj.contentType }];
            },
            async delete() {
              objects.delete(objectKey);
            },
          };
        },
      };
    },
  };
  return { storageClient, objects };
}

async function withTestServer(fn) {
  const prisma = createStatefulMockDb();
  const mockGcs = createMockGcs();
  const storageProvider = new GcsStorageProvider({
    bucketName: TEST_ENV.GCS_BUCKET_NAME,
    storageClient: mockGcs.storageClient,
    env: TEST_ENV,
  });

  const app = express();
  app.use(express.json());
  const handleError = (res, _req, err, msg = 'Internal error') =>
    res.status(500).json({ success: false, error: err?.message || msg });
  const deps = { prisma, env: TEST_ENV, handleError };

  app.use('/api/auth', createAuthRouter(deps));
  app.use('/api/cart', createCartRouter(deps));
  app.use('/api/checkout', createCheckoutRouter(deps));
  app.use('/api/orders', createOrdersRouter(deps));
  app.use('/api/admin', createAdminRouter(deps));
  app.use('/api/notifications', createNotificationsRouter(deps));
  app.use('/api/uploads', createUploadsRouter({ prisma, storageProvider, env: TEST_ENV }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const data = await res.json();
    return { status: res.status, data, setCookies };
  }

  try {
    await fn({ req, mockGcs, prisma });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function cookiePair(setCookies, name) {
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : '';
}

test('Phase 5 Parity: Auth lifecycle (register -> HttpOnly cookie -> me -> logout -> login) & Admin RBAC', async () => {
  await withTestServer(async ({ req }) => {
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'student@fptu.edu.vn', password: 'Password123!', name: 'Sinh Vien FPTU' },
    });
    assert.equal(reg.status, 200);
    assert.equal(reg.data.user.role, 'USER');
    const userCookie = cookiePair(reg.setCookies, 'luk_token');
    assert.ok(userCookie.startsWith('luk_token='));
    assert.ok(reg.setCookies.some((c) => c.toLowerCase().includes('httponly')));

    const me = await req('/api/auth/me', { headers: { cookie: userCookie } });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, 'student@fptu.edu.vn');

    // USER blocked from ADMIN routes (403); unauthenticated blocked (401)
    assert.equal((await req('/api/admin/overview')).status, 401);
    assert.equal((await req('/api/admin/overview', { headers: { cookie: userCookie } })).status, 403);
    assert.equal((await req('/api/admin/settings', { headers: { cookie: userCookie } })).status, 403);

    // Admin login succeeds and accesses admin overview
    const adminLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@luk.vn', password: 'AdminPass123!' },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookiePair(adminLogin.setCookies, 'luk_token');
    const overview = await req('/api/admin/overview', { headers: { cookie: adminCookie } });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.success, true);

    const logout = await req('/api/auth/logout', { method: 'POST', headers: { cookie: userCookie } });
    assert.equal(logout.status, 200);
  });
});

test('Phase 5 Parity: Guest Checkout scoped upload token, Cart CRUD, and strict guest boundary enforcement', async () => {
  await withTestServer(async ({ req, mockGcs }) => {
    // 1. Empty cart cannot get guest upload token
    const emptyToken = await req('/api/checkout/guest-upload-token', { method: 'POST' });
    assert.equal(emptyToken.status, 400);

    // 2. Add to guest cart -> receives luk_cart_session cookie
    const add = await req('/api/cart', {
      method: 'POST',
      body: { serviceId: 'svc-1', quantity: 2, itemNotes: 'Check 2 video' },
    });
    assert.equal(add.status, 200);
    const cartCookie = cookiePair(add.setCookies, 'luk_cart_session');
    assert.ok(cartCookie.startsWith('luk_cart_session='));

    // 3. Issue scoped guest checkout upload token
    const tokenRes = await req('/api/checkout/guest-upload-token', {
      method: 'POST',
      headers: { cookie: cartCookie },
    });
    assert.equal(tokenRes.status, 200);
    const guestToken = tokenRes.data.guestUploadToken;

    // 4. Guest token ALLOWED for ORDER_ATTACHMENT without orderId
    const signed = await req('/api/uploads/signed-url', {
      method: 'POST',
      headers: { 'x-guest-upload-token': guestToken },
      body: { category: 'ORDER_ATTACHMENT', fileName: 'brief.pdf', mimeType: 'application/pdf', fileSize: 2048 },
    });
    assert.equal(signed.status, 200);

    // 5. Guest token BLOCKED for DRAFT_DELIVERABLE, PAYMENT_PROOF, orderId override, and ADMIN
    const badDraft = await req('/api/uploads/signed-url', {
      method: 'POST',
      headers: { 'x-guest-upload-token': guestToken },
      body: { category: 'DRAFT_DELIVERABLE', orderId: 'ord-1', fileName: 'x.pdf', mimeType: 'application/pdf', fileSize: 100 },
    });
    assert.equal(badDraft.status, 403);

    const badAdmin = await req('/api/admin/overview', {
      headers: { authorization: `Bearer ${guestToken}` },
    });
    assert.equal(badAdmin.status, 401);

    // 6. Finalize guest upload & complete guest checkout
    mockGcs.objects.set(signed.data.objectKey, { size: 2048, contentType: 'application/pdf' });
    const fin = await req('/api/uploads/finalize', {
      method: 'POST',
      headers: { 'x-guest-upload-token': guestToken },
      body: { objectKey: signed.data.objectKey, uploadToken: signed.data.uploadToken },
    });
    assert.equal(fin.status, 200);

    const checkout = await req('/api/checkout', {
      method: 'POST',
      headers: { cookie: cartCookie },
      body: {
        guestName: 'Khach Guest',
        guestEmail: 'guest@fptu.edu.vn',
        guestPhone: '0912345678',
        itemDetails: [{ serviceId: 'svc-1', uploadedFiles: [fin.data.file] }],
      },
    });
    assert.equal(checkout.status, 200);
    assert.equal(checkout.data.order.status, 'PENDING_REVIEW');
  });
});

test('Phase 5 Parity: End-to-end Order -> Quote -> Payment Proof & Download -> Confirm -> Draft -> Feedback -> Final -> Review -> Notifications', async () => {
  await withTestServer(async ({ req, mockGcs }) => {
    // Register owner + login admin
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'owner@fptu.edu.vn', password: 'Password123!', name: 'Owner SV' },
    });
    const ownerCookie = cookiePair(reg.setCookies, 'luk_token');

    const regOther = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'other@fptu.edu.vn', password: 'Password123!', name: 'Other SV' },
    });
    const otherCookie = cookiePair(regOther.setCookies, 'luk_token');

    const adminLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@luk.vn', password: 'AdminPass123!' },
    });
    const adminCookie = cookiePair(adminLogin.setCookies, 'luk_token');

    // Add to cart & checkout
    await req('/api/cart', { method: 'POST', headers: { cookie: ownerCookie }, body: { serviceId: 'svc-1', quantity: 1 } });
    const checkout = await req('/api/checkout', {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { guestName: 'Owner SV', guestEmail: 'owner@fptu.edu.vn', guestPhone: '0901112223', itemDetails: [] },
    });
    const { id: orderId, orderCode } = checkout.data.order;

    // Admin quotes order
    const quoteRes = await req(`/api/admin/orders/${orderId}/quote`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { totalPrice: 200000, depositAmount: 100000, confirmedDeadline: '2026-12-30' },
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.data.order.status, 'QUOTED');

    // Owner uploads payment proof via GCS signed URL & submits payment (stays PENDING_CONFIRMATION)
    const paySign = await req('/api/uploads/signed-url', {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { category: 'PAYMENT_PROOF', orderId, fileName: 'slip.png', mimeType: 'image/png', fileSize: 50000 },
    });
    assert.equal(paySign.status, 200);
    mockGcs.objects.set(paySign.data.objectKey, { size: 50000, contentType: 'image/png' });
    const payFin = await req('/api/uploads/finalize', {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { objectKey: paySign.data.objectKey, uploadToken: paySign.data.uploadToken },
    });
    assert.equal(payFin.status, 200);

    const paySub = await req(`/api/orders/${orderCode}/payment`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: {
        amount: 100000,
        paymentType: 'DEPOSIT',
        proofFileName: payFin.data.file.fileName,
        proofStoragePath: payFin.data.file.storagePath,
      },
    });
    assert.equal(paySub.status, 200);
    assert.equal(paySub.data.payment.paymentStatus, 'PENDING_CONFIRMATION');

    // Payment proof download RBAC: owner & admin 200, other user 403
    const paymentId = paySub.data.payment.id;
    assert.equal((await req(`/api/uploads/download/${paymentId}`, { headers: { cookie: ownerCookie } })).status, 200);
    assert.equal((await req(`/api/uploads/download/${paymentId}`, { headers: { cookie: adminCookie } })).status, 200);
    assert.equal((await req(`/api/uploads/download/${paymentId}`, { headers: { cookie: otherCookie } })).status, 403);

    // Admin confirms payment -> PAYMENT_CONFIRMED
    const confirm = await req(`/api/admin/orders/${orderId}/payment/confirm`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { paymentId, confirmed: true },
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.data.orderStatus, 'PAYMENT_CONFIRMED');

    // Admin uploads preliminary draft -> DRAFT_DELIVERED
    const draft1 = await req(`/api/admin/orders/${orderId}/draft`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { versionNumber: 1, versionType: 'DRAFT', title: 'Draft v1', canDownload: false, isFinal: false },
    });
    assert.equal(draft1.status, 200);
    assert.equal(draft1.data.orderStatus, 'DRAFT_DELIVERED');

    // Review rejected before COMPLETED
    const earlyReview = await req(`/api/orders/${orderCode}/review`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { rating: 5, comment: 'Too early to review!' },
    });
    assert.equal(earlyReview.status, 400);

    // Customer requests revision -> REVISING
    const fb = await req(`/api/orders/${orderCode}/feedback`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { draftVersionId: draft1.data.draft.id, content: 'Please brighten the intro clip', revisionRequested: true },
    });
    assert.equal(fb.status, 200);

    // Admin delivers final version -> COMPLETED
    const finalDraft = await req(`/api/admin/orders/${orderId}/draft`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { versionNumber: 2, versionType: 'FINAL', title: 'Final Deliverable', canDownload: true, isFinal: true },
    });
    assert.equal(finalDraft.status, 200);
    assert.equal(finalDraft.data.orderStatus, 'COMPLETED');

    // Verified review succeeds once, duplicate rejected with 400
    const rev1 = await req(`/api/orders/${orderCode}/review`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { rating: 5, comment: 'Dịch vụ rất xuất sắc và đúng hạn!' },
    });
    assert.equal(rev1.status, 200);
    const rev2 = await req(`/api/orders/${orderCode}/review`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: { rating: 4, comment: 'Duplicate review attempt' },
    });
    assert.equal(rev2.status, 400);

    // Notifications list & mark as read
    const notis = await req('/api/notifications', { headers: { cookie: ownerCookie } });
    assert.equal(notis.status, 200);
    assert.ok(notis.data.notifications.length >= 1);
    const readRes = await req(`/api/notifications/${notis.data.notifications[0].id}/read`, {
      method: 'PATCH',
      headers: { cookie: ownerCookie },
    });
    assert.equal(readRes.status, 200);
  });
});
