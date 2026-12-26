import {
    createCashfreeRefund,
    generateCashfreeRefundId,
    getCashfreeOrderStatus,
    getCashfreePayments,
    getCashfreeRefunds,
} from "../config/cashfree.config.js";
import { ApiError } from "./ApiError.js";
import { assertTransactionBelongsToOrder } from "./paymentVerification.utils.js";
import { settleGuestOrder } from "./guestCheckout.utils.js";
import { sendAdminAlert } from "./adminAlert.utils.js";
import { sendEmail } from "./sendEmail.js";
import { renderEmail, emailParagraph, emailDetails } from "./emailTemplate.js";
import Order from "../models/order.models.js";
import PaymentLink from "../models/paymentLink.models.js";
import EscrowWallet from "../models/escrowWallet.models.js";
import Notification from "../models/notification.models.js";
import Post from "../models/userPost.models.js";
import { User } from "../models/user.models.js";

// What happens to an order when Cashfree says how its payment went. Used by every
// checkout (online store, shareable link, chat), by the verify call as well as the
// webhook, so that they cannot come to differ.
//
// Money can arrive LATE. A UPI request stays open while the buyer finds their phone,
// and Cashfree moves even an EXPIRED order to PAID when an attempt that began in time
// succeeds. So "not paid" is only final when the order is closed at Cashfree, and a
// payment for an order we had given up on still counts: the order is completed once,
// or the money goes back once. It is never kept with nothing to show for it.

/** The only answers that mean this payment is over. Anything else may still be paid. */
const CLOSED_AT_CASHFREE = ['EXPIRED', 'TERMINATED', 'CANCELLED'];

const SETTLED = ['paid', 'held', 'released'];
const isSettled = (order) => SETTLED.includes(order?.paymentStatus);

const LIVE_REFUND = (refund) => !['CANCELLED', 'FAILED'].includes(refund?.refund_status);

// The online store settles to 'paid', every other checkout to 'held' (escrow). Decided by
// the order and never by the route: all webhook addresses may be told about every payment.
// Store order numbers begin with CF-, the others with FN- (generateOrderNumber in both controllers).
const isStoreOrder = (order) => String(order.orderNumber).startsWith('CF-');

// How long a Cashfree checkout session stays payable (CF_SESSION_MINUTES in both controllers).
const SESSION_MS = 20 * 60 * 1000;

// After this long, whoever was completing an order (order.settlingSince) is taken to have
// died on the way, and the next webhook or verify call carries on.
const SETTLING_MS = 60 * 1000;

// A refund that Cashfree was asked for this long ago, without an answer.
const REFUND_ANSWER_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const age = (date) => Date.now() - new Date(date).getTime();

const WHY = {
    already_paid: 'You had already paid for this in another order, so this second payment was not needed.',
    listing_deleted: 'The seller removed this item before your payment arrived, so your order was not placed.',
    out_of_stock: 'This item went out of stock before your payment arrived, so your order was not placed.',
};

/** Paid after its checkout had closed. Until then a buyer may simply have been slow. */
const isLate = (order) => order.paymentStatus === 'failed' || age(order.createdAt) > SESSION_MS;

// The same, asked of an order whose payment has been taken: it no longer says that it was failed.
const LATE = 'payment_arrived_late';
const arrivedLate = (order) =>
    order.paymentReceivedAt - order.createdAt > SESSION_MS || order.statusHistory.some(({ status }) => status === LATE);

const rupees = (amount) => `₹${Number(amount).toFixed(2)}`;

// Both clients read this text: the website looks for `Status: <WORD>` to tell a payment
// that is over from one that may still arrive, and the Android app looks for
// "payment not completed" before it lets go of an order. Keep both.
const notCompleted = (status, more = '') =>
    new ApiError(400, `Payment not completed. Status: ${status || 'unknown'}${more ? `. ${more}` : ''}`);

/**
 * For a verify call when Cashfree does not say PAID. Always throws.
 *
 * The order is only failed when Cashfree has closed it, and only while it is still
 * pending: a webhook may have completed it since [order] was read.
 */
const refuseUnpaidOrder = async (order, cfOrder) => {
    const status = cfOrder?.order_status;
    if (CLOSED_AT_CASHFREE.includes(status)) {
        await Order.updateOne(
            { _id: order._id, paymentStatus: 'pending' },
            {
                $set: { paymentStatus: 'failed', orderStatus: 'payment_pending' },
                $push: { statusHistory: { status: 'payment_pending - failed', timestamp: new Date(), note: `Cashfree: ${status}` } },
            }
        );
    }
    throw notCompleted(status);
};

/**
 * An order we had given up on may have been refunded by hand in the meantime, and
 * Cashfree goes on calling a refunded order PAID. Completing it then would have the
 * seller ship something nobody has paid for. Throws when Cashfree does not answer.
 */
const wasRefundedByHand = async (order) =>
    isLate(order) && ((await getCashfreeRefunds(order.cashfreeOrderId)) || []).some(LIVE_REFUND);

/** Throws for an order whose money went back, or is on its way back, to the buyer. */
const assertNotRefunded = (order) => {
    const reason = order?.autoRefund?.status ? order.autoRefund.reason : null;
    if (reason) {
        throw notCompleted('CANCELLED',
            `${WHY[reason] || 'Your order could not be placed.'} Your ${rupees(order.amount)} is being refunded to the method you ` +
            'paid with, which normally takes 5-7 business days.');
    }
    // A guest order that could not be given a buyer has its own explanation
    // (describeGuestAccount), which the success page shows.
    if (order?.paymentStatus === 'refunded' && !order.guestSettlement?.status) {
        throw notCompleted('CANCELLED', 'This payment has been refunded.');
    }
};

// The ledger is NOT idempotent: every call adds the money again. Only the one
// execution that moved the order to settled may get here, or the one that [resumes]
// after it, which looks first.
const recordEscrow = async (order, { resumes }) => {
    try {
        if (resumes && await EscrowWallet.exists({ isSystemWallet: true, 'transactions.orderId': order._id })) return;
        const wallet = await EscrowWallet.getWallet();
        if (order.paymentStatus === 'paid') {
            await wallet.creditPayment(order, order.amount, `Store payment for order ${order.orderNumber}`);
        } else {
            await wallet.holdFunds(order, order.amount, `Payment for order ${order.orderNumber}`);
        }
    } catch (error) {
        // The buyer has paid and the order says so. Without this entry an admin can
        // neither release nor refund it, so a person has to hear about it.
        console.error(`[payments] No escrow entry for order ${order.orderNumber}:`, error);
        alertAdmin(order, 'Its payment arrived, but it could not be written to the escrow balance. Add it before releasing or refunding this order.');
    }
};

const alertAdmin = (order, problem) => {
    sendAdminAlert({
        subject: `[Action required] Payment for order ${order.orderNumber}`,
        title: 'A payment needs a person',
        intro: problem,
        details: [
            ['Order number', order.orderNumber],
            ['Order id', order._id],
            ['Cashfree order', order.cashfreeOrderId],
            ['Amount', rupees(order.amount)],
        ],
    }).catch(() => {});
};

/**
 * Did this buyer already get this in another order? Somebody who sees "not confirmed"
 * pays again, and then both payments arrive.
 *
 * A chat link sells one thing once, and a shareable link does not sell the same thing
 * twice to one buyer (its checkout refuses that too). The online store does allow
 * buying again, after the first order has been paid. So there only an order counts that
 * was started after this one, or paid while this one was open: the buyer started over.
 */
const paidInAnotherOrder = async (order) => {
    if (!order.buyerId) return false; // two orders of one guest: settleGuestOrder refunds the second
    let same;
    if (order.paymentStatus === 'paid') {
        same = {
            postId: order.postId,
            paymentStatus: { $in: SETTLED },
            $or: [{ createdAt: { $gt: order.createdAt } }, { paymentReceivedAt: { $gt: order.createdAt } }],
        };
    } else if (order.isShareableOrder) {
        same = { postId: order.postId, amount: order.amount, paymentStatus: { $in: ['held', 'released'] } };
    } else if (order.paymentLinkId) {
        same = { paymentLinkId: order.paymentLinkId, paymentStatus: { $in: ['held', 'released'] } };
    } else {
        return false;
    }

    const others = await Order.find({ ...same, _id: { $ne: order._id }, buyerId: order.buyerId })
        .select('paymentReceivedAt autoRefund settlingSince')
        .lean();

    // When both arrive in the same moment each sees the other, still undecided. The later
    // one is the extra one, so that exactly one of the two goes back. (Both times are the
    // database's, so two servers whose clocks differ agree.)
    const mine = order.paymentReceivedAt.getTime();
    return others.some((other) => {
        if (other.autoRefund?.status) return false;
        if (!other.settlingSince) return true;
        const theirs = other.paymentReceivedAt?.getTime() ?? 0;
        return theirs < mine || (theirs === mine && String(other._id) < String(order._id));
    });
};

/** Why this paid order should be refunded and not delivered, or null. */
const reasonToRefund = async (order) => {
    try {
        if (await paidInAnotherOrder(order)) return 'already_paid';
        // A payment made in time is honoured as it always was. After that the listing
        // may be gone: only an order that is already paid keeps it from being deleted.
        if (!arrivedLate(order) || !order.postId) return null;
        const post = await Post.findById(order.postId).select('contentType customization.product.inStock').lean();
        if (!post) return 'listing_deleted';
        if (post.contentType === 'product' && post.customization?.product?.inStock === false) return 'out_of_stock';
    } catch (error) {
        // Not knowing is no reason to send the money back.
        console.error(`[payments] Could not check order ${order.orderNumber} before completing it:`, error?.message);
    }
    return null;
};

const tellBuyerAboutRefund = async (order) => {
    const why = WHY[order.autoRefund?.reason] || 'Your order could not be placed.';
    const item = order.productDetails?.name || 'your order';
    const amount = rupees(order.amount);
    try {
        if (order.buyerId) {
            await Notification.create({
                receiverId: order.buyerId,
                type: 'order',
                orderId: order._id,
                message: `Your ${amount} for "${item}" is being refunded. ${why}`,
            });
        }
        const email = order.buyerId
            ? (await User.findById(order.buyerId).select('email').lean())?.email
            : order.buyerDetails?.email;
        if (!email) return;
        const title = 'We are refunding your payment';
        const when = 'Refunds normally reach your account within 5-7 business days.';
        await sendEmail({
            to: email,
            subject: `Refund for order #${order.orderNumber} - FinderNate`,
            html: renderEmail({
                title,
                preheader: `${amount} is on its way back to you.`,
                bodyHtml: emailParagraph(why, { topGap: 0 })
                    + emailDetails([['Refund', amount], ['Order', `#${order.orderNumber}`], ['Item', item]])
                    + emailParagraph(when, { muted: true }),
            }),
            text: [title, '', why, '', `Refund: ${amount}`, `Order: #${order.orderNumber}`, `Item: ${item}`, '', when].join('\n'),
        });
    } catch (error) {
        console.error(`[payments] Could not tell the buyer about the refund of order ${order.orderNumber}:`, error?.message);
    }
};

/**
 * Sends the money of an order back that is marked for it. Safe to call again: leaving
 * 'auto_refund_pending' is one conditional update, so only one execution asks Cashfree,
 * and the refund id is stored before that, so a person can look it up if we never hear
 * the answer. Never throws.
 */
const refundMarkedOrder = async (orderId) => {
    let order = null;
    try {
        const refundId = generateCashfreeRefundId();
        order = await Order.findOneAndUpdate(
            { _id: orderId, paymentStatus: { $in: ['paid', 'held'] }, 'autoRefund.status': 'auto_refund_pending' },
            { $set: { refundId, 'autoRefund.status': 'auto_refund_in_progress', 'autoRefund.refundId': refundId, 'autoRefund.startedAt': new Date() } },
            { new: true }
        );
        if (!order) return;

        const refund = await createCashfreeRefund(order.cashfreeOrderId, refundId, order.amount, `Automatic refund - order ${order.orderNumber}`);
        const refundStatus = refund?.refund_status;
        // PENDING: Cashfree has accepted it and will pay it out.
        if (!['SUCCESS', 'PENDING'].includes(refundStatus)) throw new Error(`Cashfree answered ${refundStatus}`);

        const now = new Date();
        const { modifiedCount } = await Order.updateOne(
            { _id: order._id, 'autoRefund.status': 'auto_refund_in_progress' },
            {
                $set: {
                    paymentStatus: 'refunded', orderStatus: 'refunded',
                    'autoRefund.status': 'auto_refunded', 'autoRefund.refundStatus': refundStatus, 'autoRefund.refundedAt': now,
                },
                $push: { statusHistory: { status: 'refunded - refunded', timestamp: now, note: `Refunded automatically: ${order.autoRefund.reason}` } },
            }
        );
        // An admin was faster, and wrote it to the ledger as well.
        if (!modifiedCount) {
            await tellBuyerAboutRefund(order);
            return;
        }
    } catch (error) {
        console.error(`[payments] MANUAL REFUND REQUIRED for order ${order?.orderNumber || orderId}:`, error?.message);
        if (!order) return;
        await Order.updateOne(
            { _id: order._id, 'autoRefund.status': 'auto_refund_in_progress' },
            { $set: { 'autoRefund.status': 'refund_failed_admin_review', 'autoRefund.flaggedAt': new Date() } }
        ).catch(() => {});
        alertAdmin(order,
            `The buyer has to get this money back (${order.autoRefund.reason}), and the automatic refund did not go through: ${error?.message}. ` +
            `Refund this order from the admin escrow screen: it sends the full amount, and first looks whether Cashfree has a refund already (${order.refundId}).`);
        return;
    }

    // The money is on its way back whatever happens below.
    try {
        const wallet = await EscrowWallet.getWallet();
        await wallet.refundFunds(order, order.amount, `Automatic refund - order ${order.orderNumber}`);
    } catch (error) {
        console.error(`[payments] The refund of order ${order.orderNumber} is not in the escrow balance:`, error?.message);
        alertAdmin(order, 'It was refunded automatically, but the refund could not be written to the escrow balance.');
    }
    await tellBuyerAboutRefund(order);
};

/**
 * Decides about an order that has just been paid, and does it: complete it, or send the
 * money back when it can no longer be delivered. Until this is done the order carries
 * settlingSince, which keeps other webhooks and verify calls from acting on half of it.
 */
const carryOut = async (order, { resumes = false } = {}) => {
    // Once the seller has begun to deal with the order it is only finished, never taken back.
    const reason = order.orderStatus === 'payment_received' ? await reasonToRefund(order) : null;
    if (reason) {
        // Written to the ledger first, so that the refund has an entry to undo and an
        // admin can still act on it if Cashfree refuses. Cancelled, so that the seller
        // does not ship it in the meantime.
        await recordEscrow(order, { resumes });
        await Order.updateOne(
            { _id: order._id },
            {
                $set: { orderStatus: 'cancelled', autoRefund: { status: 'auto_refund_pending', reason, detectedAt: new Date() } },
                $unset: { settlingSince: '' },
            }
        );
        await refundMarkedOrder(order._id);
        return;
    }

    // For a guest this creates the account, and refunds the order if that is not
    // possible. The order of its steps matters: see settleGuestOrder.
    await settleGuestOrder(order, () => recordEscrow(order, { resumes }));
    await PaymentLink.findByIdAndUpdate(order.paymentLinkId, { status: 'paid', paidAt: order.paymentReceivedAt });
    await Order.updateOne({ _id: order._id }, { $unset: { settlingSince: '' } });
};

/**
 * Takes the payment of an order. One conditional update decides who does, so of all the
 * webhooks and verify calls for a payment exactly one gets past it. It accepts an order
 * marked failed as well as a pending one. A refunded order is neither, and stays refunded.
 *
 * Resolves to true for the one execution that did it.
 */
const settlePaidOrder = async (order, { cfPaymentId }) => {
    const paymentStatus = isStoreOrder(order) ? 'paid' : 'held';
    const claim = (from, more = {}) => Order.findOneAndUpdate(
        { _id: order._id, paymentStatus: from },
        {
            $set: { cashfreePaymentId: cfPaymentId || null, paymentStatus, orderStatus: 'payment_received' },
            $currentDate: { paymentReceivedAt: true, settlingSince: true },
            ...more,
        },
        { new: true }
    );

    const settled = await claim('pending') || await claim('failed', {
        $push: { statusHistory: { status: LATE, timestamp: new Date(), note: 'The payment arrived after the order had been marked failed.' } },
    });
    if (!settled) return false;

    await carryOut(settled);
    return true;
};

/** Cashfree was asked for this refund and the answer never came, because the server stopped. */
const flagUnansweredRefund = async (order) => {
    for (const field of ['autoRefund', 'guestSettlement']) {
        const { status, startedAt } = order[field] || {};
        if (status !== 'auto_refund_in_progress' || age(startedAt) < REFUND_ANSWER_MS) continue;
        const { modifiedCount } = await Order.updateOne(
            { _id: order._id, [`${field}.status`]: 'auto_refund_in_progress' },
            { $set: { [`${field}.status`]: 'refund_failed_admin_review', [`${field}.flaggedAt`]: new Date() } }
        );
        if (modifiedCount) {
            alertAdmin(order,
                `An automatic refund was started and we never heard whether it went through. Refund this order from the admin escrow screen: ` +
                `it first looks whether Cashfree has a refund already (${order.refundId}).`);
        }
    }
};

/**
 * For an order whose payment somebody else has taken, or took before. Waits for them if
 * they are still at it, carries on if they stopped half way, and retries a step that
 * failed. Resolves to the order as it is then.
 */
const finishSettledOrder = async (order) => {
    let current = await Order.findById(order._id);
    // A guest order that is being refunded can already be answered for.
    const busy = () => isSettled(current) && current.settlingSince && age(current.settlingSince) < SETTLING_MS;
    for (let i = 0; i < 40 && busy() && !current.guestSettlement?.status; i += 1) {
        await sleep(100);
        current = await Order.findById(order._id);
    }
    if (!isSettled(current) || busy()) return current;

    if (current.settlingSince) {
        const mine = await Order.findOneAndUpdate(
            { _id: order._id, settlingSince: current.settlingSince, paymentStatus: { $in: ['paid', 'held'] } },
            { $currentDate: { settlingSince: true } },
            { new: true }
        );
        if (mine) await carryOut(mine, { resumes: true });
    } else {
        await flagUnansweredRefund(current);
        const guestRefund = current.guestSettlement?.status;
        if (current.autoRefund?.status) await refundMarkedOrder(current._id);
        // Not once Cashfree has been asked to refund it: a buyer must not be given the order as well.
        else if (!guestRefund || guestRefund === 'auto_refund_pending') await settleGuestOrder(current);
    }
    return Order.findById(order._id);
};

/**
 * For a verify call: asks Cashfree and acts on the answer. Resolves to the order as it is
 * now, always paid (or a refunded guest order, which describeGuestAccount explains).
 * Throws when it is not paid, and when the money went back instead.
 *
 * [cashfreeOrderId] comes from the request body, on routes that are partly public. So it
 * has to be the transaction that was made for THIS order, before anything is done or even
 * told about it: without that, one genuine ₹1 payment could be quoted against any order,
 * and settle it for free.
 */
export const completeOrderFromVerify = async (order, cashfreeOrderId) => {
    if (!order.cashfreeOrderId || String(cashfreeOrderId) !== order.cashfreeOrderId) {
        throw new ApiError(400, 'This payment does not belong to this order.');
    }

    let done = false;
    if (['pending', 'failed'].includes(order.paymentStatus)) {
        let cfOrder;
        let refundedByHand;
        try {
            cfOrder = await getCashfreeOrderStatus(order.cashfreeOrderId);
            refundedByHand = cfOrder?.order_status === 'PAID' && await wasRefundedByHand(order);
        } catch {
            throw new ApiError(400, 'Failed to fetch order status from Cashfree');
        }
        assertTransactionBelongsToOrder(cfOrder, order);
        if (cfOrder.order_status !== 'PAID') await refuseUnpaidOrder(order, cfOrder);
        if (refundedByHand) throw notCompleted('CANCELLED', 'This payment has already been refunded.');

        let cfPaymentId = null;
        try {
            const payments = await getCashfreePayments(order.cashfreeOrderId);
            cfPaymentId = payments?.find?.((payment) => payment.payment_status === 'SUCCESS')?.cf_payment_id?.toString() || null;
        } catch { /* the order can do without it */ }

        done = await settlePaidOrder(order, { cfPaymentId });
    }

    const current = done ? await Order.findById(order._id) : await finishSettledOrder(order);
    assertNotRefunded(current);
    return current;
};

/**
 * For a webhook whose signature has been checked. Resolves to the order if it is completed
 * now, and to null if it is not: not paid, unknown, or the money went back. Throws when it
 * could not be finished, so that Cashfree sends the webhook again.
 *
 * Success is `payment.payment_status`. Cashfree's payload for this API version has no
 * `order_status`; the webhooks used to ask for one, and so ignored every payment.
 * https://www.cashfree.com/docs/api-reference/payments/previous/v2023-08-01/payments/webhooks
 */
export const completeOrderFromWebhook = async (payload) => {
    const { order: cfOrder, payment } = payload?.data || {};
    if (payment?.payment_status !== 'SUCCESS' || !cfOrder?.order_id) return null;

    const order = await Order.findOne({ cashfreeOrderId: String(cfOrder.order_id) });
    if (!order) return null; // a plan, an advert: they have their own webhooks

    let done = false;
    if (['pending', 'failed'].includes(order.paymentStatus)) {
        try {
            assertTransactionBelongsToOrder(cfOrder, order);
        } catch (error) {
            console.error(`[payments] Payment for order ${order.orderNumber} not accepted: ${error.message}`);
            alertAdmin(order, `Cashfree reports a payment of ${rupees(cfOrder.order_amount)} for this order. That is not its amount, so it was not completed.`);
            return null;
        }
        if (await wasRefundedByHand(order)) return null;
        done = await settlePaidOrder(order, { cfPaymentId: payment.cf_payment_id?.toString() });
    }

    const current = done ? await Order.findById(order._id) : await finishSettledOrder(order);
    if (!isSettled(current)) return null;
    // Not finished, by us or by somebody else. If the server stopped on the way, only
    // the next webhook will carry on or tell a person, and there is none after a 200.
    const refund = current.autoRefund?.status || current.guestSettlement?.status;
    if (current.settlingSince || ['auto_refund_pending', 'auto_refund_in_progress'].includes(refund)) {
        throw new ApiError(503, `Order ${current.orderNumber} is still being dealt with`);
    }
    // One whose refund did not go through still counts as paid, for the admin. It is
    // not an order to be delivered.
    return current.autoRefund?.status ? null : current;
};
