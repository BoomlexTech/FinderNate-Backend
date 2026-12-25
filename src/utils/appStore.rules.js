import { ApiError } from './ApiError.js';
import { APPLE_PRODUCT_TO_PLAN } from '../constants/appStoreProducts.js';

/**
 * Apple In-App Purchase rules, free of the network and the database so every
 * one of them can be tested on its own: whose purchase it is, what Apple's
 * answer means in our terms, which environments count, what was charged, and
 * how much time a refund takes back.
 */

// ─── Whose purchase is it? ───────────────────────────────────────────────────

const USER_ID = /^[0-9a-f]{24}$/;
const APP_ACCOUNT_TOKEN =
    /^f1de4a([0-9a-f]{2})-([0-9a-f]{4})-8([0-9a-f]{3})-a([0-9a-f]{3})-([0-9a-f]{12})$/;

/**
 * The buyer's user id as the UUID the app hands to StoreKit (`appAccountToken`),
 * which Apple then signs into every transaction.
 *
 * It has to be a UUID: StoreKit takes nothing else, and the app's purchase
 * plugin silently DROPS a value that is not one, so passing the 24-character id
 * itself would leave every purchase unbound. This packs the id into a valid
 * version-8 UUID, and appAccountTokenToUserId reads it back. The app has the
 * same function; the shared test vector is in test/unit/apple-rules.test.js.
 *
 * Null for anything that is not a user id.
 */
export const userIdToAppAccountToken = (userId) => {
    const id = String(userId ?? '').toLowerCase();
    if (!USER_ID.test(id)) return null;
    return `f1de4a${id.slice(0, 2)}-${id.slice(2, 6)}-8${id.slice(6, 9)}-a${id.slice(9, 12)}-${id.slice(12)}`;
};

/**
 * The user id inside an appAccountToken, or null when the token is missing or is
 * not one of ours (a UUID without our prefix, the version 8 or the variant a).
 * Case does not matter: StoreKit writes UUIDs in capitals, Apple's server does not.
 */
export const appAccountTokenToUserId = (token) => {
    const parts = APP_ACCOUNT_TOKEN.exec(String(token ?? '').toLowerCase());
    return parts ? parts.slice(1).join('') : null;
};

/**
 * Does this purchase belong to [userId]? 'mine' | 'someone_else' | 'nobody'
 *
 * [ownerIds] are the owners read from every signed copy of the purchase at hand
 * (what the app posted, and what Apple answered when asked). One of them naming
 * another account is enough to refuse. None of them naming anybody is refused
 * too, with one narrow exception, [alreadyHeld]: this account's own row already
 * follows this very subscription, so an earlier transaction of it carried the
 * account's token. A plan changed in the iPhone's Settings instead of the app
 * can come back without one, and it is still that user's plan.
 */
export const applePurchaseOwner = ({ ownerIds, userId, alreadyHeld = false }) => {
    const known = ownerIds.filter(Boolean).map(String);
    if (known.some((ownerId) => ownerId !== String(userId))) return 'someone_else';
    return known.length > 0 || alreadyHeld ? 'mine' : 'nobody';
};

// ─── What we are sent ────────────────────────────────────────────────────────

/**
 * The longest signed text that is looked at. A transaction is about 6,000
 * characters and a whole notification about 20,000.
 *
 * Apple's library takes a message apart, certificates included, before it can say
 * that nobody signed it. That is slow work on the one thread everything runs on, the
 * notification address is open to everybody, and a request may be 10 MB. So anything
 * longer than this is refused before anybody looks at it.
 */
export const MAX_SIGNED_LENGTH = 100 * 1024;

/** Could this be something Apple signed? Nothing is said about whether it was. */
export const isSignedText = (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_SIGNED_LENGTH;

// ─── When the App Store could not be asked ───────────────────────────────────

/**
 * Something went wrong while checking a purchase with Apple.
 *
 * `temporary` is the whole point of this class. A temporary failure (Apple or
 * our own set-up did not answer) must never look like "this purchase is no
 * good": the app finishes a purchase it is told is no good, and Apple does not
 * hand a finished consumable back. The person would have paid for nothing.
 *
 * `wrongAppId`: Apple signed it for our bundle id but for another app number, so our
 * own setting (APPLE_APP_ID) is most likely wrong. See createAppStoreVerifier.
 *
 * The message goes to logs, so it must never contain a signed transaction.
 */
export class AppStoreError extends Error {
    constructor(message, { temporary = false, wrongAppId = false } = {}) {
        super(message);
        this.name = 'AppStoreError';
        this.temporary = temporary;
        this.wrongAppId = wrongAppId;
    }
}

/**
 * The answer for a purchase that could not be checked: 502 (try again) when the
 * failure is temporary, 400 when the signature itself is no good.
 * `errors` is an OBJECT on purpose, see buildPostLimitError in planLimits.js.
 */
export const appStoreApiError = (error) => {
    if (error instanceof ApiError) return error;
    if (error?.name === 'AppStoreError' && !error.temporary) {
        return new ApiError(400, 'This purchase could not be verified with the App Store', { errorCode: 'APPLE_NOT_VERIFIED' });
    }
    return new ApiError(
        502,
        'We could not reach the App Store to confirm this purchase. It is safe, and will be confirmed as soon as we can.',
        { errorCode: 'APPLE_UNREACHABLE' }
    );
};

// ─── Apple's answer, in our terms ────────────────────────────────────────────

/** `status` in Apple's "Get All Subscription Statuses". */
const APPLE_STATUS = Object.freeze({
    1: 'active',
    2: 'expired',
    3: 'billing_retry',
    4: 'grace',
    5: 'revoked'
});

/** The plan runs, and the money for it is there or still expected. */
const ENTITLED_STATES = new Set(['active', 'grace']);

/**
 * The plan is over. `billing_retry` is in here: the payment failed and there is
 * no grace period, so nothing is paid for. Apple goes on trying the card for up
 * to 60 days, and if one of those tries works the plan comes back by itself.
 */
const ENDED_STATES = new Set(['expired', 'billing_retry', 'revoked']);

const fromMillis = (ms) => (Number.isFinite(ms) ? new Date(ms) : null);

/**
 * When a period was bought. A renewal charged early is dated from the start of its
 * period. Taken as it is, that date would lie AFTER an upgrade the user buys an hour
 * later, and the upgrade would look like the older of the two. Nothing in an answer
 * can have been bought after Apple signed it, so that is the limit.
 */
const boughtAt = ({ purchaseDate, signedDate }, now) => {
    const date = fromMillis(purchaseDate);
    const signedAt = fromMillis(signedDate) || now;
    return date && date > signedAt ? signedAt : date;
};

/**
 * Is Apple's answer ([details]) about an EARLIER period of the subscription than
 * [held], a transaction of it that we hold and that Apple signed too? Apple's servers
 * can be a moment behind their own App Store, and then "expired" is not news about the
 * purchase somebody has just made. A purchase that is over or refunded itself says
 * nothing about what Apple should know by now.
 */
export const answerIsBehind = (details, held, now = new Date()) =>
    Boolean(held) &&
    String(held.transactionId) !== details.transactionId &&
    !held.revocationDate &&
    Number(held.expiresDate) > now.getTime() &&
    boughtAt(held, now) > details.startDate;

/**
 * Everything we are willing to believe about a subscription, from the three
 * parts of Apple's answer: its status, its latest transaction and its renewal
 * info (both already verified and decoded). Throws ApiError on anything
 * unusable, but never one that says "no" for good: a product we do not know is a
 * 409 and a field Apple should have sent and did not is a 502.
 *
 *   state          active | grace | billing_retry | expired | revoked | unknown
 *   entitled       active or in Apple's billing grace period, and not refunded
 *   ended          the plan is over (see ENDED_STATES). An unknown state is
 *                  neither: nothing is given and nothing is taken away on it.
 *   endDate        the end of the paid period, or of the grace period while in it
 *   startDate      when the current period was bought. Each renewal and each
 *                  upgrade moves it forward, which is how an old answer is told
 *                  from a new one (placeApplePurchase).
 *   beginsAt       when the current period begins. Nearly always the same moment,
 *                  but Apple charges for the next period during the last day of
 *                  this one, and until that day is over the new period lies ahead.
 *   autoRenew      Apple will charge again
 *   retrying       the last payment failed and Apple is still trying to take it. The
 *                  plan is over, but if one of the tries works it is back and paid
 *   byItself       Apple charged for this period by itself (a renewal, or one of those
 *                  tries). False for a purchase that somebody has just made.
 *   renewalOff     Apple says, in so many words, that renewal is switched off.
 *                  Not the same as "autoRenew is false": that is also what a
 *                  missing renewal info reads as, and nobody may be told they
 *                  cancelled because a field was missing.
 *   pendingPlan    a downgrade Apple has booked for the end of the period
 *   transactionId  the receipt of the current period, and our replay key
 *   originalTransactionId   the subscription. It stays the same through every
 *                  renewal, upgrade and downgrade.
 *   ownerId        the account named by the transaction's appAccountToken
 */
export const readAppleSubscription = ({ status, transaction, renewal }, now = new Date()) => {
    // Apple signed it for our app, so it is a product of ours that this server does
    // not know yet, or not a plan. Real money either way: a 409 keeps it open.
    const productId = transaction?.productId;
    const plan = APPLE_PRODUCT_TO_PLAN[productId];
    if (!plan) throw new ApiError(409, `Unrecognised App Store product: ${productId}`, { errorCode: 'APPLE_WRONG_PRODUCT' });

    const { transactionId, originalTransactionId } = transaction;
    if (!transactionId || !originalTransactionId) {
        throw new ApiError(502, 'The App Store returned a subscription with no transaction id', { errorCode: 'APPLE_UNREACHABLE' });
    }
    const paidUntil = fromMillis(transaction.expiresDate);
    const beginsAt = fromMillis(transaction.purchaseDate);
    if (!paidUntil || !beginsAt) {
        throw new ApiError(502, 'The App Store returned a subscription with no usable dates', { errorCode: 'APPLE_UNREACHABLE' });
    }
    const startDate = boughtAt(transaction, now);

    // A refunded period entitles nobody, whatever the status next to it says.
    const state = transaction.revocationDate ? 'revoked' : (APPLE_STATUS[status] || 'unknown');
    const entitled = ENTITLED_STATES.has(state);
    const graceUntil = fromMillis(renewal?.gracePeriodExpiresDate);
    const endDate = state === 'grace' && graceUntil ? graceUntil : paidUntil;

    // Apple keeps the current product until the period ends and names the next
    // one here. Only a different plan we recognise is a change worth showing.
    const autoRenew = entitled && renewal?.autoRenewStatus === 1;
    const nextPlan = APPLE_PRODUCT_TO_PLAN[renewal?.autoRenewProductId] || null;

    return {
        plan,
        productId,
        state,
        entitled,
        ended: ENDED_STATES.has(state),
        startDate,
        beginsAt,
        endDate,
        autoRenew,
        renewalOff: renewal?.autoRenewStatus === 0,
        retrying: state === 'billing_retry' && renewal?.autoRenewStatus === 1,
        byItself: transaction.transactionReason
            ? transaction.transactionReason === 'RENEWAL'
            : String(transactionId) !== String(originalTransactionId),
        pendingPlan: autoRenew && nextPlan && nextPlan !== plan ? nextPlan : null,
        transactionId: String(transactionId),
        originalTransactionId: String(originalTransactionId),
        environment: transaction.environment,
        ownerId: appAccountTokenToUserId(transaction.appAccountToken),
        ...appleCharge(transaction)
    };
};

/**
 * What Apple charged: `price` is in thousandths of the currency's unit (₹119.00
 * is 119000), tax included. `amount` is 0 when Apple did not say, because our
 * own rupee price would be a guess and this ends up on a receipt.
 */
export const appleCharge = (transaction) => ({
    amount: Number.isFinite(transaction?.price) ? transaction.price / 1000 : 0,
    currency: transaction?.currency || null
});

// ─── Test money ──────────────────────────────────────────────────────────────

/**
 * May [userId] use purchases made in Apple's sandbox, where nobody pays?
 *
 * TestFlight and App Review both buy there, against this same production
 * server, so the default is `all`: with `off` the app would be rejected for a
 * purchase that does nothing. `testers` limits it to the listed accounts.
 * A mode we do not know is treated as `off`; the config module says so once.
 */
export const sandboxAccepts = ({ mode, testers }, userId) => {
    if (mode === 'all') return true;
    if (mode === 'testers') return testers.includes(String(userId));
    return false;
};

/** Real money? Only these purchases belong in revenue figures. */
export const isRealMoney = (environment) => environment === 'Production';

// ─── Refunds of one-time items ───────────────────────────────────────────────

const PLUS_MS = 30 * 24 * 60 * 60 * 1000;

const millisBetween = (from, to) => Math.max(0, new Date(to).getTime() - new Date(from).getTime());

/**
 * How much of a running ad or listing is still unused at [now], in milliseconds.
 * An ad that has not started yet still has all of it; one that has run its
 * course has none, and there is nothing left for a refund to take back.
 */
export const unusedTime = ({ start, end }, now = new Date()) => {
    if (!end) return 0;
    const from = start && new Date(start) > now ? start : now;
    return millisBetween(from, end);
};

/**
 * Findernate Plus after a refund: 30 days off. `takenMs` is how much of that
 * the user really lost (nothing, if Plus had already run out), which is what
 * giveBackPlus adds again when Apple reverses the refund.
 */
export const takeBackPlus = (plusUntil, now = new Date()) => {
    if (!plusUntil) return { plusUntil: null, takenMs: 0 };
    const until = new Date(plusUntil).getTime();
    return {
        plusUntil: new Date(until - PLUS_MS),
        takenMs: Math.min(PLUS_MS, millisBetween(now, plusUntil))
    };
};

export const giveBackPlus = (plusUntil, takenMs, now = new Date()) => {
    const from = plusUntil && new Date(plusUntil) > now ? new Date(plusUntil) : now;
    return new Date(from.getTime() + (takenMs || 0));
};
