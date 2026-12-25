import test from 'node:test';
import assert from 'node:assert/strict';
import {
    userIdToAppAccountToken, appAccountTokenToUserId, applePurchaseOwner, readAppleSubscription, appleCharge, answerIsBehind,
    sandboxAccepts, isRealMoney, unusedTime, takeBackPlus, giveBackPlus, AppStoreError, appStoreApiError, isSignedText, MAX_SIGNED_LENGTH,
} from '../../src/utils/appStore.rules.js';
import {
    APPLE_PRODUCT_TO_PLAN, PLAN_TO_APPLE_PRODUCT, APPLE_ONE_TIME_PRODUCTS, appleProductCatalog, appleOneTimeItem, appleOneTimeProduct,
} from '../../src/constants/appStoreProducts.js';
import { DEFAULT_PLAY_PRODUCTS } from '../../src/controllers/platformPayments.controllers.js';
import { ApiError } from '../../src/utils/ApiError.js';
import { placeApplePurchase } from '../../src/controllers/subscription/appStore.js';
import { runningPlanCovers } from '../../src/controllers/subscription/activation.js';
import { PAID_TIERS } from '../../src/utils/planLimits.js';
import { ALICE, BOB, PRODUCT, subscription, transaction, daysFromNow } from './helpers/apple.js';
import { closeRedis } from './helpers/offline.js';

// Apple In-App Purchase: the rules, without a network or a database.

await closeRedis();

// ── Whose purchase is it ────────────────────────────────────────────────────

test('the account token: the test vector shared with the app', () => {
    // The app's tests hold the same pair. If either side changes, purchases stop
    // being linked to the account that paid.
    const id = '64b7f0c2a1d3e4f5a6b7c8d9';
    const uuid = 'f1de4a64-b7f0-8c2a-a1d3-e4f5a6b7c8d9';
    assert.equal(userIdToAppAccountToken(id), uuid);
    assert.equal(appAccountTokenToUserId(uuid), id);
});

test('the account token is a valid version 8 UUID for every id, and comes back as the same id', () => {
    const ids = ['000000000000000000000000', 'ffffffffffffffffffffffff', '0123456789abcdef01234567', ALICE, BOB];
    for (const id of ids) {
        const uuid = userIdToAppAccountToken(id);
        assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(appAccountTokenToUserId(uuid), id);
    }
});

test('the account token is read in capitals too: StoreKit writes UUIDs that way', () => {
    assert.equal(appAccountTokenToUserId('F1DE4A64-B7F0-8C2A-A1D3-E4F5A6B7C8D9'), ALICE);
    assert.equal(userIdToAppAccountToken(ALICE.toUpperCase()), userIdToAppAccountToken(ALICE));
});

test('a UUID that is not one of ours names nobody', () => {
    for (const token of [
        'f1de4b64-b7f0-8c2a-a1d3-e4f5a6b7c8d9', // another prefix
        'f1de4a64-b7f0-4c2a-a1d3-e4f5a6b7c8d9', // version 4
        'f1de4a64-b7f0-8c2a-b1d3-e4f5a6b7c8d9', // another variant
        'f1de4a64b7f08c2aa1d3e4f5a6b7c8d9', // no dashes
        'f1de4a64-b7f0-8c2a-a1d3-e4f5a6b7c8d', // too short
        'f1de4a64-b7f0-8c2a-a1d3-e4f5a6b7c8d90', // too long
        'zf1de4a64-b7f0-8c2a-a1d3-e4f5a6b7c8d9',
        ALICE, '', null, undefined, 42, {},
    ]) assert.equal(appAccountTokenToUserId(token), null, String(token));
});

test('only a user id can be made into a token', () => {
    for (const id of ['', null, undefined, 'abc', `${ALICE}0`, 'g4b7f0c2a1d3e4f5a6b7c8d9']) {
        assert.equal(userIdToAppAccountToken(id), null, String(id));
    }
});

test('a purchase is mine only if everything signed says so', () => {
    const mine = (over) => applePurchaseOwner({ ownerIds: [], userId: ALICE, ...over });
    assert.equal(mine({ ownerIds: [ALICE, ALICE] }), 'mine');
    // The posted one may be older and carry no token, or Apple's answer may not.
    assert.equal(mine({ ownerIds: [null, ALICE] }), 'mine');
    assert.equal(mine({ ownerIds: [ALICE, null] }), 'mine');
    // One of them naming somebody else is enough.
    assert.equal(mine({ ownerIds: [BOB, ALICE] }), 'someone_else');
    assert.equal(mine({ ownerIds: [ALICE, BOB] }), 'someone_else');
    assert.equal(mine({ ownerIds: [BOB], alreadyHeld: true }), 'someone_else');
    // Naming nobody is refused, unless this account already follows it.
    assert.equal(mine({ ownerIds: [null, null] }), 'nobody');
    assert.equal(mine({ ownerIds: [null, null], alreadyHeld: true }), 'mine');
});

// ── Products ────────────────────────────────────────────────────────────────

test('the product ids are the ones typed into App Store Connect', () => {
    assert.deepEqual({ ...APPLE_PRODUCT_TO_PLAN }, {
        'com.findernate.app.plan.basic': 'basic',
        'com.findernate.app.plan.pro': 'small_business',
        'com.findernate.app.plan.premium': 'corporate',
    });
    assert.deepEqual(appleProductCatalog(), {
        plans: {
            basic: 'com.findernate.app.plan.basic',
            small_business: 'com.findernate.app.plan.pro',
            corporate: 'com.findernate.app.plan.premium',
        },
        re_kyc: 'com.findernate.app.rekyc',
        listing_30: 'com.findernate.app.listing.30days',
        listing_60: 'com.findernate.app.listing.60days',
        plus: 'com.findernate.app.plus.30days',
        ad: {
            1: 'com.findernate.app.ad.1day',
            3: 'com.findernate.app.ad.3days',
            7: 'com.findernate.app.ad.7days',
            15: 'com.findernate.app.ad.15days',
            30: 'com.findernate.app.ad.30days',
        },
    });
    // Every paid plan can be bought, and everything Play sells once, Apple sells too.
    assert.deepEqual(Object.keys(PLAN_TO_APPLE_PRODUCT).sort(), [...PAID_TIERS].sort());
    assert.deepEqual(Object.keys(APPLE_ONE_TIME_PRODUCTS).sort(), Object.keys(DEFAULT_PLAY_PRODUCTS).sort());
    assert.deepEqual(Object.keys(APPLE_ONE_TIME_PRODUCTS.ad), Object.keys(DEFAULT_PLAY_PRODUCTS.ad));
});

test('a one-time product says what it pays for, and the length counts', () => {
    assert.deepEqual(appleOneTimeItem(PRODUCT.ad7), { kind: 'ad', days: 7 });
    assert.deepEqual(appleOneTimeItem(PRODUCT.listing60), { kind: 'listing', days: 60 });
    assert.deepEqual(appleOneTimeItem(PRODUCT.plus), { kind: 'plus', days: null });
    assert.deepEqual(appleOneTimeItem(PRODUCT.rekyc), { kind: 're_kyc', days: null });
    assert.equal(appleOneTimeItem(PRODUCT.pro), null); // a plan is not a one-time item
    assert.equal(appleOneTimeItem('com.somebody.else'), null);

    assert.equal(appleOneTimeProduct('ad', 7), PRODUCT.ad7);
    assert.equal(appleOneTimeProduct('ad', '7'), PRODUCT.ad7);
    assert.equal(appleOneTimeProduct('ad', 5), null); // no such product
    assert.equal(appleOneTimeProduct('ad'), null);
    assert.equal(appleOneTimeProduct('listing', 30), PRODUCT.listing30);
    assert.equal(appleOneTimeProduct('plus'), PRODUCT.plus);
});

// ── Reading Apple's status ──────────────────────────────────────────────────

test('active: entitled until the expiry date, and Apple renews it', () => {
    const answer = subscription();
    const details = readAppleSubscription(answer);
    assert.equal(details.state, 'active');
    assert.equal(details.entitled, true);
    assert.equal(details.ended, false);
    assert.equal(details.plan, 'small_business');
    assert.equal(details.endDate.getTime(), answer.transaction.expiresDate);
    assert.equal(details.startDate.getTime(), answer.transaction.purchaseDate);
    assert.equal(details.autoRenew, true);
    assert.equal(details.renewalOff, false);
    assert.equal(details.pendingPlan, null);
    assert.equal(details.ownerId, ALICE);
    assert.equal(details.environment, 'Production');
    assert.deepEqual([details.amount, details.currency], [19, 'INR']);
});

test('renewal switched off: still entitled until the end, and it is said outright', () => {
    const details = readAppleSubscription(subscription({ renewal: { autoRenewStatus: 0 } }));
    assert.equal(details.entitled, true);
    assert.equal(details.autoRenew, false);
    assert.equal(details.renewalOff, true);
});

test('no renewal info: not renewing, but nobody is told they cancelled', () => {
    const details = readAppleSubscription(subscription({ renewal: null }));
    assert.equal(details.autoRenew, false);
    assert.equal(details.renewalOff, false);
    assert.equal(details.entitled, true);
});

test('billing grace period: entitled until the end of the grace period', () => {
    const graceUntil = daysFromNow(10);
    const details = readAppleSubscription(subscription({
        status: 4, tx: { expiresDate: daysFromNow(-1) }, renewal: { gracePeriodExpiresDate: graceUntil, isInBillingRetryPeriod: true },
    }));
    assert.equal(details.state, 'grace');
    assert.equal(details.entitled, true);
    assert.equal(details.endDate.getTime(), graceUntil);
    assert.equal(details.autoRenew, true);
});

test('billing retry without grace: over, nothing is paid for', () => {
    const details = readAppleSubscription(subscription({ status: 3, tx: { expiresDate: daysFromNow(-1) }, renewal: { isInBillingRetryPeriod: true } }));
    assert.equal(details.state, 'billing_retry');
    assert.deepEqual([details.entitled, details.ended, details.autoRenew], [false, true, false]);
});

test('billing retry: Apple goes on trying the card, unless renewal was switched off', () => {
    const retry = (autoRenewStatus) => readAppleSubscription(subscription({ status: 3, tx: { expiresDate: daysFromNow(-1) }, renewal: { autoRenewStatus } })).retrying;
    assert.deepEqual([retry(1), retry(0)], [true, false]);
    assert.equal(readAppleSubscription(subscription()).retrying, false);
    assert.equal(readAppleSubscription(subscription({ status: 2, tx: { expiresDate: daysFromNow(-1) } })).retrying, false);
});

test('who started the payment: the person, or Apple by itself', () => {
    const byItself = (tx) => readAppleSubscription(subscription({ tx })).byItself;
    assert.equal(byItself({ transactionId: '2', transactionReason: 'RENEWAL' }), true);
    assert.equal(byItself({ transactionId: '2', transactionReason: 'PURCHASE' }), false, 'an upgrade, or coming back after a while');
    // Not said: a first purchase has the number of the subscription itself.
    assert.equal(byItself({}), false);
    assert.equal(byItself({ transactionId: '2' }), true);
});

test('an answer from before the purchase we hold is recognised as old', () => {
    const answer = readAppleSubscription(subscription({ status: 2, tx: { purchaseDate: daysFromNow(-40), expiresDate: daysFromNow(-10) } }));
    const bought = transaction({ transactionId: '100000000000002', purchaseDate: Date.now() - 1000, expiresDate: daysFromNow(30) });
    assert.equal(answerIsBehind(answer, bought), true);
    // The same purchase, an older one, one that is over, one that was refunded, or none at all.
    assert.equal(answerIsBehind(answer, { ...bought, transactionId: answer.transactionId }), false);
    assert.equal(answerIsBehind(answer, { ...bought, purchaseDate: daysFromNow(-60) }), false);
    assert.equal(answerIsBehind(answer, { ...bought, expiresDate: Date.now() - 1 }), false);
    assert.equal(answerIsBehind(answer, { ...bought, revocationDate: Date.now() }), false);
    assert.equal(answerIsBehind(answer, null), false);
});

test('what is too long to be from Apple is not looked at', () => {
    assert.equal(isSignedText('a.b.c'), true);
    assert.equal(isSignedText('x'.repeat(MAX_SIGNED_LENGTH)), true);
    for (const value of ['', undefined, null, 5, {}, ['a'], 'x'.repeat(MAX_SIGNED_LENGTH + 1)]) assert.equal(isSignedText(value), false);
});

test('expired and revoked: over', () => {
    const expired = readAppleSubscription(subscription({ status: 2, tx: { expiresDate: daysFromNow(-1) } }));
    assert.deepEqual([expired.state, expired.entitled, expired.ended], ['expired', false, true]);
    const revoked = readAppleSubscription(subscription({ status: 5, tx: { revocationDate: Date.now() } }));
    assert.deepEqual([revoked.state, revoked.entitled, revoked.ended], ['revoked', false, true]);
});

test('a refunded period entitles nobody, whatever the status beside it says', () => {
    const details = readAppleSubscription(subscription({ status: 1, tx: { revocationDate: Date.now() } }));
    assert.deepEqual([details.state, details.entitled, details.ended], ['revoked', false, true]);
});

test('a status Apple adds later neither gives nor takes anything', () => {
    for (const status of [6, 0, undefined]) {
        const details = readAppleSubscription({ ...subscription(), status });
        assert.deepEqual([details.state, details.entitled, details.ended], ['unknown', false, false]);
    }
});

test('a downgrade is a scheduled change: the plan stays, the next one is named', () => {
    const details = readAppleSubscription(subscription({ tx: { productId: PRODUCT.premium }, renewal: { autoRenewProductId: PRODUCT.basic } }));
    assert.equal(details.plan, 'corporate');
    assert.equal(details.pendingPlan, 'basic');

    // Nothing is scheduled once renewal is off, or for a product we do not know.
    const off = readAppleSubscription(subscription({ tx: { productId: PRODUCT.premium }, renewal: { autoRenewProductId: PRODUCT.basic, autoRenewStatus: 0 } }));
    assert.equal(off.pendingPlan, null);
    const strange = readAppleSubscription(subscription({ renewal: { autoRenewProductId: 'com.somebody.else' } }));
    assert.equal(strange.pendingPlan, null);
});

test('a renewal charged some hours early: bought when Apple said so, beginning later', () => {
    const signedDate = Date.now() - 1000;
    const begins = Date.now() + 10 * 3600000;
    const early = readAppleSubscription(subscription({ tx: { purchaseDate: begins, signedDate } }));
    assert.equal(early.startDate.getTime(), signedDate, 'not later than the answer it is in');
    assert.equal(early.beginsAt.getTime(), begins);
    // Without a signing date our own clock is the limit.
    const now = new Date();
    assert.equal(readAppleSubscription(subscription({ tx: { purchaseDate: begins, signedDate: undefined } }), now).startDate, now);
    // Ordinarily the two are the same moment.
    const bought = Date.now() - 86400000;
    const usual = readAppleSubscription(subscription({ tx: { purchaseDate: bought } }));
    assert.deepEqual([usual.startDate.getTime(), usual.beginsAt.getTime()], [bought, bought]);
});

test('an answer with something missing is a temporary failure, never "no"', () => {
    for (const tx of [{ expiresDate: undefined }, { purchaseDate: undefined }, { transactionId: undefined }, { originalTransactionId: undefined }]) {
        assert.throws(() => readAppleSubscription(subscription({ tx })), (error) => error instanceof ApiError && error.statusCode === 502, JSON.stringify(tx));
    }
    assert.throws(() => readAppleSubscription(subscription({ tx: { productId: PRODUCT.ad7 } })), /Unrecognised App Store product/);
});

test('what was charged comes from Apple, in thousandths, never from our price list', () => {
    assert.deepEqual(appleCharge({ price: 119000, currency: 'INR' }), { amount: 119, currency: 'INR' });
    assert.deepEqual(appleCharge({ price: 1990, currency: 'USD' }), { amount: 1.99, currency: 'USD' });
    assert.deepEqual(appleCharge({ price: 0, currency: 'INR' }), { amount: 0, currency: 'INR' });
    assert.deepEqual(appleCharge({}), { amount: 0, currency: null });
});

// ── Placing a purchase on the user's one row ────────────────────────────────

const details = (over = {}) => readAppleSubscription(subscription(over));
const cancelled = { renewal: { autoRenewStatus: 0 } };
const appleRow = (over = {}) => ({
    source: 'app_store', status: 'active', plan: 'small_business', autoRenew: true,
    appleOriginalTransactionId: '100000000000001', appleEnvironment: 'Production',
    paymentId: '100000000000001', redeemedPaymentIds: ['100000000000001'],
    startDate: new Date(details().startDate), endDate: new Date(daysFromNow(29)), ...over,
});
const playRow = (over = {}) => ({
    source: 'google_play', status: 'active', plan: 'small_business', autoRenew: true, playPurchaseToken: 'tok',
    paymentId: 'GPA.1', redeemedPaymentIds: ['GPA.1'], startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)), ...over,
});
const websiteRow = (over = {}) => ({
    source: 'cashfree', status: 'active', plan: 'small_business', autoRenew: false,
    paymentId: 'cf1', redeemedPaymentIds: ['cf1'], startDate: new Date(daysFromNow(-5)), endDate: new Date(daysFromNow(25)), ...over,
});

test('placing: no row, a lapsed row or a website plan → activate', () => {
    assert.equal(placeApplePurchase({ record: null, details: details() }), 'activate');
    assert.equal(placeApplePurchase({ record: websiteRow({ status: 'expired' }), details: details() }), 'activate');
    assert.equal(placeApplePurchase({ record: websiteRow(), details: details() }), 'activate');
    // Even a better website plan: this one is a subscription that is being charged for.
    assert.equal(placeApplePurchase({ record: websiteRow({ plan: 'corporate' }), details: details() }), 'activate');
});

test('placing: the same receipt again only refreshes; a new one, or a plan that had ended, activates', () => {
    assert.equal(placeApplePurchase({ record: appleRow(), details: details() }), 'refresh');
    // A renewal and an upgrade are new receipts under the same id.
    const renewal = details({ tx: { transactionId: '100000000000002', purchaseDate: Date.now() } });
    assert.equal(placeApplePurchase({ record: appleRow(), details: renewal }), 'activate');
    const upgrade = details({ tx: { transactionId: '100000000000003', productId: PRODUCT.premium, purchaseDate: Date.now() } });
    assert.equal(placeApplePurchase({ record: appleRow(), details: upgrade }), 'activate');
    // Ended by us (a refund, a failed payment) and running again: the same receipt.
    assert.equal(placeApplePurchase({ record: appleRow({ status: 'expired', autoRenew: false }), details: details() }), 'activate');
});

test('placing: an answer about an earlier period does not undo an upgrade that landed meanwhile', () => {
    const upgraded = appleRow({ plan: 'corporate', paymentId: '100000000000003', redeemedPaymentIds: ['100000000000001', '100000000000003'], startDate: new Date() });
    assert.equal(placeApplePurchase({ record: upgraded, details: details() }), 'stale');
    // Not even one whose receipt we never saw.
    const neverSeen = appleRow({ plan: 'corporate', paymentId: '100000000000003', redeemedPaymentIds: ['100000000000003'], startDate: new Date() });
    assert.equal(placeApplePurchase({ record: neverSeen, details: details() }), 'stale');
    // The same receipt, from before its end moved (a grace period, a change booked).
    assert.equal(placeApplePurchase({ record: appleRow({ endDate: new Date(daysFromNow(60)) }), details: details() }), 'stale');
});

test('placing: about the same period, the answer that Apple was asked for later counts', () => {
    const asked = new Date();
    const row = appleRow({ appleAskedAt: asked });
    const from = (offset, over) => ({ ...details(over), askedAt: new Date(asked.getTime() + offset) });
    assert.equal(placeApplePurchase({ record: row, details: from(-1, cancelled) }), 'stale');
    assert.equal(placeApplePurchase({ record: row, details: from(1, cancelled) }), 'refresh');
    // A new receipt is news whenever it was asked for: the later question met a server that was behind.
    const renewal = { tx: { transactionId: '100000000000002', purchaseDate: Date.now() } };
    assert.equal(placeApplePurchase({ record: row, details: from(-1, renewal) }), 'activate');

    // A downgrade that is waiting for its day: booked with renewal on, switched off since.
    const begins = Date.now() + 10 * 3600000;
    const early = from(-1, { tx: { productId: PRODUCT.basic, transactionId: '9', purchaseDate: begins, expiresDate: begins + 30 * 86400000 } });
    const waiting = { ...row, plan: 'corporate', startDate: new Date(daysFromNow(-30)), endDate: early.endDate, pendingPlan: 'basic', pendingPlanAt: new Date(begins) };
    assert.equal(placeApplePurchase({ record: waiting, details: early }), 'stale');
    assert.equal(placeApplePurchase({ record: { ...waiting, endDate: new Date(begins) }, details: early }), 'later', 'the row had not heard of it');
});

test('placing: a lower plan that has not begun yet waits for the higher one to end', () => {
    const begins = Date.now() + 10 * 3600000;
    const early = (productId) => details({ tx: { productId, transactionId: '9', originalTransactionId: '1', purchaseDate: begins } });
    const premium = appleRow({ plan: 'corporate', appleOriginalTransactionId: '1', startDate: new Date(daysFromNow(-30)), endDate: new Date(begins) });
    assert.equal(placeApplePurchase({ record: premium, details: early(PRODUCT.basic) }), 'later');
    // Its day has come.
    assert.equal(placeApplePurchase({ record: premium, details: early(PRODUCT.basic), now: new Date(begins + 1000) }), 'activate');
    // The same or a higher plan takes nothing away, so there is nothing to wait for.
    assert.equal(placeApplePurchase({ record: premium, details: early(PRODUCT.premium) }), 'activate');
    assert.equal(placeApplePurchase({ record: { ...premium, plan: 'basic' }, details: early(PRODUCT.pro) }), 'activate');
    // Nor is there a higher plan to keep when it is over.
    assert.equal(placeApplePurchase({ record: { ...premium, status: 'expired' }, details: early(PRODUCT.basic) }), 'activate');
    assert.equal(placeApplePurchase({ record: { ...premium, endDate: new Date(daysFromNow(-1)) }, details: early(PRODUCT.basic) }), 'activate');
});

test('placing: a Google Play plan that may renew has to be asked about, and decides', () => {
    assert.equal(placeApplePurchase({ record: playRow(), details: details() }), 'ask');
    assert.equal(placeApplePurchase({ record: playRow(), details: details(), rowStillRenews: true }), 'conflict');
    assert.equal(placeApplePurchase({ record: playRow(), details: details(), rowStillRenews: false }), 'activate');
    // Past its end date but not ended yet: Play may be in its grace period.
    assert.equal(placeApplePurchase({ record: playRow({ endDate: new Date(daysFromNow(-1)) }), details: details() }), 'ask');
    // Renewal already off, or ended: not in the way.
    assert.equal(placeApplePurchase({ record: playRow({ autoRenew: false }), details: details() }), 'activate');
    assert.equal(placeApplePurchase({ record: playRow({ status: 'expired' }), details: details() }), 'activate');
});

test('placing: another App Store subscription that renews is a conflict too', () => {
    const other = appleRow({ appleOriginalTransactionId: '200000000000001', paymentId: '200000000000001', redeemedPaymentIds: ['200000000000001'] });
    assert.equal(placeApplePurchase({ record: other, details: details() }), 'ask');
    assert.equal(placeApplePurchase({ record: other, details: details(), rowStillRenews: true }), 'conflict');
    assert.equal(placeApplePurchase({ record: other, details: details(), rowStillRenews: false }), 'activate');
});

test('placing: a test subscription never stands in the way of a real purchase, nor of the next tester', () => {
    const test_ = appleRow({ appleOriginalTransactionId: '2000000000000001', paymentId: '2000000000000001', redeemedPaymentIds: [], appleEnvironment: 'Sandbox', plan: 'corporate' });
    assert.equal(placeApplePurchase({ record: test_, details: details() }), 'activate');
    assert.equal(placeApplePurchase({ record: test_, details: details(cancelled) }), 'activate');
    // Also one they had before the test plan, and that will not renew.
    assert.equal(placeApplePurchase({ record: { ...test_, redeemedPaymentIds: ['100000000000001'] }, details: details(cancelled) }), 'activate');
    // App Review with another sandbox Apple Account than the reviewer before.
    assert.equal(placeApplePurchase({ record: test_, details: details({ tx: { environment: 'Sandbox' } }) }), 'activate');
    // The other way round it does wait.
    const real = appleRow({ appleOriginalTransactionId: '200000000000001', paymentId: '200000000000001', redeemedPaymentIds: [] });
    assert.equal(placeApplePurchase({ record: real, details: details({ tx: { environment: 'Sandbox' } }), rowStillRenews: true }), 'conflict');
});

test('placing: a cancelled purchase handed back does not replace a plan that is at least as good', () => {
    // Same tier, ends later.
    assert.equal(placeApplePurchase({ record: websiteRow({ endDate: new Date(daysFromNow(40)) }), details: details(cancelled) }), 'keep');
    assert.equal(placeApplePurchase({ record: playRow({ autoRenew: false, plan: 'corporate', endDate: new Date(daysFromNow(40)) }), details: details(cancelled) }), 'keep');
    // Better than what runs (longer, or a higher plan): it is applied.
    assert.equal(placeApplePurchase({ record: websiteRow({ endDate: new Date(daysFromNow(3)) }), details: details(cancelled) }), 'activate');
    assert.equal(placeApplePurchase({ record: websiteRow({ plan: 'basic', endDate: new Date(daysFromNow(40)) }), details: details(cancelled) }), 'activate');
});

test('placing: a purchase this user moved away from stays away, unless it is being charged for again', () => {
    // Apple plan cancelled, then a cheaper one bought on the website.
    const moved = websiteRow({ plan: 'basic', redeemedPaymentIds: ['100000000000001', 'cf1'] });
    assert.equal(placeApplePurchase({ record: moved, details: details(cancelled) }), 'keep');
    // Renewal switched back on: Apple charges for it, so it cannot be ignored.
    assert.equal(placeApplePurchase({ record: moved, details: details() }), 'activate');
    // The website plan has run out while the Apple one is still paid for.
    assert.equal(placeApplePurchase({ record: { ...moved, status: 'expired' }, details: details(cancelled) }), 'activate');
});

test('runningPlanCovers: only a plan that runs, against a purchase that will not renew', () => {
    const offer = { plan: 'small_business', endDate: new Date(daysFromNow(10)), autoRenew: false };
    assert.equal(runningPlanCovers(websiteRow(), offer), true);
    assert.equal(runningPlanCovers(websiteRow(), { ...offer, autoRenew: true }), false);
    assert.equal(runningPlanCovers(websiteRow({ status: 'expired' }), offer), false);
    assert.equal(runningPlanCovers(websiteRow({ endDate: new Date(daysFromNow(-1)) }), offer), false);
    assert.equal(runningPlanCovers(websiteRow({ plan: 'basic' }), offer), false);
    assert.equal(runningPlanCovers(null, offer), false);
});

// ── Test money, failures, refunds ───────────────────────────────────────────

test('sandbox purchases: everybody, the listed testers, or nobody', () => {
    assert.equal(sandboxAccepts({ mode: 'all', testers: [] }, ALICE), true);
    assert.equal(sandboxAccepts({ mode: 'testers', testers: [ALICE] }, ALICE), true);
    assert.equal(sandboxAccepts({ mode: 'testers', testers: [ALICE] }, BOB), false);
    assert.equal(sandboxAccepts({ mode: 'off', testers: [ALICE] }, ALICE), false);
    assert.equal(sandboxAccepts({ mode: 'yes please', testers: [ALICE] }, ALICE), false);
    assert.equal(isRealMoney('Production'), true);
    for (const environment of ['Sandbox', 'Xcode', 'LocalTesting', undefined]) assert.equal(isRealMoney(environment), false);
});

test('a purchase we could not check is "try again"; only a bad signature is "no"', () => {
    assert.equal(appStoreApiError(new AppStoreError('no answer', { temporary: true })).statusCode, 502);
    assert.equal(appStoreApiError(new AppStoreError('forged')).statusCode, 400);
    // Anything unexpected is our problem, not the customer's.
    assert.equal(appStoreApiError(new TypeError('x is not a function')).statusCode, 502);
    // The client is never shown the inside of it.
    assert.doesNotMatch(appStoreApiError(new AppStoreError('HTTP 401 key TESTKEY123', { temporary: true })).message, /401|TESTKEY/);
    const worded = new ApiError(409, 'as it was');
    assert.equal(appStoreApiError(worded), worded);
});

test('a refund takes back the unused time, no more', () => {
    const now = new Date('2026-12-24T12:00:00Z');
    const day = 86400000;
    const running = { start: new Date('2026-12-22T12:00:00Z'), end: new Date('2026-12-29T12:00:00Z') };
    assert.equal(unusedTime(running, now), 5 * day);
    const waiting = { start: new Date('2026-12-26T12:00:00Z'), end: new Date('2027-01-02T12:00:00Z') };
    assert.equal(unusedTime(waiting, now), 7 * day);
    assert.equal(unusedTime({ start: new Date('2026-12-01'), end: new Date('2026-12-08') }, now), 0);
    assert.equal(unusedTime({}, now), 0);
});

test('Findernate Plus: 30 days off, and exactly what was lost given back', () => {
    const now = new Date('2026-12-24T12:00:00Z');
    const day = 86400000;

    // Bought 10 days ago: 20 days were left.
    const until = new Date(now.getTime() + 20 * day);
    const taken = takeBackPlus(until, now);
    assert.equal(taken.plusUntil.getTime(), now.getTime() - 10 * day);
    assert.equal(taken.takenMs, 20 * day);
    assert.equal(giveBackPlus(taken.plusUntil, taken.takenMs, now).getTime(), until.getTime());

    // Two purchases stacked: the other 30 days stay.
    const stacked = new Date(now.getTime() + 50 * day);
    const less = takeBackPlus(stacked, now);
    assert.equal(less.plusUntil.getTime(), now.getTime() + 20 * day);
    assert.equal(giveBackPlus(less.plusUntil, less.takenMs, now).getTime(), stacked.getTime());

    // Already used up, or never had: nothing was lost.
    assert.equal(takeBackPlus(new Date(now.getTime() - day), now).takenMs, 0);
    assert.deepEqual(takeBackPlus(null, now), { plusUntil: null, takenMs: 0 });
});

test('a transaction in the tests looks like one of ours', () => {
    assert.equal(appAccountTokenToUserId(transaction().appAccountToken), ALICE);
});
