import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import express from 'express';
import jwt from 'jsonwebtoken';

// What the iPhone app depends on, asked the way the app asks: through the routers,
// with the sign-in check, the body parser and the error handler around them. The other
// tests call the handlers directly, so a route that leads to the wrong one, another
// method, a renamed error code or `errors` sent as a list would pass all of them.
//
// The app acts on these: it finishes a purchase on APPLE_REFUNDED and APPLE_ENDED, and
// keeps it open on 403, 409 and 5xx. It reads `errors` as an object ({ errorCode }); a
// list on a 403 opens the dialog about the terms.

// Read when the modules start. Made up here, and they open nothing.
process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(16).toString('hex');
process.env.CASHFREE_SECRET_KEY = 'test';

const { closeRedis } = await import('./helpers/offline.js');
await closeRedis();
const { afterBilling, billing } = await import('./helpers/billing.js');
const { ALICE, BOB, PRODUCT, configured, daysFromNow, setAppleEnv, transaction } = await import('./helpers/apple.js');
const { appStore } = await import('../../src/config/appStore.config.js');
const { AppStoreError, userIdToAppAccountToken } = await import('../../src/utils/appStore.rules.js');
const { applePaymentDeps } = await import('../../src/controllers/platformPayments.controllers.js');
const { appStoreNotificationRateLimit } = await import('../../src/middlewares/rateLimiter.middleware.js');
const { errorHandler } = await import('../../src/middlewares/errorHandler.js');
const { default: subscriptionRouter } = await import('../../src/routes/subscription.routes.js');
const { platformPayRouter } = await import('../../src/routes/phase4.routes.js');
const { default: PlatformPurchase } = await import('../../src/models/platformPurchase.models.js');
const { default: AdCampaign } = await import('../../src/models/adCampaign.models.js');
const { default: axios } = await import('axios');

// The two routers as src/app.js mounts them. Nothing listens anywhere: requests are
// handed to it directly.
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => { req.rawBody = buf.toString(); } }));
app.use('/api/v1/subscription', subscriptionRouter);
app.use('/api/v1/platform-payments', platformPayRouter);
app.use((req, res) => res.status(404).json({ message: 'no such route' }));
app.use(errorHandler);

/** One request, all the way through. Resolves to { status, body, data, errors }. */
const send = (method, path, { as = null, body, headers = {} } = {}) => new Promise((resolve) => {
    const socket = new net.Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = Object.assign(new http.IncomingMessage(socket), {
        method,
        url: `/api/v1${path}`,
        headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
            ...(as ? { authorization: `Bearer ${jwt.sign({ _id: as }, process.env.ACCESS_TOKEN_SECRET)}` } : {}),
            ...headers,
        },
    });
    if (payload) req.push(payload);
    req.push(null);
    const res = new http.ServerResponse(req);
    res.end = (chunk) => {
        const answer = chunk ? JSON.parse(chunk.toString()) : null;
        resolve({ status: res.statusCode, body: answer, data: answer?.data, errors: answer?.errors });
        return res;
    };
    app(req, res);
});
const post = (path, body, as = ALICE) => send('POST', path, { as, body });

const AD = '64b7f0c2a1d3e4f5a6b7ad01';
let w;
let restoreEnv;
let items; // what Apple says about each one-time transaction now, by its id
beforeEach(() => {
    restoreEnv = setAppleEnv(configured());
    w = billing(mock, { models: [PlatformPurchase, AdCampaign] });
    w.account(ALICE);
    w.account(BOB);
    w.switchOn();
    items = {};
    mock.method(applePaymentDeps, 'sendAdminAlertOnce', async () => ({ success: true }));
    mock.method(applePaymentDeps, 'wait', () => new Promise((resolve) => setImmediate(resolve)));
    mock.method(appStore, 'getTransaction', async (id) => {
        if (!items[id]) throw new AppStoreError('App Store Server API: HTTP 404', { temporary: true });
        return structuredClone(items[id]);
    });
    w.db.AdCampaign.add({ _id: AD, userId: ALICE, type: 'website', days: 7, dailyFee: 100, amount: 700, total: 826, status: 'draft', cta: { url: 'https://example.test' } });
});
afterEach(async () => { await afterBilling(); mock.restoreAll(); restoreEnv(); });

/** The app holds a one-time purchase as [jws]. */
const bought = (over = {}, jws = 'ad') => {
    const item = transaction({ productId: PRODUCT.ad7, type: 'Consumable', expiresDate: undefined, transactionId: '300', originalTransactionId: '300', ...over });
    w.apple.posted[jws] = item;
    items[item.transactionId] = item;
};

const code = async (request, status, errorCode) => {
    const answer = await request;
    assert.equal(answer.status, status, JSON.stringify(answer.body));
    assert.equal(answer.body.success, false);
    assert.equal(Array.isArray(answer.errors), false, 'errors is an object: the app reads errors.errorCode');
    assert.equal(answer.errors.errorCode, errorCode);
    assert.ok(answer.body.message.length > 10, 'a sentence for the person');
};

const APPLE_ENDPOINTS = [
    '/subscription/apple/precheck', '/subscription/apple/verify', '/subscription/apple/sync',
    '/platform-payments/ad/apple/precheck', '/platform-payments/ad/apple',
];

test('every Apple endpoint of the app is a POST and needs a signed-in user', async () => {
    for (const path of APPLE_ENDPOINTS) {
        assert.equal((await post(path, {}, null)).status, 401, path);
        for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal((await send(method, path, { as: ALICE })).status, 404, `${method} ${path}`);
        assert.notEqual((await post(path, {})).status, 404, path);
    }
});

test('plans, before the payment: precheck', async () => {
    const yes = await post('/subscription/apple/precheck', { plan: 'corporate' });
    assert.equal(yes.status, 200);
    assert.deepEqual(yes.data, { allowed: true, reason: null, message: null, productId: PRODUCT.premium });
    process.env.PLANS_COMING_SOON = 'corporate';
    const no = await post('/subscription/apple/precheck', { plan: 'corporate' });
    assert.deepEqual([no.status, no.data.allowed, no.data.reason], [200, false, 'coming_soon']);
});

test('plans, after the payment: verify, and what each refusal is called', async () => {
    const verify = (jws = 'jws', as = ALICE) => post('/subscription/apple/verify', { signedTransaction: jws }, as);
    w.appleHas();
    const paid = await verify();
    assert.equal(paid.status, 200);
    assert.deepEqual([paid.data.tier, paid.data.ignored, paid.data.subscription.source], ['small_business', false, 'app_store']);

    await code(verify('jws', BOB), 403, 'APPLE_OTHER_ACCOUNT');
    await code(verify('forged'), 400, 'APPLE_NOT_VERIFIED');
    w.apple.down = true;
    await code(verify(), 502, 'APPLE_UNREACHABLE');
    w.apple.down = false;
    // The two on which the app finishes the purchase.
    w.appleHas({ status: 5, tx: { revocationDate: Date.now() } });
    await code(verify(), 400, 'APPLE_REFUNDED');
    w.appleHas({ status: 2, tx: { expiresDate: Date.now() - 1000 } });
    await code(verify(), 400, 'APPLE_ENDED');
    w.appleHas({ status: 3, tx: { expiresDate: Date.now() - 1000 } });
    await code(verify(), 400, 'APPLE_PAYMENT_FAILED');

    w.appleHas({ tx: { appAccountToken: undefined, originalTransactionId: '8', transactionId: '8' } }, 'nobodys');
    await code(verify('nobodys'), 409, 'APPLE_NO_ACCOUNT');
    w.appleHas({ tx: { productId: PRODUCT.ad7 } }, 'not a plan');
    await code(verify('not a plan'), 409, 'APPLE_WRONG_PRODUCT');
    w.appleHas({ tx: { environment: 'Sandbox' } }, 'a test');
    process.env.APPLE_SANDBOX_MODE = 'off';
    await code(verify('a test'), 400, 'APPLE_SANDBOX_REFUSED');

    w.db.Subscription.rows.length = 0;
    w.db.Subscription.add({
        userId: ALICE, source: 'google_play', plan: 'corporate', status: 'active', autoRenew: true, playPurchaseToken: 'token', paymentId: 'GPA.1',
        startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)),
    });
    w.appleHas();
    await code(verify(), 409, 'GOOGLE_PLAY_RENEWS');
});

test('plans, after a visit to Apple\'s settings: sync', async () => {
    assert.deepEqual((await post('/subscription/apple/sync', {})).data, { reconciled: false });
    w.appleHas();
    await post('/subscription/apple/verify', { signedTransaction: 'jws' });
    w.appleHas({ renewal: { autoRenewStatus: 0 } });
    const { status, data } = await post('/subscription/apple/sync', {});
    assert.deepEqual([status, data], [200, { reconciled: true }]);
    assert.equal(w.row().autoRenew, false);
});

test('one-time items: precheck and confirm lead to the right handlers', async () => {
    const before = await post('/platform-payments/ad/apple/precheck', { refId: AD });
    assert.equal(before.status, 200);
    assert.deepEqual(before.data, { allowed: true, message: null, productId: PRODUCT.ad7 });

    bought();
    const { status, data } = await post('/platform-payments/ad/apple', { refId: AD, signedTransaction: 'ad' });
    assert.deepEqual([status, data], [200, { paid: true, kind: 'ad', refId: AD }]);
    assert.equal(w.db.AdCampaign.rows[0].status, 'running');
});

test('one-time items: what each refusal is called', async () => {
    const confirm = (jws = 'ad', kind = 'ad') => post(`/platform-payments/${kind}/apple`, { refId: AD, signedTransaction: jws });
    await code(confirm('forged'), 400, 'APPLE_NOT_VERIFIED');
    bought({ appAccountToken: userIdToAppAccountToken(BOB) });
    await code(confirm(), 409, 'APPLE_OTHER_ACCOUNT');
    bought();
    await code(confirm('ad', 'plus'), 409, 'APPLE_WRONG_PRODUCT');
    bought({ quantity: 2 });
    await code(confirm(), 409, 'APPLE_QUANTITY');
    bought({ revocationDate: Date.now() });
    await code(confirm(), 400, 'APPLE_REFUNDED');
    items = {};
    await code(confirm(), 502, 'APPLE_UNREACHABLE');

    bought();
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    await code(confirm(), 503, 'NOT_GIVEN_YET');
    w.db.AdCampaign.failNext = null;
    assert.equal((await confirm()).status, 200);
    bought({ transactionId: '301' }, 'second');
    await code(confirm('second'), 409, 'APPLE_NOTHING_TO_PAY_FOR');
});

test('Apple\'s notifications: no sign-in, limited per address, and an answer Apple understands', async () => {
    const handlers = subscriptionRouter.stack.find((layer) => layer.route?.path === '/apple/notification').route.stack.map((layer) => layer.handle);
    assert.equal(handlers[0], appStoreNotificationRateLimit);
    const notify = (body) => post('/subscription/apple/notification', body, null);
    w.appleHas();
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 200);
    assert.equal(w.row().plan, 'small_business');
    assert.equal((await notify({})).status, 400);
    assert.equal((await notify({ signedPayload: 'forged' })).status, 403);
    w.apple.down = true;
    assert.equal((await notify(w.notice('DID_RENEW'))).status, 500);
    assert.equal((await send('GET', '/subscription/apple/notification')).status, 401, 'nothing else is public there');
});

test('the website\'s payment webhook gives what an earlier attempt could not', async () => {
    mock.method(axios, 'get', async () => ({ data: { order_id: 'O1', order_status: 'PAID', order_amount: 826 } }));
    await PlatformPurchase.create({ userId: ALICE, kind: 'ad', refId: AD, amount: 700, total: 826, provider: 'cashfree', cashfreeOrderId: 'O1', status: 'paid' });
    const body = JSON.stringify({ data: { order: { order_id: 'O1' } } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', 'test').update(timestamp + body).digest('base64');
    const webhook = (headers) => send('POST', '/platform-payments/webhook', { body, headers });
    assert.equal((await webhook({})).status, 401);
    assert.equal(w.db.AdCampaign.rows[0].status, 'draft');
    assert.equal((await webhook({ 'x-webhook-timestamp': timestamp, 'x-webhook-signature': signature })).status, 200);
    assert.equal(w.db.AdCampaign.rows[0].status, 'running');
});
