import { appStore, isAppStoreConfigured } from '../../config/appStore.config.js';
import { answerIsBehind, readAppleSubscription } from '../../utils/appStore.rules.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendAdminAlertOnce } from '../../utils/adminAlert.utils.js';
import { ErrorLogger } from '../../utils/monitoring.utils.js';
import {
    isPossiblyBillingAppleSubscription,
    isRenewingAppleSubscription,
    isTestPlan,
    refreshStoreFacts
} from './activation.js';

// ─────────────────────────────────────────────────────────────────────────────
// What Apple says about a subscription we already know.
//
// The counterparts of playRowStillRenews, playStillTrying and playConfirmsRenewal.
// They are in a file of their own because both stores need to ask about each other:
// a Play purchase must not go on top of a renewing App Store plan and the other way
// round, and googlePlay.js and appStore.js importing one another would tie a
// knot.
// ─────────────────────────────────────────────────────────────────────────────

/** Side effects the tests replace. */
export const appStoreDeps = { sendAdminAlertOnce };

// Now, and later than every call before: two questions asked within the same
// millisecond still have an order.
let lastAskedAt = 0;
const askingNow = () => {
    lastAskedAt = Math.max(Date.now(), lastAskedAt + 1);
    return new Date(lastAskedAt);
};

/**
 * Asks Apple, now, and reads the answer in our terms (readAppleSubscription), with
 * `askedAt`: when two answers about the same period disagree, the one that was asked
 * for later counts, whichever of them is written last.
 *
 * [held] is a transaction of this subscription that we hold, signed by Apple: what the
 * app handed in, or what a notification carried. An answer from before it
 * (answerIsBehind) is no answer. It is reported like no answer at all, so that the app
 * keeps the purchase open and Apple repeats the notification.
 */
export const askAppleAbout = async ({ originalTransactionId, environment }, held = null) => {
    const askedAt = askingNow();
    const details = readAppleSubscription(await appStore.getSubscription(originalTransactionId, environment || 'Production'));
    if (answerIsBehind(details, held)) {
        console.warn(`[App Store] Apple's answer (${details.state}) is from before a purchase we hold. It has to be asked again.`);
        throw new ApiError(
            502,
            'The App Store has not caught up with this purchase yet. It is safe, and will be confirmed as soon as we can.',
            { errorCode: 'APPLE_UNREACHABLE' }
        );
    }
    return { ...details, askedAt };
};

/**
 * Brings the facts Apple owns (renewal on or off, the end date, a downgrade that
 * is booked) up to date on a row that already follows this subscription and is on
 * this very period of it. See refreshStoreFacts for `decidedOn`.
 */
export const refreshAppleFacts = (subscription, details) =>
    refreshStoreFacts(subscription, {
        autoRenew: details.autoRenew,
        endDate: details.endDate,
        pendingPlan: details.pendingPlan,
        cancelled: details.renewalOff,
        appleAskedAt: details.askedAt
    }, { decidedOn: subscription });

/**
 * Apple has already charged for the next period, on a LOWER plan ([details]), but
 * the period of the higher one is paid for and not over yet. Keeps the plan and
 * its receipt, and books the change for the day the new period begins. The end
 * date moves already, so that the user is not without a plan between that moment
 * and whoever makes the change: the app's next call, or the nightly job.
 */
export const holdUntilItBegins = (subscription, details) =>
    refreshStoreFacts(subscription, {
        autoRenew: details.autoRenew,
        endDate: details.endDate,
        pendingPlan: details.plan,
        // The date they were told when they asked for the change, if they were.
        pendingPlanAt: (subscription.pendingPlan === details.plan && subscription.pendingPlanAt) || details.beginsAt,
        // Not said here: "your plan stays until..." would name the wrong plan's date.
        cancelled: false,
        appleAskedAt: details.askedAt
    }, { decidedOn: subscription });

/** Corrects our copy while we are here. Best effort, and only for the period the row is on. */
const correctRow = async (subscription, details) => {
    // A different receipt means a renewal or a plan change we have not recorded
    // yet. That is an activation, not a refresh, and it has its own path.
    if (!details.entitled || details.transactionId !== subscription.paymentId || details.plan !== subscription.plan) return;
    try {
        await refreshAppleFacts(subscription, details);
    } catch (error) {
        console.warn('[App Store] Could not refresh a stale subscription row:', error?.message);
    }
};

/**
 * What Apple says about the plan on [subscription], or null when it cannot be asked.
 */
const askAboutRow = async (subscription) => {
    try {
        return await askAppleAbout({
            originalTransactionId: subscription.appleOriginalTransactionId,
            environment: subscription.appleEnvironment
        });
    } catch (error) {
        ErrorLogger.logPaymentGatewayError(String(subscription.userId), null, error);
        return null;
    }
};

/**
 * Will the App Store plan on [subscription] really bill again? Asks Apple rather
 * than trusting our copy, for the reasons given at playRowStillRenews: somebody
 * who has just turned renewal off must not be told to turn it off.
 *
 * When Apple cannot be asked, only a row that is entitled right now is believed
 * to be renewing. A test plan renews too, but nobody pays for it: it never stands in
 * the way of somebody who wants to.
 */
export const appleRowStillRenews = async (subscription) => {
    if (!isPossiblyBillingAppleSubscription(subscription) || isTestPlan(subscription)) return false;
    const storedSaysRenewing = isRenewingAppleSubscription(subscription);
    if (!isAppStoreConfigured()) return storedSaysRenewing;

    const details = await askAboutRow(subscription);
    if (!details) return storedSaysRenewing;

    if (details.entitled && details.autoRenew) return true;
    await correctRow(subscription, details);
    return false;
};

/**
 * How long after its end a plan can still come back by itself. Apple goes on trying
 * a payment that failed for up to 60 days, Google Play for up to 30 (and a plan can
 * be paused there); a little more, so that the last try counts.
 */
export const RETRY_WINDOW_MS = 62 * 24 * 60 * 60 * 1000;

/**
 * Is Apple still trying to take a payment for the plan that [subscription] USED to
 * have? On our side that plan is over. But if one of the tries works it is back and
 * has been paid for, so another plan sold in the meantime would be paid for twice.
 *
 * When Apple cannot be asked the answer is no: nobody is kept from buying because of
 * a plan that has already run out, on a guess. If it does come back, a human is told
 * (alertPaidBeside in appStore.js).
 */
export const appleStillTrying = async (subscription) => {
    if (subscription?.source !== 'app_store' || subscription.status === 'active') return false;
    if (!subscription.appleOriginalTransactionId || isTestPlan(subscription) || !isAppStoreConfigured()) return false;
    if (Date.now() - new Date(subscription.endDate).getTime() > RETRY_WINDOW_MS) return false;

    const details = await askAboutRow(subscription);
    // Or it has just worked, and we have not heard yet.
    return Boolean(details && (details.retrying || details.autoRenew));
};

/**
 * Does Apple say [subscription] (a row we store as NOT renewing) is renewing after
 * all? For the "your plan ends soon" reminder, see playConfirmsRenewal: true only
 * on Apple's word, and our copy is corrected on the spot.
 */
export const appleConfirmsRenewal = async (subscription) => {
    if (!subscription?.appleOriginalTransactionId || !isAppStoreConfigured()) return false;

    const details = await askAboutRow(subscription);
    if (!details?.entitled || !details.autoRenew) return false;

    await correctRow(subscription, details);
    return true;
};
