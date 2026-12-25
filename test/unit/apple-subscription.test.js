import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { closeRedis } from './helpers/offline.js';
import { afterBilling, billing } from './helpers/billing.js';
import { ALICE, BOB, PRODUCT, call, configured, daysFromNow, setAppleEnv, subscription } from './helpers/apple.js';
import { AppStoreError, MAX_SIGNED_LENGTH, userIdToAppAccountToken } from '../../src/utils/appStore.rules.js';
import { appStore } from '../../src/config/appStore.config.js';
import {
    precheckApplePlan, verifyApplePurchase, syncAppleSubscription, appStoreNotification, reconcileAppleSubscription,
} from '../../src/controllers/subscription/appStore.js';
import { alignBusinessWithRow, persistDeactivation } from '../../src/controllers/subscription/activation.js';
import { buildRenewalInfo } from '../../src/controllers/subscription/status.js';
import { handleExpiredSubscriptions } from '../../src/jobs/subscriptionExpiry.job.js';
import Subscription from '../../src/models/subscription.models.js';

// Apple In-App Purchase for plans: the endpoints, on a database in memory. Apple's
// answers are made up; the signatures are tested in apple-config.test.js.

await closeRedis();

let w;
let restoreEnv;
beforeEach(() => { restoreEnv = setAppleEnv(configured()); w = billing(mock); });
afterEach(async () => { await afterBilling(); mock.restoreAll(); restoreEnv(); });

const alice = { _id: ALICE };
const bob = { _id: BOB };
const verify = (user = alice, signedTransaction = 'jws') => call(verifyApplePurchase, { user, body: { signedTransaction } });
const notify = (body) => call(appStoreNotification, { body });
const ORIGINAL = '100000000000001';
const later = (tx, over = {}) => ({ tx: { transactionId: '100000000000002', originalTransactionId: ORIGINAL, purchaseDate: Date.now() - 1000, expiresDate: daysFromNow(30), ...tx }, ...over });

const playPurchase = (over = {}) => ({
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    startTime: new Date(daysFromNow(-5)).toISOString(),
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    externalAccountIdentifiers: { obfuscatedExternalAccountId: ALICE },
    lineItems: [{ productId: 'corporate', expiryTime: new Date(daysFromNow(25)).toISOString(), latestSuccessfulOrderId: 'GPA.1', autoRenewingPlan: { autoRenewEnabled: true } }],
    ...over,
});
const playRow = (over = {}) => ({
    userId: ALICE, source: 'google_play', plan: 'corporate', status: 'active', autoRenew: true, playPurchaseToken: 'play-token', playProductId: 'corporate',
    paymentId: 'GPA.1', redeemedPaymentIds: ['GPA.1'], startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)), ...over,
});
const websiteRow = (over = {}) => ({
    userId: ALICE, source: 'cashfree', plan: 'small_business', status: 'active', autoRenew: false,
    paymentId: 'cf1', redeemedPaymentIds: ['cf1'], startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)), ...over,
});

// ── Before the payment sheet opens ──────────────────────────────────────────

const precheck = (plan = 'small_business', user = alice) => call(precheckApplePlan, { user, body: { plan } });

test('precheck: a business account may buy, and is told which product', async () => {
    w.account(ALICE);
    w.switchOn();
    const { status, data } = await precheck();
    assert.equal(status, 200);
    assert.deepEqual(data, { allowed: true, reason: null, message: null, productId: PRODUCT.pro });
    assert.equal((await precheck('corporate')).data.productId, PRODUCT.premium);
    assert.equal((await precheck('basic')).data.productId, PRODUCT.basic);
});

test('precheck: everything that would make us refuse is said before Apple charges', async () => {
    w.account(ALICE);
    w.account(BOB, { isBusinessProfile: false, businessProfileId: null });
    const said = async (plan, user) => {
        const { status, data } = await precheck(plan, user);
        assert.equal(status, 200);
        assert.equal(data.allowed, false);
        assert.ok(data.message.length > 20);
        // Read on an iPhone: never a pointer to another way to pay.
        assert.doesNotMatch(data.message, /findernate\.com|website|₹|cashfree|coming soon/i);
        assert.equal(data.productId, { small_business: PRODUCT.pro, corporate: PRODUCT.premium }[plan]);
        return data;
    };
    assert.equal((await said('small_business', alice)).reason, 'disabled', 'off until an admin switches it on');

    w.switchOn();
    assert.equal((await said('small_business', bob)).reason, 'not_business');
    process.env.PLANS_COMING_SOON = 'corporate';
    assert.equal((await said('corporate', alice)).reason, 'coming_soon');
    assert.equal((await precheck('small_business')).data.allowed, true);

    w.db.Subscription.add(playRow());
    const play = await said('small_business', alice);
    assert.equal(play.reason, 'google_play_renews');
    assert.match(play.message, /Premium plan was bought in Google Play/);
});

test('precheck: business mode without a finished business profile is not a business yet', async () => {
    w.account(ALICE, { businessProfileId: null });
    w.switchOn();
    assert.equal((await precheck()).data.reason, 'not_business');
});

test('precheck: whether a Google Play plan renews is asked of Play, not read from our copy', async () => {
    w.account(ALICE);
    w.switchOn();
    w.db.Subscription.add(playRow());
    const cancelled = playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' });
    cancelled.lineItems[0].autoRenewingPlan = { autoRenewEnabled: false };
    w.playAnswers({ 'play-token': cancelled });
    // They have just turned renewal off in Play; we had not heard.
    assert.equal((await precheck()).data.allowed, true);

    w.play.purchases['play-token'] = playPurchase();
    w.db.Subscription.rows[0].autoRenew = true;
    assert.equal((await precheck()).data.reason, 'google_play_renews');
});

test('precheck: a Google Play plan on hold or paused is over for us, but Play is going to charge for it again', async () => {
    w.account(ALICE);
    w.switchOn();
    w.db.Subscription.add(playRow({ status: 'expired', autoRenew: false, endDate: new Date(daysFromNow(-3)) }));
    const say = (subscriptionState, autoRenewEnabled = true) => {
        const purchase = playPurchase({ subscriptionState });
        purchase.lineItems[0].autoRenewingPlan = { autoRenewEnabled };
        w.playAnswers({ 'play-token': purchase });
    };
    for (const state of ['SUBSCRIPTION_STATE_ON_HOLD', 'SUBSCRIPTION_STATE_PAUSED', 'SUBSCRIPTION_STATE_ACTIVE']) {
        say(state);
        const { data } = await precheck();
        assert.deepEqual([data.allowed, data.reason], [false, 'google_play_renews'], state);
        assert.match(data.message, /Premium plan was bought in Google Play, which is going to charge for it again/);
        assert.doesNotMatch(data.message, /findernate\.com|website|₹|coming soon/i);
    }
    // Really over, renewal switched off while on hold, or so long ago that Play has given up.
    say('SUBSCRIPTION_STATE_EXPIRED');
    assert.equal((await precheck()).data.allowed, true);
    say('SUBSCRIPTION_STATE_ON_HOLD', false);
    assert.equal((await precheck()).data.allowed, true);
    say('SUBSCRIPTION_STATE_ON_HOLD');
    w.row().endDate = new Date(daysFromNow(-90));
    assert.equal((await precheck()).data.allowed, true);
    // Nobody is kept from buying because Play does not answer about a plan that is over.
    w.row().endDate = new Date(daysFromNow(-3));
    w.play.purchases['play-token'] = undefined;
    assert.equal((await precheck()).data.allowed, true);
});

test('precheck: an unknown plan is a mistake, and a server without Apple says so', async () => {
    w.account(ALICE);
    for (const plan of ['free', 'gold', null, { $ne: null }]) assert.equal((await precheck(plan)).status, 400);
    restoreEnv();
    restoreEnv = setAppleEnv({});
    assert.equal((await precheck()).status, 503);
    assert.equal((await verify()).status, 503);
    assert.equal((await call(syncAppleSubscription, { user: alice })).status, 503);
    assert.equal((await notify({ signedPayload: 'x' })).status, 503);
});

// ── A purchase ──────────────────────────────────────────────────────────────

test('verify: a first purchase switches the plan on', async () => {
    w.account(ALICE);
    const { transaction } = w.appleHas();
    const { status, data, body } = await verify();
    assert.equal(status, 200);

    const row = w.row();
    assert.equal(row.source, 'app_store');
    assert.equal(row.plan, 'small_business');
    assert.equal(row.status, 'active');
    assert.equal(row.endDate.getTime(), transaction.expiresDate, 'the end is Apple\'s, not one we worked out');
    assert.equal(row.autoRenew, true);
    assert.equal(row.paymentId, transaction.transactionId);
    assert.deepEqual(row.redeemedPaymentIds, [transaction.transactionId]);
    assert.equal(row.appleOriginalTransactionId, ORIGINAL);
    assert.equal(row.appleProductId, PRODUCT.pro);
    assert.equal(row.appleEnvironment, 'Production');
    assert.deepEqual([w.shop().plan, w.shop().subscriptionStatus, w.shop().isVerified], ['plan2', 'active', true]);

    // The same fields the Google Play answer has, so the app reads both the same way.
    assert.deepEqual(Object.keys(data).sort(), ['business', 'features', 'ignored', 'message', 'paymentId', 'subscription', 'tier']);
    assert.equal(data.tier, 'small_business');
    assert.equal(data.ignored, false);
    assert.equal(data.features.calling.hasAccess, true);
    assert.equal(data.subscription.source, 'app_store');
    assert.equal(data.subscription.pendingPlan, null);
    assert.match(data.message, /upgraded to Pro/);
    // Apple's id for the subscription is nobody's business but ours.
    assert.ok(!JSON.stringify(body).includes(ORIGINAL));

    await w.settled();
    assert.deepEqual(w.notices(), [`You are now on Pro. Active until ${formatDay(transaction.expiresDate)}.`]);
});

const formatDay = (ms) => {
    const ist = new Date(ms + 330 * 60000);
    return `${ist.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
};

test('verify: the same purchase again changes nothing and is no error', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    const before = JSON.stringify(w.row());
    const again = await verify();
    assert.equal(again.status, 200);
    assert.match(again.data.message, /already active/);
    assert.equal(JSON.stringify(w.row()), before);
    assert.equal(w.metrics().successfulPayments, 1);
});

test('verify and Apple\'s notification at the same moment: one activation, and both are answered', async () => {
    w.account(ALICE);
    w.appleHas();
    const answers = await Promise.all([verify(), notify(w.notice('SUBSCRIBED')), verify(), notify(w.notice('SUBSCRIBED'))]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200]);
    assert.equal(w.db.Subscription.rows.length, 1);
    assert.equal(w.row().status, 'active');
    assert.equal(w.shop().plan, 'plan2');
    assert.equal(w.metrics().successfulPayments, 1);
    await w.settled();
    assert.equal(w.notices().length, 1, 'told once');
});

test('verify: an old transaction only says where to look; Apple\'s current answer decides', async () => {
    w.account(ALICE);
    // Bought Basic, has since moved up to Premium. The app still holds the first one.
    w.appleHas({ tx: { productId: PRODUCT.basic } }, 'old');
    w.appleHas(later({ productId: PRODUCT.premium }), 'new');
    const { data } = await verify(alice, 'old');
    assert.equal(data.tier, 'corporate');
    assert.equal(w.row().plan, 'corporate');
    assert.equal(w.row().paymentId, '100000000000002');
});

test('verify: refunded, ended or unpaid since → refused for good, and the plan is switched off', async () => {
    for (const [answer, words] of [
        [{ status: 5, tx: { revocationDate: Date.now() } }, /refunded/],
        [{ status: 2, tx: { expiresDate: daysFromNow(-1) } }, /ended/],
        [{ status: 3, tx: { expiresDate: daysFromNow(-1) } }, /payment/],
    ]) {
        mock.restoreAll();
        w = billing(mock);
        w.account(ALICE);
        w.appleHas();
        await verify();
        w.appleHas(answer);
        const { error, status } = await verify();
        assert.equal(status, 400, 'the app may finish it');
        assert.match(error.message, words);
        assert.equal(w.row().status, 'expired');
        assert.equal(w.shop().plan, 'plan1');
        await w.settled();
    }
});

test('verify: a purchase of another account is refused, whoever holds the phone', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas();
    const { status, error } = await verify(bob);
    assert.equal(status, 403);
    assert.match(error.message, /different account/);
    assert.equal(Array.isArray(error.errors), false, 'an object: the app reads a list on a 403 as the legal gate');
    assert.equal(w.db.Subscription.rows.length, 0);
    assert.equal(w.apple.asked.length, 0, 'not worth a question to Apple');
});

test('verify: a purchase that names nobody is refused, kept open, and reported once', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { appAccountToken: undefined } });
    const { status, error } = await verify();
    assert.equal(status, 409);
    assert.match(error.message, /not linked/);
    assert.equal(w.db.Subscription.rows.length, 0);
    assert.equal(w.alerts.length, 1);
    assert.match(w.alerts[0].key, /100000000000001/);
});

test('verify: a plan changed in the iPhone\'s Settings may come without the account, and is still theirs', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    w.appleHas(later({ productId: PRODUCT.premium, appAccountToken: undefined }));
    const { status, data } = await verify();
    assert.equal(status, 200);
    assert.equal(data.tier, 'corporate');
});

test('verify: only a plan product, only a business account, only with a transaction', async () => {
    w.account(ALICE);
    w.account(BOB, { isBusinessProfile: false });
    w.appleHas({ tx: { productId: PRODUCT.ad7 } }, 'ad');
    assert.equal((await verify(alice, 'ad')).status, 409);
    assert.equal((await verify(alice, 'forged')).status, 400);
    assert.equal((await call(verifyApplePurchase, { user: alice, body: {} })).status, 400);
    assert.equal((await call(verifyApplePurchase, { user: alice, body: { signedTransaction: { $ne: null } } })).status, 400);
    w.appleHas({ tx: { appAccountToken: userIdToAppAccountToken(BOB) } });
    const notBusiness = await verify(bob);
    assert.equal(notBusiness.status, 403);
    assert.equal(w.db.Subscription.rows.length, 0);
});

test('verify: when Apple does not answer nothing is decided, and the app is told to try again', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    const before = JSON.stringify(w.row());
    w.apple.down = true;
    assert.equal((await verify()).status, 502);
    w.apple.down = false;
    w.apple.now = {}; // the signature is fine, but Apple's server does not know it (yet)
    assert.equal((await verify()).status, 502);
    w.appleHas({ status: 9 }); // a status that does not exist today
    assert.equal((await verify()).status, 502);
    assert.equal(JSON.stringify(w.row()), before);
});

test('verify: far too much text to be a transaction is refused before anybody looks at it', async () => {
    w.account(ALICE);
    const looked = mock.method(appStore, 'verifyTransaction', async () => { throw new Error('should not be asked'); });
    assert.equal((await verify(alice, 'x'.repeat(MAX_SIGNED_LENGTH + 1))).status, 400);
    assert.equal(looked.mock.callCount(), 0);
});

test('Apple\'s answer is from before the purchase: "try again", not "this plan has ended"', async () => {
    w.account(ALICE);
    // The plan ran out weeks ago...
    const { transaction: over } = w.appleHas({ status: 2, tx: { purchaseDate: daysFromNow(-60), expiresDate: daysFromNow(-30) } }, 'old');
    w.db.Subscription.add({
        userId: ALICE, source: 'app_store', plan: 'small_business', status: 'expired', autoRenew: false, appleOriginalTransactionId: ORIGINAL,
        appleEnvironment: 'Production', paymentId: over.transactionId, redeemedPaymentIds: [over.transactionId], startDate: new Date(daysFromNow(-60)), endDate: new Date(daysFromNow(-30)),
    });
    // ...and they have just subscribed again. Apple's status answer does not know yet.
    const behind = w.apple.now[ORIGINAL];
    w.appleHas(later({}), 'new');
    const upToDate = w.apple.now[ORIGINAL];
    w.apple.now[ORIGINAL] = behind;
    const early = await verify(alice, 'new');
    assert.equal(early.status, 502, 'a 400 would make the app finish what was paid a second ago');
    assert.equal(early.error.errors.errorCode, 'APPLE_UNREACHABLE');
    assert.equal((await notify(w.notice('SUBSCRIBED', 'new'))).status, 500, 'and Apple has to repeat this, or nobody hears of it');
    assert.equal(w.row().status, 'expired');
    // The purchase that did end is still over, and may be finished.
    const done = await verify(alice, 'old');
    assert.deepEqual([done.status, done.error.errors.errorCode], [400, 'APPLE_ENDED']);

    w.apple.now[ORIGINAL] = upToDate;
    assert.equal((await verify(alice, 'new')).status, 200);
    assert.deepEqual([w.row().status, w.row().paymentId], ['active', '100000000000002']);
});

test('Apple\'s answer is from before an upgrade: "try again", not "active" with the old plan', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { productId: PRODUCT.basic } });
    await verify();
    const behind = w.apple.now[ORIGINAL];
    w.appleHas(later({ productId: PRODUCT.premium }), 'upgrade');
    const upToDate = w.apple.now[ORIGINAL];
    w.apple.now[ORIGINAL] = behind;
    assert.equal((await verify(alice, 'upgrade')).status, 502);
    assert.equal(w.row().plan, 'basic');
    w.apple.now[ORIGINAL] = upToDate;
    assert.equal((await verify(alice, 'upgrade')).data.tier, 'corporate');
});

test('verify: test purchases count as plans but not as money', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { environment: 'Sandbox' } });
    assert.equal((await verify()).status, 200);
    assert.equal(w.row().appleEnvironment, 'Sandbox');
    assert.deepEqual(w.apple.asked[0], [ORIGINAL, 'Sandbox'], 'asked on the sandbox server');
    assert.deepEqual([w.metrics().successfulPayments, w.metrics().totalRevenue], [0, 0]);

    // A real one is counted with what Apple charged.
    w.account(BOB);
    w.appleHas({ tx: { originalTransactionId: '7', transactionId: '7', appAccountToken: userIdToAppAccountToken(BOB), price: 29000, productId: PRODUCT.premium } }, 'real');
    await verify(bob, 'real');
    assert.deepEqual([w.metrics().successfulPayments, w.metrics().totalRevenue], [1, 29]);
});

test('the logs trace a purchase without Apple\'s id for the subscription or the signed transaction', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { transactionId: '555' } });
    await verify();
    w.appleHas({ status: 2, tx: { transactionId: '555', expiresDate: Date.now() - 1000 } });
    await verify();
    await notify(w.notice('EXPIRED'));
    assert.ok(w.logged.some((entry) => entry.includes('"555"')), 'the receipt number is there');
    for (const entry of [...w.logged, ...w.lines]) {
        assert.ok(!entry.includes(ORIGINAL), entry);
        assert.ok(!entry.includes('jws'), entry);
    }
});

test('the logs, for a first purchase: its receipt number IS Apple\'s id for the subscription, so only a fingerprint is written', async () => {
    w.account(ALICE);
    w.appleHas(); // transactionId and originalTransactionId are the same
    await verify();
    w.appleHas({ status: 2, tx: { expiresDate: Date.now() - 1000 } });
    await verify();
    const payments = w.logged.filter((entry) => /Payment (Verification|Successful)/.test(entry));
    assert.ok(payments.length >= 3 && payments.every((entry) => /"paymentId":"tok_[0-9a-f]{12}"/.test(entry)));
    for (const entry of [...w.logged, ...w.lines]) assert.ok(!entry.includes(ORIGINAL), entry);
});

test('verify: a price in another currency is a payment, but not that many rupees', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { price: 1990, currency: 'USD' } });
    await verify();
    assert.deepEqual([w.metrics().successfulPayments, w.metrics().totalRevenue], [1, 0]);
});

test('verify: APPLE_SANDBOX_MODE decides who may use test purchases', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { environment: 'Sandbox' } });
    process.env.APPLE_SANDBOX_MODE = 'testers';
    assert.equal((await verify()).status, 400);
    assert.equal(w.db.Subscription.rows.length, 0);
    process.env.APPLE_SANDBOX_TESTERS = ALICE;
    assert.equal((await verify()).status, 200);
});

// ── On top of what the account already has ───────────────────────────────────

test('on top of a Google Play plan that renews: 409, nothing granted, the owner is told; it applies once Play stops', async () => {
    w.account(ALICE);
    w.db.Subscription.add(playRow());
    w.playAnswers({ 'play-token': playPurchase() });
    w.appleHas();
    const before = JSON.stringify(w.row());

    const refused = await verify();
    assert.equal(refused.status, 409);
    assert.match(refused.error.message, /Google Play/);
    assert.doesNotMatch(refused.error.message, /pay (again|on)|website|findernate\.com/i);
    assert.equal(JSON.stringify(w.row()), before);

    assert.equal(w.alerts.length, 1);
    assert.match(w.alerts[0].subject, /two plans/);
    assert.deepEqual(w.alerts[0].details.find(([label]) => label === 'Already renewing')[1], 'Premium through Google Play');
    assert.match(w.alerts[0].key, /:100000000000001$/, 'one key per charge, so it is one email however often the app retries');
    assert.ok(!JSON.stringify(w.alerts).includes('jws'));

    // The Play plan is cancelled. Nobody told us; the app hands the purchase back.
    const cancelled = playPurchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' });
    cancelled.lineItems[0].autoRenewingPlan = { autoRenewEnabled: false };
    w.play.purchases['play-token'] = cancelled;
    assert.equal((await verify()).status, 200);
    const row = w.row();
    assert.equal(row.source, 'app_store');
    assert.equal(row.plan, 'small_business');
    // Exactly as the website path does it: the Play token is retired, not forgotten.
    assert.equal(row.playPurchaseToken, null);
    assert.equal(row.playProductId, null);
    assert.deepEqual(row.retiredPlayTokens, ['play-token']);
});

test('on top of another App Store subscription that renews: 409 and the owner is told', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    w.appleHas({ tx: { originalTransactionId: '200000000000001', transactionId: '200000000000001', productId: PRODUCT.premium } }, 'second');
    const refused = await verify(alice, 'second');
    assert.equal(refused.status, 409);
    assert.match(refused.error.message, /another Apple Account/);
    assert.equal(w.row().appleOriginalTransactionId, ORIGINAL);
    assert.equal(w.row().plan, 'small_business');
    assert.equal(w.alerts.length, 1);

    // The first one is switched off in the App Store: the second one applies.
    w.appleHas({ renewal: { autoRenewStatus: 0 } });
    assert.equal((await verify(alice, 'second')).status, 200);
    assert.equal(w.row().appleOriginalTransactionId, '200000000000001');
    assert.equal(w.row().plan, 'corporate');
    // The first one ending later is not this row's business any more.
    w.appleHas({ status: 2, tx: { expiresDate: daysFromNow(-1) } });
    assert.equal((await notify(w.notice('EXPIRED'))).status, 200);
    assert.equal(w.row().status, 'active');
    assert.equal(w.shop().plan, 'plan3');
});

test('on top of a website plan: the App Store plan takes over', async () => {
    w.account(ALICE);
    w.db.Subscription.add(websiteRow());
    w.appleHas();
    assert.equal((await verify()).status, 200);
    assert.equal(w.row().source, 'app_store');
    assert.deepEqual(w.row().redeemedPaymentIds, ['cf1', ORIGINAL], 'the website receipt stays spent');
});

test('a second tester with another sandbox Apple Account can buy on the same account; nobody is told about double payments', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { environment: 'Sandbox', productId: PRODUCT.pro } }, 'first');
    assert.equal((await verify(alice, 'first')).status, 200);
    w.appleHas({ tx: { environment: 'Sandbox', productId: PRODUCT.premium, originalTransactionId: '2', transactionId: '2' } }, 'second');
    const { status, data } = await verify(alice, 'second');
    assert.deepEqual([status, data.tier], [200, 'corporate']);
    assert.equal(w.row().appleOriginalTransactionId, '2');
    assert.equal(w.alerts.length, 0);
    // The first one goes on renewing every few minutes, and does not take the plan back.
    w.appleHas({ tx: { environment: 'Sandbox', productId: PRODUCT.pro, transactionId: '3', originalTransactionId: ORIGINAL, purchaseDate: Date.now() } }, 'renewed');
    assert.equal((await notify(w.notice('DID_RENEW', 'renewed'))).status, 200);
    assert.equal(w.row().plan, 'corporate');
});

test('a notification alone does not replace a plan the person has paid for; the app they are signed in to does', async () => {
    // The phone chooses the account a purchase names, and account ids are public. This
    // may be Bob's purchase, made in Alice's name.
    const cancelledPlay = playRow({ autoRenew: false });
    const otherAppleAccount = {
        userId: ALICE, source: 'app_store', plan: 'corporate', status: 'active', autoRenew: false, appleOriginalTransactionId: '7', appleEnvironment: 'Production',
        paymentId: '7', redeemedPaymentIds: ['7'], startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)),
    };
    for (const paid of [websiteRow({ plan: 'corporate' }), cancelledPlay, otherAppleAccount]) {
        for (const environment of ['Production', 'Sandbox']) {
            mock.restoreAll();
            w = billing(mock);
            w.account(ALICE);
            w.db.Subscription.add(paid);
            const before = JSON.stringify(w.row());
            w.appleHas({ tx: { productId: PRODUCT.basic, environment } });
            assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 200);
            assert.equal(JSON.stringify(w.row()), before, `${paid.source}, ${environment}`);
            // He gets his money back. Hers is not touched.
            w.appleHas({ status: 5, tx: { productId: PRODUCT.basic, environment, revocationDate: Date.now() } });
            assert.equal((await notify(w.notice('REFUND'))).status, 200);
            assert.equal(JSON.stringify(w.row()), before);
            await w.settled();
            assert.deepEqual(w.notices(), []);
        }
    }
    // An honest buyer: the notification comes first, and then the app hands it in.
    mock.restoreAll();
    w = billing(mock);
    w.account(ALICE);
    w.db.Subscription.add(websiteRow({ plan: 'corporate' }));
    w.appleHas({ tx: { productId: PRODUCT.basic } });
    await notify(w.notice('SUBSCRIBED'));
    assert.equal((await verify()).status, 200);
    assert.deepEqual([w.row().source, w.row().plan], ['app_store', 'basic']);
    // And with nothing to lose the notification is enough, also over a test plan.
    w.row().appleEnvironment = 'Sandbox';
    w.appleHas({ tx: { originalTransactionId: '9', transactionId: '9' } }, 'real');
    await notify(w.notice('SUBSCRIBED', 'real'));
    assert.deepEqual([w.row().appleOriginalTransactionId, w.row().appleEnvironment], ['9', 'Production']);
});

test('a failed payment works after all, and meanwhile they have bought a plan on the website: the owner is told', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { purchaseDate: daysFromNow(-30), expiresDate: Date.now() - 1000 } });
    await verify();
    w.appleHas({ status: 3, tx: { purchaseDate: daysFromNow(-30), expiresDate: Date.now() - 1000 } });
    await notify(w.notice('DID_FAIL_TO_RENEW'));
    assert.equal(w.row().status, 'expired');
    // A month on the website: the App Store fields are cleared, the receipts stay.
    Object.assign(w.row(), { status: 'active', source: 'cashfree', plan: 'corporate', paymentId: 'cf1', autoRenew: false, endDate: new Date(daysFromNow(30)), appleOriginalTransactionId: null, appleAskedAt: null });

    w.appleHas(later({ transactionReason: 'RENEWAL' }));
    assert.equal((await notify(w.notice('DID_RENEW'))).status, 200);
    assert.deepEqual([w.row().source, w.row().plan], ['cashfree', 'corporate'], 'the better plan is not lost behind their back');
    assert.equal(w.alerts.length, 1);
    assert.match(w.alerts[0].subject, /two plans/);
    assert.match(w.alerts[0].details.find(([label]) => label === 'Also running')[1], /^Premium through the website, until /);

    // They open the iPhone app, which hands the renewal in: Apple goes on charging for it.
    assert.equal((await verify()).status, 200);
    assert.deepEqual([w.row().source, w.row().plan], ['app_store', 'small_business']);
    assert.equal(new Set(w.alerts.map((alert) => alert.key)).size, 1, 'one email for one charge');
});

test('a cancelled App Store plan handed back does not replace a longer website plan', async () => {
    w.account(ALICE);
    w.db.Subscription.add(websiteRow({ endDate: new Date(daysFromNow(60)) }));
    w.appleHas({ renewal: { autoRenewStatus: 0 } });
    const before = JSON.stringify(w.row());
    const { status, data } = await verify();
    assert.equal(status, 200, 'the app may finish it');
    assert.equal(data.ignored, true);
    assert.equal(data.tier, 'small_business');
    assert.equal(data.subscription.source, 'cashfree');
    assert.equal(JSON.stringify(w.row()), before);
});

test('a downgrade is scheduled: the plan stays, and the answer says what comes next', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { productId: PRODUCT.premium } });
    await verify();
    const { transaction } = w.appleHas({ tx: { productId: PRODUCT.premium }, renewal: { autoRenewProductId: PRODUCT.basic } });
    const { data } = await verify();
    assert.equal(data.tier, 'corporate');
    assert.equal(data.subscription.pendingPlan, 'basic');
    assert.equal(new Date(data.subscription.pendingPlanAt).getTime(), transaction.expiresDate);
    assert.equal(data.message, `Your Premium plan stays active until ${formatDay(transaction.expiresDate)} and then changes to Basic.`);
    await w.settled();
    assert.ok(w.notices().some((text) => /will switch from Premium to Basic/.test(text)));

    // It lands with the next renewal, while the app is closed. (A month has passed.)
    Object.assign(w.row(), { startDate: new Date(daysFromNow(-30)), endDate: new Date(Date.now() - 1000), pendingPlanAt: new Date(Date.now() - 1000) });
    w.appleHas(later({ productId: PRODUCT.basic, purchaseDate: Date.now() - 1000 }));
    await notify(w.notice('DID_RENEW'));
    assert.equal(w.row().plan, 'basic');
    assert.equal(w.row().pendingPlan, null);
    assert.equal(w.shop().plan, 'basic');
});

// Apple charges for the next month during the last day of this one, and dates it
// from the day it begins.
const HOUR = 3600000;
const lastHours = (plan, over = {}) => ({ tx: { productId: plan, purchaseDate: daysFromNow(-30), expiresDate: Date.now() + 10 * HOUR }, ...over });
const chargedEarly = (plan, over = {}) => later({ productId: plan, purchaseDate: Date.now() + 10 * HOUR, expiresDate: daysFromNow(30) + 10 * HOUR, ...over });

test('a downgrade that Apple charges some hours early waits for its day: the higher plan is paid until then', async () => {
    w.account(ALICE);
    w.appleHas(lastHours(PRODUCT.premium));
    await verify();
    const { transaction: premium } = w.appleHas(lastHours(PRODUCT.premium, { renewal: { autoRenewProductId: PRODUCT.basic } }));
    await notify(w.notice('DID_CHANGE_RENEWAL_PREF'));
    await w.settled();
    const told = w.notices().length;

    const { transaction: basic } = w.appleHas(chargedEarly(PRODUCT.basic));
    const answers = await Promise.all([notify(w.notice('DID_RENEW')), verify(), notify(w.notice('DID_RENEW'))]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
    const row = w.row();
    assert.deepEqual([row.plan, row.status, row.paymentId], ['corporate', 'active', premium.transactionId]);
    assert.equal(w.shop().plan, 'plan3');
    assert.deepEqual([row.pendingPlan, row.pendingPlanAt.getTime()], ['basic', premium.expiresDate]);
    assert.equal(row.endDate.getTime(), basic.expiresDate, 'no hour without a plan while the change is being made');
    // What the app shows is the day the plan they see ends.
    assert.equal(new Date(buildRenewalInfo(row).endsOn).getTime(), premium.expiresDate);
    assert.equal(answers[1].data.tier, 'corporate');
    assert.match(answers[1].data.message, /^Your Premium plan stays active until .* and then changes to Basic\.$/);
    await w.settled();
    assert.equal(w.notices().length, told, 'they knew already');

    // The nightly job leaves it alone until the day has come, and then changes it.
    assert.equal((await handleExpiredSubscriptions()).expiredCount, 0);
    row.pendingPlanAt = new Date(Date.now() - 1000);
    w.appleHas(chargedEarly(PRODUCT.basic, { purchaseDate: Date.now() - 1000 }));
    assert.equal((await handleExpiredSubscriptions()).reconciledCount, 1);
    assert.deepEqual([w.row().plan, w.row().pendingPlan, w.row().paymentId], ['basic', null, basic.transactionId]);
    assert.equal(w.shop().plan, 'basic');
    assert.equal(w.metrics().successfulPayments, 2);
});

test('an upgrade bought in the hours after an early renewal is not mistaken for the older of the two', async () => {
    w.account(ALICE);
    w.appleHas(lastHours(PRODUCT.basic));
    await verify();
    w.appleHas(chargedEarly(PRODUCT.basic));
    await notify(w.notice('DID_RENEW'));
    assert.equal(w.row().paymentId, '100000000000002', 'the same plan simply goes on');
    assert.ok(w.row().startDate <= new Date(), 'bought now, although the period begins later');
    await new Promise((resolve) => setTimeout(resolve, 5));

    w.appleHas({ tx: { productId: PRODUCT.premium, transactionId: '100000000000003', originalTransactionId: ORIGINAL, purchaseDate: Date.now() } });
    assert.equal((await verify()).data.tier, 'corporate');
    assert.equal(w.row().plan, 'corporate');
    assert.equal(w.shop().plan, 'plan3');
});

test('one Apple Account, two Findernate accounts: the plan moves, and is not enjoyed twice', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas({ tx: { productId: PRODUCT.basic } });
    await verify(alice);
    // The same phone, signed in as Bob, upgrades the one subscription there is.
    w.appleHas(later({ productId: PRODUCT.premium, appAccountToken: userIdToAppAccountToken(BOB) }), 'bobs');
    assert.equal((await verify(bob, 'bobs')).status, 200);
    assert.equal(w.row(BOB).plan, 'corporate');
    assert.equal(w.row(ALICE).status, 'expired');
    assert.equal(w.row(ALICE).appleOriginalTransactionId, null);
    assert.equal(w.shop(ALICE).plan, 'plan1');
    // Alice's phone handing in her old transaction does not take it back.
    assert.equal((await verify(alice)).status, 403);
    // Renewals now belong to Bob alone, also when the notification does the work.
    w.appleHas({ tx: { transactionId: '100000000000003', originalTransactionId: ORIGINAL, productId: PRODUCT.premium, appAccountToken: userIdToAppAccountToken(BOB), purchaseDate: Date.now(), expiresDate: daysFromNow(60) } }, 'third');
    await notify(w.notice('DID_RENEW', 'third'));
    assert.equal(w.row(BOB).paymentId, '100000000000003');
    assert.equal(w.row(ALICE).status, 'expired');
});

test('a late answer does not give a moved subscription back to the account it came from', async () => {
    for (const slowly of ['the app of Alice', 'a notification']) {
        mock.restoreAll();
        w = billing(mock);
        w.account(ALICE);
        w.account(BOB);
        w.appleHas({ tx: { productId: PRODUCT.basic } }, 'old');
        await verify(alice, 'old');
        const before = w.apple.now[ORIGINAL];
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        w.apple.now[ORIGINAL] = () => held.then(() => before);
        const slow = slowly === 'a notification' ? notify(w.notice('DID_CHANGE_RENEWAL_PREF', 'old')) : verify(alice, 'old');
        await turns(20);

        // Signed in as Bob on the same phone, they move up to Premium and pay.
        w.appleHas(later({ productId: PRODUCT.premium, appAccountToken: userIdToAppAccountToken(BOB) }), 'new');
        assert.equal((await verify(bob, 'new')).status, 200);
        release();
        assert.equal((await slow).status, slowly === 'a notification' ? 200 : 403);
        assert.deepEqual([w.row(BOB).status, w.row(BOB).plan, w.shop(BOB).plan], ['active', 'corporate', 'plan3'], slowly);
        assert.deepEqual([w.row(ALICE).status, w.shop(ALICE).plan], ['expired', 'plan1'], slowly);
        // Nor is it switched on and off again: each of them hears of one change.
        await w.settled();
        assert.equal(w.notices(ALICE).filter((text) => /You are now on Basic/.test(text)).length, 1, slowly);
        assert.equal(w.notices(BOB).length, 1, slowly);
    }
});

test('the subscription moves between our last look and our write: whoever is on the later period keeps it', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas({ tx: { productId: PRODUCT.basic } }, 'old');
    // Alice's first activation is about to be written when Bob's upgrade does all of its work.
    slipIn(w.db.Subscription, 'insertOne', () => {
        w.db.Subscription.add({
            userId: BOB, source: 'app_store', plan: 'corporate', status: 'active', autoRenew: true, appleOriginalTransactionId: ORIGINAL, appleEnvironment: 'Production',
            appleAskedAt: new Date(), paymentId: '100000000000002', redeemedPaymentIds: ['100000000000002'], startDate: new Date(), endDate: new Date(daysFromNow(30)),
        });
        w.shop(BOB).plan = 'plan3';
    });
    assert.equal((await verify(alice, 'old')).status, 403);
    assert.deepEqual([w.row(BOB).status, w.row(BOB).appleOriginalTransactionId], ['active', ORIGINAL]);
    assert.deepEqual([w.row(ALICE).status, w.row(ALICE).appleOriginalTransactionId, w.shop(ALICE).plan], ['expired', null, 'plan1']);
});

test('the current period is somebody else\'s, although the transaction handed in was mine', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas({ tx: { productId: PRODUCT.basic } }, 'mine');
    w.appleHas(later({ productId: PRODUCT.premium, appAccountToken: userIdToAppAccountToken(BOB) }), 'bobs');
    // Bob has upgraded it and his phone has not told us yet.
    assert.equal((await verify(alice, 'mine')).status, 403);
    assert.equal(w.db.Subscription.rows.length, 0);
});

test('the subscription moved while only the notification saw it: the first account still loses it', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas();
    await verify(alice);
    w.appleHas(later({ appAccountToken: userIdToAppAccountToken(BOB) }));
    assert.equal((await notify(w.notice('DID_RENEW'))).status, 200);
    assert.equal(w.row(BOB).status, 'active');
    assert.equal(w.row(ALICE).status, 'expired');
});

// ── Notifications ───────────────────────────────────────────────────────────

test('notification: a renewal while the app is closed moves the end date, once', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    const { transaction } = w.appleHas(later({}));
    const answers = await Promise.all([notify(w.notice('DID_RENEW')), notify(w.notice('DID_RENEW')), notify(w.notice('PRICE_INCREASE'))]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
    assert.equal(w.row().endDate.getTime(), transaction.expiresDate);
    assert.equal(w.row().paymentId, '100000000000002');
    assert.equal(w.row().redeemedPaymentIds.filter((id) => id === '100000000000002').length >= 1, true);
    await w.settled();
    assert.equal(w.notices().length, 1, 'Apple tells people about renewals, not we');
});

test('notification: the type decides nothing, Apple\'s current answer does', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    // A late "expired" about a plan that has been renewed since.
    w.appleHas(later({}));
    await notify(w.notice('EXPIRED'));
    assert.equal(w.row().status, 'active');
    // And a "renewed" about one that Apple now calls revoked.
    w.appleHas({ status: 5, tx: { transactionId: '100000000000002', revocationDate: Date.now() } });
    await notify(w.notice('DID_RENEW'));
    assert.equal(w.row().status, 'expired');
});

test('notification: ended, refunded and unpaid all end the plan, and the failed payment is called that', async () => {
    const cases = [
        ['EXPIRED', { status: 2, tx: { expiresDate: Date.now() - 1000 } }, /^Your Pro plan has ended/],
        ['REFUND', { status: 5, tx: { revocationDate: Date.now() } }, /^Your Pro plan has ended/],
        ['DID_FAIL_TO_RENEW', { status: 3, tx: { expiresDate: Date.now() - 1000 } }, /^Your Pro plan is on hold because the last payment failed.*Update your payment method in the App Store/],
    ];
    for (const [type, answer, words] of cases) {
        mock.restoreAll();
        w = billing(mock);
        w.account(ALICE);
        w.appleHas();
        await verify();
        w.appleHas(answer);
        assert.equal((await notify(w.notice(type))).status, 200);
        assert.equal(w.row().status, 'expired', type);
        assert.equal(w.row().autoRenew, false);
        assert.equal(w.shop().plan, 'plan1');
        await w.settled();
        const said = w.notices().at(-1);
        assert.match(said, words);
        // The email too names the App Store and nothing else.
        const mail = w.mails.at(-1);
        assert.doesNotMatch(mail.text, /Google Play|findernate\.com to|on findernate\.com/);
    }
});

test('notification: in the billing grace period the plan goes on, until the end of it', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    // The month has passed and the card was refused.
    w.row().endDate = new Date(Date.now() - 1000);
    const until = daysFromNow(12);
    w.appleHas({ status: 4, tx: { expiresDate: Date.now() - 1000 }, renewal: { gracePeriodExpiresDate: until } });
    await notify(w.notice('DID_FAIL_TO_RENEW'));
    assert.equal(w.row().status, 'active');
    assert.equal(w.row().endDate.getTime(), until);
    assert.equal(w.shop().plan, 'plan2');
});

test('notification: a payment that works after all, and a refund that is reversed, bring the plan back', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    w.appleHas({ status: 5, tx: { revocationDate: Date.now() } });
    await notify(w.notice('REFUND'));
    assert.equal(w.row().status, 'expired');
    w.appleHas();
    await notify(w.notice('REFUND_REVERSED'));
    assert.equal(w.row().status, 'active');
    assert.equal(w.shop().plan, 'plan2');
    assert.equal(w.metrics().successfulPayments, 1, 'the same money is not counted twice');
});

test('notification: a refund that Apple\'s own answer does not know yet is asked for again', async () => {
    w.account(ALICE);
    const { transaction } = w.appleHas();
    await verify();
    const running = w.apple.now[transaction.originalTransactionId];
    w.appleHas({ status: 5, tx: { ...transaction, revocationDate: Date.now() } });
    const refunded = w.apple.now[transaction.originalTransactionId];

    // The message brings the refunded transaction, and the answer is from before.
    w.apple.now[transaction.originalTransactionId] = running;
    assert.equal((await notify(w.notice('REFUND'))).status, 500);
    assert.equal(w.row().status, 'active');
    w.apple.now[transaction.originalTransactionId] = refunded;
    assert.equal((await notify(w.notice('REFUND'))).status, 200);
    assert.equal(w.row().status, 'expired');

    // A refund of a month that is long over says nothing about the one that runs now.
    w.appleHas({ tx: { transactionId: '100000000000002' } }, 'new');
    assert.equal((await notify(w.notice('REFUND'))).status, 200);
    assert.equal(w.row().status, 'active');
});

test('notification: renewal switched off is said to the user, once, with the App Store in it', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    w.appleHas({ renewal: { autoRenewStatus: 0 } });
    await Promise.all([notify(w.notice('DID_CHANGE_RENEWAL_STATUS')), notify(w.notice('DID_CHANGE_RENEWAL_STATUS')), verify()]);
    assert.equal(w.row().autoRenew, false);
    await w.settled();
    const said = w.notices().filter((text) => /will not renew/.test(text));
    assert.equal(said.length, 1);
    assert.match(w.mails.at(-1).text, /Turn renewal back on in the App Store/);

    // Without renewal info nothing is said: that is not the same as "off".
    w.appleHas();
    await notify(w.notice('DID_CHANGE_RENEWAL_STATUS'));
    w.appleHas({ renewal: null });
    await notify(w.notice('DID_CHANGE_RENEWAL_STATUS'));
    await w.settled();
    assert.equal(w.notices().filter((text) => /will not renew/.test(text)).length, 1);
});

test('notification: before the app has ever called, the account in the purchase is enough', async () => {
    w.account(ALICE);
    w.appleHas();
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 200);
    assert.equal(w.row().plan, 'small_business');
});

test('notification: a late one about a plan the user moved away from does not touch the new plan', async () => {
    w.account(ALICE);
    w.appleHas({ renewal: { autoRenewStatus: 0 } });
    await verify();
    // They bought a cheaper month on the website; the App Store fields are gone.
    const row = w.row();
    Object.assign(row, { source: 'cashfree', plan: 'basic', paymentId: 'cf9', autoRenew: false, endDate: new Date(daysFromNow(30)), appleOriginalTransactionId: null });
    row.redeemedPaymentIds.push('cf9');
    const before = JSON.stringify(row);
    await notify(w.notice('DID_CHANGE_RENEWAL_PREF')); // still running, cancelled
    assert.equal(JSON.stringify(w.row()), before);
    w.appleHas({ status: 2, tx: { expiresDate: Date.now() - 1000 } });
    await notify(w.notice('EXPIRED'));
    assert.equal(JSON.stringify(w.row()), before);
});

test('notification: what the answers mean to Apple (200 done, 4xx not from Apple, 500 repeat it)', async () => {
    w.account(ALICE);
    w.appleHas();
    assert.equal((await notify(w.notice('TEST', null))).status, 200);
    assert.ok(w.lines.some((line) => /Test notification received/.test(line)));
    assert.equal((await notify({ signedPayload: 'forged' })).status, 403);
    assert.equal((await notify({})).status, 400);
    assert.equal((await notify({ signedPayload: 5 })).status, 400);

    // Nothing to do with it: no purchase in it, nobody's, or not a product of ours.
    assert.equal((await notify(w.notice('RENEWAL_EXTENSION', null))).status, 200);
    w.appleHas({ tx: { appAccountToken: undefined } }, 'nobodys');
    assert.equal((await notify(w.notice('SUBSCRIBED', 'nobodys'))).status, 200);
    w.appleHas({ tx: { productId: 'com.findernate.app.unknown' } }, 'unknown');
    assert.equal((await notify(w.notice('SUBSCRIBED', 'unknown'))).status, 200);
    assert.equal(w.db.Subscription.rows.length, 0);

    // Our own temporary failure: Apple's server, and the database.
    w.appleHas();
    w.apple.now = {};
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 500);
    w.appleHas();
    w.db.Subscription.failNext = (name) => name === 'insertOne';
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 500);
    w.db.Subscription.failNext = null;
    w.apple.down = true;
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 500);
    w.apple.down = false;
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 200);
    assert.equal(w.row().status, 'active');
});

test('notification: a message of megabytes is refused unread, and rubbish cannot fill the log of payment errors', async () => {
    const looked = mock.method(appStore, 'verifyNotification', async () => { throw new AppStoreError('Apple signature check: VERIFICATION_FAILURE'); });
    const long = await notify({ signedPayload: 'x'.repeat(MAX_SIGNED_LENGTH + 1) });
    assert.equal(long.status, 400);
    assert.equal(looked.mock.callCount(), 0);

    const answers = [];
    for (let i = 0; i < 50; i++) answers.push((await notify({ signedPayload: 'rubbish' })).status);
    assert.ok(answers.every((status) => status === 403));
    // Said at most once a minute, with how many there were.
    assert.ok(w.logged.filter((entry) => /app-store-notification/.test(entry)).length <= 1);
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 61000 });
    await notify({ signedPayload: 'rubbish' });
    mock.timers.reset();
    assert.match(w.logged.at(-1), /\d+ notification\(s\) could not be verified/);
});

test('notification: signed by Apple for our app but with another app number → the owner is told which setting is wrong', async () => {
    mock.method(appStore, 'verifyNotification', async () => { throw new AppStoreError('Apple signature check: INVALID_APP_IDENTIFIER', { wrongAppId: true }); });
    assert.equal((await notify({ signedPayload: 'x' })).status, 403, 'Apple repeats it while the setting is put right');
    assert.equal(w.alerts.length, 1);
    assert.match(w.alerts[0].subject, /APPLE_APP_ID/);
    mock.method(appStore, 'verifyNotification', async () => { throw new AppStoreError('Apple signature check: INVALID_APP_IDENTIFIER'); });
    await notify({ signedPayload: 'x' });
    assert.equal(w.alerts.length, 1, 'another app\'s message is no reason to write to anybody');
});

test('notification: a second plan while one renews is not a reason to repeat it, but the owner is told', async () => {
    w.account(ALICE);
    w.db.Subscription.add(playRow());
    w.appleHas();
    assert.equal((await notify(w.notice('SUBSCRIBED'))).status, 200);
    assert.equal(w.row().source, 'google_play');
    assert.equal(w.alerts.length, 1);
});

test('notification: a test purchase this account may not use neither starts nor keeps a plan', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { environment: 'Sandbox' } });
    await verify();
    process.env.APPLE_SANDBOX_MODE = 'off';
    await notify(w.notice('DID_RENEW'));
    assert.equal(w.row().status, 'expired');
    assert.equal(w.shop().plan, 'plan1');
});

test('the account is gone, or was never there: nothing happens and Apple is not asked to repeat', async () => {
    w.appleHas();
    assert.equal((await notify(w.notice('DID_RENEW'))).status, 200);
    assert.equal(w.db.Subscription.rows.length, 0);
});

// ── Ending a plan is two writes ─────────────────────────────────────────────

test('the second write of ending a plan fails: Apple\'s repeat finishes it, and so does opening the app', async () => {
    for (const next of [() => notify(w.notice('EXPIRED')), () => verify()]) {
        mock.restoreAll();
        w = billing(mock);
        w.account(ALICE);
        w.appleHas({ tx: { productId: PRODUCT.premium } });
        await verify();
        w.appleHas({ status: 2, tx: { productId: PRODUCT.premium, expiresDate: Date.now() - 1000 } });
        w.db.Business.failNext = (name) => name === 'updateOne';
        assert.equal((await notify(w.notice('EXPIRED'))).status, 500, 'repeat it');
        assert.deepEqual([w.row().status, w.shop().plan], ['expired', 'plan3']);
        w.db.Business.failNext = null;
        await next();
        assert.deepEqual([w.shop().plan, w.shop().subscriptionStatus, w.shop().isVerified], ['plan1', 'pending', false]);
    }
});

test('the same when the plan has moved to another account: the first business does not keep it', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.appleHas();
    await verify(alice);
    w.appleHas(later({ appAccountToken: userIdToAppAccountToken(BOB) }), 'bobs');
    w.db.Business.failNext = (name, filter) => name === 'updateOne' && String(filter.userId) === ALICE;
    assert.equal((await notify(w.notice('DID_RENEW', 'bobs'))).status, 500);
    assert.deepEqual([w.row(ALICE).status, w.row(ALICE).appleOriginalTransactionId, w.shop(ALICE).plan], ['expired', ORIGINAL, 'plan2']);
    w.db.Business.failNext = null;
    assert.equal((await notify(w.notice('DID_RENEW', 'bobs'))).status, 200);
    assert.deepEqual([w.shop(ALICE).plan, w.row(ALICE).appleOriginalTransactionId], ['plan1', null]);
    assert.equal(w.shop(BOB).plan, 'plan2');
});

test('the nightly job finishes what stopped half way for any plan, and leaves everything else alone', async () => {
    w.account(ALICE);
    w.account(BOB);
    w.db.Subscription.add(websiteRow({ status: 'expired', updatedAt: new Date() }));
    w.db.Subscription.add(websiteRow({ userId: BOB, paymentId: 'cf2', redeemedPaymentIds: ['cf2'], updatedAt: new Date() }));
    Object.assign(w.shop(ALICE), { plan: 'plan2', subscriptionStatus: 'active', isVerified: true });
    Object.assign(w.shop(BOB), { plan: 'plan2', subscriptionStatus: 'active', isVerified: true });
    await handleExpiredSubscriptions();
    assert.deepEqual([w.shop(ALICE).plan, w.shop(ALICE).isVerified], ['plan1', false]);
    assert.equal(w.shop(BOB).plan, 'plan2', 'his plan runs');
    // Long over: not looked at again.
    w.row(ALICE).updatedAt = new Date(daysFromNow(-10));
    w.shop(ALICE).plan = 'plan2';
    await handleExpiredSubscriptions();
    assert.equal(w.shop(ALICE).plan, 'plan2');
});

// ── Races on the one row ────────────────────────────────────────────────────

const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
/** Apple's answer to the first question arrives when `release` is called; the next one gets [now] at once. */
const slowAnswer = (first) => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    w.apple.now[ORIGINAL] = () => held.then(() => first);
    return () => release();
};

test('renewal is switched off, or a downgrade booked, while an earlier question to Apple is open: the newer answer stays', async () => {
    for (const [change, said] of [
        [{ autoRenewStatus: 0 }, () => [w.row().autoRenew, false]],
        [{ autoRenewProductId: PRODUCT.basic }, () => [w.row().pendingPlan, 'basic']],
    ]) {
        for (const slowly of [() => verify(), () => notify(w.notice('DID_RENEW'))]) {
            mock.restoreAll();
            w = billing(mock);
            w.account(ALICE);
            const before = w.appleHas({ tx: { productId: PRODUCT.premium } });
            await verify();
            const release = slowAnswer(before);
            const slow = slowly();
            await turns(20);
            w.appleHas({ tx: { productId: PRODUCT.premium, expiresDate: before.transaction.expiresDate, purchaseDate: before.transaction.purchaseDate }, renewal: change });
            await notify(w.notice('DID_CHANGE_RENEWAL_STATUS'));
            assert.deepEqual(...said().map((value) => [value]));
            release();
            assert.equal((await slow).status, 200);
            assert.deepEqual(...said().map((value) => [value]));
        }
    }
});

test('two answers about the same period are written at the same moment: the one asked for later stays', async () => {
    w.account(ALICE);
    const on = w.appleHas();
    await verify();
    const off = subscription({ tx: on.transaction, renewal: { autoRenewStatus: 0 } });
    const answers = [on, off];
    w.apple.now[ORIGINAL] = () => answers.shift() || off;
    // Both have read the row before either writes, and the older one writes last.
    let first = true;
    w.db.Subscription.before = async (name) => {
        if (name !== 'updateOne' || !first) return;
        first = false;
        await turns(20);
    };
    w.row().autoRenew = false; // so that both have something to write
    w.row().appleAskedAt = null;
    const ask = () => reconcileAppleSubscription({ originalTransactionId: ORIGINAL, environment: 'Production' });
    await Promise.all([ask(), ask()]);
    assert.equal(w.row().autoRenew, false);
});

test('a refund that Apple has reversed meanwhile: the older "refunded" neither ends the plan nor makes the app finish it', async () => {
    w.account(ALICE);
    const running = w.appleHas();
    await verify();
    const refunded = subscription({ status: 5, tx: { ...running.transaction, revocationDate: Date.now() } });
    const release = slowAnswer(refunded);
    const slow = verify();
    await turns(20);
    w.row().appleAskedAt = new Date(daysFromNow(-1)); // the last word we had was from yesterday
    w.apple.now[ORIGINAL] = running;
    await notify(w.notice('REFUND_REVERSED'));
    release();
    assert.equal((await slow).status, 502, 'a 400 would make the app close a purchase that stands');
    assert.deepEqual([w.row().status, w.shop().plan], ['active', 'plan2']);
});

test('a slow answer about the old plan does not undo an upgrade that lands in between', async () => {
    w.account(ALICE);
    const old = subscription({ tx: { productId: PRODUCT.basic, transactionId: '100000000000001' } });
    const upgraded = subscription(later({ productId: PRODUCT.premium }));
    w.apple.posted.old = old.transaction;
    w.apple.posted.new = upgraded.transaction;

    // The first request asks Apple before the upgrade and gets its answer after the
    // second request has done all its work.
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    w.apple.now[ORIGINAL] = () => held.then(() => old);
    const slow = verify(alice, 'old');
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    w.apple.now[ORIGINAL] = upgraded;
    assert.equal((await verify(alice, 'new')).data.tier, 'corporate');
    release();
    const answer = await slow;
    assert.equal(answer.status, 200);
    assert.equal(answer.data.tier, 'corporate', 'and it says what the plan really is');
    assert.equal(w.row().plan, 'corporate');
    assert.equal(w.shop().plan, 'plan3');
});

test('two answers written at the same moment: the later period wins, whichever is written last', async () => {
    for (const slowIsOld of [true, false]) {
        mock.restoreAll();
        w = billing(mock);
        w.account(ALICE);
        w.appleHas({ tx: { productId: PRODUCT.basic, transactionId: '100000000000000', purchaseDate: daysFromNow(-31), expiresDate: daysFromNow(1) } });
        await verify();
        const renewed = subscription({ tx: { productId: PRODUCT.basic, transactionId: '100000000000001', purchaseDate: daysFromNow(-1) } });
        const upgraded = subscription(later({ productId: PRODUCT.premium }));
        const answers = slowIsOld ? [upgraded, renewed] : [renewed, upgraded];
        // Both have their answer and both have read the row before either writes.
        w.apple.now[ORIGINAL] = () => answers.shift();
        await Promise.all([
            reconcileAppleSubscription({ originalTransactionId: ORIGINAL, environment: 'Production' }),
            reconcileAppleSubscription({ originalTransactionId: ORIGINAL, environment: 'Production' }),
        ]);
        assert.equal(w.row().plan, 'corporate');
        assert.equal(w.row().paymentId, '100000000000002');
        assert.equal(w.shop().plan, 'plan3');
    }
});

/** Runs [work] once, right before the first [operation] on that collection. */
const slipIn = (store, operation, work) => {
    store.before = (name) => {
        if (name !== operation) return;
        store.before = null;
        work();
    };
};

test('an answer that was on its way while a refund came in does not bring the plan back', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    const running = subscription();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    w.apple.now[ORIGINAL] = () => held.then(() => running);
    const slow = verify(); // asked while the plan still ran
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));

    w.appleHas({ status: 5, tx: { revocationDate: Date.now() } });
    await notify(w.notice('REFUND'));
    assert.equal(w.row().status, 'expired');
    release();
    assert.equal((await slow).status, 400, 'Apple was asked once more, and says it is refunded');
    assert.equal(w.row().status, 'expired');
    assert.equal(w.shop().plan, 'plan1');
});

test('a refund is not lost to an older answer that is written a moment before it', async () => {
    w.account(ALICE);
    w.appleHas({ tx: { productId: PRODUCT.basic, purchaseDate: daysFromNow(-20) } });
    await verify();
    const { transaction } = w.appleHas({ ...later({ productId: PRODUCT.premium, revocationDate: Date.now() }), status: 5 });
    // The upgrade that has just been refunded: another request, still holding the
    // answer from before the refund, writes it right before we end the plan.
    slipIn(w.db.Subscription, 'findOneAndUpdate', () => {
        Object.assign(w.row(), { plan: 'corporate', paymentId: transaction.transactionId, startDate: new Date(transaction.purchaseDate), endDate: new Date(transaction.expiresDate) });
        w.shop().plan = 'plan3';
    });
    assert.equal((await notify(w.notice('REFUND'))).status, 200);
    assert.equal(w.row().status, 'expired');
    assert.equal(w.shop().plan, 'plan1');
});

test('an "ended" about last month does not end the month that has been paid for since', async () => {
    w.account(ALICE);
    w.appleHas(later({}));
    await verify();
    w.appleHas({ status: 2, tx: { expiresDate: Date.now() - 1000, purchaseDate: daysFromNow(-31) } });
    await notify(w.notice('EXPIRED'));
    assert.equal(w.row().status, 'active');
    assert.equal(w.shop().plan, 'plan2');
});

test('a plan that appears between deciding and writing is not written over', async () => {
    w.account(ALICE);
    w.playAnswers({ 'play-token': playPurchase() });
    w.appleHas();
    // No row when the decision is made. Right before the write, the Android app
    // activates a plan that renews.
    let deciding = false;
    w.db.Subscription.before = (name, filter) => {
        if (name === 'findOne' && filter.$or) { deciding = true; return; }
        if (!deciding) return;
        w.db.Subscription.before = null;
        w.db.Subscription.add(playRow());
    };
    assert.equal((await verify()).status, 409);
    assert.equal(w.db.Subscription.rows.length, 1);
    assert.deepEqual([w.row().source, w.row().plan], ['google_play', 'corporate']);
    assert.equal(w.alerts.length, 1);
});

test('the Business follows the row when another request finishes between our two writes', async () => {
    w.account(ALICE);
    w.appleHas();
    // An upgrade does all of its work between our write of the row and of the Business.
    slipIn(w.db.Business, 'findOneAndUpdate', () => {
        Object.assign(w.row(), { plan: 'corporate', paymentId: '100000000000002', startDate: new Date() });
        w.shop().plan = 'plan3';
    });
    await verify();
    assert.equal(w.row().plan, 'corporate');
    assert.equal(w.shop().plan, 'plan3');

    // Or a refund does.
    w.row().startDate = new Date(daysFromNow(-1));
    w.appleHas({ tx: { transactionId: '100000000000003', originalTransactionId: ORIGINAL, purchaseDate: Date.now() } });
    slipIn(w.db.Business, 'findOneAndUpdate', () => {
        w.row().status = 'expired';
        Object.assign(w.shop(), { plan: 'plan1', subscriptionStatus: 'pending' });
    });
    await notify(w.notice('DID_RENEW'));
    assert.equal(w.shop().plan, 'plan1');
});

test('a plan past its date that nobody has ended is left alone: Apple may be renewing it this very second', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    w.row().endDate = new Date(Date.now() - 1000);
    await alignBusinessWithRow(w.row()._id);
    assert.equal(w.shop().plan, 'plan2');
    // Apple still calls it active, with the old end date.
    w.appleHas({ tx: { expiresDate: Date.now() - 1000 } });
    assert.equal((await verify()).status, 200);
    assert.equal(w.shop().plan, 'plan2');
});

test('a plan that is ended by its Play token, or by nothing at all, is not the App Store plan that replaced it', async () => {
    w.account(ALICE);
    w.db.Subscription.add(websiteRow({ endDate: new Date(daysFromNow(2)) }));
    const stale = await Subscription.findOne({ userId: ALICE });
    w.appleHas();
    await verify();
    Object.assign(stale, { paymentId: w.row().paymentId }); // even with the same receipt
    assert.equal(await persistDeactivation({ subscription: stale, status: 'expired' }), null);
    assert.equal(w.row().status, 'active');
});

test('ending a plan loses against a payment that arrived in between, although Apple\'s id is the same', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    // Read while the plan was over...
    const stale = await Subscription.findOne({ userId: ALICE });
    // ...and written after they had subscribed again: same id, new receipt.
    w.appleHas(later({}));
    await verify();
    assert.equal(await persistDeactivation({ subscription: stale, status: 'expired' }), null);
    assert.equal(w.row().status, 'active');
    assert.equal(w.shop().plan, 'plan2');
});

test('a Business left behind the row is put right by the next look', async () => {
    w.account(ALICE);
    w.appleHas();
    await verify();
    Object.assign(w.shop(), { plan: 'plan1', subscriptionStatus: 'pending' });
    await verify();
    assert.deepEqual([w.shop().plan, w.shop().subscriptionStatus], ['plan2', 'active']);
});

// ── Sync ────────────────────────────────────────────────────────────────────

test('sync re-reads the caller\'s own App Store plan, and only that', async () => {
    w.account(ALICE);
    const sync = () => call(syncAppleSubscription, { user: alice });
    assert.deepEqual((await sync()).data, { reconciled: false });
    w.appleHas();
    await verify();
    w.appleHas({ tx: { productId: PRODUCT.pro }, renewal: { autoRenewProductId: PRODUCT.basic } });
    const { status, data } = await sync();
    assert.equal(status, 200);
    assert.deepEqual(data, { reconciled: true });
    assert.equal(w.row().pendingPlan, 'basic');
    w.apple.down = true;
    assert.equal((await sync()).status, 502);

    // A plan bought elsewhere is not Apple's to sync.
    w.apple.down = false;
    w.db.Subscription.rows.length = 0;
    w.db.Subscription.add(websiteRow());
    assert.deepEqual((await sync()).data, { reconciled: false });
});
