import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import Subscription from '../../models/subscription.models.js';
import { User } from '../../models/user.models.js';
import { APPLE_PRODUCT_TO_PLAN, PLAN_TO_APPLE_PRODUCT, appleOneTimeItem } from '../../constants/appStoreProducts.js';
import {
    appStore,
    fromApple,
    isAppStoreConfigured,
    isEnvironmentAllowed,
    isLocalEnvironment
} from '../../config/appStore.config.js';
import {
    appAccountTokenToUserId,
    applePurchaseOwner,
    isRealMoney,
    isSignedText,
    readAppleSubscription
} from '../../utils/appStore.rules.js';
import {
    RowChangedError,
    alignBusinessWithRow,
    findRedemption,
    isEntitledNow,
    isLostRace,
    isPossiblyBillingAppleSubscription,
    isPossiblyBillingPlaySubscription,
    isTestPlan,
    persistActivation,
    persistDeactivation,
    planChangeMessage,
    planRank,
    runningPlanCovers
} from './activation.js';
import { appStoreDeps, appleRowStillRenews, askAppleAbout, holdUntilItBegins, refreshAppleFacts } from './appStoreStatus.js';
import { buildVerifyResponse, playRowStillRenews, playStillTrying } from './googlePlay.js';
import {
    PaymentLogger,
    SubscriptionLogger,
    ErrorLogger,
    MetricsCollector,
    fingerprintToken
} from '../../utils/monitoring.utils.js';
import { isPlanComingSoon } from './plans.js';
import { PAID_TIERS, TIER_NAMES } from '../../utils/planLimits.js';
import { formatIstDate } from '../../utils/subscriptionNotice.utils.js';
import { iosPurchasesOn } from '../../utils/iosPurchases.utils.js';

// ─────────────────────────────────────────────────────────────────────────────
// Apple In-App Purchase activation.
//
// The third payment path, after Cashfree (payment.js) and Google Play
// (googlePlay.js), and it obeys the same rule: the client only gets to say
// "please look at this purchase". Which plan it was, whether it runs, until when
// and whose it is come from an answer we ask Apple for ourselves.
//
// What differs from Google Play, and why:
//
//  · Nothing can be undone. Play refunds a purchase we do not acknowledge within
//    three days, so refusing one costs nobody anything. Apple keeps the money
//    whatever we answer. So everything that would make us refuse is asked BEFORE
//    the payment sheet opens (precheckApplePlan), and a purchase that cannot be
//    used after all is never written off: the app keeps it open and hands it back
//    later, and a human is told.
//
//  · One id for life. Play gives every plan change a new token; Apple keeps the
//    same original transaction id through renewals, upgrades, downgrades and even
//    a return after a lapse. There is no chain to follow. The price of that
//    simplicity is that the id no longer says WHICH period an answer is about, so
//    an answer is placed by when its period was bought, then by when Apple was asked
//    for it, and every write is made only if the row is still the one it was decided
//    on (see placeApplePurchase, knowsBetter and persistActivation's `decidedOn`).
//
//  · The purchase says whose it is, and the phone writes that. The account in a
//    transaction is chosen by the app that made the purchase, and account ids are
//    public. A changed app can buy a plan in somebody else's name. So a notification
//    alone, which that person knows nothing about, never replaces a plan they have
//    paid for: only the app they are signed in to can do that (`handedIn`).
//
//  · One Apple Account, several Findernate accounts. The subscription belongs to
//    the Apple Account on the phone. Somebody who changes the plan while signed
//    in to their other Findernate account moves the one subscription there, with
//    the same id. The account Apple signed into the current transaction is the
//    owner, and the previous one loses the plan (releaseOtherHolders): one
//    payment, one account.
//
//  · What the status codes mean to the app. It keeps a purchase open, to hand it
//    back later, on a 403 (another account's), a 409, a 5xx or no answer at all.
//    On anything else it may finish it, which tells Apple it was delivered. A 400
//    is therefore only for a purchase that can never be used by anybody: not
//    signed by Apple, ended, refunded, or a test purchase that is not accepted.
//    Real money that could not be used must never be answered with one.
// ─────────────────────────────────────────────────────────────────────────────

export { appStoreDeps };

const planName = (plan) => TIER_NAMES[plan] || plan;

const requireAppStore = () => {
    if (!isAppStoreConfigured()) {
        throw new ApiError(503, 'Purchases through the App Store are not set up on this server');
    }
};

/**
 * The state of a purchase made in Xcode, read from the purchase itself: it only
 * exists on that Mac, so there is nobody to ask. Only ever reached when
 * localPurchasesAllowed() let the transaction through (never in production).
 */
const readLocalPurchase = (transaction) => ({
    ...readAppleSubscription({
        status: Number(transaction.expiresDate) > Date.now() ? 1 : 2,
        transaction,
        renewal: null
    }),
    askedAt: new Date()
});

// ─── Which answer counts ─────────────────────────────────────────────────────
//
// Requests about one subscription overlap: Apple sends several notifications at
// once, the app asks at every start, and the question to Apple takes long enough for
// everything to change meanwhile. The one that finishes last must not have the last
// word because of that.

/** What a row, or an answer of Apple's about [userId], knows about a subscription. */
const knownByRow = (row) => ({
    userId: String(row.userId), receipt: row.paymentId, bought: new Date(row.startDate), askedAt: row.appleAskedAt || 0
});
const knownByAnswer = (details, userId) => ({
    userId, receipt: details.transactionId, bought: details.startDate, askedAt: details.askedAt || 0
});

/**
 * Does [a] know better than [b] whose subscription this is? The one that is on the
 * later period does; on the same period, the one for which Apple was asked later.
 */
const knowsBetter = (a, b) =>
    a.receipt !== b.receipt && a.bought.getTime() !== b.bought.getTime() ? a.bought > b.bought : a.askedAt > b.askedAt;

/** Was Apple asked for what [record] shows after it was asked for [details]? */
const shownIsLater = (record, details) =>
    Boolean(record.appleAskedAt && details.askedAt) && new Date(record.appleAskedAt) > details.askedAt;

// ─── Placing a purchase ──────────────────────────────────────────────────────

/** Could the plan on [record] be charged again by whichever store sold it? */
const mightRenew = (record) =>
    isPossiblyBillingPlaySubscription(record) || isPossiblyBillingAppleSubscription(record);

/**
 * The user has ONE subscription row, so a subscription Apple says is running has
 * to be placed against whatever that row already holds. Pure: the one question
 * that needs the network is answered by the caller through [rowStillRenews], and
 * 'ask' is how this asks for it. In order:
 *
 *  1. The row already follows this very subscription.
 *       'stale'     Apple's answer is about an earlier period than the row is on:
 *                   a renewal or an upgrade landed while we were asking. Or it is
 *                   about the same receipt, and Apple has been asked again since for
 *                   what the row shows, or it has the period end earlier than the
 *                   row does, which only an answer from before a change can say.
 *                   Hands off.
 *       'refresh'   The same receipt again. Nothing to grant, but renewal may have
 *                   been switched on or off, or a downgrade booked.
 *       'later'     A downgrade that Apple has charged for a few hours early. The
 *                   higher plan is paid until its period ends, so it stays until
 *                   then (holdUntilItBegins).
 *       'activate'  A new receipt (renewal, upgrade, a downgrade that has landed),
 *                   or a plan that had ended and that Apple reports running again.
 *  2. 'activate'    A real purchase on top of a test plan (TestFlight, App Review).
 *                   Money that was paid never waits for a plan nobody pays for.
 *  3. 'keep'        A cancelled purchase this user has already had, and has since
 *                   replaced with a plan that is running now (on the website or in
 *                   Google Play). A late notification about it, or the app handing
 *                   it back, must not flip the row to the plan they moved away
 *                   from. One that RENEWS is not kept out: it is being charged for.
 *  4. 'activate'    Another test purchase on top of a test plan: the next reviewer,
 *                   with another test account.
 *  5. 'conflict'    The row holds a plan that really renews: a Google Play one, or
 *                   an App Store one under a different id (another Apple Account).
 *                   Granting this would leave two subscriptions charging, with the
 *                   row following whichever spoke last. "Really" is asked of the
 *                   store ('ask'), not read from our copy.
 *  6. 'keep'        A purchase that will not renew and is no better than the plan
 *                   that is running (runningPlanCovers).
 *  7. 'activate'    Anything else: no row, a lapsed plan, or a website plan.
 */
export const placeApplePurchase = ({ record, details, rowStillRenews, now = new Date() }) => {
    if (record && record.appleOriginalTransactionId === details.originalTransactionId) {
        const active = record.status === 'active';
        if (record.paymentId !== details.transactionId) {
            if (active && new Date(record.startDate) > details.startDate) return 'stale';
            const higherPlanRuns = isEntitledNow(record, now) && planRank(record.plan) > planRank(details.plan);
            if (!higherPlanRuns || details.beginsAt <= now) return 'activate';
            // Booked already, by somebody who asked Apple after we did.
            const booked = new Date(record.endDate).getTime() === details.endDate.getTime();
            return booked && shownIsLater(record, details) ? 'stale' : 'later';
        }
        if (!active || record.plan !== details.plan) return 'activate';
        return shownIsLater(record, details) || new Date(record.endDate) > details.endDate ? 'stale' : 'refresh';
    }

    if (isTestPlan(record) && isRealMoney(details.environment)) return 'activate';

    const hadItBefore = Boolean(record?.redeemedPaymentIds?.includes(details.transactionId));
    if (hadItBefore && !details.autoRenew && isEntitledNow(record, now)) return 'keep';

    if (isTestPlan(record)) return 'activate';

    if (mightRenew(record)) {
        if (rowStillRenews === undefined) return 'ask';
        if (rowStillRenews) return 'conflict';
    }

    if (runningPlanCovers(record, details, now)) return 'keep';
    return 'activate';
};

/**
 * Grants what Apple says [user] has. Shared by the app's verify call and the
 * notification, so whichever arrives first wins and the second finds the work
 * done. [handedIn] is whether the app that [user] is signed in to handed the purchase
 * in (see the header).
 *
 * They do arrive together, within a second of each other, and both read the row
 * before either has written it. The loser fails on the write (isLostRace) AFTER
 * the user has paid, so it starts over: it reads the row again, finds the
 * winner's work and lands on 'refresh'.
 */
const MAX_ATTEMPTS = 5;

const activateForApplePurchase = async (args) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await applyApplePurchase(args);
        } catch (error) {
            if (attempt >= MAX_ATTEMPTS || !isLostRace(error)) throw error;
        }
    }
};

const applyApplePurchase = async ({ user, details: answer, handedIn = false }) => {
    const userId = String(user._id);
    const record = await Subscription.findOne({ userId: user._id });

    // The plan this row had from this very subscription has ENDED, and here is an
    // answer that says it runs. That is a refund Apple reversed, a payment that
    // worked after all, or somebody who came back. It is also what an answer looks
    // like that was already on its way when the refund came in, and Apple sends
    // several notifications at once around a refund. An answer asked for now, after
    // reading that the plan has ended, cannot be older than what ended it.
    let details = answer;
    const endedHere =
        record?.appleOriginalTransactionId === answer.originalTransactionId && record.status !== 'active';
    if (endedHere && !isLocalEnvironment(answer.environment)) {
        details = await fromApple(userId, () => askAppleAbout(answer, {
            transactionId: answer.transactionId,
            purchaseDate: answer.startDate.getTime(),
            expiresDate: answer.endDate.getTime()
        }));
        if (!details.entitled) return { subscription: record, ended: details };
        if (details.ownerId && details.ownerId !== userId) throw otherAccountError();
    }

    // Has it moved to another account since we asked? Then that account's row knows
    // better, and this answer must not take the plan from somebody who has just paid.
    const holders = await Subscription.find({
        appleOriginalTransactionId: details.originalTransactionId,
        userId: { $ne: user._id }
    });
    if (holders.some((row) => knowsBetter(knownByRow(row), knownByAnswer(details, userId)))) throw otherAccountError();

    // One receipt, one account. The account is named by Apple's signature, so
    // this only catches a purchase that carries no name (applePurchaseOwner lets
    // those through for the account that already follows the subscription).
    const usedBy = await findRedemption([details.transactionId]);
    if (usedBy && String(usedBy.userId) !== userId && details.ownerId !== userId) throw otherAccountError();

    let placement = placeApplePurchase({ record, details });
    if (placement === 'ask') {
        const rowStillRenews = await playRowStillRenews(record) || await appleRowStillRenews(record);
        placement = placeApplePurchase({ record, details, rowStillRenews });
    }

    if (placement === 'conflict') {
        alertPaidTwice({ user, record, details });
        throw paidTwiceError(record);
    }
    if (placement === 'keep') {
        return { subscription: record, alreadyApplied: true, kept: true, previousPlan: null };
    }
    if (placement === 'stale' || placement === 'refresh' || placement === 'later') {
        if (placement === 'refresh') await refreshAppleFacts(record, details);
        if (placement === 'later') await holdUntilItBegins(record, details);
        // A notification and a verify call that raced may have left the Business
        // doc behind the row.
        await alignBusinessWithRow(record._id);
        return { subscription: record, alreadyApplied: true, kept: false, previousPlan: null };
    }

    // From here on the row is rewritten. If it holds a plan that has nothing to do with
    // this subscription, runs now and was paid for (a test plan is not, unless this is
    // a test purchase too), only the app may do that, for the person signed in to it.
    // An honest buyer loses nothing by the wait: their app hands every purchase in.
    const sameSubscription = record?.appleOriginalTransactionId === details.originalTransactionId;
    const givesUpPlan =
        !sameSubscription && isEntitledNow(record) && !(isTestPlan(record) && isRealMoney(details.environment));
    if (givesUpPlan && details.byItself) alertPaidBeside({ user, record, details });
    if (givesUpPlan && !handedIn) {
        console.log(`[App Store] A ${details.plan} purchase names user ${userId}, who has a running ${record.plan} plan (${record.source}). It waits for their app to hand it in.`);
        return { subscription: record, alreadyApplied: true, kept: true, previousPlan: null };
    }

    if (record && record.source === 'cashfree' && isEntitledNow(record)) {
        console.log(`[App Store] User ${userId} moved from a running website plan (${record.plan}, until ${new Date(record.endDate).toISOString()}) to ${details.plan}`);
    }

    const { subscription, previousEntitledPlan, previousPlan } = await persistActivation({
        user,
        plan: details.plan,
        startDate: details.startDate,
        endDate: details.endDate,
        paymentId: details.transactionId,
        source: 'app_store',
        autoRenew: details.autoRenew,
        appleOriginalTransactionId: details.originalTransactionId,
        appleProductId: details.productId,
        appleEnvironment: details.environment,
        appleAskedAt: details.askedAt,
        pendingPlan: details.pendingPlan,
        pendingPlanAt: details.pendingPlan ? details.endDate : null,
        decidedOn: record
    });
    await alignBusinessWithRow(subscription._id);

    SubscriptionLogger.logSubscriptionCreated(userId, details.plan, details.startDate, details.endDate);
    if (!record?.redeemedPaymentIds?.includes(details.transactionId)) countRevenue(userId, details);

    // The plan being moved away from, for the success message. A downgrade lands
    // exactly when the old period ends, so by then the old plan no longer counts
    // as entitled; within one subscription it is still what the user switched from.
    return {
        subscription,
        alreadyApplied: false,
        kept: false,
        previousPlan: previousEntitledPlan || (sameSubscription ? previousPlan : null)
    };
};

/**
 * Real money only: TestFlight and App Review buy in Apple's sandbox, and their
 * purchases must not show up as income. The revenue counter adds up rupees, so
 * a price in another currency counts as a payment but not as an amount.
 */
const countRevenue = (userId, details) => {
    if (!isRealMoney(details.environment)) return;
    PaymentLogger.logPaymentSuccess(
        userId, receiptForLog(details), fingerprintToken(details.originalTransactionId), details.plan, details.amount
    );
    MetricsCollector.recordPaymentSuccess(details.currency === 'INR' ? details.amount : 0, details.plan);
};

/**
 * The receipt number, for a log file. On a first purchase it is the same number as
 * Apple's id for the subscription, which is not for logs that outlive the account, so
 * then only its fingerprint is written, like Play's purchase token.
 */
const receiptForLog = ({ transactionId, originalTransactionId }) =>
    transactionId === originalTransactionId ? fingerprintToken(transactionId) : transactionId;

/**
 * One payment, one account. The subscription belongs to the account that [details]
 * name (see the header), and any other row that still follows it loses the plan: it
 * would be renewed for free for as long as somebody else pays.
 *
 * But [details] may be the older news by now. So of all who claim it, the one that
 * knows best keeps it (knowsBetter), and that can also mean that [ownerId] lets go.
 * Resolves to whether it did. Every request looks here after it has written a row, so
 * whoever is last leaves one.
 */
const releaseOtherHolders = async (details, ownerId) => {
    const { originalTransactionId } = details;
    const holders = await Subscription.find({ appleOriginalTransactionId: originalTransactionId });
    const claims = [knownByAnswer(details, ownerId), ...holders.map(knownByRow)];
    let ownerLetGo = false;
    for (const row of holders) {
        const claim = knownByRow(row);
        const winner = claims.find((other) => other.userId !== claim.userId && knowsBetter(other, claim));
        if (!winner) continue;
        console.warn(`⚠️ [App Store] A subscription moved from user ${claim.userId} to user ${winner.userId}; ending the first one's plan`);
        if (row.status === 'active') await persistDeactivation({ subscription: row, status: 'expired' });
        // Also for a row that had ended before: that may have stopped half way.
        await alignBusinessWithRow(row._id);
        // Still active means that somebody has changed it since. They look here too.
        await Subscription.updateOne(
            { _id: row._id, appleOriginalTransactionId: originalTransactionId, status: { $ne: 'active' } },
            { $set: { appleOriginalTransactionId: null } }
        );
        if (claim.userId === ownerId) ownerLetGo = true;
    }
    return ownerLetGo;
};

/**
 * Ends the plan of [userId] that follows this subscription, because Apple says it
 * is over (or because it is a test purchase this account may not use).
 *
 * persistDeactivation refuses when the row has changed since it was read, and here
 * that is not always the last word: what got in first may be an OLDER answer, one
 * that still said "active". So the row is read again and judged again. It is left
 * alone once it is on a later period than the one that ended: then the user has
 * paid again since, and this answer is the old one.
 *
 * Resolves to false in the one case where this answer is wrong about the period it is
 * about: Apple has been asked again since, and said that it runs (a refund that was
 * reversed, a payment that worked after all).
 */
const endForApple = async (userId, details) => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const row = await Subscription.findOne({
            userId,
            appleOriginalTransactionId: details.originalTransactionId
        });
        if (!row) return true;
        if (row.status !== 'active') {
            // Ended before, by an earlier attempt or another request. Ending a plan is
            // two writes, and if the second one failed the Business still has the plan:
            // this is the repeat that Apple was asked for, so it is finished here.
            await alignBusinessWithRow(row._id);
            if (shownIsLater(row, details)) return true;
            // An answer that says it runs, asked for before this one, may still be on its
            // way. Noting this one makes it ask again (persistActivation's decidedOn). If
            // it got here first, the row is running again and has to be ended again.
            const noted = await Subscription.updateOne(
                { _id: row._id, status: row.status, paymentId: row.paymentId, appleAskedAt: row.appleAskedAt || null },
                { $set: { appleAskedAt: details.askedAt } },
                { timestamps: false }
            );
            if (noted.matchedCount > 0) return true;
            continue;
        }
        if (row.paymentId !== details.transactionId && new Date(row.startDate) > details.startDate) return true;
        if (row.paymentId === details.transactionId && shownIsLater(row, details)) return false;
        const ended = await persistDeactivation({
            subscription: row,
            status: 'expired',
            reason: details.state === 'billing_retry' ? 'on_hold' : undefined,
            appleAskedAt: details.askedAt
        });
        if (ended) return true;
    }
    throw new RowChangedError();
};

/**
 * A website month may have been added to the end of an App Store period, so that the
 * plan stands on two payments (appleCarriedOver in the model). When Apple refunds that
 * period, the part of it that is not used up comes off the end again, and when Apple
 * reverses the refund it goes back on. `takenMs` says which of the two was done last,
 * so that neither happens twice.
 */
const settleCarriedOver = async (userId, details, now = new Date()) => {
    const refunded = details.state === 'revoked';
    const row = await Subscription.findOne({ userId, status: 'active', 'appleCarriedOver.receipt': details.transactionId });
    if (!row) return;
    const { until, takenMs } = row.appleCarriedOver;
    const taken = Number.isFinite(takenMs);
    if (taken === refunded) return;

    const change = refunded ? -Math.max(0, new Date(until).getTime() - now.getTime()) : takenMs;
    const moved = await Subscription.findOneAndUpdate(
        { _id: row._id, status: 'active', endDate: row.endDate, 'appleCarriedOver.takenMs': taken ? takenMs : null },
        {
            $set: {
                endDate: new Date(new Date(row.endDate).getTime() + change),
                'appleCarriedOver.takenMs': refunded ? -change : null
            }
        }
    );
    // Somebody else got there first. Apple repeats the notification.
    if (!moved) throw new RowChangedError();
    console.log(`[App Store] ${refunded ? 'Refund' : 'Reversed refund'} of a period that user ${userId}'s website plan was added to: its end moved by ${Math.round(change / 3600000)} hours`);
};

// ─── When somebody paid and got nothing ──────────────────────────────────────

const environmentLabel = (environment) =>
    isRealMoney(environment) ? 'Production' : `${environment} (a test purchase, nobody was charged)`;

/** One email per purchase, however often the app hands it back. */
const alertAboutPurchase = (key, { user, details, subject, intro, extra = [], footer }) => {
    void appStoreDeps.sendAdminAlertOnce(`${key}:${details.transactionId}`, {
        subject,
        title: subject,
        preheader: `${user.fullName || user.username || 'A user'}: ${planName(details.plan)} in the App Store.`,
        intro,
        details: [
            ['Account', [user.fullName, user.username && `@${user.username}`].filter(Boolean).join(' ')],
            ['Email', user.email],
            ['User id', String(user._id)],
            ['Bought in the App Store', planName(details.plan)],
            ...extra,
            ['Apple transaction', details.transactionId],
            ['Environment', environmentLabel(details.environment)]
        ],
        footer
    });
};

const alertPaidTwice = ({ user, record, details }) => {
    const elsewhere = record.source === 'google_play' ? 'Google Play' : 'the App Store, with another Apple Account';
    console.error(
        `⚠️ [App Store] User ${user._id} bought ${details.plan} while a ${record.plan} plan still renews through ${elsewhere}. ` +
        'Nothing was granted; the app will hand the purchase back.'
    );
    alertAboutPurchase('apple-paid-twice', {
        user,
        details,
        subject: 'A user is paying for two plans',
        intro: 'Somebody bought a plan in the iPhone app while another plan of theirs still renews. The new one was not switched on, and Apple does not give the money back by itself.',
        extra: [['Already renewing', `${planName(record.plan)} through ${elsewhere}`]],
        footer: 'If the older plan stops renewing, the new one switches on by itself the next time they open the app. If they want their money back instead, they ask Apple at reportaproblem.apple.com.'
    });
};

const SOLD_BY = { cashfree: 'the website', google_play: 'Google Play', app_store: 'the App Store, with another Apple Account' };

/**
 * Apple has charged for a plan by itself while this person has another plan that was
 * paid for: a payment that had failed has worked after all, or renewal was still on.
 * Nobody chose that, and only one of the two can be switched on.
 */
const alertPaidBeside = ({ user, record, details }) => {
    if (!isRealMoney(details.environment) || isTestPlan(record)) return;
    const elsewhere = SOLD_BY[record.source] || SOLD_BY.cashfree;
    console.error(`⚠️ [App Store] Apple charged user ${user._id} for ${details.plan} while a ${record.plan} plan paid through ${elsewhere} is running`);
    alertAboutPurchase('apple-paid-beside', {
        user,
        details,
        subject: 'A user is paying for two plans',
        intro: 'Apple has charged for a plan by itself (it renewed, or a payment that had failed has now worked), and this account has another plan that is paid for and still running. Only one of them can be switched on: the App Store plan takes over when they open the iPhone app.',
        extra: [['Also running', `${planName(record.plan)} through ${elsewhere}, until ${formatIstDate(record.endDate) || 'an unknown date'}`]],
        footer: 'Ask them which one they want to keep. Money that Apple took is given back by Apple, at reportaproblem.apple.com. A website payment is refunded in Cashfree.'
    });
};

/** Real notifications are refused although Apple signed them for our app: our own setting is wrong. */
const alertWrongAppId = () => {
    void appStoreDeps.sendAdminAlertOnce('apple-wrong-app-id', {
        subject: 'App Store notifications are being refused: check APPLE_APP_ID',
        title: 'App Store notifications are being refused',
        preheader: 'The number in APPLE_APP_ID does not match the app.',
        intro: "Apple sent a message about this app, and the server refused it because the app's number in it is not the one in APPLE_APP_ID. Purchases still work, but until this is put right the server does not hear about renewals and refunds.",
        footer: 'The right number is in App Store Connect, under the app, App Information, Apple ID. Put it in APPLE_APP_ID on the server and restart. Apple repeats the messages it could not deliver for about six days.'
    });
};

const otherAccountError = () =>
    new ApiError(403, 'This purchase belongs to a different account', { errorCode: 'APPLE_OTHER_ACCOUNT' });

const paidTwiceError = (record) => new ApiError(
    409,
    record.source === 'google_play'
        ? 'You already have a plan that was bought in Google Play and still renews, so this one is not switched on yet. It will start by itself once that plan no longer renews. Our team has been told.'
        : 'You already have a plan that renews with another Apple Account, so this one is not switched on yet. It will start by itself once that plan no longer renews. Our team has been told.',
    { errorCode: record.source === 'google_play' ? 'GOOGLE_PLAY_RENEWS' : 'APPLE_OTHER_SUBSCRIPTION' }
);

// ─── Endpoints ───────────────────────────────────────────────────────────────

/**
 * POST /api/v1/subscription/apple/precheck   { plan }
 * -> { allowed, reason, message, productId }
 *
 * May this account buy [plan] in the iPhone app right now? Asked right before
 * Apple's payment sheet opens, because afterwards it is too late: Apple cannot be
 * told to give the money back. Always 200 with a sentence for the user; `reason`
 * is a stable code for the app (disabled | not_business | coming_soon |
 * google_play_renews), null when allowed.
 *
 * The sentences are read on an iPhone, where Apple does not allow pointing at any
 * other way to pay. Saying where an existing plan was bought is fine.
 */
export const precheckApplePlan = asyncHandler(async (req, res) => {
    const { plan } = req.body || {};
    if (!PAID_TIERS.includes(plan)) {
        throw new ApiError(400, `Invalid plan. Must be one of: ${PAID_TIERS.join(', ')}`);
    }
    requireAppStore();

    const answer = (reason, message) => res.status(200).json(new ApiResponse(200, {
        allowed: !reason,
        reason: reason || null,
        message: message || null,
        productId: PLAN_TO_APPLE_PRODUCT[plan]
    }, message || 'This plan can be bought'));

    if (!await iosPurchasesOn()) {
        return answer('disabled', 'Plans cannot be bought right now. Please try again later.');
    }

    // The same test GET /subscription/status answers with: business mode is on AND
    // the business profile exists.
    const user = await User.findById(req.user._id).select('isBusinessProfile businessProfileId').lean();
    if (!user) throw new ApiError(404, 'User not found');
    if (!user.isBusinessProfile || !user.businessProfileId) {
        return answer('not_business', 'Plans are for business accounts. Please complete your business profile first.');
    }

    if (isPlanComingSoon(plan)) {
        return answer('coming_soon', `The ${planName(plan)} plan is not available right now.`);
    }

    const current = await Subscription.findOne({ userId: req.user._id });
    if (await playRowStillRenews(current)) {
        return answer(
            'google_play_renews',
            `Your ${planName(current.plan)} plan was bought in Google Play and renews automatically, so you would pay twice. You can choose a plan here once it no longer renews.`
        );
    }
    // On hold or paused there: over for us, but not for Google Play.
    if (await playStillTrying(current)) {
        return answer(
            'google_play_renews',
            `Your ${planName(current.plan)} plan was bought in Google Play, which is going to charge for it again, so you would pay twice. You can choose a plan here once it no longer renews.`
        );
    }

    return answer(null, null);
});

/** Why a purchase that Apple says is not running cannot be used. */
const notRunningError = (details) => {
    if (details.state === 'revoked') {
        return new ApiError(400, 'Apple has refunded this purchase, so the plan is not active.', { errorCode: 'APPLE_REFUNDED' });
    }
    if (details.state === 'billing_retry') {
        return new ApiError(400, 'Apple could not take the last payment for this plan. Update your payment method in your Apple Account and the plan comes back by itself.', { errorCode: 'APPLE_PAYMENT_FAILED' });
    }
    if (details.state === 'expired') {
        return new ApiError(400, 'This plan has ended.', { errorCode: 'APPLE_ENDED' });
    }
    // A state this code does not know says nothing about the purchase.
    return askAgainError();
};

const askAgainError = () => new ApiError(
    502,
    'The App Store did not say whether this plan is active. It will be checked again.',
    { errorCode: 'APPLE_UNREACHABLE' }
);

const verifyMessage = ({ subscription, previousPlan, alreadyApplied }) => {
    const { plan, pendingPlan, pendingPlanAt } = subscription;
    if (pendingPlan) {
        const date = formatIstDate(pendingPlanAt);
        return `Your ${planName(plan)} plan stays active${date ? ` until ${date}` : ''} and then changes to ${planName(pendingPlan)}.`;
    }
    if (!alreadyApplied && previousPlan === plan) return `Your ${planName(plan)} plan has been renewed.`;
    return planChangeMessage({ planName: planName(plan), plan, previousPlan, alreadyApplied });
};

/**
 * POST /api/v1/subscription/apple/verify   { signedTransaction }
 *
 * Called by the app for every plan transaction StoreKit hands it: a purchase that
 * has just been made, a renewal, one that was left unfinished, or the current one
 * when purchases are restored. Idempotent.
 *
 * The posted transaction only says which subscription to look at. It may be old,
 * upgraded away from or refunded since, so everything is decided from Apple's
 * current answer about that subscription. The other way round it can be NEWER than the
 * answer, when Apple's server is a moment behind, and then the answer has to wait
 * (askAppleAbout).
 */
export const verifyApplePurchase = asyncHandler(async (req, res) => {
    const userId = String(req.user._id);
    const { signedTransaction } = req.body || {};
    if (!isSignedText(signedTransaction)) {
        throw new ApiError(400, 'Missing required field: signedTransaction');
    }
    requireAppStore();

    const user = await User.findById(userId);
    if (!user) throw new ApiError(404, 'User not found');
    if (!user.isBusinessProfile) {
        throw new ApiError(403, 'Only business accounts can activate a subscription.', { errorCode: 'NOT_BUSINESS' });
    }

    const { transaction: posted, environment } =
        await fromApple(userId, () => appStore.verifyTransaction(signedTransaction));
    if (!APPLE_PRODUCT_TO_PLAN[posted.productId]) {
        throw new ApiError(409, `This is not a plan: ${posted.productId}`, { errorCode: 'APPLE_WRONG_PRODUCT' });
    }
    if (!isEnvironmentAllowed(environment, userId)) {
        throw new ApiError(400, 'Test purchases are not accepted for this account.', { errorCode: 'APPLE_SANDBOX_REFUSED' });
    }

    // ── Did the account being upgraded pay for it? ────────────────────────────
    // The app puts the buyer's account into every purchase (appAccountToken) and
    // Apple signs it. Without this check one purchase could be passed around and
    // redeemed by any number of accounts. Asked twice: of what was posted, before
    // spending a request on it, and of Apple's answer.
    const postedOwner = appAccountTokenToUserId(posted.appAccountToken);
    if (postedOwner && postedOwner !== userId) throw otherAccountError();

    const details = isLocalEnvironment(environment)
        ? readLocalPurchase(posted)
        : await fromApple(userId, () => askAppleAbout({ originalTransactionId: posted.originalTransactionId, environment }, posted));

    const current = await Subscription.findOne({ userId });
    const holdsIt = current?.appleOriginalTransactionId === details.originalTransactionId;
    const owner = applePurchaseOwner({ ownerIds: [postedOwner, details.ownerId], userId, alreadyHeld: holdsIt });
    if (owner === 'someone_else') throw otherAccountError();
    if (owner === 'nobody') {
        console.error(`⚠️ [App Store] User ${userId} handed in a ${details.plan} purchase that names no account`);
        alertAboutPurchase('apple-no-account', {
            user,
            details,
            subject: 'An App Store purchase is not linked to an account',
            intro: 'The iPhone app handed in a plan that was not bought inside it (or was bought without the account being set), so we cannot tell whose it is. It was not switched on.',
            footer: 'If it is theirs, Apple\'s "Set App Account Token" request links it to the account.'
        });
        throw new ApiError(409, 'This purchase is not linked to a Findernate account. Our team has been told.', { errorCode: 'APPLE_NO_ACCOUNT' });
    }

    PaymentLogger.logPaymentVerification(
        userId, receiptForLog(details), fingerprintToken(details.originalTransactionId), details.entitled
    );

    if (!details.entitled) {
        if (isRealMoney(details.environment)) MetricsCollector.recordPaymentFailure();
        // We have just learned the plan is over; do not wait for the notification.
        if (holdsIt && details.ended && !await endForApple(userId, details)) throw askAgainError();
        throw notRunningError(details);
    }

    const { subscription, ended, alreadyApplied, kept, previousPlan } =
        await activateForApplePurchase({ user, details, handedIn: true });
    if (ended) throw notRunningError(ended);

    let movedOn = false;
    try {
        movedOn = await releaseOtherHolders(details, userId);
    } catch (error) {
        // This user's plan is on. The other row is put right when Apple next says
        // anything about the subscription, or by the nightly job.
        console.error('[App Store] Could not release the previous holder of a subscription:', error?.message);
    }
    // While we were at it the subscription went to another account of theirs.
    if (movedOn) throw otherAccountError();

    // The user's own newer plan stays: say what their plan really is, not what the
    // purchase was, and that nothing was changed.
    const runningPlan = isEntitledNow(subscription) ? subscription.plan : 'free';
    res.status(200).json(new ApiResponse(200, await buildVerifyResponse({
        userId,
        subscription,
        plan: kept ? runningPlan : subscription.plan,
        message: kept
            ? 'Your current plan already covers this purchase, so nothing was changed.'
            : verifyMessage({ subscription, previousPlan, alreadyApplied }),
        // The receipt number of a first purchase IS Apple's id for the
        // subscription, which clients are not given. The app already has its own copy.
        paymentId: null,
        ignored: kept
    }), kept ? 'Purchase already covered' : 'Subscription activated successfully'));
});

/**
 * POST /api/v1/subscription/apple/sync
 *
 * Re-reads the caller's CURRENT App Store subscription from Apple and makes the
 * row match, for example after a visit to Apple's subscription settings. Takes
 * nothing from the body: it can neither be pointed at somebody else's purchase
 * nor activate a new one (that is what verify is for).
 */
export const syncAppleSubscription = asyncHandler(async (req, res) => {
    const userId = String(req.user._id);
    requireAppStore();

    // Looked up whatever its status: a row that was switched off by mistake is
    // exactly what a sync should be able to put right.
    const subscription = await Subscription.findOne({ userId });
    if (!subscription || subscription.source !== 'app_store' || !subscription.appleOriginalTransactionId) {
        return res.status(200).json(
            new ApiResponse(200, { reconciled: false }, 'No App Store subscription to sync')
        );
    }

    const result = await fromApple(userId, () => reconcileAppleSubscription({
        originalTransactionId: subscription.appleOriginalTransactionId,
        environment: subscription.appleEnvironment
    }));

    return res.status(200).json(
        new ApiResponse(200, { reconciled: Boolean(result?.reconciled) }, 'Subscription synced with the App Store')
    );
});

/**
 * What anybody can post to the notification address must not push real payment errors
 * out of the log file. So what could not be verified gets one line a minute, which
 * says how many there were.
 */
const unverified = { count: 0, notedAt: 0 };
const noteUnverified = (error) => {
    unverified.count += 1;
    if (Date.now() - unverified.notedAt < 60000) return;
    ErrorLogger.logPaymentGatewayError('app-store-notification', null, new Error(
        `${unverified.count} notification(s) could not be verified. The last one: ${error?.message}`
    ));
    Object.assign(unverified, { count: 0, notedAt: Date.now() });
};

/**
 * Apple's servers can be a moment behind their own messages. [transaction] came with a
 * message that says it was refunded, and Apple's answer about it does not. Nothing
 * could be taken back on that answer, so the message has to come once more: thrown, it
 * is answered with a 500 and Apple repeats it an hour later.
 */
const refundNotKnownYet = (transaction) =>
    new Error(`Apple refunded ${transaction.productId}, and its own answer does not say so yet. It will be asked again.`);

/** Notifications about a one-time item that can change what it gave. */
const REFUND_NOTICES = new Set(['REFUND', 'REVOKE', 'REFUND_REVERSED']);

/**
 * POST /api/v1/subscription/apple/notification   { signedPayload }
 *
 * App Store Server Notifications, Version 2. Apple allows one address per app, so
 * this one receives everything: plans, and refunds of ads, listings and Plus.
 *
 * Public, and mounted before the JWT middleware: Apple has no user session. The
 * signature is the authentication, and it covers the whole message.
 *
 * As with Google Play, the notification type does not decide anything. It is a
 * nudge to ask Apple what is true now, so duplicates, late arrivals and types
 * that do not exist yet all do no harm.
 *
 * The status code matters here. Apple repeats a notification up to five times
 * over the following days unless it is answered with a 2xx:
 *   200  done, or a message nothing can ever be done with
 *   400  not a message at all, or far longer than one (MAX_SIGNED_LENGTH)
 *   403  not signed by Apple for this app
 *   500  our own temporary failure (Apple or the database did not answer): repeat it
 */
export const appStoreNotification = asyncHandler(async (req, res) => {
    const { signedPayload } = req.body || {};
    if (!isSignedText(signedPayload)) return res.status(400).json({ success: false });
    requireAppStore();
    const done = () => res.status(200).json({ success: true });

    let notification;
    let environment;
    try {
        ({ notification, environment } = await appStore.verifyNotification(signedPayload));
    } catch (error) {
        noteUnverified(error);
        if (error?.wrongAppId) alertWrongAppId();
        return res.status(error?.temporary ? 500 : 403).json({ success: false });
    }

    const type = notification?.notificationType;
    if (type === 'TEST') {
        console.log(`[App Store] Test notification received (${environment})`);
        return done();
    }

    // Some types carry no purchase at all (a summary, a token report).
    const signedTransactionInfo = notification?.data?.signedTransactionInfo;
    if (!signedTransactionInfo) return done();

    try {
        const transaction = await appStore.readTransaction(signedTransactionInfo, environment);
        const saysRefunded = (type === 'REFUND' || type === 'REVOKE') && Boolean(transaction.revocationDate);

        if (APPLE_PRODUCT_TO_PLAN[transaction.productId]) {
            await reconcileAppleSubscription({
                originalTransactionId: transaction.originalTransactionId,
                environment,
                transaction,
                saysRefunded
            });
        } else if (appleOneTimeItem(transaction.productId)) {
            // A purchase of one is confirmed by the app, which knows what it is
            // for. Only a refund, or one that was reversed, is acted on here.
            if (REFUND_NOTICES.has(type)) {
                const { settleAppleRefund } = await import('../platformPayments.controllers.js');
                const { known, refunded } = await settleAppleRefund({ transactionId: transaction.transactionId, environment });
                if (known && saysRefunded && !refunded) throw refundNotKnownYet(transaction);
            }
        } else {
            console.warn(`[App Store] Ignoring a ${type} notification for an unknown product: ${transaction.productId}`);
        }
    } catch (error) {
        ErrorLogger.logPaymentGatewayError('app-store-notification', null, error);
        // An answer we worded ourselves (two plans at once, a product we do not
        // know) will be the same next time. Anything else is worth repeating.
        if (error instanceof ApiError && error.statusCode < 500) return done();
        return res.status(500).json({ success: false });
    }

    return done();
});

/**
 * Re-reads one subscription from Apple and makes our records match it.
 *
 * Used by the notification handler, the sync endpoint and the nightly expiry job,
 * and safe to call from a reconciliation script.
 *
 * Whose is it? The account Apple signed into the current transaction, and if that
 * names nobody, the account whose row follows this subscription. In almost every
 * case the two are the same. They differ when the subscription has moved to
 * another account of the same person, and then the row must not be renewed on
 * money that now pays for somebody else's plan.
 *
 * [transaction] is the signed one that a notification carried, if there was one: an
 * answer from before it is not taken for an answer (askAppleAbout), and neither is one
 * that does not know yet that it was refunded ([saysRefunded]).
 */
export const reconcileAppleSubscription = async ({ originalTransactionId, environment, transaction = null, saysRefunded = false }) => {
    const details = await askAppleAbout({ originalTransactionId, environment }, transaction);
    // A refund of an earlier period says nothing about the one that runs now.
    if (saysRefunded && details.state !== 'revoked' && details.transactionId === String(transaction.transactionId)) {
        throw refundNotKnownYet(transaction);
    }

    const rows = await Subscription.find({ appleOriginalTransactionId: details.originalTransactionId });
    const holder = rows.reduce((best, row) => (best && !knowsBetter(knownByRow(row), knownByRow(best)) ? best : row), null);
    const ownerId = details.ownerId || (holder ? String(holder.userId) : null);
    if (!ownerId) {
        // Nothing to attribute it to. If the buyer opens the app, its own verify
        // call says so to them and to us.
        console.warn(`[App Store] No account for a subscription (${details.state}, ${environment})`);
        return { reconciled: false };
    }
    const own = rows.find((row) => String(row.userId) === ownerId) || null;
    const allowed = isEnvironmentAllowed(details.environment, ownerId);

    try {
        await settleCarriedOver(ownerId, details);

        if (details.entitled && allowed) {
            const user = await User.findById(ownerId);
            if (!user) {
                console.warn(`[App Store] The account of a running subscription no longer exists (${environment})`);
                return { reconciled: false };
            }
            const { kept, ended } = await activateForApplePurchase({ user, details });
            return { reconciled: true, state: (ended || details).state, active: !kept && !ended };
        }

        // Over, or a test purchase this account may not use. Only the row that
        // follows THIS subscription is ended by it: one that has since moved to
        // the website or to Google Play stands on something else.
        if (details.ended || !allowed) {
            const over = await endForApple(ownerId, details);
            return { reconciled: true, state: details.state, active: !over };
        }

        // A state Apple added after this was written: change nothing on a guess.
        return { reconciled: true, state: details.state, active: isEntitledNow(own) };
    } finally {
        // Also when the new owner's purchase was refused: the previous holder has
        // lost it either way.
        await releaseOtherHolders(details, ownerId);
    }
};
