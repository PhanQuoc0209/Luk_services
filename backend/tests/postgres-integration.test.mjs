import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import bcrypt from 'bcryptjs';

const isPg =
  (process.env.DATABASE_URL || '').startsWith('postgresql://') ||
  (process.env.DATABASE_URL || '').startsWith('postgres://');

function cookiePair(setCookies, name) {
  const found = setCookies.find((c) => c.startsWith(`${name}=`));
  return found ? found.split(';')[0] : '';
}

test('PostgreSQL Live HTTP Integration: Health, Auth, Cart Merge, Checkout Transaction, Search, Admin RBAC, Review & Notification Ownership', async (t) => {
  if (!isPg) {
    t.skip('Skipped unless DATABASE_URL points to a disposable PostgreSQL database.');
    return;
  }

  const { app, prisma } = await import('../src/server.mjs');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(urlPath, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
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
    // 1. Health probes
    assert.equal((await req('/health/live')).status, 200);
    const ready = await req('/health/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.data.database, 'connected');

    // Seed minimal test records in disposable PostgreSQL
    const adminPassHash = await bcrypt.hash('PgAdminPass123!', 10);
    const adminEmail = `pg.admin.${Date.now()}@luk.vn`;
    await prisma.user.create({
      data: { email: adminEmail, passwordHash: adminPassHash, name: 'PG Admin', role: 'ADMIN' },
    });
    const svc = await prisma.service.create({
      data: {
        title: 'Edit Video Project Nhom PG',
        slug: `pg-video-${Date.now()}`,
        shortDescription: 'PostgreSQL integration service',
        description: 'Full description',
        category: 'VIDEO_EDITING',
        startingPrice: 150000,
        imageUrl: '/images/test.jpg',
        isActive: true,
      },
    });

    // 2. Case-insensitive PostgreSQL search via Express /api/services?q=...
    const searchRes = await req('/api/services?q=edit%20video%20project');
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.data.services.some((s) => s.id === svc.id));

    // 3. Guest cart -> Register -> Cart merge on login
    const guestAdd = await req('/api/cart', {
      method: 'POST',
      body: { serviceId: svc.id, quantity: 1 },
    });
    assert.equal(guestAdd.status, 200);
    const cartCookie = cookiePair(guestAdd.setCookies, 'luk_cart_session');

    const userEmail = `pg.user.${Date.now()}@fptu.edu.vn`;
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: userEmail, password: 'PgUserPass123!', name: 'PG Student' },
    });
    assert.equal(reg.status, 200);
    const userCookie = cookiePair(reg.setCookies, 'luk_token');

    // Merge guest cart into authenticated user cart
    const mergedCart = await req('/api/cart', {
      headers: { cookie: `${userCookie}; ${cartCookie}` },
    });
    assert.equal(mergedCart.status, 200);
    assert.equal(mergedCart.data.cart.items.length, 1);

    // 4. Checkout transaction on PostgreSQL
    const checkout = await req('/api/checkout', {
      method: 'POST',
      headers: { cookie: `${userCookie}; ${cartCookie}` },
      body: { guestName: 'PG Student', guestEmail: userEmail, guestPhone: '0901234567', itemDetails: [] },
    });
    assert.equal(checkout.status, 200);
    const { id: orderId, orderCode } = checkout.data.order;

    // 5. Public tracking hides PII
    const track = await req(`/api/orders/track/${encodeURIComponent(orderCode)}`);
    assert.equal(track.status, 200);
    assert.equal(track.data.order.guestEmail, undefined);
    assert.equal(track.data.order.guestPhone, undefined);

    // 6. Admin RBAC: USER -> 403, ADMIN -> 200
    assert.equal((await req('/api/admin/overview', { headers: { cookie: userCookie } })).status, 403);
    const adminLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: 'PgAdminPass123!' },
    });
    const adminCookie = cookiePair(adminLogin.setCookies, 'luk_token');

    // 7. Quote -> Payment -> Confirm -> Final Draft -> Verified Review (duplicate blocked)
    assert.equal(
      (await req(`/api/admin/orders/${orderId}/quote`, {
        method: 'POST',
        headers: { cookie: adminCookie },
        body: { totalPrice: 150000, depositAmount: 50000, confirmedDeadline: '2026-12-31' },
      })).status,
      200
    );

    const pay = await req(`/api/orders/${orderCode}/payment`, {
      method: 'POST',
      headers: { cookie: userCookie },
      body: { amount: 50000, paymentType: 'DEPOSIT' },
    });
    assert.equal(pay.status, 200);
    assert.equal(pay.data.payment.paymentStatus, 'PENDING_CONFIRMATION');

    assert.equal(
      (await req(`/api/admin/orders/${orderId}/payment/confirm`, {
        method: 'POST',
        headers: { cookie: adminCookie },
        body: { paymentId: pay.data.payment.id, confirmed: true },
      })).status,
      200
    );

    assert.equal(
      (await req(`/api/admin/orders/${orderId}/draft`, {
        method: 'POST',
        headers: { cookie: adminCookie },
        body: { versionNumber: 1, versionType: 'FINAL', title: 'Final PG Video', canDownload: true, isFinal: true },
      })).status,
      200
    );

    assert.equal(
      (await req(`/api/orders/${orderCode}/review`, {
        method: 'POST',
        headers: { cookie: userCookie },
        body: { rating: 5, comment: 'PostgreSQL integration review works!' },
      })).status,
      200
    );
    assert.equal(
      (await req(`/api/orders/${orderCode}/review`, {
        method: 'POST',
        headers: { cookie: userCookie },
        body: { rating: 4, comment: 'Duplicate must fail' },
      })).status,
      400
    );

    // 8. Notification ownership: another user cannot mark owner's notification as read (403)
    const ownerNotis = await req('/api/notifications', { headers: { cookie: userCookie } });
    assert.ok(ownerNotis.data.notifications.length >= 1);
    const otherReg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: `pg.other.${Date.now()}@fptu.edu.vn`, password: 'PgOtherPass123!', name: 'Other' },
    });
    const otherCookie = cookiePair(otherReg.setCookies, 'luk_token');
    assert.equal(
      (await req(`/api/notifications/${ownerNotis.data.notifications[0].id}/read`, {
        method: 'PATCH',
        headers: { cookie: otherCookie },
      })).status,
      403
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
  }
});
