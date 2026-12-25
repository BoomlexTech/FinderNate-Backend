import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// What the banner of a push says on an iPhone. The app leaves pointers to the
// website or Google Play out of its own list of notices, but iOS draws the banner
// itself, from what the server sends.

// The push client starts together with its module, so its key has to be there
// before anything is imported. It is made here and opens nothing.
const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});
Object.assign(process.env, { FIREBASE_PROJECT_ID: 'test', FIREBASE_CLIENT_EMAIL: 'push@example.test', FIREBASE_PRIVATE_KEY: privateKey });

const { closeRedis } = await import('./helpers/offline.js');
await closeRedis();
const { afterBilling, billing } = await import('./helpers/billing.js');
const { ALICE, BOB, call, daysFromNow } = await import('./helpers/apple.js');
const { getMessaging } = await import('../../src/config/firebase-admin.config.js');
const { fcmMessageFor } = await import('../../src/services/pushDelivery.service.js');
const { buildSubscriptionNotice } = await import('../../src/utils/subscriptionNotice.utils.js');
const { sendExpiryReminders } = await import('../../src/jobs/subscriptionExpiry.job.js');
const { default: UserDevice } = await import('../../src/models/userDevice.models.js');
const { default: PaidListing } = await import('../../src/models/paidListing.models.js');
const { default: Post } = await import('../../src/models/userPost.models.js');
const { User } = await import('../../src/models/user.models.js');
const { collectUpdateTokens } = await import('../../src/controllers/appUpdate.controllers.js');
const { adminListingDecision, runListingExpiry } = await import('../../src/controllers/listings.controllers.js');
const { runPlusReminders } = await import('../../src/controllers/businessGrowth.controllers.js');
const { recordUniqueViews } = await import('../../src/utils/viewMilestones.utils.js');

let w;
let sent;
beforeEach(() => {
    w = billing(mock, { models: [PaidListing, Post] });
    sent = [];
    mock.method(getMessaging(), 'send', async (message) => { sent.push(message); return 'id'; });
    mock.method(UserDevice, 'aggregate', async () => []);
});
afterEach(async () => { await afterBilling(); mock.restoreAll(); });

test('the banner says what happened, and what to do about it only when that is in the App Store', () => {
    const endDate = new Date('2027-01-20T06:30:00Z');
    const events = [
        { event: 'ending_soon', daysLeft: 3 }, { event: 'plan_ended', reason: 'on_hold' }, { event: 'plan_ended', reason: 'paused' },
        { event: 'plan_ended' }, { event: 'renewal_cancelled' }, { event: 'plan_changed' }, { event: 'plan_extended' },
        { event: 'downgrade_scheduled', pendingPlan: 'basic' },
    ];
    for (const source of ['cashfree', 'google_play', 'app_store', undefined]) {
        for (const event of events) {
            const notice = buildSubscriptionNotice({ plan: 'small_business', endDate, source, ...event });
            const banner = notice.iphoneMessage || notice.message;
            assert.doesNotMatch(banner, /findernate\.com|pay again|(resubscribe|update|resume)[^.]*Google Play/i);
            assert.match(banner, /^You/);
            assert.ok(notice.message.startsWith(banner), 'the facts are the same words');
        }
    }
    const own = buildSubscriptionNotice({ event: 'plan_ended', reason: 'on_hold', plan: 'basic', endDate, source: 'app_store' });
    assert.equal(own.iphoneMessage, own.message);
    assert.match(own.message, /in the App Store/);
});

test('only the part of a push that iPhones read differs', () => {
    const push = { title: 'T', body: 'Pay again (app or findernate.com).', type: 'subscription', data: { event: 'ending_soon', none: null } };
    const usual = fcmMessageFor('token', push);
    // The message as it has always been.
    assert.deepEqual(usual, {
        token: 'token',
        notification: { title: 'T', body: push.body },
        data: { event: 'ending_soon', type: 'subscription' },
        android: { priority: 'high', notification: { channelId: 'subscription', priority: 'default', defaultVibrateTimings: true, sound: 'default' } },
        apns: { payload: { aps: { alert: { title: 'T', body: push.body }, sound: 'default', contentAvailable: true } } },
    });
    const { apns, ...rest } = fcmMessageFor('token', { ...push, iphoneBody: 'It ends soon.' });
    const { apns: usualApns, ...usualRest } = usual;
    assert.deepEqual(rest, usualRest);
    assert.deepEqual(apns.payload.aps, { ...usualApns.payload.aps, alert: { title: 'T', body: 'It ends soon.' } });
});

test('a reminder about a website plan, all the way to the phone', async () => {
    w.account(ALICE, { fcmToken: 'phone' });
    w.db.Subscription.add({
        userId: ALICE, source: 'cashfree', plan: 'basic', status: 'active', autoRenew: false, paymentId: 'cf1', redeemedPaymentIds: ['cf1'],
        startDate: new Date(daysFromNow(-27)), endDate: new Date(daysFromNow(3)),
    });
    assert.equal((await sendExpiryReminders()).sent, 1);
    await w.settled();
    assert.equal(sent.length, 1);
    assert.match(sent[0].notification.body, /Pay again before it ends \(app or findernate\.com\) to keep it\.$/);
    assert.match(sent[0].apns.payload.aps.alert.body, /^Your Basic plan ends in 3 days, on .* and then moves to Free\.$/);
});

// ── Notices that ask somebody to boost, pay or renew ─────────────────────────

const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('an iPhone\'s banner says what happened; "boost it", "pay" and "renew" are left to the phones that sell it', async () => {
    w.account(ALICE, { fcmToken: 'phone', plusUntil: new Date(Date.now() - 1000) });
    const POST = '64b7f0c2a1d3e4f5a6b7b001';
    const listing = (over) => w.db.PaidListing.add({ userId: ALICE, postId: POST, days: 30, amount: 99, total: 116.82, status: 'active', endsAt: new Date(Date.now() - 1000), ...over });
    const FLAGGED = '64b7f0c2a1d3e4f5a6b71502';
    const cases = [
        ['reaching 50 views', async () => {
            w.db.Post.add({ _id: POST, userId: ALICE, contentType: 'product', postType: 'photo', engagement: { views: 49 } });
            await recordUniqueViews([POST], BOB);
        }, /consider boosting it$/, 'Your listing reached 50 views.'],
        ['a listing that has ended', () => { listing(); return runListingExpiry(); }, /Renew it to show it to everyone again\.$/, 'Your listing has ended.'],
        ['a listing that was approved', () => {
            listing({ _id: FLAGGED, status: 'flagged' });
            return call(adminListingDecision, { params: { id: FLAGGED }, body: { decision: 'approve' } });
        }, /Pay to make it visible to everyone\.$/, 'Your listing was approved.'],
        ['Findernate Plus that has ended', () => runPlusReminders(), /Renew to stay ad-free\.$/, 'Your Findernate Plus has ended.'],
    ];
    for (const [what, happens, android, iphone] of cases) {
        sent.length = 0;
        await happens();
        await turns(60);
        const message = sent.find(({ apns }) => apns.payload.aps.alert.body === iphone);
        assert.ok(message, `${what}: ${JSON.stringify(sent.map(({ apns }) => apns.payload.aps.alert.body))}`);
        assert.match(message.notification.body, android, 'Android as it has always been');
    }
});

test('"Tap to update from Google Play" goes to Android phones only', async () => {
    const devices = [
        { userId: ALICE, token: 'android-old', platform: 'android', appVersion: '4.9.40' },
        { userId: ALICE, token: 'android-new', platform: 'android', appVersion: '4.9.48' },
        { userId: ALICE, token: 'iphone', platform: 'ios', appVersion: '4.9.40' },
        { userId: BOB, token: 'browser', platform: 'web' },
        // How the endpoint of the oldest Android builds registers them.
        { userId: BOB, token: 'android-ancient', platform: 'other' },
    ];
    const users = [...devices.map(({ userId, token }) => ({ _id: userId, fcmToken: token })), { _id: BOB, fcmToken: 'android-unregistered' }];
    // The real function reads with cursors.
    const cursorOver = (rows) => ({ select: () => ({ lean: () => ({ cursor: () => rows[Symbol.iterator]() }) }) });
    mock.method(UserDevice, 'find', ({ platform }) => cursorOver(devices.filter((d) => (platform.$in ? platform.$in.includes(d.platform) : d.platform === platform))));
    mock.method(User, 'find', () => cursorOver(users));
    const tokens = (await collectUpdateTokens('4.9.48')).map(({ token }) => token);
    assert.deepEqual(tokens.sort(), ['android-ancient', 'android-old', 'android-unregistered']);
});
