import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { closeRedis } from './helpers/offline.js';
import { afterBilling, billing } from './helpers/billing.js';
import { ALICE, PRODUCT, call, configured, daysFromNow, setAppleEnv } from './helpers/apple.js';
import { appStoreNotification, verifyApplePurchase } from '../../src/controllers/subscription/appStore.js';
import { verifyGooglePlayPurchase, googlePlayNotification } from '../../src/controllers/subscription/googlePlay.js';
import { addOneMonth } from '../../src/controllers/subscription/activation.js';
import { createSubscriptionOrder, verifySubscriptionPayment } from '../../src/controllers/subscription/payment.js';
import { SUBSCRIPTION_PLANS } from '../../src/controllers/subscription/plans.js';
import { APPLE_MANAGE_URL, buildRenewalInfo } from '../../src/controllers/subscription/status.js';
import {
    isPossiblyBillingAppleSubscription, isRenewingAppleSubscription, persistActivation, toPublicSubscription,
} from '../../src/controllers/subscription/activation.js';
import { activationEvents } from '../../src/controllers/subscription/notices.js';
import { handleExpiredSubscriptions, sendExpiryReminders } from '../../src/jobs/subscriptionExpiry.job.js';
import { buildSubscriptionNotice } from '../../src/utils/subscriptionNotice.utils.js';
import { ALLOWED_SETTING_KEYS, DEFAULT_IOS_PURCHASES } from '../../src/constants/settings.js';
import { validateSettingValue } from '../../src/controllers/admin/settings.helpers.js';
import Subscription from '../../src/models/subscription.models.js';
import { subscriptionSyncRateLimit } from '../../src/middlewares/rateLimiter.middleware.js';
import subscriptionRouter from '../../src/routes/subscription.routes.js';
import { platformPayRouter } from '../../src/routes/phase4.routes.js';

// An App Store plan next to everything that already existed: Google Play, the
// website, the status screen, the nightly job and the notices.

await closeRedis();

let w;
let restoreEnv;
beforeEach(() => { restoreEnv = setAppleEnv(configured()); w = billing(mock); });
afterEach(async () => { await afterBilling(); mock.restoreAll(); restoreEnv(); });

const alice = { _id: ALICE };
const buyOnIphone = async (options) => {
    w.appleHas(options);
    const answer = await call(verifyApplePurchase, { user: alice, body: { signedTransaction: 'jws' } });
    assert.equal(answer.status, 200, answer.error?.message);
};
const renewalOff = { renewal: { autoRenewStatus: 0 } };

// ── The status screen ───────────────────────────────────────────────────────

test('status: an App Store plan renews, and is managed at Apple', () => {
    const endDate = new Date('2027-01-20T10:00:00Z');
    const renewing = buildRenewalInfo({ source: 'app_store', autoRenew: true, endDate, pendingPlan: 'basic', pendingPlanAt: endDate });
    assert.deepEqual(renewing, {
        source: 'app_store', autoRenew: true, endsOn: '2027-01-20T10:00:00.000Z', endsWithoutRenewal: false,
        pendingPlan: 'basic', pendingPlanAt: '2027-01-20T10:00:00.000Z', manageUrl: 'https://apps.apple.com/account/subscriptions',
    });
    assert.equal(APPLE_MANAGE_URL, 'https://apps.apple.com/account/subscriptions');
    const ending = buildRenewalInfo({ source: 'app_store', autoRenew: false, endDate });
    assert.deepEqual([ending.autoRenew, ending.endsWithoutRenewal], [false, true]);
    // The others are as they were.
    const earlier = new Date('2027-01-10T10:00:00Z');
    assert.equal(buildRenewalInfo({ source: 'google_play', autoRenew: true, endDate, pendingPlan: 'basic', pendingPlanAt: earlier }).endsOn, '2027-01-20T10:00:00.000Z');
    assert.match(buildRenewalInfo({ source: 'google_play', autoRenew: true, endDate, playProductId: 'basic' }).manageUrl, /play\.google\.com.*sku=basic/);
    assert.equal(buildRenewalInfo({ source: 'cashfree', autoRenew: true, endDate }).manageUrl, null);
    assert.equal(buildRenewalInfo({ source: 'cashfree', autoRenew: true, endDate }).autoRenew, false);
});

test('clients never see Apple\'s id for the subscription, nor the receipt that equals it', () => {
    const shown = toPublicSubscription({
        source: 'app_store', plan: 'basic', paymentId: '1', appleOriginalTransactionId: '1', appleProductId: PRODUCT.basic, appleEnvironment: 'Sandbox',
        redeemedPaymentIds: ['1'], playPurchaseToken: null, retiredPlayTokens: ['old'], sentNotices: ['x'],
    });
    assert.deepEqual(shown, { source: 'app_store', plan: 'basic', appleProductId: PRODUCT.basic, appleEnvironment: 'Sandbox' });
    // A website or Play plan keeps its receipt, as before.
    assert.equal(toPublicSubscription({ source: 'cashfree', paymentId: 'cf1' }).paymentId, 'cf1');
});

test('the data model knows the new source and the new fields, and rows from before still load', () => {
    assert.deepEqual(Subscription.schema.path('source').enumValues, ['cashfree', 'google_play', 'app_store']);
    const indexes = Subscription.schema.indexes().map(([fields]) => Object.keys(fields).join());
    assert.ok(indexes.includes('appleOriginalTransactionId'));
    const old = Subscription.hydrate({ _id: '64b7f0c2a1d3e4f5a6b7ffff', userId: ALICE, plan: 'basic', endDate: new Date() });
    assert.equal(old.appleOriginalTransactionId, null);
    assert.equal(old.source, 'cashfree');
    assert.equal(new Subscription({ userId: ALICE, plan: 'basic', endDate: new Date(), appleEnvironment: 'Moon' }).validateSync()?.errors?.appleEnvironment?.kind, 'enum');
});

test('"will it be charged again?" for a plan bought on the iPhone', () => {
    const row = { source: 'app_store', status: 'active', autoRenew: true, endDate: new Date(daysFromNow(5)), appleOriginalTransactionId: '1' };
    assert.equal(isRenewingAppleSubscription(row), true);
    assert.equal(isPossiblyBillingAppleSubscription(row), true);
    // Past its end but not ended: Apple may be in the grace period. Worth asking.
    const late = { ...row, endDate: new Date(daysFromNow(-1)) };
    assert.deepEqual([isRenewingAppleSubscription(late), isPossiblyBillingAppleSubscription(late)], [false, true]);
    for (const other of [{ ...row, autoRenew: false }, { ...row, status: 'expired' }, { ...row, source: 'google_play' }, { ...row, appleOriginalTransactionId: null }, null]) {
        assert.equal(isPossiblyBillingAppleSubscription(other), false);
    }
});

// ── The website ─────────────────────────────────────────────────────────────

test('the website does not sell a month on top of an App Store plan that renews', async () => {
    w.account(ALICE);
    await buyOnIphone();
    const order = () => call(createSubscriptionOrder, { user: alice, body: { plan: 'corporate' } });
    const refused = await order();
    assert.equal(refused.status, 409, 'a 403 would send them to the business profile form');
    assert.match(refused.error.message, /App Store/);

    // Turned off a moment ago in the iPhone's settings: Apple is asked, so they
    // are not told to turn off what they have just turned off.
    w.appleHas(renewalOff);
    mock.method(axios, 'post', async () => ({ data: { payment_session_id: 'session' } }));
    const sold = await order();
    // Past the check: it either sold or stopped at the missing Cashfree keys.
    assert.ok(sold.status === 200 || /CASHFREE/.test(sold.error.message), sold.error?.message);
    assert.equal(w.row().autoRenew, false, 'and our copy is corrected');
});

const orderOnWebsite = async (plan = 'corporate') => {
    mock.method(axios, 'post', async () => ({ data: { payment_session_id: 'session' } }));
    const { status, error } = await call(createSubscriptionOrder, { user: alice, body: { plan } });
    // Past the checks: it either sold or stopped at the missing Cashfree keys.
    return { sold: status === 200 || /CASHFREE/.test(error?.message), status, error };
};
let websitePayments = 0;
const payOnWebsite = (plan) => {
    const order = {
        order_id: `FN_${++websitePayments}`, order_status: 'PAID', order_amount: SUBSCRIPTION_PLANS[plan].price,
        order_note: `FinderNate ${SUBSCRIPTION_PLANS[plan].name} Subscription`, customer_details: { customer_id: ALICE },
    };
    mock.method(axios, 'get', async (url) => ({ data: /payments$/.test(url) ? [{ payment_status: 'SUCCESS', cf_payment_id: `cf${websitePayments}` }] : order }));
    return call(verifySubscriptionPayment, { user: alice, body: { plan, cashfreeOrderId: order.order_id } });
};

test('a test plan from TestFlight does not keep anybody from paying on the website', async () => {
    w.account(ALICE);
    await buyOnIphone({ tx: { environment: 'Sandbox', expiresDate: daysFromNow(1) } });
    const { sold, error } = await orderOnWebsite();
    assert.ok(sold, error?.message);
});

test('the website does not sell a plan while Apple is still trying to take the payment for one', async () => {
    w.account(ALICE);
    const lapsed = { purchaseDate: daysFromNow(-33), expiresDate: daysFromNow(-3) };
    await buyOnIphone({ tx: lapsed });
    const failed = (renewal) => w.appleHas({ status: 3, tx: lapsed, renewal: { isInBillingRetryPeriod: true, ...renewal } });
    failed();
    await call(appStoreNotification, { body: w.notice('DID_FAIL_TO_RENEW') });
    assert.equal(w.row().status, 'expired');

    const refused = await orderOnWebsite();
    assert.equal(refused.status, 409, 'a 403 would send them to the business profile form');
    assert.match(refused.error.message, /still trying to take the last payment.*turn off its renewal/);
    // Renewal switched off: Apple stops trying.
    failed({ autoRenewStatus: 0 });
    assert.ok((await orderOnWebsite()).sold);
    // It has worked a moment ago, and we have not heard yet.
    w.appleHas({ tx: { transactionId: '2', originalTransactionId: '100000000000001', purchaseDate: Date.now() } });
    assert.equal((await orderOnWebsite()).status, 409);
    // It simply ended, or so long ago that Apple has given up.
    w.appleHas({ status: 2, tx: lapsed });
    assert.ok((await orderOnWebsite()).sold);
    failed();
    w.row().endDate = new Date(daysFromNow(-70));
    const asked = w.apple.asked.length;
    assert.ok((await orderOnWebsite()).sold);
    assert.equal(w.apple.asked.length, asked);
    // Nobody is kept from buying because Apple does not answer about a plan that is over.
    w.row().endDate = new Date(daysFromNow(-3));
    w.apple.down = true;
    assert.ok((await orderOnWebsite()).sold);
});

test('a website month is added to the end of the plan they are on, not of the lower one Apple has already charged for', async () => {
    w.account(ALICE);
    const hours = 3600000;
    const ends = Date.now() + 10 * hours;
    await buyOnIphone({ tx: { productId: PRODUCT.premium, purchaseDate: daysFromNow(-30), expiresDate: ends }, renewal: { autoRenewProductId: PRODUCT.basic } });
    // Apple charges for the month of Basic some hours early, and then they turn renewal off.
    await buyOnIphone({
        tx: { productId: PRODUCT.basic, transactionId: '2', originalTransactionId: '100000000000001', purchaseDate: ends, expiresDate: ends + 30 * 24 * hours },
        renewal: { autoRenewStatus: 0 },
    });
    assert.deepEqual([w.row().plan, w.row().pendingPlan], ['corporate', 'basic']);

    assert.equal((await payOnWebsite('corporate')).status, 200);
    assert.deepEqual([w.row().source, w.row().plan], ['cashfree', 'corporate']);
    assert.equal(w.row().endDate.getTime(), addOneMonth(new Date(ends)).getTime(), 'ten hours and a month of Premium, not two months');
});

test('Apple refunds a period that a website month was added to: the unused part comes off, and goes back on when the refund is reversed', async () => {
    w.account(ALICE);
    const period = { purchaseDate: daysFromNow(-10), expiresDate: daysFromNow(20) };
    await buyOnIphone({ tx: period });
    await buyOnIphone({ tx: period, ...renewalOff });
    assert.equal((await payOnWebsite('small_business')).status, 200);
    const both = addOneMonth(new Date(period.expiresDate));
    assert.equal(w.row().endDate.getTime(), both.getTime());
    // A second website month keeps the note of the first.
    await payOnWebsite('small_business');
    const allThree = addOneMonth(both);
    assert.equal(w.row().endDate.getTime(), allThree.getTime());

    const notify = (type) => call(appStoreNotification, { body: w.notice(type) });
    w.appleHas({ status: 5, tx: { ...period, revocationDate: Date.now() } });
    assert.equal((await notify('REFUND')).status, 200);
    assert.ok(Math.abs(allThree.getTime() - w.row().endDate.getTime() - 20 * 86400000) < 5000, 'the 20 days that were left of it');
    assert.deepEqual([w.row().source, w.row().status, w.shop().plan], ['cashfree', 'active', 'plan2']);
    const after = w.row().endDate.getTime();
    assert.equal((await notify('REFUND')).status, 200);
    assert.equal(w.row().endDate.getTime(), after, 'once, however often Apple says it');

    w.appleHas({ tx: period, ...renewalOff });
    assert.equal((await notify('REFUND_REVERSED')).status, 200);
    assert.ok(Math.abs(w.row().endDate.getTime() - allThree.getTime()) < 5000);
    assert.equal((await notify('REFUND_REVERSED')).status, 200);
    assert.ok(Math.abs(w.row().endDate.getTime() - allThree.getTime()) < 5000);
    // Clients are not shown our notes.
    assert.ok(!('appleCarriedOver' in toPublicSubscription(w.row())) && !('appleAskedAt' in toPublicSubscription(w.row())));
});

test('a refund changes nothing about a website plan that does not contain Apple\'s time', async () => {
    w.account(ALICE);
    const period = { purchaseDate: daysFromNow(-10), expiresDate: daysFromNow(20) };
    await buyOnIphone({ tx: period, ...renewalOff });
    await payOnWebsite('corporate'); // another plan: it starts now, Apple's days are not in it
    await w.settled();
    const before = JSON.stringify(w.row());
    w.appleHas({ status: 5, tx: { ...period, revocationDate: Date.now() } });
    assert.equal((await call(appStoreNotification, { body: w.notice('REFUND') })).status, 200);
    assert.equal(JSON.stringify(w.row()), before);
});

test('a website payment that was already on its way is honoured, and Apple\'s fields go', async () => {
    const user = w.account(ALICE);
    await buyOnIphone();
    await persistActivation({ user, plan: 'corporate', startDate: new Date(), endDate: new Date(daysFromNow(30)), paymentId: 'cf1', source: 'cashfree', autoRenew: false });
    const row = w.row();
    assert.deepEqual([row.source, row.plan, row.paymentId], ['cashfree', 'corporate', 'cf1']);
    assert.deepEqual([row.appleOriginalTransactionId, row.appleProductId, row.appleEnvironment], [null, null, null]);
    assert.ok(row.redeemedPaymentIds.includes('100000000000001'), 'the App Store receipt stays spent');
});

// ── Google Play ─────────────────────────────────────────────────────────────

const playPurchase = (over = {}, line = {}) => ({
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', startTime: new Date().toISOString(), acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    externalAccountIdentifiers: { obfuscatedExternalAccountId: ALICE },
    lineItems: [{ productId: 'basic', expiryTime: new Date(daysFromNow(20)).toISOString(), latestSuccessfulOrderId: 'GPA.7', autoRenewingPlan: { autoRenewEnabled: true }, ...line }], ...over,
});
const buyOnAndroid = () => call(verifyGooglePlayPurchase, { user: alice, body: { purchaseToken: 'play-token' } });

test('a Google Play purchase on top of a renewing App Store plan: refused and not acknowledged, so Play refunds it', async () => {
    w.account(ALICE);
    await buyOnIphone();
    w.playAnswers({ 'play-token': playPurchase() });
    const before = JSON.stringify(w.row());
    const refused = await buyOnAndroid();
    assert.equal(refused.status, 409);
    assert.match(refused.error.message, /App Store/);
    assert.deepEqual(w.play.acknowledged, []);
    assert.equal(JSON.stringify(w.row()), before);

    // Once the App Store plan no longer renews it is a purchase like any other.
    w.appleHas(renewalOff);
    assert.equal((await buyOnAndroid()).status, 200);
    assert.deepEqual(w.play.acknowledged, ['play-token']);
    const row = w.row();
    assert.deepEqual([row.source, row.plan, row.playPurchaseToken], ['google_play', 'basic', 'play-token']);
    assert.equal(row.appleOriginalTransactionId, null);
});

test('a Google Play purchase on top of a test plan from TestFlight is a purchase like any other', async () => {
    w.account(ALICE);
    await buyOnIphone({ tx: { environment: 'Sandbox', expiresDate: daysFromNow(1) } });
    w.playAnswers({ 'play-token': playPurchase() });
    assert.equal((await buyOnAndroid()).status, 200);
    assert.deepEqual(w.play.acknowledged, ['play-token'], 'or Play would refund real money three days later');
    assert.equal(w.row().source, 'google_play');

    // Also a cancelled one, which a better plan that somebody pays for would cover.
    w.db.Subscription.rows.length = 0;
    await buyOnIphone({ tx: { environment: 'Sandbox', productId: PRODUCT.premium } });
    w.playAnswers({ 'play-token': playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' }, { autoRenewingPlan: { autoRenewEnabled: false } }) });
    const { status, data } = await buyOnAndroid();
    assert.deepEqual([status, data.ignored, w.row().source, w.row().plan], [200, false, 'google_play', 'basic']);
});

const playSays = async (purchase) => {
    w.playAnswers({ 'play-token': purchase });
    process.env.GOOGLE_PLAY_RTDN_SECRET = 'test';
    const data = Buffer.from(JSON.stringify({ packageName: 'com.findernate.app', subscriptionNotification: { purchaseToken: 'play-token' } })).toString('base64');
    const answer = await call(googlePlayNotification, { query: { token: 'test' }, body: { message: { data } } });
    delete process.env.GOOGLE_PLAY_RTDN_SECRET;
    return answer.status;
};

test('Google Play charges again for a plan that was on hold, beside an App Store plan: the owner is told', async () => {
    w.account(ALICE);
    w.db.Subscription.add({ userId: ALICE, source: 'google_play', plan: 'basic', status: 'expired', autoRenew: false, playPurchaseToken: 'play-token', paymentId: 'GPA.6', redeemedPaymentIds: ['GPA.6'], startDate: new Date(daysFromNow(-33)), endDate: new Date(daysFromNow(-3)) });
    await buyOnIphone(); // paid all the same: a payment that has been made is honoured
    assert.deepEqual(w.row().retiredPlayTokens, ['play-token']);
    const before = JSON.stringify(w.row());
    assert.equal(await playSays(playPurchase()), 200);
    assert.equal(await playSays(playPurchase()), 200);
    assert.equal(JSON.stringify(w.row()), before);
    assert.equal(new Set(w.alerts.map((alert) => alert.key)).size, 1);
    assert.match(w.alerts[0].subject, /two plans/);
    assert.deepEqual(w.alerts[0].details.slice(-3), [['Charged again in Google Play', 'Basic'], ['Google Play order', 'GPA.7'], ['Renews in the App Store', 'Pro']]);
    // A new purchase in Google Play is refused and refunded by Play itself: no email.
    w.alerts.length = 0;
    w.row().retiredPlayTokens = [];
    assert.equal(await playSays(playPurchase()), 200);
    assert.equal(w.alerts.length, 0);
});

test('Google Play: a plan whose ending stopped half way is finished by the next message', async () => {
    w.account(ALICE);
    w.db.Subscription.add({ userId: ALICE, source: 'google_play', plan: 'corporate', status: 'expired', autoRenew: false, playPurchaseToken: 'play-token', paymentId: 'GPA.6', startDate: new Date(daysFromNow(-33)), endDate: new Date(daysFromNow(-3)) });
    Object.assign(w.shop(), { plan: 'plan3', subscriptionStatus: 'active', isVerified: true });
    await playSays(playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }, { productId: 'corporate', expiryTime: new Date(daysFromNow(-3)).toISOString() }));
    assert.deepEqual([w.shop().plan, w.shop().isVerified], ['plan1', false]);
});

test('a cancelled Google Play purchase handed back does not replace a better App Store plan', async () => {
    w.account(ALICE);
    await buyOnIphone({ ...renewalOff, tx: { productId: PRODUCT.premium } });
    w.playAnswers({ 'play-token': playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' }, { autoRenewingPlan: { autoRenewEnabled: false } }) });
    const { status, data } = await buyOnAndroid();
    assert.equal(status, 200);
    assert.equal(data.ignored, true);
    assert.deepEqual(w.play.acknowledged, ['play-token']);
    assert.equal(w.row().source, 'app_store');
    assert.equal(w.row().plan, 'corporate');
});

test('a late Google Play notification about a plan the user moved from does not touch the App Store plan', async () => {
    w.account(ALICE);
    w.db.Subscription.add({ userId: ALICE, source: 'google_play', plan: 'basic', status: 'active', autoRenew: false, playPurchaseToken: 'play-token', paymentId: 'GPA.7', redeemedPaymentIds: ['GPA.7'], startDate: new Date(), endDate: new Date(daysFromNow(3)) });
    await buyOnIphone();
    assert.deepEqual(w.row().retiredPlayTokens, ['play-token']);
    w.playAnswers({ 'play-token': playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' }, { expiryTime: new Date(daysFromNow(-1)).toISOString(), autoRenewingPlan: undefined }) });
    process.env.GOOGLE_PLAY_RTDN_SECRET = 'test';
    const before = JSON.stringify(w.row());
    const data = Buffer.from(JSON.stringify({ packageName: 'com.findernate.app', subscriptionNotification: { purchaseToken: 'play-token' } })).toString('base64');
    assert.equal((await call(googlePlayNotification, { query: { token: 'test' }, body: { message: { data } } })).status, 200);
    delete process.env.GOOGLE_PLAY_RTDN_SECRET;
    assert.equal(JSON.stringify(w.row()), before);
});

// ── The nightly job ─────────────────────────────────────────────────────────

const pastItsEnd = () => { w.row().endDate = new Date(Date.now() - 60000); };

test('nightly: a plan past its end date is not ended on a guess; Apple says what it is', async () => {
    w.account(ALICE);
    await buyOnIphone();
    pastItsEnd();
    // Apple has charged again and we never heard.
    const { transaction } = w.appleHas({ tx: { transactionId: '100000000000002', originalTransactionId: '100000000000001', purchaseDate: Date.now(), expiresDate: daysFromNow(30) } });
    const result = await handleExpiredSubscriptions();
    assert.deepEqual([result.reconciledCount, result.successCount, result.failureCount], [1, 0, 0]);
    assert.equal(w.row().status, 'active');
    assert.equal(w.row().endDate.getTime(), transaction.expiresDate);

    // And when it really is over, it ends.
    pastItsEnd();
    w.appleHas({ status: 2, tx: { transactionId: '100000000000002', originalTransactionId: '100000000000001', purchaseDate: transaction.purchaseDate, expiresDate: Date.now() - 60000 } });
    await handleExpiredSubscriptions();
    assert.equal(w.row().status, 'expired');
    assert.equal(w.shop().plan, 'plan1');
});

test('nightly: when Apple cannot be asked the plan is left as it is', async () => {
    w.account(ALICE);
    await buyOnIphone();
    pastItsEnd();
    w.apple.down = true;
    assert.equal((await handleExpiredSubscriptions()).failureCount, 1);
    assert.equal(w.row().status, 'active');
    restoreEnv();
    restoreEnv = setAppleEnv({});
    const result = await handleExpiredSubscriptions();
    assert.deepEqual([result.reconciledCount, result.failureCount], [0, 0]);
    assert.equal(w.row().status, 'active');
});

test('reminders: never for a plan Apple renews; for a cancelled one yes, with the App Store in it', async () => {
    w.account(ALICE);
    await buyOnIphone({ tx: { expiresDate: daysFromNow(3) } });
    assert.equal((await sendExpiryReminders()).due, 0);

    w.appleHas({ ...renewalOff, tx: { expiresDate: daysFromNow(3) } });
    w.row().autoRenew = false;
    const summary = await sendExpiryReminders();
    assert.deepEqual([summary.due, summary.sent], [1, 1]);
    const text = w.notices().at(-1);
    assert.match(text, /Your Pro plan ends in 3 days/);
    assert.match(text, /Turn renewal back on in the App Store to keep it\./);
    assert.equal((await sendExpiryReminders()).alreadySent, 1, 'once');
});

test('reminders: a cancelled plan that Apple says renews again is corrected, not reminded', async () => {
    w.account(ALICE);
    await buyOnIphone({ tx: { expiresDate: daysFromNow(3) } });
    w.row().autoRenew = false; // our copy is behind
    const summary = await sendExpiryReminders();
    assert.deepEqual([summary.renewing, summary.sent], [1, 0]);
    assert.equal(w.row().autoRenew, true);
});

// ── Notices ─────────────────────────────────────────────────────────────────

test('a renewal in the App Store is not news; a new, higher or lower plan is', () => {
    const row = { source: 'app_store', plan: 'small_business', appleOriginalTransactionId: '1' };
    const before = { plan: 'small_business', status: 'active', entitledPlan: 'small_business', token: null, appleId: '1', pendingPlan: null, pendingPlanAt: null };
    assert.deepEqual(activationEvents(row, before), []);
    // Late: past its end date, but the same subscription goes on.
    assert.deepEqual(activationEvents(row, { ...before, entitledPlan: null }), []);
    assert.deepEqual(activationEvents({ ...row, plan: 'corporate' }, before), ['plan_changed']);
    assert.deepEqual(activationEvents(row, { ...before, plan: null, status: null, entitledPlan: null, appleId: null }), ['plan_changed']);
    assert.deepEqual(activationEvents(row, { ...before, status: 'expired', entitledPlan: null }), ['plan_changed']);
    assert.deepEqual(activationEvents({ ...row, pendingPlan: 'basic', pendingPlanAt: new Date() }, before), ['downgrade_scheduled']);
});

test('the words name the store the plan was bought in, and only that one', () => {
    const endDate = new Date('2027-01-20T06:30:00Z');
    const events = [
        { event: 'ending_soon', daysLeft: 7 }, { event: 'renewal_cancelled' }, { event: 'plan_ended' }, { event: 'plan_ended', reason: 'on_hold' },
        { event: 'plan_changed' }, { event: 'downgrade_scheduled', pendingPlan: 'basic' },
    ];
    const all = (source) => events.map((event) => JSON.stringify(buildSubscriptionNotice({ plan: 'small_business', endDate, source, ...event })));
    for (const text of all('app_store')) assert.doesNotMatch(text, /Google Play|findernate\.com|pay again/i);
    assert.equal(all('app_store').filter((text) => /App Store/.test(text)).length, 3);
    for (const text of [...all('google_play'), ...all('cashfree'), ...all(undefined)]) assert.doesNotMatch(text, /App Store/);

    // Word for word as before for the other two.
    assert.match(buildSubscriptionNotice({ event: 'ending_soon', plan: 'basic', endDate, daysLeft: 7, source: 'cashfree' }).message, /Pay again before it ends \(app or findernate\.com\) to keep it\.$/);
    assert.match(buildSubscriptionNotice({ event: 'ending_soon', plan: 'basic', endDate, daysLeft: 7, source: 'google_play' }).message, /Resubscribe in Google Play to keep it\.$/);
    assert.equal(buildSubscriptionNotice({ event: 'renewal_cancelled', plan: 'basic', endDate }).email.callout, 'Changed your mind? Resubscribe in Google Play before it ends to keep the plan.');
    assert.equal(buildSubscriptionNotice({ event: 'plan_ended', plan: 'basic', endDate, source: 'cashfree' }).email.callout, 'You can subscribe again at any time from the Subscription page in the app or on findernate.com.');
    assert.match(buildSubscriptionNotice({ event: 'plan_ended', reason: 'paused', plan: 'basic', endDate, source: 'google_play' }).message, /paused in Google Play/);
});

// ── The switch, and the routes ──────────────────────────────────────────────

test('the iPhone switch can be saved from admin, takes only true or false, and starts off', () => {
    assert.ok(ALLOWED_SETTING_KEYS.includes('IOS_PURCHASES_ENABLED'));
    assert.equal(validateSettingValue('IOS_PURCHASES_ENABLED', true).valid, true);
    assert.equal(validateSettingValue('IOS_PURCHASES_ENABLED', 'true').valid, false);
    assert.equal(DEFAULT_IOS_PURCHASES, false);
});

test('Apple\'s notifications need no sign-in, everything else does; sync is rate limited like Play\'s', () => {
    const order = subscriptionRouter.stack.map((layer) => layer.route?.path || 'sign-in required');
    const gate = order.indexOf('sign-in required');
    assert.ok(order.indexOf('/apple/notification') >= 0 && order.indexOf('/apple/notification') < gate);
    for (const path of ['/apple/precheck', '/apple/verify', '/apple/sync']) assert.ok(order.indexOf(path) > gate, path);
    const sync = (path) => subscriptionRouter.stack.find((layer) => layer.route?.path === path).route.stack.map((layer) => layer.handle);
    assert.ok(sync('/apple/sync').includes(subscriptionSyncRateLimit));
    assert.ok(sync('/google-play/sync').includes(subscriptionSyncRateLimit));

    const paid = platformPayRouter.stack.map((layer) => layer.route?.path || 'sign-in required');
    for (const path of ['/:kind/apple', '/:kind/apple/precheck']) assert.ok(paid.indexOf(path) > paid.indexOf('sign-in required'), path);
});
