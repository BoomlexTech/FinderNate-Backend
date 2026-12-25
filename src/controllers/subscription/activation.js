// ─────────────────────────────────────────────────────────────────────────────
// Everything an activation path shares, whichever gateway paid for it.
//
// This module exists because of the Razorpay lesson recorded in payment.js: a
// second activation path once held a verbatim copy of the renewal arithmetic,
// the two copies drifted, and only one of them ever got the month-overflow fix.
// Google Play Billing is that second path arriving again, and Apple In-App
// Purchase the third, so the shared parts live here and all callers import them
// rather than copying them.
//
// What is NOT here: deciding which plan was bought, checking that the money
// actually arrived, and attributing the payment to an account. Those are
// gateway-specific — Cashfree answers them from an order we fetch, Google Play
// from a purchase we fetch, the App Store from the subscription status we ask
// Apple for — and each caller does its own before calling in.
// ─────────────────────────────────────────────────────────────────────────────

import Subscription from '../../models/subscription.models.js';
import { sendAdminAlert } from '../../utils/adminAlert.utils.js';
import { needsAccountManagerAlert } from '../../utils/accountManager.utils.js';
import { announceActivation, announceFactChanges, announcePlanEnded, reopenActivationNotice } from './notices.js';
import { tierRank } from '../../utils/planLimits.js';
import { isRealMoney } from '../../utils/appStore.rules.js';

/**
 * Which Business.plan tier a subscription maps to: Basic -> 'basic',
 * Pro (small_business) -> 'plan2', Premium (corporate) -> 'plan3'.
 */
export const PLAN_TO_BUSINESS_PLAN = {
    basic: 'basic',
    small_business: 'plan2',
    corporate: 'plan3'
};

/**
 * Should a business keep its verified tick once its paid plan has ended?
 *
 * Only if an admin approved it through KYC. A tick that came from paying goes
 * with the plan; one an admin granted after reviewing the documents does not.
 */
export const isVerifiedAfterLapse = (business) => business?.verificationStatus === 'approved';

/**
 * Drops a business back to the free tier. The one place both the expiry job and
 * a store-driven deactivation do it, so the two cannot drift apart.
 */
export const downgradeBusinessToFree = async (userId) => {
    const Business = (await import('../../models/business.models.js')).default;
    const business = await Business.findOne({ userId }).select('verificationStatus').lean();
    if (!business) return;

    await Business.updateOne(
        { userId },
        { $set: { plan: 'plan1', subscriptionStatus: 'pending', isVerified: isVerifiedAfterLapse(business) } }
    );
};

// Tells the owner a Corporate subscriber is waiting for the manager the plan
// promises. Runs after the activation has been written and is never awaited.
const alertCorporateNeedsManager = async (user, business) => {
    try {
        await sendAdminAlert({
            subject: 'New Premium subscriber needs an account manager',
            title: 'New Premium subscriber',
            preheader: `${business.businessName || user.fullName} subscribed to Premium.`,
            intro: 'A Premium subscriber has no account manager yet. The plan promises a dedicated one, and their app shows "being assigned" until you set one.',
            details: [
                ['Business', business.businessName],
                ['Owner', user.fullName],
                ['Email', user.email],
                ['Phone', user.phoneNumber]
            ],
            footer: 'Assign one under Admin > All Businesses > Premium without manager.'
        });
    } catch (error) {
        console.error('Could not send the Premium account-manager alert:', error?.message);
    }
};

// Adds one calendar month without the Date.setMonth() overflow that turned a
// 31-January renewal into 3 March and handed out free days.
export const addOneMonth = (from) => {
    const next = new Date(from);
    const day  = next.getDate();
    next.setDate(1);
    next.setMonth(next.getMonth() + 1);
    const lastDayOfTargetMonth = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDayOfTargetMonth));
    return next;
};

export const invalidateCaches = async (userId) => {
    const { FeedCacheManager, UserCacheManager } = await import('../../utils/cache.utils.js');
    await Promise.allSettled([
        UserCacheManager.invalidateUserProfile(userId.toString()),
        FeedCacheManager.invalidateUserFeed(userId),
        FeedCacheManager.invalidateExploreFeed(),
        FeedCacheManager.invalidateTrendingFeed()
    ]);
    const { redisClient } = await import('../../config/redis.config.js');
    const feedKeys = await redisClient.keys('fn:user:*:feed:*');
    if (feedKeys.length > 0) await redisClient.del(...feedKeys);
};

/**
 * Has [paymentIds] already bought somebody a subscription?
 *
 * Looks at `redeemedPaymentIds` — the full redemption history — and not at the
 * scalar `paymentId`, which renewal overwrites. A gateway receipt stays valid
 * forever at the gateway, so a guard that can only see the most recent payment
 * lets an older one be replayed for a free month once a renewal has happened.
 *
 * Returns the Subscription that already redeemed one of these ids, or null.
 */
export const findRedemption = async (paymentIds) => {
    const keys = paymentIds.filter(Boolean).map(String);
    if (keys.length === 0) return null;
    return Subscription.findOne({
        $or: [
            { redeemedPaymentIds: { $in: keys } },
            { paymentId: { $in: keys } }
        ]
    });
};

/**
 * Is [subscription] paying out right now? The same test resolvePlanTier and
 * getSubscriptionStatus apply, so "entitled" means one thing everywhere.
 */
export const isEntitledNow = (subscription, now = new Date()) =>
    Boolean(
        subscription &&
        subscription.status === 'active' &&
        subscription.endDate &&
        new Date(subscription.endDate) > now
    );

/**
 * Is Google Play going to charge this user AGAIN for a plan they hold right now?
 *
 * The question behind both double-billing guards: a Cashfree order must not be
 * sold on top of such a plan, and a Play purchase that is not an upgrade or
 * downgrade of it must not be accepted. Either would leave two things billing
 * (or, on the web, Play billing a plan we have stopped listening to), and the
 * next Play renewal would flip the plan back. A Play plan the user has already
 * cancelled (autoRenew false) will not bill again, so it is not a conflict.
 */
export const isRenewingPlaySubscription = (subscription, now = new Date()) =>
    Boolean(
        subscription &&
        subscription.source === 'google_play' &&
        subscription.autoRenew === true &&
        isEntitledNow(subscription, now)
    );

/**
 * Could Google Play still be charging this user, whatever endDate says?
 *
 * [isRenewingPlaySubscription] is the strict form and needs the plan to be
 * entitled right now. A Play row that is past its endDate but still `active`
 * with autoRenew on is the other case worth a look: either Play has renewed and
 * we have not heard yet, or the user is in Play's grace period and Play is still
 * retrying the card. Neither is knowable from the row, so this only says "worth
 * asking Play" and playRowStillRenews (googlePlay.js) does the asking.
 */
export const isPossiblyBillingPlaySubscription = (subscription) =>
    Boolean(
        subscription &&
        subscription.source === 'google_play' &&
        subscription.status === 'active' &&
        subscription.autoRenew === true &&
        subscription.playPurchaseToken
    );

/**
 * The same two questions for a plan bought in the iPhone app: Apple charges
 * again by itself just as Play does, so the same double billing is possible. The
 * loose form only says "worth asking Apple"; appleRowStillRenews
 * (appStoreStatus.js) does the asking.
 */
export const isRenewingAppleSubscription = (subscription, now = new Date()) =>
    Boolean(
        subscription &&
        subscription.source === 'app_store' &&
        subscription.autoRenew === true &&
        isEntitledNow(subscription, now)
    );

export const isPossiblyBillingAppleSubscription = (subscription) =>
    Boolean(
        subscription &&
        subscription.source === 'app_store' &&
        subscription.status === 'active' &&
        subscription.autoRenew === true &&
        subscription.appleOriginalTransactionId
    );

/**
 * A plan from Apple's sandbox (TestFlight, App Review). It runs and renews like any
 * other, but nobody pays for it, so it must never keep anybody from buying.
 */
export const isTestPlan = (subscription) =>
    subscription?.source === 'app_store' &&
    Boolean(subscription.appleEnvironment) &&
    !isRealMoney(subscription.appleEnvironment);

/**
 * When the period of the plan they are on ends. That is `endDate`, except in the
 * last hours before a downgrade that Apple has already charged for: the row then
 * runs to the end of the NEXT period (holdUntilItBegins in appStoreStatus.js).
 */
export const periodEnd = ({ source, endDate, pendingPlanAt }) =>
    source === 'app_store' && pendingPlanAt && new Date(pendingPlanAt) < new Date(endDate) ? pendingPlanAt : endDate;

/** Premium (corporate) > Pro (small_business) > Basic > Free; an unknown plan counts as Free. */
export const planRank = (plan) => tierRank(plan);

/**
 * Is the plan on [record] running now, and at least as good as a store purchase
 * that will not renew: the same tier or a higher one, ending no earlier?
 *
 * Both apps hand every purchase they own back to us now and then. A cancelled one
 * is still genuine and still paid until its end, but applying it must not trade a
 * longer or higher plan the user has since paid for elsewhere. It applies normally
 * once that plan has run out. A purchase that still renews is never "covered": it
 * is a real subscription that is being charged for.
 */
export const runningPlanCovers = (record, { plan, endDate, autoRenew }, now = new Date()) =>
    isEntitledNow(record, now) &&
    !autoRenew &&
    planRank(record.plan) >= planRank(plan) &&
    new Date(record.endDate) >= new Date(endDate);

/**
 * The success line for an activation. "Upgraded" is only true for an upgrade, so
 * a change to a LOWER plan is worded as a switch (it used to say "upgraded to
 * Small Business" to someone who had just moved down from Corporate).
 * [previousPlan] is the plan the user is moving away from, or null when there is
 * none (a first purchase). It is NOT limited to a plan that is still running: a
 * scheduled downgrade lands exactly when the old plan's period ends, so by then
 * the old plan no longer counts as entitled but is still what the user moved
 * down from.
 */
export const planChangeMessage = ({ planName, plan, previousPlan, alreadyApplied }) => {
    if (alreadyApplied) return `Your ${planName} plan is already active.`;
    const movedDown =
        Boolean(previousPlan) &&
        previousPlan !== plan &&
        planRank(plan) < planRank(previousPlan);
    return movedDown
        ? `Successfully switched to ${planName} plan!`
        : `Successfully upgraded to ${planName} plan!`;
};

/**
 * The most replaced Play tokens we remember per user. Each costs a user real
 * money to create (every one is a paid plan change), so the cap is only there to
 * keep the row bounded; it is far above anything a real account reaches.
 */
export const MAX_RETIRED_PLAY_TOKENS = 50;

/**
 * Adds [token] to the row's retired list, once.
 *
 * Deliberately addToSet, not "assign a new array": assigning makes Mongoose send
 * a $set of the whole array AND put `__v` in the update's filter, so two writers
 * that both loaded the row (the app's verify and Play's notification for the same
 * new token, a few seconds apart) race on the version, and the loser gets a
 * VersionError after the user has already paid. $addToSet only increments `__v`,
 * and it is idempotent, so both writers can retire the same token safely. The cap
 * is applied afterwards by trimRetiredPlayTokens, again without a version check.
 */
const retirePlayToken = (subscription, token) => {
    if (!token) return;
    if (!Array.isArray(subscription.retiredPlayTokens)) subscription.retiredPlayTokens = [];
    subscription.retiredPlayTokens.addToSet(token);
};

/** Keeps only the newest MAX_RETIRED_PLAY_TOKENS entries, in one atomic update. */
const trimRetiredPlayTokens = async (subscription) => {
    if (!(subscription.retiredPlayTokens?.length > MAX_RETIRED_PLAY_TOKENS)) return;
    await Subscription.updateOne(
        { _id: subscription._id },
        { $push: { retiredPlayTokens: { $each: [], $slice: -MAX_RETIRED_PLAY_TOKENS } } }
    );
};

/**
 * A Subscription as clients may see it.
 *
 * The raw document carries four things no client needs and one must never see:
 * the Play purchase token (a payment credential, as googlePlay.js notes),
 * `redeemedPaymentIds` (the whole replay-guard history), `retiredPlayTokens` and
 * `sentNotices` (which plan notices were already sent, see notices.js).
 * Everything else is kept as it was so no client has to change.
 *
 * An App Store plan also loses Apple's original transaction id, and `paymentId`
 * with it: on a first purchase the two are the same number.
 */
export const toPublicSubscription = (subscription) => {
    if (!subscription) return null;
    const plain = typeof subscription.toObject === 'function'
        ? subscription.toObject()
        : { ...subscription };
    delete plain.playPurchaseToken;
    delete plain.redeemedPaymentIds;
    delete plain.retiredPlayTokens;
    delete plain.sentNotices;
    delete plain.appleOriginalTransactionId;
    delete plain.appleAskedAt;
    delete plain.appleCarriedOver;
    if (plain.source === 'app_store') delete plain.paymentId;
    return plain;
};

/**
 * Thrown when a row is no longer the one a decision was made on. Whoever decided
 * reads the row again and decides again (see activateForApplePurchase).
 */
export class RowChangedError extends Error {
    constructor() {
        super('The subscription changed while it was being updated');
        this.name = 'RowChangedError';
    }
}

/**
 * Did a write lose against another one for the same row? Mongoose reports it in
 * three ways: the row's version moved on, the extra conditions of a save no
 * longer hold, or (for a brand-new user) the unique userId is already taken.
 */
export const isLostRace = (error) =>
    ['VersionError', 'DocumentNotFoundError', 'RowChangedError'].includes(error?.name) || error?.code === 11000;

// save(), but only while the row in the database still has the receipt, the status
// and Apple's answer that the decision was made on ([decidedOn]; without it this is a
// plain save). `$where` is Mongoose's own way to add conditions to a save, so the
// hooks and the version check run as always. `null` also matches a field the row does
// not have.
const saveAsDecidedOn = async (subscription, decidedOn) => {
    if (decidedOn) {
        subscription.$where = {
            paymentId: decidedOn.paymentId ?? null,
            status: decidedOn.status,
            appleAskedAt: decidedOn.appleAskedAt ?? null
        };
    }
    await subscription.save();
    subscription.$where = undefined;
};

const sameTime = (a, b) =>
    (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * Brings the facts a store owns up to date on a row that already follows this
 * very subscription, without re-running the whole activation (Business upsert,
 * cache sweep). Shared by Google Play and the App Store.
 *
 * This is what makes the same receipt useful twice: the receipt of a
 * subscription does not change when the user switches renewal back on or
 * schedules a downgrade, so the "already redeemed" guard used to answer "already
 * active" and throw the new information away.
 *
 * [cancelled] is whether the store says outright that renewal was switched off
 * (see announceFactChanges). [decidedOn] writes only while the row still holds
 * that receipt: an App Store subscription keeps one id for life, so without it a
 * slow answer about last month could put last month's end date over a renewal
 * that landed in between. [pendingPlanAt] is the end of the period unless the
 * caller knows better. [appleAskedAt] is when Apple was asked for these facts.
 */
export const refreshStoreFacts = async (
    subscription,
    { autoRenew, endDate, pendingPlan, pendingPlanAt = pendingPlan ? endDate : null, cancelled, appleAskedAt },
    { decidedOn: seen } = {}
) => {
    // The row is changed in place below, and may BE the one the decision was made on.
    const decidedOn = seen && { paymentId: seen.paymentId, status: seen.status, appleAskedAt: seen.appleAskedAt };
    let changed = false;
    // For the notices below: what the user was told the plan looked like.
    const before = {
        autoRenew: subscription.autoRenew,
        pendingPlan: subscription.pendingPlan || null,
        pendingPlanAt: subscription.pendingPlanAt || null
    };

    if (subscription.autoRenew !== autoRenew) {
        subscription.autoRenew = autoRenew;
        changed = true;
    }
    if (!sameTime(subscription.endDate, endDate)) {
        subscription.endDate = endDate;
        changed = true;
    }
    if ((subscription.pendingPlan || null) !== pendingPlan) {
        subscription.pendingPlan = pendingPlan;
        changed = true;
    }
    if (!sameTime(subscription.pendingPlanAt, pendingPlanAt)) {
        subscription.pendingPlanAt = pendingPlanAt;
        changed = true;
    }
    // Which answer the row shows. Also written when it said nothing new, or an older
    // answer that is still on its way could undo it; but not over and over within the
    // same second, when the app and three notifications ask the same question.
    if (appleAskedAt && (changed || appleAskedAt - (subscription.appleAskedAt || 0) > 1000)) {
        subscription.appleAskedAt = appleAskedAt;
        changed = true;
    }

    if (changed) {
        await saveAsDecidedOn(subscription, decidedOn);
        // This is the one place a store turning renewal off, or scheduling a
        // downgrade, is written, so it is where the user is told. Detached; see
        // notices.js for why two callers seeing the same change still send once.
        announceFactChanges(subscription, before, { cancelled });
    }
    return changed;
};

/**
 * Writes an activation that the caller has already validated.
 *
 * [endDate] is the caller's to compute, because the gateways disagree about
 * who owns that date: for Cashfree we derive it ourselves with addOneMonth,
 * whereas Google Play and the App Store tell us the expiry outright and are
 * authoritative — they have already applied any proration, pause, grace period
 * or free trial, so recomputing it locally would fight the store and drift.
 *
 * Whatever Play token the row held before and no longer holds afterwards is
 * moved to `retiredPlayTokens` here, in the one place the row is rewritten, so
 * no caller can forget: a replacement purchase retires the old token, and a
 * Cashfree or App Store activation retires the Play token it displaces (and
 * clears it, so the row no longer claims to be Play-backed). In the same way any
 * activation that is not Apple's clears the App Store fields. Apple's id needs no
 * retired list: it never changes, and a receipt this user already used is in
 * `redeemedPaymentIds`. [pendingPlan] / [pendingPlanAt] are a scheduled switch the
 * store reported; leaving them out clears any earlier one, which is what "the
 * switch happened" and "the user changed their mind" both need.
 *
 * [appleAskedAt] is when Apple was asked for the answer behind this activation, and
 * [appleCarriedOver] the App Store time a website purchase was added to (both in the
 * model). Leaving either out clears it.
 *
 * [decidedOn] is the row the caller looked at when it decided to activate (null
 * when there was none). With it, the write goes through only if the row still has
 * that receipt and status, and fails with an error isLostRace recognises if not.
 * Apple's verify and notification paths need it: both write the same row under
 * the same never-changing id, so nothing else would tell the later answer from
 * the earlier one. Left out, nothing is compared.
 */
export const persistActivation = async ({
    user,
    plan,
    startDate,
    endDate,
    paymentId,
    source,
    autoRenew = true,
    playPurchaseToken = null,
    playProductId = null,
    appleOriginalTransactionId = null,
    appleProductId = null,
    appleEnvironment = null,
    appleAskedAt = null,
    appleCarriedOver,
    pendingPlan = null,
    pendingPlanAt = null,
    decidedOn
}) => {
    let subscription = await Subscription.findOne({ userId: user._id });
    if (decidedOn !== undefined && Boolean(subscription) !== Boolean(decidedOn)) throw new RowChangedError();
    const previousPlan = subscription?.plan;
    const previousStatus = subscription?.status;
    // The plan the user was actually ENTITLED to before this write, so a caller
    // can tell a plan change from a first purchase or a renewal. A lapsed row
    // does not count: there was nothing to change from. (previousPlan above is
    // the row's plan whether or not it was still running; a caller that knows a
    // lapsed row WAS the thing being switched away from uses that one.)
    const previousEntitledPlan = isEntitledNow(subscription) ? subscription.plan : null;
    // What the notices (notices.js) compare the new row against. Copied out now
    // because the document is rewritten in place below.
    const before = {
        plan: previousPlan || null,
        status: previousStatus || null,
        entitledPlan: previousEntitledPlan,
        token: subscription?.playPurchaseToken || null,
        appleId: subscription?.appleOriginalTransactionId || null,
        pendingPlan: subscription?.pendingPlan || null,
        pendingPlanAt: subscription?.pendingPlanAt || null
    };

    if (subscription) {
        subscription.plan      = plan;
        subscription.status    = 'active';
        subscription.startDate = startDate;
        subscription.endDate   = endDate;
        subscription.paymentId = paymentId;
        subscription.autoRenew = autoRenew;
        if (source)            subscription.source = source;

        if (playPurchaseToken) {
            if (subscription.playPurchaseToken && subscription.playPurchaseToken !== playPurchaseToken) {
                retirePlayToken(subscription, subscription.playPurchaseToken);
            }
            // A token that becomes current cannot also sit in the retired list.
            // This is the one way a retired token comes back: Play reports it
            // live and billing again (the user resubscribed to it), which
            // googlePlay.js treats as an ordinary purchase rather than ignoring
            // a plan the user is being charged for.
            if (subscription.retiredPlayTokens?.includes(playPurchaseToken)) {
                subscription.retiredPlayTokens.pull(playPurchaseToken);
            }
            subscription.playPurchaseToken = playPurchaseToken;
        } else if ((source === 'cashfree' || source === 'app_store') && subscription.playPurchaseToken) {
            retirePlayToken(subscription, subscription.playPurchaseToken);
            subscription.playPurchaseToken = null;
            subscription.playProductId = null;
        }
        if (playProductId)     subscription.playProductId = playProductId;

        if (source === 'app_store') {
            subscription.appleOriginalTransactionId = appleOriginalTransactionId;
            subscription.appleProductId = appleProductId;
            subscription.appleEnvironment = appleEnvironment;
            subscription.appleAskedAt = appleAskedAt;
        } else if (source && subscription.appleOriginalTransactionId) {
            subscription.appleOriginalTransactionId = null;
            subscription.appleProductId = null;
            subscription.appleEnvironment = null;
            subscription.appleAskedAt = null;
        }
        subscription.appleCarriedOver = appleCarriedOver;

        subscription.pendingPlan   = pendingPlan;
        subscription.pendingPlanAt = pendingPlanAt;
        await saveAsDecidedOn(subscription, decidedOn);
        await trimRetiredPlayTokens(subscription);
    } else {
        subscription = await Subscription.create({
            userId: user._id,
            plan,
            status: 'active',
            startDate,
            endDate,
            paymentId,
            autoRenew,
            source: source || undefined,
            playPurchaseToken: playPurchaseToken || undefined,
            playProductId: playProductId || undefined,
            appleOriginalTransactionId: appleOriginalTransactionId || undefined,
            appleProductId: appleProductId || undefined,
            appleEnvironment: appleEnvironment || undefined,
            appleAskedAt: appleAskedAt || undefined,
            pendingPlan,
            pendingPlanAt
        });
    }

    const Business = (await import('../../models/business.models.js')).default;
    const business = await Business.findOneAndUpdate(
        { userId: user._id },
        { $set: { plan: PLAN_TO_BUSINESS_PLAN[plan], subscriptionStatus: 'active', isVerified: true } },
        { upsert: true, new: true }
    );

    if (needsAccountManagerAlert({ plan, previousPlan, previousStatus, business })) {
        void alertCorporateNeedsManager(user, business);
    }

    try {
        await invalidateCaches(user._id);
    } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
    }

    // Last, and detached: the plan is already granted, and telling the user about
    // it must neither wait for nor be able to fail that. See notices.js.
    announceActivation(subscription, before);

    return { subscription, business, previousEntitledPlan, previousPlan: previousPlan || null };
};

/**
 * Makes the Business doc agree with a subscription that is paying out right now.
 *
 * The Subscription row and the Business doc are two writes, and two writers that
 * land at the same moment (the notification for a plan's end and the one for its
 * successor) can leave them disagreeing: an active, entitled row next to a
 * Business still on the free tier. Nothing else would ever fix that until the
 * next renewal a month later, so the paths that notice a plan is already applied
 * call this. A no-op when they agree, or when the subscription is not entitled.
 */
export const syncBusinessToSubscription = async (subscription) => {
    if (!isEntitledNow(subscription)) return false;
    const wanted = PLAN_TO_BUSINESS_PLAN[subscription.plan];
    if (!wanted) return false;

    const Business = (await import('../../models/business.models.js')).default;
    const business = await Business.findOne({ userId: subscription.userId })
        .select('plan subscriptionStatus')
        .lean();
    if (!business || (business.plan === wanted && business.subscriptionStatus === 'active')) return false;

    await Business.updateOne(
        { userId: subscription.userId },
        { $set: { plan: wanted, subscriptionStatus: 'active', isVerified: true } }
    );
    try {
        await invalidateCaches(subscription.userId);
    } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
    }
    return true;
};

/**
 * A last look after an activation: makes the Business doc agree with the row as
 * it is NOW, whichever way that has gone since.
 *
 * Between our write of the row and our write of the Business, another writer (an
 * upgrade, a refund) may have done both of its own, and then ours put the older
 * plan back. Whoever writes last also looks last, so everybody looking once more
 * after writing leaves the two agreeing, without a lock. It writes nothing when
 * they already do, and nothing for a plan that is past its date but has not been
 * ended: the store may be renewing it right now, and that is not ours to decide.
 */
export const alignBusinessWithRow = async (subscriptionId) => {
    const Business = (await import('../../models/business.models.js')).default;
    for (let look = 0; look < 3; look++) {
        const row = await Subscription.findOne({ _id: subscriptionId });
        if (!row) return;
        if (row.status === 'active') {
            if (!await syncBusinessToSubscription(row)) return;
            continue;
        }
        const business = await Business.findOne({ userId: row.userId }).select('plan').lean();
        if (!business || business.plan === 'plan1') return;
        await downgradeBusinessToFree(row.userId);
        try {
            await invalidateCaches(row.userId);
        } catch (cacheError) {
            console.error('Cache invalidation error:', cacheError);
        }
    }
};

/**
 * Ends a subscription that the store says is over (expired, revoked, refunded,
 * or cancelled past its paid-through date). Downgrades the Business doc back to
 * the free tier so paid features stop working.
 *
 * The Business downgrade is the same one jobs/subscriptionExpiry.job.js uses
 * (downgradeBusinessToFree) — plan1 + subscriptionStatus 'pending', and the
 * verified tick kept only for KYC-approved businesses. Note that 'pending'
 * rather than the Subscription's own 'expired'/'cancelled' is not a slip:
 * Business.subscriptionStatus only permits active|inactive|pending, and $set in
 * an update skips validators, so writing the Subscription status through would
 * silently store a value outside the enum.
 *
 * Deliberately does not delete the Subscription: `redeemedPaymentIds` is the
 * replay guard and must survive, and the row is the only record of what the
 * user used to have.
 *
 * Compare-and-set. [subscription] was loaded some time ago, and a plan switch
 * makes two notifications arrive together: the old token ending and the new one
 * starting. If the new plan's activation lands between our read and this write,
 * a plain save() of the stale copy would still go through (it carries no version
 * check for these fields) and then downgrade the Business that the activation
 * had just raised: an active Corporate/Small Business row next to a free-tier
 * Business, which nothing would repair until the next renewal. So the row is
 * ended only if it still has the status and token we read; otherwise somebody
 * else changed it, this is no longer our decision, and null is returned without
 * touching the Business.
 *
 * For an App Store row the id alone is not enough: Apple keeps the same one when
 * the user renews, upgrades or comes back, so "it still has the id we read" is
 * true even when the plan was paid for again a moment ago. The receipt changes
 * every time, so that is compared as well, and so is which answer of Apple's the row
 * showed. [appleAskedAt] is when Apple was asked for the answer that ends it.
 *
 * [reason] only shapes the words of the "plan ended" notice: 'on_hold' or
 * 'paused' when the store ended the plan for that (a failed payment, a pause the
 * user chose), nothing for a plan that simply ran out. See announcePlanEnded.
 */
export const persistDeactivation = async ({ subscription, status = 'expired', reason, appleAskedAt }) => {
    const ended = await Subscription.findOneAndUpdate(
        {
            _id: subscription._id,
            status: subscription.status,
            playPurchaseToken: subscription.playPurchaseToken || null,
            appleOriginalTransactionId: subscription.appleOriginalTransactionId || null,
            ...(subscription.appleOriginalTransactionId
                ? { paymentId: subscription.paymentId, appleAskedAt: subscription.appleAskedAt || null }
                : {})
        },
        // Nothing is left to switch to once the subscription itself is over.
        {
            $set: {
                status, autoRenew: false, pendingPlan: null, pendingPlanAt: null,
                ...(appleAskedAt ? { appleAskedAt } : {})
            }
        },
        { new: true }
    );
    if (!ended) return null;

    // The plan is over, so the payment it was bought with can announce itself
    // again if the store ever reports that same order live (see reopenActivationNotice).
    reopenActivationNotice(ended);

    await downgradeBusinessToFree(ended.userId);

    // The Business write above is a second step after the row's. If an
    // activation slipped in between the two, put its plan back.
    let latest = null;
    try {
        latest = await Subscription.findOne({ _id: ended._id });
        await syncBusinessToSubscription(latest);
    } catch (syncError) {
        console.error('Could not re-check the Business plan after ending a subscription:', syncError?.message);
    }

    try {
        await invalidateCaches(ended.userId);
    } catch (cacheError) {
        console.error('Cache invalidation error:', cacheError);
    }

    // "Your plan has ended" is only true if it did end and stayed ended: not for a
    // row that was already over (nothing changed), and not when the activation
    // that slipped in above has put the user on a plan again (that one is
    // announced as the new plan). Detached, like every notice; this compare-and-set
    // already guarantees only one caller gets here for a given ending.
    if (subscription.status === 'active' && !isEntitledNow(latest)) {
        announcePlanEnded(ended, reason);
    }

    return ended;
};
