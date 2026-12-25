import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { closeRedis } from './helpers/offline.js';
import { afterBilling, billing, googleAuth } from './helpers/billing.js';
import { ALICE, BOB, PRODUCT, call, configured, setAppleEnv, transaction } from './helpers/apple.js';
import { appStore } from '../../src/config/appStore.config.js';
import { AppStoreError, MAX_SIGNED_LENGTH, userIdToAppAccountToken } from '../../src/utils/appStore.rules.js';
import {
    applePaymentDeps, confirmApplePurchase, confirmPlayPurchase, getPlatformPaymentConfig, markPaidAndFulfil, myPlatformPurchases,
    precheckApplePurchase, reconcilePendingPlatformPayments, settleAppleRefund, verifyPlatformPayment,
} from '../../src/controllers/platformPayments.controllers.js';
import { adminRejectAd, cancelAd, getAd, myAds, serveAds } from '../../src/controllers/ads.controllers.js';
import { cancelListing, myListings } from '../../src/controllers/listings.controllers.js';
import { filterCommercialPosts } from '../../src/utils/businessVisibility.utils.js';
import { appStoreNotification } from '../../src/controllers/subscription/appStore.js';
import PlatformPurchase from '../../src/models/platformPurchase.models.js';
import AdCampaign from '../../src/models/adCampaign.models.js';
import PaidListing from '../../src/models/paidListing.models.js';
import Post from '../../src/models/userPost.models.js';
import { clearSettingCache } from '../../src/utils/appSettings.utils.js';

// Apple In-App Purchase for one-time items: ads, listings, Findernate Plus and
// re-verification, on a database in memory.

await closeRedis();

const DAY = 86400000;
let w;
let restoreEnv;
let apple; // what Apple says about each transaction now, by its id
let alerts;
beforeEach(() => {
    restoreEnv = setAppleEnv(configured());
    w = billing(mock, { models: [PlatformPurchase, AdCampaign, PaidListing, Post] });
    apple = {};
    alerts = [];
    mock.method(applePaymentDeps, 'sendAdminAlertOnce', async (key, alert) => { alerts.push({ key, ...alert }); return { success: true }; });
    mock.method(appStore, 'getTransaction', async (id) => {
        if (w.apple.down || !apple[id]) throw new AppStoreError('App Store Server API: HTTP 404', { temporary: true });
        return structuredClone(apple[id]);
    });
});
afterEach(async () => { await afterBilling(); mock.restoreAll(); restoreEnv(); });

const me = { _id: ALICE, username: 'alice', fullName: 'alice', email: 'alice@example.test' };
const AD = '64b7f0c2a1d3e4f5a6b7ad01';
const AD_2 = '64b7f0c2a1d3e4f5a6b7ad02';
const LISTING = '64b7f0c2a1d3e4f5a6b71501';
const addAd = (over = {}) => w.db.AdCampaign.add({
    _id: AD, userId: ALICE, type: 'website', days: 7, dailyFee: 100, amount: 700, gst: 126, total: 826, status: 'draft',
    cta: { url: 'https://example.test' }, createdAt: new Date(Date.now() - DAY), ...over,
});
const addListing = (over = {}) => w.db.PaidListing.add({
    _id: LISTING, userId: ALICE, postId: '64b7f0c2a1d3e4f5a6b7b001', days: 30, amount: 99, gst: 17.82, total: 116.82, status: 'awaiting_payment',
    createdAt: new Date(Date.now() - DAY), ...over,
});
const theAd = (id = AD) => w.db.AdCampaign.rows.find((row) => String(row._id) === id);
const theListing = () => w.db.PaidListing.rows[0];
const purchases = () => w.db.PlatformPurchase.rows;
const setting = (key, value) => {
    const { rows } = w.db.Setting;
    const saved = rows.find((row) => row.key === key);
    if (saved) saved.value = value;
    else rows.push({ key, value });
    clearSettingCache();
};

/** The app paid for [productId]: it holds [jws], and Apple knows the transaction. */
const paidFor = (productId, over = {}, jws = 'jws') => {
    const bought = transaction({ productId, type: 'Consumable', expiresDate: undefined, price: 899000, transactionId: '300000000000001', originalTransactionId: '300000000000001', ...over });
    w.apple.posted[jws] = bought;
    apple[bought.transactionId] = bought;
    return bought;
};
const confirm = (kind, body = {}, user = me) => call(confirmApplePurchase, { user, params: { kind }, body: { signedTransaction: 'jws', ...body } });
const precheck = (kind, refId, user = me) => call(precheckApplePurchase, { user, params: { kind }, body: { refId } });

// ── Configuration ───────────────────────────────────────────────────────────

test('config: the iPhone gets its product ids and whether anything is on sale; the rest is as before', async () => {
    const config = async () => (await call(getPlatformPaymentConfig, { user: me })).data;
    const off = await config();
    assert.equal(off.iosPurchases, false);
    assert.deepEqual(off.appleProducts.plans, { basic: PRODUCT.basic, small_business: PRODUCT.pro, corporate: PRODUCT.premium });
    assert.deepEqual(Object.keys(off.appleProducts), ['plans', 're_kyc', 'listing_30', 'listing_60', 'plus', 'ad']);
    assert.deepEqual(Object.keys(off).filter((key) => key !== 'appleProducts'), [
        'gstPercent', 'reKycFee', 'plusPrice', 'listingFees', 'adDailyFee', 'playProducts', 'playEnabled', 'iosPurchases',
    ]);

    setting('IOS_PURCHASES_ENABLED', true);
    assert.equal((await config()).iosPurchases, true);
    restoreEnv();
    restoreEnv = setAppleEnv({});
    assert.equal((await config()).iosPurchases, false, 'the switch means nothing without Apple\'s keys');
});

// ── Before the payment sheet opens ──────────────────────────────────────────

test('precheck: an unpaid ad may be bought, as the product of its own length', async () => {
    addAd();
    setting('IOS_PURCHASES_ENABLED', true);
    const { status, data } = await precheck('ad', AD);
    assert.equal(status, 200);
    assert.deepEqual(data, { allowed: true, message: null, productId: PRODUCT.ad7 });
    addListing({ days: 60 });
    assert.equal((await precheck('listing', LISTING)).data.productId, PRODUCT.listing60);
    assert.equal((await precheck('re_kyc')).data.productId, PRODUCT.rekyc);
    setting('PLUS_PLAN_PRICE', 49);
    assert.equal((await precheck('plus')).data.productId, PRODUCT.plus);
});

test('precheck: whatever could not be used is refused before Apple charges, in a sentence an iPhone may show', async () => {
    addAd();
    const refused = async (kind, refId) => {
        const { status, data } = await precheck(kind, refId);
        assert.equal(status, 200);
        assert.equal(data.allowed, false);
        assert.equal(data.productId, null);
        assert.doesNotMatch(data.message, /findernate\.com|website|₹|Google Play|coming soon/i);
        return data.message;
    };
    assert.match(await refused('ad', AD), /cannot be bought right now/); // switched off
    setting('IOS_PURCHASES_ENABLED', true);

    theAd().status = 'running';
    assert.match(await refused('ad', AD), /already paid/);
    Object.assign(theAd(), { status: 'draft', days: 5 });
    assert.match(await refused('ad', AD), /1, 3, 7, 15 or 30 days/);
    theAd().userId = theAd().purchaseId = undefined;
    assert.match(await refused('ad', AD), /not found/); // not theirs
    assert.match(await refused('ad'), /not found/);
    addListing({ status: 'flagged' });
    assert.match(await refused('listing', LISTING), /being reviewed/);
    assert.match(await refused('plus'), /not available/); // no price set by admin
    setting('RE_KYC_FEE', 0);
    assert.match(await refused('re_kyc'), /not available/);

    assert.equal((await precheck('gold')).status, 400);
    restoreEnv();
    restoreEnv = setAppleEnv({});
    assert.equal((await precheck('ad', AD)).status, 503);
    assert.equal((await confirm('ad')).status, 503);
});

test('precheck: with ads switched off in admin an ad is not sold, and one that was paid is still confirmed', async () => {
    addAd();
    setting('IOS_PURCHASES_ENABLED', true);
    setting('ADS_ENABLED', false);
    const { data } = await precheck('ad', AD);
    assert.deepEqual(data, { allowed: false, message: 'Ads are not available right now.', productId: null });
    addListing();
    assert.equal((await precheck('listing', LISTING)).data.allowed, true);
    paidFor(PRODUCT.ad7);
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
});

// ── Confirming a purchase ───────────────────────────────────────────────────

test('confirm: the ad runs, and the receipt says what Apple really charged', async () => {
    addAd();
    const bought = paidFor(PRODUCT.ad7);
    const { status, data, body } = await confirm('ad', { refId: AD });
    assert.equal(status, 200);
    assert.deepEqual([data.paid, data.kind, String(data.refId)], [true, 'ad', AD]);

    assert.equal(theAd().status, 'running');
    assert.equal(theAd().endAt - theAd().startAt, 7 * DAY);
    const [purchase] = purchases();
    assert.equal(String(theAd().purchaseId), String(purchase._id));
    assert.deepEqual(
        [purchase.provider, purchase.status, purchase.appleTransactionId, purchase.appleProductId, purchase.appleEnvironment],
        ['app_store', 'paid', bought.transactionId, PRODUCT.ad7, 'Production'],
    );
    // 899.00 as Apple said, not our ₹700 + GST.
    assert.deepEqual([purchase.total, purchase.amount, purchase.gst, purchase.currency], [899, 899, 0, 'INR']);
    assert.ok(purchase.invoiceNumber && purchase.paidAt && purchase.fulfilledAt);
    assert.deepEqual(w.notices(), ['Your ad is live.']);
    assert.ok(!JSON.stringify(body).includes(bought.transactionId));

    paidFor(PRODUCT.plus, { transactionId: '9', price: 1990, currency: 'USD' });
    w.account(ALICE);
    await confirm('plus');
    assert.deepEqual([purchases()[1].total, purchases()[1].currency], [1.99, 'USD']);
});

test('confirm: the same transaction again, and twice in the same moment, gives its item once and says paid every time', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    const answers = await Promise.all([confirm('ad', { refId: AD }), confirm('ad', { refId: AD }), confirm('ad')]);
    assert.deepEqual(answers.map((a) => [a.status, a.data?.paid]), [[200, true], [200, true], [200, true]]);
    assert.equal(purchases().length, 1);
    const { endAt } = theAd();
    const again = await confirm('ad', { refId: AD });
    assert.deepEqual([again.status, again.data.paid], [200, true]);
    assert.equal(theAd().endAt.getTime(), endAt.getTime(), 'not started again');
    assert.equal(w.notices().length, 1);
    assert.equal(alerts.length, 0);
});

test('confirm: a purchase of another account, or of nobody, is not used', async () => {
    addAd();
    paidFor(PRODUCT.ad7, { appAccountToken: userIdToAppAccountToken(BOB) });
    const others = await confirm('ad', { refId: AD });
    assert.equal(others.status, 409);
    assert.match(others.error.message, /another account/);
    assert.equal(alerts.length, 0, 'it is not lost: the other account can confirm it');

    paidFor(PRODUCT.ad7, { appAccountToken: undefined });
    assert.equal((await confirm('ad', { refId: AD })).status, 409);
    assert.equal(alerts.length, 1);
    assert.equal(purchases().length, 0);
    assert.equal(theAd().status, 'draft');
});

test('confirm: the product decides what was bought, not the request', async () => {
    addAd({ days: 30 });
    // The cheapest product for the longest ad.
    paidFor(PRODUCT.ad1);
    const cheap = await confirm('ad', { refId: AD });
    assert.equal(cheap.status, 409);
    assert.equal(theAd().status, 'draft');
    assert.equal(purchases().length, 0);
    // One kind sent in as another, a plan, and a product we do not know.
    for (const productId of [PRODUCT.plus, PRODUCT.pro, 'com.findernate.app.unknown']) {
        paidFor(productId);
        const { status, error } = await confirm('ad', { refId: AD });
        assert.equal(status, 409, productId);
        assert.match(error.message, /not for this purchase/);
    }
    assert.equal((await confirm('gold')).status, 400);
    assert.equal((await confirm('ad', { signedTransaction: undefined })).status, 400);
    assert.equal((await confirm('ad', { signedTransaction: 'forged' })).status, 400);
    assert.equal(purchases().length, 0);
});

test('confirm: far too much text to be a transaction is refused before anybody looks at it', async () => {
    addAd();
    const looked = mock.method(appStore, 'verifyTransaction', async () => { throw new Error('should not be asked'); });
    assert.equal((await confirm('ad', { signedTransaction: 'x'.repeat(MAX_SIGNED_LENGTH + 1) })).status, 400);
    assert.equal(looked.mock.callCount(), 0);
});

test('confirm: refunded since it was signed → refused for good', async () => {
    addAd();
    const bought = paidFor(PRODUCT.ad7);
    apple[bought.transactionId] = { ...bought, revocationDate: Date.now() }; // the app's copy does not say so
    const { status, error } = await confirm('ad', { refId: AD });
    assert.equal(status, 400);
    assert.match(error.message, /refunded/);
    assert.equal(theAd().status, 'draft');
    assert.equal(purchases().length, 0);
});

test('confirm: more than one at a time is not something we sell; a person looks at it', async () => {
    addAd();
    paidFor(PRODUCT.ad7, { quantity: 2 });
    assert.equal((await confirm('ad', { refId: AD })).status, 409);
    assert.equal(alerts.length, 1);
    assert.equal(purchases().length, 0);
});

test('confirm: when Apple does not answer nothing is recorded, and the app is told to try again', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    apple = {};
    assert.equal((await confirm('ad', { refId: AD })).status, 502);
    w.apple.down = true;
    assert.equal((await confirm('ad', { refId: AD })).status, 502);
    assert.equal(purchases().length, 0);
});

test('confirm: works while sales are switched off, because the money has been paid', async () => {
    addAd();
    setting('IOS_PURCHASES_ENABLED', false);
    paidFor(PRODUCT.ad7);
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
});

test('confirm: test purchases are marked, and only for those who may', async () => {
    addAd();
    paidFor(PRODUCT.ad7, { environment: 'Sandbox' });
    process.env.APPLE_SANDBOX_MODE = 'off';
    assert.equal((await confirm('ad', { refId: AD })).status, 400);
    assert.equal(purchases().length, 0);
    process.env.APPLE_SANDBOX_MODE = 'all';
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
    assert.equal(purchases()[0].appleEnvironment, 'Sandbox');
});

// ── The app no longer knows what it paid for ────────────────────────────────

test('no refId: the oldest unpaid ad of the caller with that length', async () => {
    addAd({ _id: AD_2, createdAt: new Date(Date.now() - 2 * DAY) });
    addAd();
    addAd({ _id: '64b7f0c2a1d3e4f5a6b7ad03', days: 30, createdAt: new Date(Date.now() - 9 * DAY) });
    addAd({ _id: '64b7f0c2a1d3e4f5a6b7ad04', userId: BOB, createdAt: new Date(Date.now() - 9 * DAY) });
    addAd({ _id: '64b7f0c2a1d3e4f5a6b7ad05', status: 'cancelled', createdAt: new Date(Date.now() - 9 * DAY) });
    paidFor(PRODUCT.ad7);
    const { data } = await confirm('ad');
    assert.equal(String(data.refId), AD_2);
    assert.deepEqual(w.db.AdCampaign.rows.map((row) => row.status), ['running', 'draft', 'draft', 'draft', 'cancelled']);
    // A refId that is not an id at all is the same as none.
    paidFor(PRODUCT.ad7, { transactionId: '2' });
    assert.equal(String((await confirm('ad', { refId: 'undefined' })).data.refId), AD);
});

test('no refId and nothing to pay for: 409, the owner is told, nothing is recorded; a new ad then uses the payment', async () => {
    addAd({ days: 30 });
    paidFor(PRODUCT.ad7);
    const { status, error } = await confirm('ad');
    assert.equal(status, 409);
    assert.match(error.message, /no unpaid ad for 7 days.*Create one with the same length/);
    assert.doesNotMatch(error.message, /website|findernate\.com|Google Play/i);
    assert.equal(purchases().length, 0);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].key, /300000000000001/);
    assert.ok(!JSON.stringify(alerts).includes('jws'));

    addAd({ _id: AD_2 });
    assert.equal((await confirm('ad')).status, 200);
    assert.equal(theAd(AD_2).status, 'running');

    paidFor(PRODUCT.listing30, { transactionId: '2' });
    assert.match((await confirm('listing')).error.message, /no unpaid listing for 30 days/);
});

test('a refId that can no longer be paid is not swapped for another ad', async () => {
    addAd({ status: 'cancelled' });
    addAd({ _id: AD_2 });
    paidFor(PRODUCT.ad7);
    assert.equal((await confirm('ad', { refId: AD })).status, 409);
    assert.equal(theAd(AD_2).status, 'draft', 'somebody else\'s choice, or an old draft: not published on a guess');
    assert.equal(purchases().length, 0);
});

test('two payments in the same moment do not land on the same ad', async () => {
    addAd({ _id: AD_2, createdAt: new Date(Date.now() - 2 * DAY) });
    addAd();
    paidFor(PRODUCT.ad7, { transactionId: '1' }, 'first');
    paidFor(PRODUCT.ad7, { transactionId: '2' }, 'second');
    const answers = await Promise.all([confirm('ad', { signedTransaction: 'first' }), confirm('ad', { signedTransaction: 'second' })]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200]);
    assert.deepEqual(new Set(answers.map((a) => String(a.data.refId))), new Set([AD, AD_2]));
    assert.deepEqual(w.db.AdCampaign.rows.map((row) => row.status), ['running', 'running']);

    // With one ad left for two payments, one waits instead of disappearing.
    addAd({ _id: '64b7f0c2a1d3e4f5a6b7ad06' });
    paidFor(PRODUCT.ad7, { transactionId: '3' }, 'third');
    paidFor(PRODUCT.ad7, { transactionId: '4' }, 'fourth');
    const last = await Promise.all([confirm('ad', { signedTransaction: 'third' }), confirm('ad', { signedTransaction: 'fourth' })]);
    assert.deepEqual(last.map((a) => a.status).sort(), [200, 409]);
    assert.equal(alerts.length, 1);
});

// ── The other kinds ─────────────────────────────────────────────────────────

test('a listing goes live, re-verification unlocks the details, Plus adds 30 days', async () => {
    w.account(ALICE);
    addListing();
    paidFor(PRODUCT.listing30, { transactionId: '1' });
    assert.equal((await confirm('listing', { refId: LISTING })).status, 200);
    assert.equal(theListing().status, 'active');
    assert.equal(theListing().endsAt - theListing().startsAt, 30 * DAY);

    w.shop().detailsLocked = true;
    paidFor(PRODUCT.rekyc, { transactionId: '2' });
    assert.equal((await confirm('re_kyc')).status, 200);
    assert.equal(w.shop().detailsLocked, false);

    paidFor(PRODUCT.plus, { transactionId: '3' });
    assert.equal((await confirm('plus')).status, 200);
    const [user] = w.db.User.rows;
    assert.ok(Math.abs(user.plusUntil.getTime() - Date.now() - 30 * DAY) < 5000);
    assert.equal(user.isBlueTickVerified, true);
});

test('Plus bought twice and confirmed in the same moment is 60 days, not 30', async () => {
    w.account(ALICE);
    paidFor(PRODUCT.plus, { transactionId: '1' }, 'first');
    paidFor(PRODUCT.plus, { transactionId: '2' }, 'second');
    await Promise.all([confirm('plus', { signedTransaction: 'first' }), confirm('plus', { signedTransaction: 'second' })]);
    assert.ok(Math.abs(w.db.User.rows[0].plusUntil.getTime() - Date.now() - 60 * DAY) < 5000);
    // Restoring purchases hands a finished Plus back at every start.
    await confirm('plus', { signedTransaction: 'first' });
    assert.ok(Math.abs(w.db.User.rows[0].plusUntil.getTime() - Date.now() - 60 * DAY) < 5000);
});

test('if giving the item fails, the next attempt gives it instead of answering "paid" for nothing', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    const failed = await confirm('ad', { refId: AD });
    assert.ok(failed.error, 'the app keeps the purchase open');
    assert.equal(theAd().status, 'draft');
    assert.equal(purchases()[0].fulfilledAt ?? null, null);
    w.db.AdCampaign.failNext = null;
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
    assert.equal(theAd().status, 'running');
    assert.equal(purchases().length, 1);

    // The same for the other providers, which share this code.
    const website = await PlatformPurchase.create({ userId: ALICE, kind: 'listing', refId: LISTING, amount: 1, total: 1, provider: 'cashfree', cashfreeOrderId: 'o1' });
    addListing();
    w.db.PaidListing.failNext = (name) => name === 'updateOne';
    await assert.rejects(markPaidAndFulfil(website));
    w.db.PaidListing.failNext = null;
    await markPaidAndFulfil(website);
    assert.equal(theListing().status, 'active');
});

// ── "Paid" is only said once it has been given ───────────────────────────────

const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
/** A request that waits for another one looks again at once instead of after 100 ms. */
const noWaiting = () => mock.method(applePaymentDeps, 'wait', () => turns(1));
/** What a stopped server leaves behind counts for two minutes. */
const twoMinutesLater = () => { for (const row of purchases()) if (row.claimedAt) row.claimedAt = new Date(row.claimedAt.getTime() - 121000); };
/** The server is stopped right before the first [operation] on that collection: that request never goes on. */
const stopServerBefore = (store, operation, when = () => true) => {
    store.before = async (name, ...args) => {
        if (name !== operation || !when(...args)) return;
        store.before = null;
        await new Promise(() => {});
    };
};
const tryAgain = ({ status, error }) => {
    assert.equal(status, 503, 'the app keeps the purchase open on a 5xx, and finishes it on "paid"');
    assert.equal(error.errors.errorCode, 'NOT_GIVEN_YET');
};

test('the server stops between taking the payment and starting the ad: nobody is told "paid", and the ad starts later', async () => {
    noWaiting();
    addAd();
    paidFor(PRODUCT.ad7);
    stopServerBefore(w.db.AdCampaign, 'findOne', (filter) => !filter.userId);
    void confirm('ad', { refId: AD });
    await turns(80);
    assert.equal(purchases()[0].status, 'paid');
    assert.equal(purchases()[0].fulfilledAt ?? null, null, 'written down only after the ad was started');

    tryAgain(await confirm('ad', { refId: AD }));
    assert.equal(theAd().status, 'draft');
    twoMinutesLater();
    const { status, data } = await confirm('ad', { refId: AD });
    assert.deepEqual([status, data.paid], [200, true]);
    assert.equal(theAd().status, 'running');
    assert.ok(purchases()[0].fulfilledAt);
});

test('the database goes away while the ad is being started, and is still away when that is noticed', async () => {
    noWaiting();
    addAd();
    paidFor(PRODUCT.ad7);
    let down = false;
    w.db.AdCampaign.before = (name, filter) => { if (name === 'findOne' && !filter.userId) down = true; };
    w.db.AdCampaign.failNext = () => down;
    w.db.PlatformPurchase.failNext = () => down;
    tryAgain(await confirm('ad', { refId: AD }));
    down = false;
    w.db.AdCampaign.before = null;

    tryAgain(await confirm('ad', { refId: AD }));
    twoMinutesLater();
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
    assert.equal(theAd().status, 'running');
});

test('two attempts at once, and the one that gives the ad fails: the other does not say "paid" before it has given it', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    w.db.AdCampaign.before = async (name) => {
        if (name !== 'updateOne') return;
        w.db.AdCampaign.before = null;
        await held;
    };
    const first = confirm('ad', { refId: AD });
    await turns(60);
    let answered = null;
    const second = confirm('ad', { refId: AD }).then((answer) => { answered = answer; return answer; });
    await turns(60);
    assert.equal(answered, null, 'it waits');
    fail(new Error('connection lost'));
    tryAgain(await first);
    assert.equal((await second).data.paid, true);
    assert.equal(theAd().status, 'running');
    assert.equal(purchases().length, 1);
});

test('the server stops after giving the item and before saying so: the next attempt does not give it twice', async () => {
    noWaiting();
    w.account(ALICE);
    addAd();
    addListing();
    const saysSo = (filter, update) => Boolean(update.$set?.fulfilledAt);
    const cases = [
        ['ad', PRODUCT.ad7, { refId: AD }, () => theAd().endAt.getTime()],
        ['listing', PRODUCT.listing30, { refId: LISTING }, () => theListing().endsAt.getTime()],
        ['plus', PRODUCT.plus, {}, () => w.db.User.rows[0].plusUntil.getTime()],
        ['re_kyc', PRODUCT.rekyc, {}, () => w.shop().kyc.reKycPaidAt.getTime()],
    ];
    for (const [i, [kind, product, body, given]] of cases.entries()) {
        paidFor(product, { transactionId: String(i + 1) }, kind);
        stopServerBefore(w.db.PlatformPurchase, 'updateOne', saysSo);
        void confirm(kind, { ...body, signedTransaction: kind });
        await turns(80);
        const before = given();
        assert.ok(before, kind);
        twoMinutesLater();
        const { status, data } = await confirm(kind, { ...body, signedTransaction: kind });
        assert.deepEqual([status, data.paid], [200, true], kind);
        assert.equal(given(), before, `${kind} was not given again`);
    }
    assert.ok(Math.abs(w.db.User.rows[0].plusUntil.getTime() - Date.now() - 30 * DAY) < 5000);
});

test('paid for, and there is nothing it could be given to: not "paid", and the owner is told', async () => {
    w.account(ALICE, { isBusinessProfile: false, businessProfileId: null });
    paidFor(PRODUCT.rekyc);
    const { status, error } = await confirm('re_kyc');
    assert.equal(status, 409);
    assert.equal(error.errors.errorCode, 'NOTHING_TO_PAY_FOR');
    assert.equal(alerts.length, 1);
    // They finish their business profile, and the app hands the payment in again.
    w.db.Business.add({ userId: ALICE, businessName: 'a shop', detailsLocked: true });
    assert.equal((await confirm('re_kyc')).status, 200);
    assert.equal(w.shop().detailsLocked, false);
});

// ── The same for the website and Google Play, which share this code ──────────

const websitePaid = () => {
    mock.method(axios, 'get', async (url) => ({
        data: /payments$/.test(url) ? [{ payment_status: 'SUCCESS', cf_payment_id: '77' }] : { order_id: 'O1', order_status: 'PAID', order_amount: 826 },
    }));
    return PlatformPurchase.create({ userId: ALICE, kind: 'ad', refId: AD, amount: 700, gst: 126, total: 826, provider: 'cashfree', cashfreeOrderId: 'O1' });
};
const verifyWebsite = () => call(verifyPlatformPayment, { user: me, body: { cashfreeOrderId: 'O1' } });

test('website: a payment whose ad could not be started is given by the next verify call, or by the 10-minute job', async () => {
    for (const next of [verifyWebsite, reconcilePendingPlatformPayments]) {
        w.db.AdCampaign.rows.length = 0;
        w.db.PlatformPurchase.rows.length = 0;
        addAd({ status: 'awaiting_payment' });
        await websitePaid();
        w.db.AdCampaign.failNext = (name) => name === 'updateOne';
        tryAgain(await verifyWebsite());
        w.db.AdCampaign.failNext = null;
        assert.equal(theAd().status, 'awaiting_payment');

        await next();
        assert.equal(theAd().status, 'running');
        const again = await verifyWebsite();
        assert.deepEqual([again.status, again.data.paid, String(again.data.refId)], [200, true, AD]);
        assert.equal(w.notices().filter((text) => text === 'Your ad is live.').length, 1);
        w.db.Notification.rows.length = 0;
    }
});

test('Google Play: a confirmed payment that was only written down is given, and consumed, by the 10-minute job or the app\'s next call', async () => {
    const appAgain = () => call(confirmPlayPurchase, { user: me, params: { kind: 'ad' }, body: { refId: AD, productId: 'ad_7_days', purchaseToken: 'token' } });
    for (const [next, status] of [[reconcilePendingPlatformPayments, 'created'], [reconcilePendingPlatformPayments, 'paid'], [appAgain, 'paid']]) {
        w.db.AdCampaign.rows.length = 0;
        w.db.PlatformPurchase.rows.length = 0;
        w.playAnswers({});
        const consumed = [];
        mock.method(axios, 'post', async (url) => { consumed.push(url.split('/').pop()); return { data: {} }; });
        addAd();
        await PlatformPurchase.create({ userId: ALICE, kind: 'ad', refId: AD, amount: 700, total: 826, status, provider: 'google_play', playProductId: 'ad_7_days', playPurchaseToken: 'token', playOrderId: 'GPA.1' });
        await next();
        assert.equal(theAd().status, 'running');
        assert.deepEqual(consumed, ['token:consume'], 'or the same product could not be bought again');
        assert.equal((await appAgain()).data.paid, true);
        assert.equal(consumed.length, 1);
    }
});

/** Google Play says that this token was paid for; `consumed` is what we tell it to use up. */
const playPaid = (consumed = []) => {
    w.playAnswers({ token: { purchaseState: 0, orderId: 'GPA.1', obfuscatedExternalAccountId: ALICE } });
    mock.method(axios, 'post', async (url) => { consumed.push(url.split('/').pop()); return { data: {} }; });
    return (kind, body) => call(confirmPlayPurchase, { user: me, params: { kind }, body: { purchaseToken: 'token', ...body } });
};

test('Google Play: one payment posted several times in the same moment is used once', async () => {
    w.account(ALICE);
    const post = playPaid();
    const ids = [1, 2, 3, 4, 5].map((n) => `64b7f0c2a1d3e4f5a6b7ad1${n}`);
    for (const _id of ids) addAd({ _id });
    const answers = await Promise.all(ids.map((refId) => post('ad', { refId, productId: 'ad_7_days' })));
    const running = w.db.AdCampaign.rows.filter((ad) => ad.status === 'running');
    assert.equal(running.length, 1);
    assert.equal(purchases().length, 1);
    // Everybody hears the truth: it is paid, and for which ad.
    for (const { status, data } of answers) assert.deepEqual([status, data.paid, String(data.refId)], [200, true, String(running[0]._id)]);

    setting('PLUS_PLAN_PRICE', 99);
    w.db.PlatformPurchase.rows.length = 0;
    await Promise.all([1, 2, 3].map(() => post('plus', { productId: 'findernate_plus_30_days' })));
    assert.equal(purchases().length, 1);
    assert.ok(Math.abs(w.db.User.one({ _id: me._id }).plusUntil.getTime() - Date.now() - 30 * DAY) < 5000, '30 days, not 90');
});

test('Google Play: a product only pays for its own length, also when there is none for that length', async () => {
    const post = playPaid();
    addAd({ days: 29, amount: 2900, total: 3422 });
    const { status, error } = await post('ad', { refId: AD, productId: 'ad_1_day' });
    assert.equal(status, 400);
    assert.match(error.message, /not for this purchase/);
    assert.equal(theAd().status, 'draft');
    assert.equal(purchases().length, 0);
});

test('Google Play: the server stopped right after writing the payment down; the app asks again and gets its ad', async () => {
    const consumed = [];
    const post = playPaid(consumed);
    addAd();
    await PlatformPurchase.create({ userId: ALICE, kind: 'ad', refId: AD, amount: 700, total: 826, provider: 'google_play', playProductId: 'ad_7_days', playPurchaseToken: 'token' });
    assert.equal((await post('ad', { refId: AD, productId: 'ad_7_days' })).data.paid, true);
    assert.equal(theAd().status, 'running');
    assert.deepEqual(consumed, ['token:consume']);
});

test('Google Play: the ad was given late and Play does not answer about consuming it: nobody is told that it is missing', async () => {
    addAd();
    w.playAnswers({});
    googleAuth.token = null;
    await PlatformPurchase.create({
        userId: ALICE, kind: 'ad', refId: AD, amount: 700, total: 826, status: 'paid', paidAt: new Date(Date.now() - 45 * 60000),
        provider: 'google_play', playProductId: 'ad_7_days', playPurchaseToken: 'token', playOrderId: 'GPA.1',
    });
    await reconcilePendingPlatformPayments();
    assert.equal(theAd().status, 'running');
    assert.deepEqual(alerts, []);
});

test('the 10-minute job: an order nobody paid stays as it is, and a payment that cannot be given is reported once it is old enough', async () => {
    addAd({ status: 'awaiting_payment' });
    const purchase = await websitePaid();
    mock.method(axios, 'get', async () => ({ data: { order_id: 'O1', order_status: 'ACTIVE', order_amount: 826 } }));
    await reconcilePendingPlatformPayments();
    assert.deepEqual([purchases()[0].status, theAd().status], ['created', 'awaiting_payment']);

    await PlatformPurchase.updateOne({ _id: purchase._id }, { $set: { status: 'paid', paidAt: new Date() } });
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    await reconcilePendingPlatformPayments();
    assert.equal(alerts.length, 0, 'the next run may well succeed');
    purchases()[0].paidAt = new Date(Date.now() - 40 * 60000);
    await reconcilePendingPlatformPayments();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].subject, /has not got it yet/);
    w.db.AdCampaign.failNext = null;
    await reconcilePendingPlatformPayments();
    assert.equal(theAd().status, 'running');
});

// ── Test purchases, and cancelling ──────────────────────────────────────────

test('an ad paid in Apple\'s test environment is shown to its owner only', async () => {
    w.account(ALICE);
    w.account(BOB);
    const servedTo = async (user) => (await call(serveAds, { user, query: { count: 5 } })).data.ads.map((ad) => ad.creative.headline).sort();
    const bob = { _id: BOB };
    addAd({ creative: { headline: 'reviewer' } });
    paidFor(PRODUCT.ad7, { environment: 'Sandbox' });
    assert.equal((await confirm('ad', { refId: AD })).status, 200);
    addAd({ _id: AD_2, creative: { headline: 'customer' } });
    paidFor(PRODUCT.ad7, { transactionId: '2' });
    assert.equal((await confirm('ad', { refId: AD_2 })).status, 200);
    // From before there was a mark for it, and paid on the website.
    addAd({ _id: '64b7f0c2a1d3e4f5a6b7ad03', creative: { headline: 'website' }, status: 'running', startAt: new Date(Date.now() - DAY), endAt: new Date(Date.now() + DAY) });

    assert.deepEqual(await servedTo(bob), ['customer', 'website']);
    assert.deepEqual(await servedTo(undefined), ['customer', 'website'], 'a visitor');
    assert.deepEqual(await servedTo(me), ['reviewer'], 'and nobody sees their own real ads');
});

test('a listing paid in Apple\'s test environment does not bring the post to anybody new', async () => {
    const post = { _id: '64b7f0c2a1d3e4f5a6b7b001', userId: ALICE, contentType: 'product' };
    w.account(ALICE, { isBusinessProfile: false });
    for (const [environment, seen] of [['Sandbox', 0], ['Production', 1]]) {
        w.db.PaidListing.rows.length = 0;
        w.db.PlatformPurchase.rows.length = 0;
        addListing();
        paidFor(PRODUCT.listing30, { environment });
        assert.equal((await confirm('listing', { refId: LISTING })).status, 200);
        assert.equal(theListing().status, 'active');
        assert.equal((await filterCommercialPosts([post], BOB)).length, seen, environment);
        assert.equal((await filterCommercialPosts([post], ALICE)).length, 1, 'the owner sees it anyway');
    }
});

test('an ad or listing that has been paid for cannot be cancelled while it is being given', async () => {
    const cancel = (id = AD) => call(cancelAd, { user: me, params: { id } });
    const cancelTheListing = () => call(cancelListing, { user: me, params: { id: LISTING } });
    addAd();
    addListing();
    // Written down, and then the server stopped.
    const payment = { userId: ALICE, amount: 700, total: 826, provider: 'app_store' };
    await PlatformPurchase.create({ ...payment, kind: 'ad', refId: AD, appleTransactionId: '1' });
    await PlatformPurchase.create({ ...payment, kind: 'listing', refId: LISTING, appleTransactionId: '2' });
    for (const { status, error } of [await cancel(), await cancelTheListing()]) {
        assert.equal(status, 409);
        assert.match(error.message, /still being confirmed/);
    }
    await reconcilePendingPlatformPayments();
    assert.deepEqual([theAd().status, theListing().status], ['running', 'active']);
    assert.match((await cancel()).error.message, /only be cancelled by support/);

    // The payment arrives in the very moment of cancelling: the paid ad runs.
    addAd({ _id: AD_2 });
    w.db.AdCampaign.before = async (name) => {
        if (name !== 'updateOne') return;
        w.db.AdCampaign.before = null;
        await markPaidAndFulfil(await PlatformPurchase.create({ ...payment, kind: 'ad', refId: AD_2, appleTransactionId: '3' }));
    };
    assert.equal((await cancel(AD_2)).status, 409);
    assert.equal(theAd(AD_2).status, 'running');
});

test('an ad with an order on the website that nobody paid can be cancelled', async () => {
    addAd({ status: 'awaiting_payment' });
    await websitePaid();
    assert.equal((await call(cancelAd, { user: me, params: { id: AD } })).status, 200);
    assert.equal(theAd().status, 'cancelled');
});

// ── Refunds ─────────────────────────────────────────────────────────────────

const refund = (id = '300000000000001') => { apple[id] = { ...apple[id], revocationDate: Date.now(), revocationReason: 0 }; };
const refundReversed = (id = '300000000000001') => { const { revocationDate, revocationReason, ...rest } = apple[id]; apple[id] = rest; };
const settle = (transactionId = '300000000000001') => settleAppleRefund({ transactionId, environment: 'Production' });

test('refund: the ad stops, once, however often Apple says it', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    refund();
    const answers = await Promise.all([settle(), settle(), settle()]);
    assert.deepEqual(answers.map((a) => a.changed).sort(), [false, false, true]);
    assert.equal(theAd().status, 'cancelled');
    assert.equal(purchases()[0].status, 'refunded');
    assert.ok(purchases()[0].refundedAt);
    assert.deepEqual(w.notices(), ['Your ad is live.', 'Apple refunded your payment, so your ad has been stopped.']);
    // Handing the same purchase in again does not start it again.
    assert.equal((await confirm('ad', { refId: AD })).status, 400);
    assert.equal(theAd().status, 'cancelled');
});

test('refund reversed: the ad gets back exactly the time it had left', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    // Three of the seven days have passed.
    Object.assign(theAd(), { startAt: new Date(Date.now() - 3 * DAY), endAt: new Date(Date.now() + 4 * DAY) });
    refund();
    await settle();
    assert.ok(Math.abs(purchases()[0].takenBackMs - 4 * DAY) < 5000);
    // It would have ended in the meantime.
    Object.assign(theAd(), { endAt: new Date(Date.now() - DAY) });
    refundReversed();
    assert.equal((await settle()).changed, true);
    assert.equal(theAd().status, 'running');
    assert.ok(Math.abs(theAd().endAt.getTime() - Date.now() - 4 * DAY) < 5000);
    assert.equal(purchases()[0].status, 'paid');
    assert.equal(purchases()[0].refundedAt, undefined);
    assert.equal((await settle()).changed, false);
    assert.equal(w.notices().at(-1), 'Your ad is live again.');
});

test('refund of an ad that waits for its start day: it keeps that day when the refund is reversed', async () => {
    const start = new Date(Date.now() + 5 * DAY);
    addAd({ requestedStartAt: start });
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    assert.equal(theAd().status, 'scheduled');
    refund();
    await settle();
    assert.equal(theAd().status, 'cancelled');
    refundReversed();
    await settle();
    assert.equal(theAd().status, 'scheduled');
    assert.equal(theAd().startAt.getTime(), start.getTime());
    assert.equal(theAd().endAt - theAd().startAt, 7 * DAY);
});

test('refund of something that has run its course, or that an admin stopped, changes nothing about it', async () => {
    for (const status of ['completed', 'rejected']) {
        w.db.AdCampaign.rows.length = 0;
        w.db.PlatformPurchase.rows.length = 0;
        addAd();
        paidFor(PRODUCT.ad7);
        await confirm('ad', { refId: AD });
        theAd().status = status;
        refund();
        await settle();
        assert.equal(theAd().status, status);
        assert.equal(purchases()[0].status, 'refunded');
        refundReversed();
        await settle();
        assert.equal(theAd().status, status);
    }
});

test('refund: a listing comes down, and Plus loses its 30 days and the tick with them', async () => {
    w.account(ALICE);
    addListing();
    paidFor(PRODUCT.listing30, { transactionId: '1' });
    await confirm('listing', { refId: LISTING });
    refund('1');
    await settle('1');
    assert.equal(theListing().status, 'cancelled');
    refundReversed('1');
    await settle('1');
    assert.equal(theListing().status, 'active');
    assert.ok(Math.abs(theListing().endsAt.getTime() - Date.now() - 30 * DAY) < 5000);

    const [user] = w.db.User.rows;
    paidFor(PRODUCT.plus, { transactionId: '2' });
    await confirm('plus');
    user.plusUntil = new Date(Date.now() + 20 * DAY); // ten days on
    refund('2');
    await Promise.all([settle('2'), settle('2')]);
    assert.ok(Math.abs(user.plusUntil.getTime() - Date.now() + 10 * DAY) < 5000);
    assert.deepEqual([user.isBlueTickVerified, user.blueTickFromPlus], [false, false]);
    refundReversed('2');
    await Promise.all([settle('2'), settle('2')]);
    assert.ok(Math.abs(user.plusUntil.getTime() - Date.now() - 20 * DAY) < 5000, 'what was lost, not a new 30 days');
    assert.equal(user.isBlueTickVerified, true);
});

test('refund: a tick an admin granted is not taken away with Plus', async () => {
    w.account(ALICE, { isBlueTickVerified: true });
    paidFor(PRODUCT.plus);
    await confirm('plus');
    refund();
    await settle();
    assert.equal(w.db.User.rows[0].isBlueTickVerified, true);
});

test('refund: if taking it back fails, the next notification finishes the job', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    refund();
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    await assert.rejects(settle());
    assert.equal(purchases()[0].status, 'paid', 'not marked as done');
    w.db.AdCampaign.failNext = null;
    await settle();
    assert.equal(theAd().status, 'cancelled');
    assert.equal(purchases()[0].status, 'refunded');
});

test('refund: the server stops while the ad is being stopped; Apple\'s repeat finishes it, and the time left is still known', async () => {
    noWaiting();
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    Object.assign(theAd(), { startAt: new Date(Date.now() - 3 * DAY), endAt: new Date(Date.now() + 4 * DAY) });
    refund();
    const notify = () => call(appStoreNotification, { body: w.notice('REFUND') });

    // Before the ad was stopped...
    stopServerBefore(w.db.AdCampaign, 'updateOne');
    void notify();
    await turns(80);
    assert.equal(theAd().status, 'running');
    assert.equal(purchases()[0].status, 'paid', 'not "refunded" while the ad still runs');
    assert.equal((await notify()).status, 500, 'somebody is on it: repeat it');
    twoMinutesLater();

    // ...and after it was stopped, before that was written down.
    stopServerBefore(w.db.PlatformPurchase, 'updateOne', (filter, update) => update.$set?.status === 'refunded');
    void notify();
    await turns(80);
    assert.equal(theAd().status, 'cancelled');
    assert.notEqual((await confirm('ad', { refId: AD })).status, 200, 'half refunded is not "paid"');
    twoMinutesLater();
    assert.equal(await markPaidAndFulfil(await PlatformPurchase.findOne({})), false);
    assert.equal((await notify()).status, 200);
    assert.equal(purchases()[0].status, 'refunded');
    assert.ok(Math.abs(purchases()[0].takenBackMs - 4 * DAY) < 5000, 'not 0, although nothing was left to take');

    refundReversed();
    assert.equal((await settle()).changed, true);
    assert.equal(theAd().status, 'running');
    assert.ok(Math.abs(theAd().endAt.getTime() - Date.now() - 4 * DAY) < 5000);
});

test('refund: Apple changes its mind while we are half way: the ad gets back what was taken', async () => {
    noWaiting();
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    refund();
    stopServerBefore(w.db.PlatformPurchase, 'updateOne', (filter, update) => update.$set?.status === 'refunded');
    void settle();
    await turns(80);
    assert.equal(theAd().status, 'cancelled');
    refundReversed();
    twoMinutesLater();
    assert.equal((await settle()).changed, true);
    assert.deepEqual([theAd().status, purchases()[0].status, purchases()[0].refundedAt], ['running', 'paid', undefined]);
    assert.equal((await confirm('ad', { refId: AD })).data.paid, true);
});

test('refund: it arrives between writing the purchase down and giving the ad: the ad does not start', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    w.db.PlatformPurchase.before = async (name) => {
        if (name !== 'findOneAndUpdate') return; // the confirmation is about to give the ad
        w.db.PlatformPurchase.before = null;
        refund();
        assert.equal((await settle()).changed, true);
    };
    const { status, error } = await confirm('ad', { refId: AD });
    assert.equal(status, 400);
    assert.equal(error.errors.errorCode, 'APPLE_REFUNDED');
    assert.equal(theAd().status, 'draft');
    assert.equal(purchases()[0].status, 'refunded');
});

test('refund: of two answers that overlap, the one asked for later counts', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    refund();
    const refunded = apple['300000000000001'];
    refundReversed();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let asked = 0;
    mock.method(appStore, 'getTransaction', async (id) => {
        asked += 1;
        if (asked > 1) return structuredClone(apple[id]);
        await held;
        return structuredClone(refunded);
    });
    const slow = settle(); // "refunded", from before Apple changed its mind
    await turns(20);
    const reversed = settle();
    await turns(20);
    release();
    await Promise.all([slow, reversed]);
    assert.deepEqual([theAd().status, purchases()[0].status], ['running', 'paid']);
});

test('refund of a payment that never gave anything: the ad can be paid again', async () => {
    addAd();
    setting('IOS_PURCHASES_ENABLED', true);
    paidFor(PRODUCT.ad7, { transactionId: '1' }, 'first');
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    tryAgain(await confirm('ad', { refId: AD, signedTransaction: 'first' }));
    w.db.AdCampaign.failNext = null;
    // While it is still going to be given, Apple must not charge again.
    const wait = await precheck('ad', AD);
    assert.equal(wait.data.allowed, false);
    assert.match(wait.data.message, /still being confirmed/);

    refund('1');
    await settle('1');
    assert.equal(theAd().status, 'draft');
    assert.equal((await precheck('ad', AD)).data.allowed, true);
    paidFor(PRODUCT.ad7, { transactionId: '2' }, 'second');
    assert.equal((await confirm('ad', { refId: AD, signedTransaction: 'second' })).status, 200);
    assert.equal(theAd().status, 'running');
    assert.equal(String(theAd().purchaseId), String(purchases()[1]._id));

    // The first refund is reversed: that payment stands too, and its ad is taken.
    refundReversed('1');
    const { endAt } = theAd();
    assert.equal((await confirm('ad', { refId: AD, signedTransaction: 'first' })).status, 409);
    assert.equal(alerts.length, 1, 'a person has to look');
    assert.equal(theAd().endAt.getTime(), endAt.getTime());
});

test('refund of a payment that never gave anything, reversed: its ad starts after all', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    w.db.AdCampaign.failNext = (name) => name === 'updateOne';
    tryAgain(await confirm('ad', { refId: AD }));
    w.db.AdCampaign.failNext = null;
    refund();
    await settle();
    assert.equal(theAd().status, 'draft');
    refundReversed();
    assert.equal((await settle()).changed, true);
    assert.equal(theAd().status, 'running');
    const [purchase] = purchases();
    assert.deepEqual([purchase.status, String(purchase.refId), purchase.releasedRefId], ['paid', AD, undefined]);
    assert.ok(purchase.fulfilledAt);
});

test('refund: a payment we never saw has given nothing', async () => {
    paidFor(PRODUCT.ad7);
    refund();
    assert.deepEqual(await settle(), { known: false, refunded: null, changed: false });
});

test('refund reversed without a word to us: handing the purchase in again gives it back', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    refund();
    await settle();
    refundReversed();
    const { status, data } = await confirm('ad', { refId: AD });
    assert.deepEqual([status, data.paid], [200, true]);
    assert.equal(theAd().status, 'running');
    assert.equal(purchases().length, 1);
});

test('Apple\'s one notification address handles refunds of one-time items too', async () => {
    addAd();
    paidFor(PRODUCT.ad7);
    const notify = (type) => call(appStoreNotification, { body: w.notice(type) });
    // The app confirms purchases, because only it knows what they are for.
    assert.equal((await notify('ONE_TIME_CHARGE')).status, 200);
    assert.equal(purchases().length, 0);
    assert.equal(theAd().status, 'draft');

    await confirm('ad', { refId: AD });
    refund();
    assert.equal((await notify('CONSUMPTION_REQUEST')).status, 200);
    assert.equal(theAd().status, 'running');
    assert.equal((await notify('REFUND')).status, 200);
    assert.equal(theAd().status, 'cancelled');
    refundReversed();
    // Late and in the wrong order: what Apple says now is what counts.
    assert.equal((await notify('REFUND')).status, 200);
    assert.equal(theAd().status, 'running');
    assert.equal((await notify('REFUND_REVERSED')).status, 200);
    assert.equal(theAd().status, 'running');

    apple = {};
    assert.equal((await notify('REFUND')).status, 500, 'Apple did not answer: repeat it');
});

test('a refund message that is ahead of Apple\'s own answer is asked for again', async () => {
    addAd();
    const bought = paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    // The message brings the refunded purchase with it, and the answer is from before.
    w.apple.posted.jws = { ...bought, revocationDate: Date.now() };
    const notify = () => call(appStoreNotification, { body: w.notice('REFUND') });
    assert.equal((await notify()).status, 500);
    assert.equal(theAd().status, 'running');
    refund();
    assert.equal((await notify()).status, 200);
    assert.equal(theAd().status, 'cancelled');
});

// ── What the lists of ads and listings say about the payment ────────────────

test('a paid ad or listing says what was really charged, not our quote in rupees', async () => {
    addAd();
    addAd({ _id: AD_2 });
    addListing();
    paidFor(PRODUCT.ad7, { price: 9990, currency: 'USD', transactionId: '1' });
    await confirm('ad', { refId: AD });
    paidFor(PRODUCT.listing30, { price: 199000, transactionId: '2' });
    await confirm('listing', { refId: LISTING });

    const { data: { ads } } = await call(myAds, { user: me });
    const shown = (id) => ads.find((ad) => String(ad._id) === id);
    assert.deepEqual(shown(AD).payment, { provider: 'app_store', total: 9.99, currency: 'USD' });
    assert.equal(shown(AD_2).payment, null, 'not paid');
    assert.equal(shown(AD).total, 826, 'the quote stays where it was, for the clients that read it');
    const one = await call(getAd, { user: me, params: { id: AD } });
    assert.deepEqual(one.data.payment, { provider: 'app_store', total: 9.99, currency: 'USD' });
    const { data: { listings } } = await call(myListings, { user: me });
    assert.deepEqual(listings[0].payment, { provider: 'app_store', total: 199, currency: 'INR' });
});

test('an ad that an admin stops: only Apple can give Apple\'s money back, so the buyer is told where to ask', async () => {
    const stop = (id) => call(adminRejectAd, { params: { id }, body: { reason: 'Misleading' } });
    addAd();
    paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    assert.equal((await stop(AD)).status, 200);
    assert.equal(theAd().status, 'rejected');
    assert.equal(w.notices().at(-1), 'Your ad was stopped: Misleading. You paid through the App Store. To ask for your money back, go to reportaproblem.apple.com.');

    // Everybody else as before.
    addAd({ _id: AD_2 });
    await markPaidAndFulfil(await PlatformPurchase.create({ userId: ALICE, kind: 'ad', refId: AD_2, amount: 700, total: 826, provider: 'cashfree', cashfreeOrderId: 'O9' }));
    await stop(AD_2);
    assert.equal(w.notices().at(-1), 'Your ad was stopped: Misleading. Support will contact you about a refund.');
});

// ── The model, and receipts ─────────────────────────────────────────────────

test('the unique indexes that decide about double payments exist', () => {
    const unique = PlatformPurchase.schema.indexes().filter(([, options]) => options.unique);
    assert.deepEqual(unique.map(([fields, options]) => [Object.keys(fields)[0], options.partialFilterExpression]), [
        ['appleTransactionId', { appleTransactionId: { $type: 'string' } }],
        ['refId', { provider: 'app_store', refId: { $type: 'objectId' } }],
    ]);
    // Rows of the other providers are not touched by either.
    assert.ok(PlatformPurchase.schema.path('provider').enumValues.includes('google_play'));
});

test('an index that could not be built is in the log, without the payment it stumbled over', () => {
    const said = mock.method(console, 'error', () => {}).mock;
    PlatformPurchase.emit('index', undefined);
    assert.equal(said.callCount(), 0);
    PlatformPurchase.emit('index', Object.assign(new Error('E11000 dup key: { appleTransactionId: "2000000123456789" }'), { code: 11000, codeName: 'DuplicateKey' }));
    assert.equal(said.callCount(), 1);
    const [line] = said.calls[0].arguments;
    assert.match(line, /platformpurchases.*DuplicateKey/);
    assert.doesNotMatch(line, /2000000123456789/);
});

test('receipts show what was paid, without Apple\'s id of it', async () => {
    addAd();
    const bought = paidFor(PRODUCT.ad7);
    await confirm('ad', { refId: AD });
    const { data } = await call(myPlatformPurchases, { user: me });
    assert.equal(data.purchases.length, 1);
    assert.deepEqual([data.purchases[0].total, data.purchases[0].provider], [899, 'app_store']);
    assert.ok(!JSON.stringify(data).includes(bought.transactionId));
    for (const ours of ['claimedAt', 'takenBackMs', 'releasedRefId']) assert.ok(!(ours in data.purchases[0]), ours);
});
