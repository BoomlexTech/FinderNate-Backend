import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { DEFAULT_LISTING_FEES } from '../constants/settings.js';
import PlatformPurchase from '../models/platformPurchase.models.js';
import AdCampaign from '../models/adCampaign.models.js';
import PaidListing from '../models/paidListing.models.js';
import Business from '../models/business.models.js';
import { User } from '../models/user.models.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getSettingValue } from '../utils/appSettings.utils.js';
import { notifyActivity } from '../utils/activityNotify.utils.js';
import { withGst } from '../utils/phase4.rules.js';
import {
    generateCashfreeOrderId,
    createCashfreeOrder,
    getCashfreeOrderStatus,
    getCashfreePayments,
    buildCashfreeCheckoutUrl,
} from '../config/cashfree.config.js';
import { isGooglePlayConfigured, getProductPurchase, consumeProductPurchase } from '../config/googlePlay.config.js';
import {
    appStore, fromApple, isAppStoreConfigured, isEnvironmentAllowed, isLocalEnvironment,
} from '../config/appStore.config.js';
import { appleOneTimeItem, appleOneTimeProduct, appleProductCatalog } from '../constants/appStoreProducts.js';
import {
    appAccountTokenToUserId, appleCharge, applePurchaseOwner, giveBackPlus, isRealMoney, isSignedText, takeBackPlus, unusedTime,
} from '../utils/appStore.rules.js';
import { requireCashfreeWebhookSignature } from '../utils/cashfreeWebhook.utils.js';
import { publicApiUrl } from '../utils/publicUrls.js';
import { dropPlusTickIfOver, grantPlusTick } from '../utils/plusBadge.js';
import { iosPurchasesOn } from '../utils/iosPurchases.utils.js';
import { sendAdminAlertOnce } from '../utils/adminAlert.utils.js';

/**
 * Payments to Findernate itself (Phase 4): ads (#27), the re-KYC fee (#74),
 * one-time listings (#80) and the plan for regular users (#77).
 *
 * Website: Cashfree. Android app: Google Play one-time products. iPhone app:
 * Apple In-App Purchase, once an admin switches it on (IOS_PURCHASES_ENABLED).
 *
 * Prices are admin settings; a feature whose price isn't set can't be bought. On
 * the iPhone the price itself is Apple's, set in App Store Connect.
 */

export const DEFAULT_PLAY_PRODUCTS = {
    re_kyc: 're_kyc_fee',
    listing_30: 'listing_30_days',
    listing_60: 'listing_60_days',
    plus: 'findernate_plus_30_days',
    ad: { 1: 'ad_1_day', 3: 'ad_3_days', 7: 'ad_7_days', 15: 'ad_15_days', 30: 'ad_30_days' },
};

export const playProducts = async () => ({ ...DEFAULT_PLAY_PRODUCTS, ...(await getSettingValue('PLAY_PRODUCT_IDS', {})) });

export const gstPercent = async () => Number(await getSettingValue('PLATFORM_GST_PERCENT', 18));

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

const PURCHASE_KINDS = new Set(['ad', 'listing', 're_kyc', 'plus']);

/** What was bought, in words, for receipts and payment pages. */
const describePurchase = (kind, days) => ({
    ad: `Ad for ${days} day${days === 1 ? '' : 's'}`,
    listing: `Product listing for ${days} days`,
    re_kyc: 'Business re-verification',
    plus: 'Findernate Plus for 30 days',
})[kind];

const refIdFrom = (body) => (body?.refId && mongoose.Types.ObjectId.isValid(body.refId) ? body.refId : null);

/** What a purchase of `kind` for `refId` costs, and the store products for it. */
const quote = async (kind, refId, userId) => {
    const gstP = await gstPercent();
    const products = await playProducts();
    if (kind === 'ad') {
        const ad = await AdCampaign.findOne({ _id: refId, userId });
        if (!ad) throw new ApiError(404, 'Ad not found');
        if (!['draft', 'awaiting_payment'].includes(ad.status)) throw new ApiError(409, 'This ad is already paid for');
        return {
            amount: ad.amount, gstPct: ad.gstPercent, description: describePurchase('ad', ad.days),
            productId: products.ad?.[ad.days] || null, appleProductId: appleOneTimeProduct('ad', ad.days),
        };
    }
    if (kind === 'listing') {
        const listing = await PaidListing.findOne({ _id: refId, userId });
        if (!listing) throw new ApiError(404, 'Listing not found');
        if (listing.status !== 'awaiting_payment') throw new ApiError(409, listing.status === 'flagged' ? 'This listing is being reviewed' : 'This listing is not waiting for payment');
        return {
            amount: listing.amount, gstPct: listing.gstPercent, description: describePurchase('listing', listing.days),
            productId: products[`listing_${listing.days}`] || null, appleProductId: appleOneTimeProduct('listing', listing.days),
        };
    }
    if (kind === 're_kyc') {
        const fee = num(await getSettingValue('RE_KYC_FEE', 100));
        if (!fee) throw new ApiError(409, 'Re-verification is not available yet');
        return { amount: fee, gstPct: gstP, description: describePurchase('re_kyc'), productId: products.re_kyc, appleProductId: appleOneTimeProduct('re_kyc') };
    }
    if (kind === 'plus') {
        const price = num(await getSettingValue('PLUS_PLAN_PRICE', null));
        if (!price) throw new ApiError(409, 'This plan is coming soon');
        return { amount: price, gstPct: gstP, description: describePurchase('plus'), productId: products.plus, appleProductId: appleOneTimeProduct('plus') };
    }
    throw new ApiError(400, 'Unknown purchase type');
};

// ─── Fulfilment ──────────────────────────────────────────────────────────────
//
// One rule holds all of this together: a purchase only says what HAS been done.
// Giving an item, and taking it back after a refund, is several writes, and a
// request can fail or a server can stop (every deploy stops one) between any two of
// them. So `fulfilledAt` is written after the item was given and `refunded` after it
// was taken back, every step can be repeated without harm, and whoever comes next
// (the app, a webhook, the 10-minute job, Apple's repeat) finishes what was left.
// "Paid" is only ever answered on `fulfilledAt`: the iPhone app then tells Apple that
// the purchase was delivered, and after that it is gone from the phone.

const PLUS_DAYS_MS = 30 * 86400000;

/** Side effects the tests replace. */
export const applePaymentDeps = {
    sendAdminAlertOnce,
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
};

/** The item has been given, and has not been taken back. */
const isGiven = (purchase) => purchase?.status === 'paid' && Boolean(purchase.fulfilledAt) && !purchase.refundedAt;

const newInvoiceNumber = () => `FN-${Date.now().toString(36).toUpperCase()}`;

const nameOf = (purchase) => `${purchase.kind}${purchase.refId ? ` ${purchase.refId}` : ''}`;

/**
 * The money has arrived and the item could not be given yet. A 5xx on purpose: the
 * app keeps the purchase open and asks again.
 */
const notGivenYet = () => new ApiError(
    503,
    'Your payment went through and is still being confirmed. Please do not pay again.',
    { errorCode: 'NOT_GIVEN_YET' }
);

/** One email per purchase that was paid and could not be given, however often it is tried. */
const alertNotGiven = (purchase, problem) => {
    console.error(`⚠️ [platform-pay] ${nameOf(purchase)}: paid through ${purchase.provider} and not given: ${problem}`);
    void applePaymentDeps.sendAdminAlertOnce(`paid-not-given:${purchase._id}`, {
        subject: 'Somebody paid and has not got it yet',
        title: 'Somebody paid and has not got it yet',
        preheader: `${purchase.description || purchase.kind}: paid, and not given yet.`,
        intro: `A payment has arrived and what it was for has not been given: ${problem}.`,
        details: [
            ['What', purchase.description || purchase.kind],
            ['User id', String(purchase.userId)],
            ['Paid through', { cashfree: 'The website (Cashfree)', google_play: 'Google Play', app_store: 'The App Store' }[purchase.provider]],
            ['Charged', `${purchase.total} ${purchase.currency}`],
            ['Purchase id', String(purchase._id)],
        ],
    });
};

// How long a claim counts, and how often and how long a request waits for one.
const CLAIM_MS = 2 * 60 * 1000;
const CLAIM_LOOKS = 50;
const CLAIM_LOOK_MS = 100;

/**
 * Runs [work] on one purchase while nobody else works on it, and hands it the row
 * as it is by then.
 *
 * The claim only keeps two requests from doing the same thing at the same time. It
 * runs out, because a stopped server never gives it back. While somebody else has
 * it this waits a few seconds and then says "try again", never "paid": the other
 * one may still fail.
 */
const withPurchase = async (purchaseId, work) => {
    for (let look = 0; look < CLAIM_LOOKS; look++) {
        if (look > 0) await applePaymentDeps.wait(CLAIM_LOOK_MS);
        const claimedAt = new Date();
        const purchase = await PlatformPurchase.findOneAndUpdate(
            { _id: purchaseId, $or: [{ claimedAt: null }, { claimedAt: { $lte: new Date(claimedAt.getTime() - CLAIM_MS) } }] },
            { $set: { claimedAt } },
            { new: true }
        );
        if (!purchase) continue;
        try {
            return await work(purchase);
        } finally {
            // If this fails as well, the claim runs out by itself.
            await PlatformPurchase.updateOne({ _id: purchaseId, claimedAt }, { $unset: { claimedAt: 1 } }).catch(() => {});
        }
    }
    throw notGivenYet();
};

/**
 * Moves the end of somebody's Findernate Plus for [purchase], once: [give] adds the
 * purchase to the user's list of purchases whose days are in that date, and
 * otherwise it comes off the list, in the same write that moves the date. Resolves
 * to 'moved', to 'before' when an earlier attempt had done it, or to null when there
 * is no such user.
 *
 * Written only if the date is still the one that was read, and read again if not:
 * two purchases confirmed in the same moment (an iPhone hands back everything it
 * holds when the app starts) would otherwise both add 30 days to the same date,
 * and one of them would have bought nothing. [change] works the new date out.
 */
const movePlusUntil = async ({ _id: purchaseId, userId }, { give, change }) => {
    for (let attempt = 0; attempt < 5; attempt++) {
        const user = await User.findById(userId).select('plusUntil plusPurchases').lean();
        if (!user) return null;
        const listed = (user.plusPurchases || []).some((id) => String(id) === String(purchaseId));
        if (listed === give) return 'before';
        const plusUntil = await change(user.plusUntil ?? null);
        const moved = await User.updateOne(
            { _id: userId, plusUntil: user.plusUntil ?? null, plusPurchases: give ? { $ne: purchaseId } : purchaseId },
            {
                $set: { plusUntil, plusRemindersSent: [] },
                ...(give ? { $addToSet: { plusPurchases: purchaseId } } : { $pull: { plusPurchases: purchaseId } }),
            }
        );
        if (moved.matchedCount > 0) return 'moved';
    }
    throw new Error('Findernate Plus kept changing while it was being updated');
};

/** Bought in Apple's test environment (TestFlight, App Review): nobody has paid for it. */
const isTestPurchase = (purchase) => purchase.provider === 'app_store' && !isRealMoney(purchase.appleEnvironment);

/** The cached profile carries the Plus tick; drop it so the next refresh is right. */
const forgetProfile = async (userId) => {
    try {
        const { UserCacheManager } = await import('../utils/cache.utils.js');
        await UserCacheManager.invalidateUserProfile(String(userId));
    } catch { /* the cache expires on its own */ }
};

/**
 * Gives what [purchase] paid for and returns the notice about it, or null when there
 * is nothing left that it could be given to.
 *
 * Can be repeated: the ad, the listing, the business details and the user each
 * remember which purchase they got it from, so an attempt after one that stopped
 * half way does not start the days again.
 */
const giveItem = async (purchase, now) => {
    const givenBefore = (item) => String(item.purchaseId) === String(purchase._id);
    if (purchase.kind === 'ad') {
        const ad = await AdCampaign.findById(purchase.refId);
        if (!ad) return null;
        if (!givenBefore(ad)) {
            const start = ad.requestedStartAt && new Date(ad.requestedStartAt) > now ? new Date(ad.requestedStartAt) : now;
            ad.startAt = start;
            ad.endAt = new Date(start.getTime() + ad.days * 86400000);
            ad.status = start > now ? 'scheduled' : 'running';
            ad.paidAt = now;
            ad.purchaseId = purchase._id;
            ad.isTest = isTestPurchase(purchase);
            await ad.save();
        }
        return { recipientId: ad.userId, type: 'ad', message: ad.status === 'scheduled' ? 'Your ad is paid and scheduled.' : 'Your ad is live.', data: { adId: String(ad._id) } };
    }
    if (purchase.kind === 'listing') {
        const listing = await PaidListing.findById(purchase.refId);
        if (!listing) return null;
        if (!givenBefore(listing)) {
            listing.status = 'active';
            listing.startsAt = now;
            listing.endsAt = new Date(now.getTime() + listing.days * 86400000);
            listing.purchaseId = purchase._id;
            listing.isTest = isTestPurchase(purchase);
            await listing.save();
        }
        return { recipientId: listing.userId, type: 'listing', message: `Your listing is live for ${listing.days} days.`, postId: listing.postId, data: { listingId: String(listing._id) } };
    }
    if (purchase.kind === 're_kyc') {
        const { userId, _id: purchaseId } = purchase;
        const unlocked = await Business.updateOne({ userId, 'kyc.reKycPurchaseId': { $ne: purchaseId } }, {
            $set: { detailsLocked: false, 'detailsConfirmation.status': 'none', 'kyc.reKycPaidAt': now, 'kyc.reKycPurchaseId': purchaseId },
        });
        if (!unlocked.matchedCount && !await Business.exists({ userId, 'kyc.reKycPurchaseId': purchaseId })) return null;
        return { recipientId: userId, type: 'kyc', message: 'Re-verification paid. You can now edit your business details and submit them again.' };
    }
    if (purchase.kind === 'plus') {
        const moved = await movePlusUntil(purchase, {
            give: true,
            change: (until) => new Date((until && until > now ? until : now).getTime() + PLUS_DAYS_MS),
        });
        if (!moved) return null;
        // Plus comes with the blue tick on the profile (utils/plusBadge.js).
        // The profile endpoints work it out live from plusUntil; this stores
        // it for the lists that read the flag directly. The cached profile is
        // dropped so the owner's next refresh shows the tick.
        await grantPlusTick(purchase.userId);
        await forgetProfile(purchase.userId);
        return { recipientId: purchase.userId, type: 'plan_expiry', message: 'Findernate Plus is active. Your profile now has the blue tick, and you will not see ads or boosted posts.' };
    }
    return null;
};

/** What was given stands whether or not the notice about it can be written. */
const tell = async (notice) => {
    if (!notice) return;
    try {
        await notifyActivity(notice);
    } catch (error) {
        console.warn(`[platform-pay] could not tell user ${notice.recipientId} about a payment: ${error?.message}`);
    }
};

/**
 * Gives the item of a paid purchase and then writes `fulfilledAt` on it, with the
 * rest of [update]. Only inside withPurchase.
 */
const give = async (purchase, { $set = {}, ...update } = {}) => {
    console.log(`[platform-pay] ${nameOf(purchase)}: paid through ${purchase.provider}, fulfilling`);
    let notice;
    try {
        const now = new Date();
        notice = await giveItem(purchase, now);
        if (notice) await PlatformPurchase.updateOne({ _id: purchase._id }, { ...update, $set: { ...$set, fulfilledAt: now } });
    } catch (error) {
        console.error(`⚠️ [platform-pay] ${nameOf(purchase)}: paid through ${purchase.provider}, but it could not be given yet: ${error?.message}`);
        throw notGivenYet();
    }
    if (!notice) {
        alertNotGiven(purchase, 'what it was for no longer exists');
        throw new ApiError(409, 'Your payment went through, but what it was for no longer exists. Our team has been told.', { errorCode: 'NOTHING_TO_PAY_FOR' });
    }
    await tell(notice);
};

/**
 * Marks a purchase paid and gives what it paid for. Resolves to true only when the
 * item HAS been given, now or before, and to false when the payment has been
 * refunded. Everything else throws. Exported for the tests.
 */
export const markPaidAndFulfil = async (purchase, extra = {}) => {
    if (isGiven(purchase)) return true;
    return withPurchase(purchase._id, async (row) => {
        if (row.status === 'refunded' || row.refundedAt) return false;
        if (row.status !== 'paid') {
            await PlatformPurchase.updateOne({ _id: row._id, status: { $nin: ['paid', 'refunded'] } }, {
                $set: { status: 'paid', paidAt: new Date(), invoiceNumber: newInvoiceNumber(), ...extra },
            });
        }
        if (!row.fulfilledAt) await give(row);
        return true;
    });
};

// Paid for, and not given yet. A Google Play or App Store row is only written once the
// store has confirmed the payment, so there `created` means paid too.
const PAID_NOT_GIVEN = {
    fulfilledAt: null, refundedAt: null,
    $or: [{ status: 'paid' }, { status: 'created', provider: { $in: ['google_play', 'app_store'] } }],
};

/**
 * Has somebody paid for this ad or listing, although it still says "not paid"? Then it
 * is being given at this moment, or by the next attempt, and must not be cancelled.
 */
export const isPaymentUnderWay = async (refId) => Boolean(await PlatformPurchase.exists({ refId, ...PAID_NOT_GIVEN }));

// ─── Website: Cashfree ──────────────────────────────────────────────────────

/** POST /platform-payments/:kind/checkout  { refId? } */
export const createPlatformCheckout = asyncHandler(async (req, res) => {
    const { kind } = req.params;
    const refId = refIdFrom(req.body);
    const userId = req.user._id;
    const q = await quote(kind, refId, userId);
    const price = withGst(q.amount, q.gstPct);

    const user = await User.findById(userId).select('fullName username email phoneNumber').lean();
    const orderId = generateCashfreeOrderId();
    const FRONTEND_URL = process.env.FRONTEND_URL || 'https://findernate.com';
    // Cashfree's confirmation goes here: never the host that does not exist.
    const BACKEND_URL = publicApiUrl();
    const cf = await createCashfreeOrder({
        orderId,
        amount: price.total,
        customerId: String(userId),
        customerName: user?.fullName || user?.username,
        customerEmail: user?.email,
        customerPhone: user?.phoneNumber,
        orderNote: `Findernate ${q.description}`,
        returnUrl: `${FRONTEND_URL}/payments/platform/return?orderId=${orderId}`,
        notifyUrl: `${BACKEND_URL}/api/v1/platform-payments/webhook`,
    });
    if (!cf?.payment_session_id) throw new ApiError(502, "Couldn't start the payment. Try again.");

    const purchase = await PlatformPurchase.create({
        userId, kind, refId, description: q.description,
        amount: price.amount, gstPercent: price.gstPercent, gst: price.gst, total: price.total,
        provider: 'cashfree', cashfreeOrderId: orderId,
    });
    if (kind === 'ad') await AdCampaign.updateOne({ _id: refId }, { $set: { status: 'awaiting_payment' } });
    console.log(`[platform-pay] ${kind}${refId ? ` ${refId}` : ''}: Cashfree checkout started (${orderId}, ${price.total} incl. GST)`);

    return res.status(200).json(new ApiResponse(200, {
        purchaseId: purchase._id,
        cashfreeOrderId: orderId,
        paymentSessionId: cf.payment_session_id,
        checkoutUrl: buildCashfreeCheckoutUrl(cf.payment_session_id),
        cashfreeMode: process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
        amount: price.amount, gst: price.gst, total: price.total,
    }, 'Payment started'));
});

/** Asks Cashfree about an order, and gives what it was for if it has been paid. True when it has been given. */
const settleCashfree = async (purchase) => {
    // Paid already: what may be left is giving it. No need to ask again.
    if (purchase.status === 'paid') return markPaidAndFulfil(purchase);
    const order = await getCashfreeOrderStatus(purchase.cashfreeOrderId);
    if (order?.order_status !== 'PAID') return false;
    if (Math.abs(Number(order.order_amount) - purchase.total) > 0.01) {
        console.error(`[platform-pay] amount mismatch for ${purchase.cashfreeOrderId}`);
        return false;
    }
    let paymentId;
    try {
        const payments = await getCashfreePayments(purchase.cashfreeOrderId);
        paymentId = (payments || []).find((p) => p.payment_status === 'SUCCESS')?.cf_payment_id;
    } catch { /* optional */ }
    return markPaidAndFulfil(purchase, paymentId ? { cashfreePaymentId: String(paymentId) } : {});
};

/** POST /platform-payments/verify  { cashfreeOrderId } */
export const verifyPlatformPayment = asyncHandler(async (req, res) => {
    const purchase = await PlatformPurchase.findOne({ cashfreeOrderId: String(req.body?.cashfreeOrderId || ''), userId: req.user._id });
    if (!purchase) throw new ApiError(404, 'Payment not found');
    const paid = await settleCashfree(purchase);
    return res.status(200).json(new ApiResponse(200, { paid, kind: purchase.kind, refId: purchase.refId }, paid ? 'Payment confirmed' : 'Payment not completed yet'));
});

/** POST /platform-payments/webhook (Cashfree S2S) */
export const platformPaymentWebhook = asyncHandler(async (req, res) => {
    if (!requireCashfreeWebhookSignature(req, res, '[platform-pay webhook]')) return;
    const orderId = req.body?.data?.order?.order_id;
    const purchase = orderId ? await PlatformPurchase.findOne({ cashfreeOrderId: orderId }) : null;
    if (purchase) await settleCashfree(purchase).catch(() => {});
    return res.status(200).json({ status: 'ok' });
});

/**
 * For the reconcile job: settles Cashfree orders whose return/webhook was missed, and
 * gives what has been paid for and was not given (the server stopped half way, or the
 * database did not answer).
 */
export const reconcilePendingPlatformPayments = async () => {
    const since = new Date(Date.now() - 2 * 86400000);
    const pending = await PlatformPurchase.find({ provider: 'cashfree', status: 'created', createdAt: { $gte: since } }).limit(100);
    for (const p of pending) await settleCashfree(p).catch(() => {});

    const notGiven = await PlatformPurchase.find({ createdAt: { $gte: since }, ...PAID_NOT_GIVEN }).limit(100);
    for (const p of notGiven) {
        try {
            const given = await markPaidAndFulfil(p);
            if (given && p.provider === 'google_play') {
                // It has been given. That Play did not answer is no reason to write to anybody.
                await consumeProductPurchase(p.playProductId, p.playPurchaseToken)
                    .catch((error) => console.warn(`[platform-pay] ${nameOf(p)}: given, but not consumed in Google Play: ${error?.message}`));
            }
        } catch (error) {
            // The first tries can fail for a passing reason. After half an hour it is
            // not passing, and somebody who has paid is waiting.
            const paidAt = p.paidAt || p.createdAt;
            if (error?.statusCode === 409 || Date.now() - paidAt.getTime() < 30 * 60000) continue;
            alertNotGiven(p, 'it keeps failing. The server tries again every ten minutes for two days, and its log says why');
        }
    }
};

// ─── Android: Google Play ───────────────────────────────────────────────────

/**
 * The id of the row for a Google Play payment, made from its token. The same payment
 * can be posted several times in the same moment, and looking first and writing
 * afterwards lets all of them through; this way the database takes the first one only.
 * (A unique index on the token cannot be built if an old payment is there twice.)
 */
const playPurchaseId = (purchaseToken) =>
    new mongoose.Types.ObjectId(crypto.createHash('sha256').update(purchaseToken).digest('hex').slice(0, 24));

/** POST /platform-payments/:kind/play  { refId?, productId, purchaseToken } */
export const confirmPlayPurchase = asyncHandler(async (req, res) => {
    const { kind } = req.params;
    const { productId, purchaseToken } = req.body || {};
    const refId = refIdFrom(req.body);
    if (!productId || !purchaseToken || typeof purchaseToken !== 'string') throw new ApiError(400, 'productId and purchaseToken are required');
    if (!isGooglePlayConfigured()) throw new ApiError(503, 'Google Play purchases are not set up on the server');

    const alreadyRecorded = async (existing) => {
        if (String(existing.userId) !== String(req.user._id)) throw new ApiError(409, 'This purchase belongs to another account');
        // Written down means that Play has confirmed the payment, so whatever the
        // attempt before this one left undone is done now.
        const paid = await markPaidAndFulfil(existing);
        if (paid && !isGiven(existing)) await consumeProductPurchase(productId, purchaseToken);
        return res.status(200).json(new ApiResponse(200, { paid, refId: existing.refId }, 'Already recorded'));
    };
    const existing = await PlatformPurchase.findOne({ playPurchaseToken: purchaseToken });
    if (existing) return alreadyRecorded(existing);

    const q = await quote(kind, refId, req.user._id);
    // Also when there is no product for it: an ad for 29 days is not paid with the one for 1 day.
    if (q.productId !== productId) throw new ApiError(400, 'That product is not for this purchase');

    const play = await getProductPurchase(productId, purchaseToken);
    if (Number(play?.purchaseState) !== 0) throw new ApiError(402, 'The purchase is not complete');
    const owner = play?.obfuscatedExternalAccountId;
    if (owner && owner !== String(req.user._id)) throw new ApiError(409, 'This purchase belongs to another account');

    const price = withGst(q.amount, q.gstPct);
    const _id = playPurchaseId(purchaseToken);
    let purchase;
    try {
        purchase = await PlatformPurchase.create({
            _id, userId: req.user._id, kind, refId, description: q.description,
            amount: price.amount, gstPercent: price.gstPercent, gst: price.gst, total: price.total,
            provider: 'google_play', playProductId: productId, playPurchaseToken: purchaseToken, playOrderId: play?.orderId,
        });
    } catch (error) {
        if (error?.code !== 11000) throw error;
        return alreadyRecorded(await PlatformPurchase.findById(_id));
    }
    await markPaidAndFulfil(purchase);
    // Consumed so the user can buy the same product again later.
    await consumeProductPurchase(productId, purchaseToken);
    return res.status(200).json(new ApiResponse(200, { paid: true, refId }, 'Purchase confirmed'));
});

// ─── iPhone: Apple In-App Purchase ───────────────────────────────────────────
//
// The same two rules as for plans (controllers/subscription/appStore.js, which
// explains them): Apple never takes a charge back at our request, so what can be
// refused is refused BEFORE the payment sheet opens; and a payment that turns out
// to be unusable is never written off. It is answered with a 409, the app keeps it
// open and hands it back later, and a human is told. A 400 means the purchase can
// never be used by anybody, and the app may finish it.

const requireAppStore = () => {
    if (!isAppStoreConfigured()) throw new ApiError(503, 'Purchases through the App Store are not set up on this server');
};

const requireKind = (kind) => {
    if (!PURCHASE_KINDS.has(kind)) throw new ApiError(400, 'Unknown purchase type');
};

/**
 * What only an iPhone has to be told before Apple charges, because Apple's money
 * cannot be given back by us: a sentence for the user, or null. `quote` is shared
 * with payments that have already been made, where these must not get in the way.
 */
const whyNotNow = async (kind, refId) => {
    if (kind === 'ad' && (await getSettingValue('ADS_ENABLED', true)) === false) return 'Ads are not available right now.';
    // Paid already, and being given at this moment or in the next few minutes.
    if (refId && await PlatformPurchase.exists({ provider: 'app_store', refId, status: { $in: ['created', 'paid'] } })) {
        return 'Your payment for this is still being confirmed. Please do not pay again.';
    }
    return null;
};

/**
 * POST /platform-payments/:kind/apple/precheck  { refId? }
 * -> { allowed, message, productId }
 *
 * May this be bought in the iPhone app right now, and as which product? Asked
 * right before Apple's payment sheet opens. The checks are the ones every other
 * payment starts with (quote), plus the switch and whyNotNow. Always 200 with a
 * sentence for the user; it is read on an iPhone, so it never points at another way
 * to pay.
 */
export const precheckApplePurchase = asyncHandler(async (req, res) => {
    const { kind } = req.params;
    const refId = refIdFrom(req.body);
    requireKind(kind);
    requireAppStore();

    const answer = (allowed, message, productId = null) =>
        res.status(200).json(new ApiResponse(200, { allowed, message, productId }, message || 'This can be bought'));

    if (!await iosPurchasesOn()) return answer(false, 'This cannot be bought right now. Please try again later.');

    let q;
    try {
        q = await quote(kind, refId, req.user._id);
    } catch (error) {
        if (!(error instanceof ApiError) || error.statusCode >= 500) throw error;
        // "Coming soon" is not something an iPhone app may say about a purchase.
        return answer(false, kind === 'plus' ? 'Findernate Plus is not available right now.' : error.message);
    }
    if (!q.appleProductId) {
        return answer(false, kind === 'ad'
            ? 'An ad can run for 1, 3, 7, 15 or 30 days. Please create it again with one of these lengths.'
            : 'This cannot be bought right now.');
    }
    const problem = await whyNotNow(kind, refId);
    return problem ? answer(false, problem) : answer(true, null, q.appleProductId);
});

/**
 * The caller's unpaid ads or listings that this product pays for, oldest first:
 * the one named by [refId], or any with the product's number of days when the app
 * no longer knows (it was closed between paying and confirming, or reinstalled).
 * Whichever way, the length has to match, so a 1-day product never buys 30 days.
 */
const unpaidItemsFor = async ({ kind, days }, userId, refId) => {
    if (kind !== 'ad' && kind !== 'listing') return [{ _id: null }];
    const filter = { userId, days, ...(refId ? { _id: refId } : {}) };
    const rows = kind === 'ad'
        ? AdCampaign.find({ ...filter, status: { $in: ['draft', 'awaiting_payment'] } })
        : PaidListing.find({ ...filter, status: 'awaiting_payment' });
    return rows.sort({ createdAt: 1 }).limit(20).select('_id').lean();
};

/**
 * Writes the purchase down, once. Null when there is nothing it could pay for.
 *
 * The unique indexes on the model do the deciding, not a look at what is there:
 * the same transaction posted twice in the same moment gets one row, and two
 * transactions in the same moment do not get the same ad.
 */
const recordApplePurchase = async ({ transaction, item, userId, refId }) => {
    const { amount, currency } = appleCharge(transaction);
    for (const target of await unpaidItemsFor(item, userId, refId)) {
        try {
            return await PlatformPurchase.create({
                userId, kind: item.kind, refId: target._id, description: describePurchase(item.kind, item.days),
                // What Apple charged, tax included, and not our rupee price: see the model.
                amount, gstPercent: 0, gst: 0, total: amount, ...(currency ? { currency } : {}),
                provider: 'app_store', appleTransactionId: transaction.transactionId,
                appleProductId: transaction.productId, appleEnvironment: transaction.environment,
            });
        } catch (error) {
            if (error?.code !== 11000) throw error;
            const sameTransaction = await PlatformPurchase.findOne({ appleTransactionId: transaction.transactionId });
            if (sameTransaction) return sameTransaction;
            // Another payment took this ad a moment ago: try the next one.
        }
    }
    // Or this very transaction was confirmed a moment ago, and the ad is running.
    return PlatformPurchase.findOne({ appleTransactionId: transaction.transactionId });
};

/** One email per payment that could not be used, however often the app hands it back. */
const alertUnusedPayment = (user, transaction, problem) => {
    const { amount, currency } = appleCharge(transaction);
    console.error(`⚠️ [platform-pay] App Store payment by user ${user._id} for ${transaction.productId} was not used: ${problem}`);
    void applePaymentDeps.sendAdminAlertOnce(`apple-unused:${transaction.transactionId}`, {
        subject: 'An App Store payment could not be used',
        title: 'An App Store payment could not be used',
        preheader: `${user.fullName || user.username || 'A user'} paid and got nothing yet.`,
        intro: `Somebody paid in the iPhone app and nothing was given for it yet: ${problem}. Apple does not give the money back by itself. The app tries again every time it is opened.`,
        details: [
            ['Account', [user.fullName, user.username && `@${user.username}`].filter(Boolean).join(' ')],
            ['Email', user.email],
            ['User id', String(user._id)],
            ['Product', transaction.productId],
            ['Charged', currency ? `${amount} ${currency}` : 'Not stated by Apple'],
            ['Apple transaction', transaction.transactionId],
            ['Environment', isRealMoney(transaction.environment) ? 'Production' : `${transaction.environment} (a test purchase, nobody was charged)`],
        ],
        footer: 'If they want their money back instead, they ask Apple at reportaproblem.apple.com.',
    });
};

/** Which of our one-time items [transaction] is, after checking it is the caller's. */
const checkAppleItem = (transaction, { kind, user }) => {
    const item = appleOneTimeItem(transaction.productId);
    if (!item || item.kind !== kind) {
        throw new ApiError(409, 'That product is not for this purchase', { errorCode: 'APPLE_WRONG_PRODUCT' });
    }
    const owner = applePurchaseOwner({
        ownerIds: [appAccountTokenToUserId(transaction.appAccountToken)],
        userId: String(user._id),
    });
    if (owner === 'someone_else') {
        throw new ApiError(409, 'This purchase belongs to another account', { errorCode: 'APPLE_OTHER_ACCOUNT' });
    }
    if (owner === 'nobody') {
        alertUnusedPayment(user, transaction, 'it does not say which account it is for');
        throw new ApiError(409, 'This purchase is not linked to a Findernate account. Our team has been told.', { errorCode: 'APPLE_NO_ACCOUNT' });
    }
    return item;
};

const refundedError = () => new ApiError(400, 'Apple has refunded this purchase.', { errorCode: 'APPLE_REFUNDED' });

/**
 * POST /platform-payments/:kind/apple  { refId?, signedTransaction }
 *
 * Confirms a one-time purchase and gives what it paid for. The app calls it after
 * paying, and again for every purchase it has not finished yet; the same
 * transaction gives its item once and answers `{ paid: true }` every time.
 *
 * Nothing in the body is believed: the signature says it is genuine, and what it
 * was, whose it is and whether it has been refunded since are read from Apple.
 */
export const confirmApplePurchase = asyncHandler(async (req, res) => {
    const { kind } = req.params;
    const { signedTransaction } = req.body || {};
    const refId = refIdFrom(req.body);
    const user = req.user;
    const userId = String(user._id);
    requireKind(kind);
    if (!isSignedText(signedTransaction)) throw new ApiError(400, 'signedTransaction is required');
    requireAppStore();

    const paid = (purchase, message) =>
        res.status(200).json(new ApiResponse(200, { paid: true, kind: purchase.kind, refId: purchase.refId }, message));

    const { transaction: posted, environment } = await fromApple(userId, () => appStore.verifyTransaction(signedTransaction));
    checkAppleItem(posted, { kind, user });
    if (!isEnvironmentAllowed(environment, userId)) {
        throw new ApiError(400, 'Test purchases are not accepted for this account.', { errorCode: 'APPLE_SANDBOX_REFUSED' });
    }

    const known = await PlatformPurchase.findOne({ appleTransactionId: posted.transactionId });
    // Refunded as far as we know, or as this copy of it says: Apple has the last word,
    // and may have reversed the refund without us hearing.
    if (known && (known.status === 'refunded' || known.refundedAt || posted.revocationDate)) {
        const { refunded } = await fromApple(userId, () => settleAppleRefund({ transactionId: posted.transactionId, environment }));
        if (refunded) throw refundedError();
        return paid(await PlatformPurchase.findById(known._id), 'Purchase confirmed');
    }
    if (known?.status === 'paid') {
        // Given before. Or not: the first time may have stopped after "paid", and then it is given now.
        if (!await markPaidAndFulfil(known)) throw refundedError();
        return paid(known, 'Already recorded');
    }

    // A purchase made in Xcode only exists on that Mac: there is nobody to ask.
    const transaction = isLocalEnvironment(environment)
        ? posted
        : await fromApple(userId, () => appStore.getTransaction(posted.transactionId, environment));
    const item = checkAppleItem(transaction, { kind, user });

    if (transaction.revocationDate) {
        if (known) await fromApple(userId, () => settleAppleRefund({ transactionId: posted.transactionId, environment }));
        throw refundedError();
    }
    if ((transaction.quantity ?? 1) !== 1) {
        alertUnusedPayment(user, transaction, `${transaction.quantity} were bought at once and we only sell one at a time`);
        throw new ApiError(409, 'This purchase needs a person to look at it. Our team has been told.', { errorCode: 'APPLE_QUANTITY' });
    }

    const purchase = known || await recordApplePurchase({ transaction, item, userId, refId });
    if (!purchase) {
        const what = kind === 'ad' ? `ad for ${item.days} day${item.days === 1 ? '' : 's'}` : `listing for ${item.days} days`;
        alertUnusedPayment(user, transaction, refId ? `the ${kind} it was for cannot be paid any more` : `there is no unpaid ${what}`);
        throw new ApiError(
            409,
            `Your payment went through, but there is no unpaid ${what} to use it for. Create one with the same length and this payment will be used for it. Our team has been told.`,
            { errorCode: 'APPLE_NOTHING_TO_PAY_FOR' }
        );
    }
    // False: the refund got here between writing it down and giving it.
    if (!await markPaidAndFulfil(purchase)) throw refundedError();
    return paid(purchase, 'Purchase confirmed');
});

// ─── Refunds by Apple ────────────────────────────────────────────────────────
//
// Apple decides on refunds, not we, and tells us afterwards (REFUND, or REVOKE).
// Now and then it changes its mind (REFUND_REVERSED). Both come through the one
// notification address, see appStoreNotification.

const LIVE_AD = ['scheduled', 'running'];

/**
 * Takes back what [purchase] gave. Resolves to `taken`, whether there was anything
 * (left) to take, and what to tell the user about it. Each write only touches an ad
 * or listing that this very purchase paid for and that is still running, so one that
 * has run its course, or was stopped by an admin, stays as it is.
 *
 * The unused time the user loses by it is written on the purchase BEFORE it is
 * taken. A repeat after a stop in between finds nothing left to take, and would
 * otherwise note that nothing was lost.
 */
const takeItemBack = async (purchase, now) => {
    const { _id: purchaseId, kind, refId, userId } = purchase;
    const noteLoss = (takenBackMs) => PlatformPurchase.updateOne({ _id: purchaseId }, { $set: { refundedAt: now, takenBackMs } });

    if (kind === 'ad') {
        const filter = { _id: refId, purchaseId, status: { $in: LIVE_AD } };
        const ad = await AdCampaign.findOne(filter).lean();
        if (!ad) return { taken: false };
        await noteLoss(unusedTime({ start: ad.startAt, end: ad.endAt }, now));
        await AdCampaign.updateOne(filter, { $set: { status: 'cancelled' } });
        return { taken: true, notice: { type: 'ad', message: 'Apple refunded your payment, so your ad has been stopped.', data: { adId: String(refId) } } };
    }
    if (kind === 'listing') {
        const filter = { _id: refId, purchaseId, status: 'active' };
        const listing = await PaidListing.findOne(filter).lean();
        if (!listing) return { taken: false };
        await noteLoss(unusedTime({ start: listing.startsAt, end: listing.endsAt }, now));
        await PaidListing.updateOne(filter, { $set: { status: 'cancelled' } });
        return { taken: true, notice: { type: 'listing', message: 'Apple refunded your payment, so your listing has been taken down.', postId: listing.postId, data: { listingId: String(refId) } } };
    }
    if (kind === 'plus') {
        let lost = 0;
        const moved = await movePlusUntil(purchase, {
            give: false,
            change: async (until) => {
                const { plusUntil, takenMs } = takeBackPlus(until, now);
                await noteLoss(takenMs);
                lost = takenMs;
                return plusUntil;
            },
        });
        await dropPlusTickIfOver(userId, now);
        await forgetProfile(userId);
        return {
            taken: moved === 'moved',
            notice: lost > 0 && { type: 'plan_expiry', message: 'Apple refunded your payment for Findernate Plus, so its 30 days have been taken off.' },
        };
    }
    // Re-verification: the business details were unlocked, and may have been
    // changed and sent in again since. Locking them now could freeze details that
    // nobody has checked, so this is left as it is.
    return { taken: false };
};

/** Gives back exactly what takeItemBack took, from now on, and returns the notice about it. Can be repeated. */
const restoreRefunded = async (purchase, now) => {
    const { _id: purchaseId, kind, refId, userId, takenBackMs, refundedAt } = purchase;
    if (!takenBackMs) return null; // it had already run its course when it was refunded
    if (kind === 'ad') {
        const ad = await AdCampaign.findOne({ _id: refId, purchaseId, status: 'cancelled' }).lean();
        if (!ad) return null;
        // An ad that had not started by then starts when it was meant to, or now if that has passed.
        const waiting = new Date(ad.startAt) > new Date(refundedAt);
        const start = waiting && new Date(ad.startAt) > now ? new Date(ad.startAt) : now;
        await AdCampaign.updateOne({ _id: refId, purchaseId, status: 'cancelled' }, {
            $set: {
                status: start > now ? 'scheduled' : 'running',
                startAt: waiting ? start : ad.startAt,
                endAt: new Date(start.getTime() + takenBackMs),
            },
        });
        return { type: 'ad', message: start > now ? 'Your ad is scheduled again.' : 'Your ad is live again.', data: { adId: String(refId) } };
    }
    if (kind === 'listing') {
        const restored = await PaidListing.findOneAndUpdate(
            { _id: refId, purchaseId, status: 'cancelled' },
            { $set: { status: 'active', endsAt: new Date(now.getTime() + takenBackMs) } },
            { new: true }
        );
        return restored && { type: 'listing', message: 'Your listing is live again.', postId: restored.postId, data: { listingId: String(refId) } };
    }
    if (kind === 'plus') {
        const moved = await movePlusUntil(purchase, { give: true, change: (until) => giveBackPlus(until, takenBackMs, now) });
        await grantPlusTick(userId);
        await forgetProfile(userId);
        return moved === 'moved' ? { type: 'plan_expiry', message: 'Findernate Plus is active again.' } : null;
    }
    return null;
};

/**
 * Apple gave the money back: takes back what the purchase gave, and only then marks
 * it `refunded`. If this stops half way, Apple's repeat finishes it. Only inside
 * withPurchase. Resolves to whether anything changed.
 */
const takeBack = async (purchase, now = new Date()) => {
    if (purchase.status === 'refunded') return false;
    const { taken, notice } = await takeItemBack(purchase, now);

    // `refundedAt` on a purchase that is not `refunded` is an attempt that stopped half way.
    const begunBefore = Boolean(purchase.refundedAt);
    const facts = { status: 'refunded' };
    if (!taken && !begunBefore) Object.assign(facts, { refundedAt: now, takenBackMs: 0 });
    if (!purchase.fulfilledAt) {
        if (taken || begunBefore) {
            // It had been given, and the server stopped before it could say so.
            facts.fulfilledAt = now;
        } else if (purchase.refId) {
            // It never gave anything. Its ad or listing is still unpaid and can be paid
            // for again, which the unique index would refuse while this row holds it.
            Object.assign(facts, { refId: null, releasedRefId: purchase.refId });
        }
    }
    await PlatformPurchase.updateOne({ _id: purchase._id }, { $set: facts });
    console.log(`[platform-pay] ${nameOf(purchase)}: refunded by Apple, taken back`);
    await tell(notice && { recipientId: purchase.userId, ...notice });
    return true;
};

/**
 * Apple reversed the refund, so the payment stands: gives back what was taken, or
 * gives the item for the first time if the refund had come before that. Only then is
 * it `paid` again. Only inside withPurchase. Resolves to whether anything changed.
 */
const giveBack = async (purchase, now = new Date()) => {
    if (purchase.status !== 'refunded' && !purchase.refundedAt) return false;
    const standsAgain = {
        $set: { status: 'paid', paidAt: purchase.paidAt || now, invoiceNumber: purchase.invoiceNumber || newInvoiceNumber() },
        $unset: { refundedAt: 1, takenBackMs: 1, releasedRefId: 1 },
    };

    if (purchase.status === 'refunded' && !purchase.fulfilledAt) {
        if (purchase.releasedRefId && !await holdItemAgain(purchase)) {
            alertNotGiven(purchase, `Apple reversed a refund, but the ${purchase.kind} it was for cannot be paid any more`);
            throw new ApiError(409, 'Your payment stands again, but what it was for cannot be paid any more. Our team has been told.', { errorCode: 'NOTHING_TO_PAY_FOR' });
        }
        await give(purchase, standsAgain);
        return true;
    }

    const notice = await restoreRefunded(purchase, now);
    await PlatformPurchase.updateOne({ _id: purchase._id }, {
        ...standsAgain, $set: { ...standsAgain.$set, fulfilledAt: purchase.fulfilledAt || now },
    });
    console.log(`[platform-pay] ${nameOf(purchase)}: refund reversed by Apple, given back`);
    await tell(notice && { recipientId: purchase.userId, ...notice });
    return true;
};

/** Takes back hold of the ad or listing that takeBack let go of. False when it has been paid for in another way since. */
const holdItemAgain = async (purchase) => {
    const refId = purchase.releasedRefId;
    const [unpaid] = await unpaidItemsFor(appleOneTimeItem(purchase.appleProductId), purchase.userId, refId);
    if (!unpaid) return false;
    try {
        await PlatformPurchase.updateOne({ _id: purchase._id }, { $set: { refId } });
    } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
    }
    purchase.refId = refId;
    return true;
};

/**
 * Makes one of our one-time purchases match what Apple says about it now. Called
 * for a refund, and for a refund that was reversed.
 *
 * Which of the two the notification was about is not asked: they can arrive in
 * the wrong order, or twice, and Apple's current answer is right either way. It is
 * asked for while nobody else can touch the purchase, so that of two answers the
 * later one has the last word. A purchase we never recorded has given nothing; if
 * the app hands it in later, its confirmation finds the refund itself.
 */
export const settleAppleRefund = async ({ transactionId, environment }) => {
    const known = await PlatformPurchase.findOne({ appleTransactionId: String(transactionId) }).select('_id').lean();
    if (!known) return { known: false, refunded: null, changed: false };

    return withPurchase(known._id, async (purchase) => {
        const { revocationDate } = await appStore.getTransaction(transactionId, environment);
        const refunded = Boolean(revocationDate);
        const changed = refunded ? await takeBack(purchase) : await giveBack(purchase);
        return { known: true, refunded, changed };
    });
};

/**
 * Adds to each of these ads or listings what was really paid for it: `payment` is
 * { provider, total, currency }, or null while nobody has paid. The `total` of the ad
 * itself is our quote in rupees, and in the iPhone app Apple charges its own price, in
 * the buyer's currency.
 */
export const withPayments = async (items) => {
    const ids = items.map((item) => item.purchaseId).filter(Boolean);
    const purchases = ids.length
        ? await PlatformPurchase.find({ _id: { $in: ids } }).select('provider total currency').lean()
        : [];
    const paid = new Map(purchases.map(({ _id, provider, total, currency }) => [String(_id), { provider, total, currency }]));
    return items.map((item) => ({ ...item, payment: paid.get(String(item.purchaseId)) || null }));
};

/** GET /platform-payments/config — prices and store product ids for the clients. */
export const getPlatformPaymentConfig = asyncHandler(async (req, res) => {
    const [reKycFee, plusPrice, listing30, listing60, adDailyFee, gst, products, iosPurchases] = await Promise.all([
        getSettingValue('RE_KYC_FEE', 100),
        getSettingValue('PLUS_PLAN_PRICE', null),
        getSettingValue('LISTING_FEE_30', DEFAULT_LISTING_FEES[30]),
        getSettingValue('LISTING_FEE_60', DEFAULT_LISTING_FEES[60]),
        getSettingValue('AD_DAILY_FEE', 100),
        gstPercent(),
        playProducts(),
        iosPurchasesOn(),
    ]);
    return res.status(200).json(new ApiResponse(200, {
        gstPercent: gst,
        reKycFee: num(reKycFee),
        plusPrice: num(plusPrice),
        listingFees: { 30: num(listing30), 60: num(listing60) },
        adDailyFee: num(adDailyFee),
        playProducts: products,
        playEnabled: isGooglePlayConfigured(),
        iosPurchases,
        appleProducts: appleProductCatalog(),
    }, 'OK'));
});

/** GET /platform-payments/mine — receipts. */
export const myPlatformPurchases = asyncHandler(async (req, res) => {
    const rows = await PlatformPurchase.find({ userId: req.user._id, status: { $in: ['paid', 'refunded'] } })
        // Apple's own id of a payment, and our notes about giving and taking back.
        .select('-appleTransactionId -takenBackMs -claimedAt -releasedRefId')
        .sort({ createdAt: -1 }).limit(100).lean();
    return res.status(200).json(new ApiResponse(200, { purchases: rows }, 'OK'));
});
