import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import axios from 'axios';
import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import socketManager from '../../src/config/socket.js';
// Loaded on the way otherwise, after the pretend database has been put in place.
import '../../src/models/business.models.js';
import '../../src/controllers/notification.controllers.js';

// A UPI payment can be approved minutes after the buyer came back to the site, and
// even after Cashfree closed the order. The money has been taken then, so the order
// is completed exactly once, or the money goes back exactly once.

const hex = (n) => n.toString(16).padStart(24, '64b7f0c2a1d3e4f5a6b70000');
const [BUYER, SELLER, POST, CHAT, LINK] = [1, 2, 3, 4, 5].map(hex);
const SECRET = 'test-secret';
const MINUTE = 60 * 1000;

let db;
let handlers;
let cashfree;      // what Cashfree says about each of its orders
let refunds;       // the refunds asked for
let refundAnswer;
const mails = [];

before(async () => {
    await offline();
    nodemailer.createTransport = () => ({ sendMail: async (mail) => { mails.push(mail); return { messageId: '1' }; } });
    Object.assign(process.env, {
        CASHFREE_APP_ID: 'test', CASHFREE_SECRET_KEY: SECRET, ADMIN_ALERT_EMAIL: 'admin@example.test',
        SMTP_HOST: 'x', SMTP_PORT: '587', SMTP_USER: 'x', SMTP_PASS: 'x', EMAIL_USER: 'x', EMAIL_PASS: 'x',
    });
    const chat = await import('../../src/controllers/payments.controllers.js');
    const store = await import('../../src/controllers/cashfree.payment.controller.js');
    const plans = await import('../../src/controllers/subscription/payment.js');
    const admin = await import('../../src/controllers/adminEscrow.controllers.js');
    handlers = { ...chat, ...store, ...plans, ...admin };
});

beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    db.User.add({ _id: BUYER, uid: 'buyer', username: 'buyer', fullName: 'Ravi', email: 'ravi@example.test', password: 'x' });
    db.User.add({ _id: SELLER, uid: 'shop', username: 'shop', fullName: 'Asha', email: 'shop@example.test', password: 'x', isBusinessProfile: true });
    db.Post.raw({ _id: new mongoose.Types.ObjectId(POST), userId: new mongoose.Types.ObjectId(SELLER), contentType: 'product', customization: { product: { inStock: true } } });
    db.PaymentLink.add({ _id: LINK, linkId: 'fnpay_1', sellerId: SELLER, postId: POST, amount: 499, status: 'active', productDetails: { name: 'Silk scarf', price: 499 } });

    cashfree = new Map();
    refunds = [];
    mails.length = 0;
    refundAnswer = async () => ({ refund_status: 'PENDING' });
    mock.method(axios, 'get', async (url) => {
        const [, id, part] = url.match(/\/orders\/([^/]+)(?:\/(\w+))?/);
        if (part === 'payments') return { data: [{ payment_status: 'SUCCESS', cf_payment_id: `pay-${id}` }] };
        if (part === 'refunds') return { data: cashfree.get(id)?.refunds || [] };
        const order = cashfree.get(id);
        if (!order) throw new Error('Cashfree did not answer');
        return { data: { order_id: id, order_amount: order.amount, order_status: order.status } };
    });
    mock.method(axios, 'post', async (url, body) => {
        if (!url.includes('/refunds')) throw new Error(`not expected: ${url}`);
        refunds.push({ order: url.match(/\/orders\/([^/]+)/)[1], ...body });
        return { data: await refundAnswer() };
    });
});
afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    mock.restoreAll();
});

// The checkouts. Each is confirmed by its own two handlers.
const CHECKOUTS = {
    link: { settled: 'held', verify: 'verifyPayment', webhook: 'chatCashfreeWebhook', fields: {} },
    shareable: { settled: 'held', verify: 'verifyPayment', webhook: 'chatCashfreeWebhook', fields: { isShareableOrder: true } },
    chat: { settled: 'held', verify: 'verifyCheckoutPayment', webhook: 'chatCashfreeWebhook', fields: { chatId: CHAT } },
    store: { settled: 'paid', verify: 'verifyOnlineStorePayment', webhook: 'cashfreeWebhook', fields: { isShareableOrder: true } },
};

let count = 0;
const placeOrder = (checkout, fields = {}, status = 'ACTIVE') => {
    count += 1;
    const cashfreeOrderId = `CF-${count}`;
    cashfree.set(cashfreeOrderId, { status, amount: 499 });
    const { minutesAgo = 5, ...rest } = fields;
    const at = new Date(Date.now() - minutesAgo * MINUTE);
    return db.Order.add({
        orderNumber: `${checkout === 'store' ? 'CF' : 'FN'}-${count}`, buyerId: BUYER, sellerId: SELLER, postId: POST, paymentLinkId: LINK, cashfreeOrderId,
        amount: 499, sellerAmount: 480, productDetails: { name: 'Silk scarf', price: 430 }, orderStatus: 'payment_pending', paymentStatus: 'pending',
        createdAt: at, updatedAt: at, ...CHECKOUTS[checkout].fields, ...rest,
    });
};
const stored = (order) => db.Order.one({ _id: order._id });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (what) => { for (let i = 0; i < 1000 && !what(); i += 1) await sleep(1); };
const empty = (...names) => { refunds.length = 0; for (const name of names) db[name].rows.length = 0; };
/** Told to a person. The alert goes out after the answer. */
const alerts = async () => { await sleep(10); return mails.filter((mail) => String(mail.to).includes('admin@')); };
/** Something else than the usual answer of Cashfree, for one kind of question. */
const answering = (path, answer) => {
    const usual = axios.get;
    mock.method(axios, 'get', async (url, ...rest) => (url.endsWith(path) ? answer(url) : usual(url, ...rest)));
};
/** The database takes its time: each operation another time, on the way there and back. */
const slowDatabase = (ms) => {
    const pause = () => sleep(Math.random() * ms);
    for (const { collection } of Object.values(mongoose.models)) {
        for (const name of ['findOne', 'findOneAndUpdate', 'updateOne', 'updateMany', 'insertOne', 'insertMany']) {
            const real = collection[name];
            mock.method(collection, name, async (...args) => {
                await pause();
                const answer = await real(...args);
                await pause();
                return answer;
            });
        }
    }
};
const chatWithCard = () => {
    db.Chat.raw({ _id: new mongoose.Types.ObjectId(CHAT), participants: [BUYER, SELLER].map((id) => new mongoose.Types.ObjectId(id)), chatType: 'direct', createdBy: new mongoose.Types.ObjectId(BUYER) });
    return addCard();
};
const addCard = ({ chatId = CHAT, paymentLinkId = 'fnpay_1', ...rest } = {}) => db.Message.add({
    chatId, sender: SELLER, message: 'Checkout', messageType: 'checkout',
    checkoutDetails: { paymentLinkId, productName: 'Silk scarf', checkoutStatus: 'pending' }, ...rest,
});
const confirmations = () => db.Message.rows.filter((row) => row.messageType === 'text').length;
const guest = (fields = {}) => ({
    buyerId: null, isShareableOrder: true, buyerDetails: { fullName: 'Mina', email: 'mina@example.test', phoneNumber: '9876543210' }, ...fields,
});
const placeGuestOrder = (checkout, fields, status = 'PAID') => {
    const order = placeOrder(checkout, guest(fields), status);
    stored(order).guestConsent = { ageAttested: true, acceptedTerms: true };
    return order;
};
/** Every username is taken, so no account can be made for a guest, and the order has to be refunded. */
const noAccounts = () => {
    const usual = mongoose.models.User.collection.insertOne;
    let on = true;
    mock.method(mongoose.models.User.collection, 'insertOne', async (...args) => {
        if (on) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { username: 1 } });
        return usual(...args);
    });
    return () => { on = false; };
};
const accounts = () => db.User.rows.filter((row) => row.email === 'mina@example.test').length;

const verify = (checkout, order, body = {}) => run(handlers[CHECKOUTS[checkout].verify], {
    user: { _id: new mongoose.Types.ObjectId(BUYER) },
    body: { txnId: order.cashfreeOrderId, orderId: String(order._id), ...body },
});

/** A webhook as Cashfree documents it for 2023-08-01: there is no order_status in it. */
const signed = (payload, secret = SECRET) => {
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Date.now());
    return {
        body: payload, rawBody,
        headers: {
            'x-webhook-timestamp': timestamp,
            'x-webhook-signature': crypto.createHmac('sha256', secret).update(timestamp + rawBody).digest('base64'),
        },
    };
};
const event = (order, { status = 'SUCCESS', amount = 499 } = {}) => ({
    data: {
        order: { order_id: order.cashfreeOrderId, order_amount: amount, order_currency: 'INR', order_tags: null },
        payment: { cf_payment_id: `pay-${order.cashfreeOrderId}`, payment_status: status, payment_amount: amount, payment_group: 'upi' },
    },
    event_time: new Date().toISOString(),
    type: `PAYMENT_${status}_WEBHOOK`,
});
const webhook = (checkout, order, options) => run(handlers[CHECKOUTS[checkout].webhook], signed(event(order, options)));

const wallet = () => {
    const row = db.EscrowWallet.rows[0];
    return { held: row?.heldBalance || 0, entries: (row?.transactions || []).map((entry) => entry.type) };
};
const entryOf = (checkout) => (checkout === 'store' ? 'credit' : 'hold');
const settledOnce = (checkout, order) => {
    assert.deepEqual([stored(order).paymentStatus, stored(order).orderStatus], [CHECKOUTS[checkout].settled, 'payment_received']);
    assert.deepEqual(wallet(), { held: 499, entries: [entryOf(checkout)] });
    assert.equal(refunds.length, 0);
};

for (const checkout of Object.keys(CHECKOUTS)) {
    test(`${checkout}: a payment still being approved leaves the order open, and the webhook completes it`, async () => {
        const order = placeOrder(checkout);
        const first = await verify(checkout, order);
        assert.equal(first.status, 400);
        assert.equal(first.error.message, 'Payment not completed. Status: ACTIVE');
        assert.equal(stored(order).paymentStatus, 'pending');

        cashfree.get(order.cashfreeOrderId).status = 'PAID';
        assert.equal((await webhook(checkout, order)).status, 200);
        settledOnce(checkout, order);

        // Told again, and the buyer looks again: nothing more happens.
        await webhook(checkout, order);
        assert.equal((await verify(checkout, order)).status, 200);
        await webhook(checkout, order);
        settledOnce(checkout, order);
    });

    test(`${checkout}: the buyer checking again completes it as well`, async () => {
        const order = placeOrder(checkout);
        await verify(checkout, order);
        cashfree.get(order.cashfreeOrderId).status = 'PAID';
        const again = await verify(checkout, order);
        assert.equal(again.status, 200, again.error?.message);
        settledOnce(checkout, order);
        await verify(checkout, order);
        await webhook(checkout, order);
        settledOnce(checkout, order);
    });

    test(`${checkout}: a closed payment fails the order, and stays failed`, async () => {
        for (const status of ['EXPIRED', 'TERMINATED', 'CANCELLED']) {
            const order = placeOrder(checkout, {}, status);
            for (let i = 0; i < 2; i += 1) {
                const answer = await verify(checkout, order);
                assert.deepEqual([answer.status, answer.error.message], [400, `Payment not completed. Status: ${status}`]);
                assert.equal(stored(order).paymentStatus, 'failed');
            }
            await webhook(checkout, order, { status: 'FAILED' });
            await webhook(checkout, order, { status: 'USER_DROPPED' });
            assert.equal(stored(order).paymentStatus, 'failed');
        }
        assert.deepEqual(wallet(), { held: 0, entries: [] });
    });

    test(`${checkout}: no clear answer changes nothing`, async () => {
        for (const status of ['TERMINATION_REQUESTED', 'SOMETHING_NEW', null]) {
            const order = placeOrder(checkout, {}, status);
            const answer = await verify(checkout, order);
            assert.equal(answer.error.message, `Payment not completed. Status: ${status || 'unknown'}`);
            assert.equal(stored(order).paymentStatus, 'pending');
        }
        const silent = placeOrder(checkout);
        cashfree.delete(silent.cashfreeOrderId);
        assert.equal((await verify(checkout, silent)).status, 400);
        assert.equal(stored(silent).paymentStatus, 'pending');
    });

    for (const orderStatus of ['payment_pending', 'cancelled']) {
        test(`${checkout}: a payment for an order already failed (${orderStatus}) still completes it once`, async () => {
            for (const how of [webhook, verify]) {
                db.EscrowWallet.rows.length = 0;
                db.Order.rows.length = 0;
                const order = placeOrder(checkout, { paymentStatus: 'failed', orderStatus }, 'PAID');
                const answer = await how(checkout, order);
                assert.equal(answer.status, 200, answer.error?.message);
                settledOnce(checkout, order);
                await webhook(checkout, order);
                await verify(checkout, order);
                settledOnce(checkout, order);
            }
        });
    }

    test(`${checkout}: everything arriving at the same moment still completes it once`, async () => {
        for (const paymentStatus of ['pending', 'failed']) {
            db.EscrowWallet.rows.length = 0;
            db.Order.rows.length = 0;
            const order = placeOrder(checkout, { paymentStatus }, 'PAID');
            await Promise.all([webhook(checkout, order), verify(checkout, order), webhook(checkout, order), verify(checkout, order)]);
            settledOnce(checkout, order);
        }
    });

    test(`${checkout}: another payment, or another amount, completes nothing`, async () => {
        const order = placeOrder(checkout, { paymentStatus: 'failed' }, 'PAID');
        const cheap = placeOrder(checkout, { amount: 1 }, 'PAID');
        cashfree.get(cheap.cashfreeOrderId).amount = 1;
        assert.equal((await verify(checkout, order, { txnId: cheap.cashfreeOrderId })).status, 400);
        cashfree.get(order.cashfreeOrderId).amount = 1;
        assert.equal((await verify(checkout, order)).status, 400);
        await webhook(checkout, order, { amount: 1 });
        assert.equal(stored(order).paymentStatus, 'failed');
        // Not signed by Cashfree.
        const forged = await run(handlers[CHECKOUTS[checkout].webhook], signed(event(order), 'another-secret'));
        assert.equal(forged.status, 401);
        assert.deepEqual([stored(order).paymentStatus, wallet().held], ['failed', 0]);
    });
}

const REFUNDING = /^Payment not completed\. Status: CANCELLED\. .*₹499\.00 is being refunded/;
const refundedOnce = (checkout, order, reason) => {
    const row = stored(order);
    assert.deepEqual([row.paymentStatus, row.orderStatus, row.autoRefund.status, row.autoRefund.reason], ['refunded', 'refunded', 'auto_refunded', reason]);
    assert.deepEqual(refunds.map(({ order: id, refund_amount }) => [id, refund_amount]), [[order.cashfreeOrderId, 499]]);
    assert.equal(row.refundId, refunds[0].refund_id);
};

for (const checkout of Object.keys(CHECKOUTS)) {
    test(`${checkout}: a late payment for something that cannot be delivered goes back once`, async () => {
        const reasons = {
            listing_deleted: () => { db.Post.rows.length = 0; },
            out_of_stock: () => { db.Post.rows[0].customization.product.inStock = false; },
        };
        for (const [reason, happen] of Object.entries(reasons)) {
            for (const how of [webhook, verify]) {
                for (const fields of [{ paymentStatus: 'failed' }, { minutesAgo: 45 }]) {
                    db.Post.rows.length = 0;
                    db.Post.raw({ _id: new mongoose.Types.ObjectId(POST), contentType: 'product', customization: { product: { inStock: true } } });
                    for (const name of ['EscrowWallet', 'Order', 'Notification']) db[name].rows.length = 0;
                    refunds.length = 0;
                    const order = placeOrder(checkout, fields, 'PAID');
                    happen();
                    await Promise.all([how(checkout, order), how(checkout, order)]);
                    refundedOnce(checkout, order, reason);
                    // The buyer is told, now and whenever they look again.
                    const answer = await verify(checkout, order);
                    assert.equal(answer.status, 400);
                    assert.match(answer.error.message, REFUNDING);
                    await webhook(checkout, order);
                    refundedOnce(checkout, order, reason);
                    assert.deepEqual(wallet(), { held: 0, entries: [entryOf(checkout), 'refund'] });
                    assert.equal(db.Notification.rows.filter((row) => String(row.receiverId) === BUYER).length, 1);
                }
            }
        }
    });

    test(`${checkout}: a payment made in time is honoured even if the item was the last one`, async () => {
        const order = placeOrder(checkout, {}, 'PAID');
        db.Post.rows[0].customization.product.inStock = false;
        await webhook(checkout, order);
        settledOnce(checkout, order);
    });

    test(`${checkout}: paid again while the first payment was being approved: the first goes back`, async () => {
        const first = placeOrder(checkout, { minutesAgo: 10 });
        await verify(checkout, first);
        const second = placeOrder(checkout, { minutesAgo: 3 }, 'PAID');
        await webhook(checkout, second);
        cashfree.get(first.cashfreeOrderId).status = 'PAID';
        await webhook(checkout, first);
        assert.equal(stored(second).paymentStatus, CHECKOUTS[checkout].settled);
        refundedOnce(checkout, first, 'already_paid');
        assert.match((await verify(checkout, first)).error.message, REFUNDING);
        assert.equal(wallet().held, 499);
    });

    test(`${checkout}: paid again, and then the first payment is approved first: the second goes back`, async () => {
        const first = placeOrder(checkout, { minutesAgo: 10 });
        await verify(checkout, first);
        const second = placeOrder(checkout, { minutesAgo: 3 });
        await webhook(checkout, first);
        await webhook(checkout, second);
        assert.equal(stored(first).paymentStatus, CHECKOUTS[checkout].settled);
        refundedOnce(checkout, second, 'already_paid');
        assert.equal(wallet().held, 499);
    });

    test(`${checkout}: a refund Cashfree does not accept is left for a person, with the money on the books`, async () => {
        for (const answer of [async () => { throw new Error('timeout'); }, async () => ({ refund_status: 'CANCELLED' })]) {
            for (const name of ['EscrowWallet', 'Order']) db[name].rows.length = 0;
            refunds.length = 0;
            refundAnswer = answer;
            db.Post.rows.length = 0;
            const order = placeOrder(checkout, { paymentStatus: 'failed' }, 'PAID');
            assert.equal((await webhook(checkout, order)).status, 200);
            await webhook(checkout, order);
            await verify(checkout, order);
            const row = stored(order);
            // Cancelled: the seller must not ship it. Still paid: an admin can refund it.
            assert.deepEqual([row.paymentStatus, row.orderStatus, row.autoRefund.status], [CHECKOUTS[checkout].settled, 'cancelled', 'refund_failed_admin_review']);
            assert.equal(row.refundId, refunds[0].refund_id);
            assert.equal(refunds.length, 1);
            assert.equal(wallet().held, 499);
        }
    });

    test(`${checkout}: an order refunded before is never completed again`, async () => {
        const byAdmin = placeOrder(checkout, { paymentStatus: 'refunded', orderStatus: 'refunded' }, 'PAID');
        await webhook(checkout, byAdmin);
        assert.match((await verify(checkout, byAdmin)).error.message, /has been refunded/);
        assert.equal(stored(byAdmin).paymentStatus, 'refunded');

        // By hand, in Cashfree's dashboard: only Cashfree knows.
        for (const fields of [{ paymentStatus: 'failed' }, { minutesAgo: 3 * 24 * 60 }]) {
            const byHand = placeOrder(checkout, fields, 'PAID');
            const before = stored(byHand).paymentStatus;
            cashfree.get(byHand.cashfreeOrderId).refunds = [{ refund_status: 'SUCCESS' }];
            assert.match((await verify(checkout, byHand)).error.message, /Status: CANCELLED\. This payment has already been refunded/);
            assert.equal((await webhook(checkout, byHand)).status, 200);
            assert.equal(stored(byHand).paymentStatus, before);
        }
        assert.deepEqual(wallet(), { held: 0, entries: [] });
    });
}

test('two payments for one chat link in the same moment: one order, one refund', async () => {
    for (let i = 0; i < 5; i += 1) {
        for (const name of ['EscrowWallet', 'Order']) db[name].rows.length = 0;
        refunds.length = 0;
        const [a, b] = [placeOrder('chat', {}, 'PAID'), placeOrder('chat', {}, 'PAID')];
        await Promise.all([webhook('chat', a), webhook('chat', b), verify('chat', a), verify('chat', b)]);
        assert.deepEqual([stored(a).paymentStatus, stored(b).paymentStatus].sort(), ['held', 'refunded']);
        assert.equal(refunds.length, 1);
        assert.equal(wallet().held, 499);
    }
});

test('the online store: buying the same thing twice on purpose is two orders', async () => {
    const first = placeOrder('store', { minutesAgo: 60 }, 'PAID');
    await webhook('store', first);
    stored(first).paymentReceivedAt = new Date(Date.now() - 58 * MINUTE);
    const second = placeOrder('store', { minutesAgo: 1 }, 'PAID');
    await webhook('store', second);
    assert.deepEqual([stored(first).paymentStatus, stored(second).paymentStatus], ['paid', 'paid']);
    assert.equal(refunds.length, 0);
});

test('a shareable link: another buyer of the same thing is not a second payment', async () => {
    const theirs = placeOrder('link', { isShareableOrder: true, buyerId: hex(9) }, 'PAID');
    const mine = placeOrder('link', { isShareableOrder: true }, 'PAID');
    await webhook('link', theirs);
    await webhook('link', mine);
    assert.deepEqual([stored(theirs).paymentStatus, stored(mine).paymentStatus, refunds.length], ['held', 'held', 0]);
});

for (const checkout of ['link', 'store']) {
    test(`${checkout}: a guest whose payment comes late gets the order and one account`, async () => {
        const order = placeGuestOrder(checkout, { paymentStatus: 'failed' });
        await Promise.all([webhook(checkout, order), verify(checkout, order)]);
        settledOnce(checkout, order);
        assert.equal(accounts(), 1);
        assert.equal(String(stored(order).buyerId), String(db.User.one({ email: 'mina@example.test' })._id));
        const again = await verify(checkout, order);
        assert.equal(again.body.data.accountCreated, true);
    });

    test(`${checkout}: a guest who paid twice gets one order, and the other payment back`, async () => {
        const [a, b] = [placeGuestOrder(checkout, { paymentStatus: 'failed' }), placeGuestOrder(checkout, { paymentStatus: 'failed' })];
        await webhook(checkout, b);
        await webhook(checkout, a);
        await webhook(checkout, a);
        assert.equal(stored(b).paymentStatus, CHECKOUTS[checkout].settled);
        assert.deepEqual([stored(a).paymentStatus, stored(a).guestSettlement.status], ['refunded', 'auto_refunded']);
        assert.equal((await verify(checkout, a)).body.data.guestAccount.status, 'refunded');
        assert.equal(refunds.length, 1);
        assert.equal(wallet().held, 499);
    });

    test(`${checkout}: a guest whose item is gone gets the money back, and no account`, async () => {
        const order = placeGuestOrder(checkout, { paymentStatus: 'failed' });
        db.Post.rows.length = 0;
        await webhook(checkout, order);
        await webhook(checkout, order);
        refundedOnce(checkout, order, 'listing_deleted');
        assert.match((await verify(checkout, order)).error.message, REFUNDING);
        assert.equal(accounts(), 0);
    });
}

test('the chat says once that it is paid, whoever is first', async () => {
    chatWithCard();
    const orders = {
        'webhook first': [webhook, verify],
        'verify first': [verify, webhook],
        'the buyer never comes back': [webhook, webhook],
        together: null,
    };
    for (const [name, steps] of Object.entries(orders)) {
        for (const model of ['Message', 'Order', 'EscrowWallet']) db[model].rows.length = 0;
        // The same checkout sent twice, and one of somebody else.
        const [mine, sameAgain, stranger] = [addCard(), addCard(), addCard({ chatId: hex(77), paymentLinkId: 'fnpay_other' })];
        const order = placeOrder('chat', { paymentStatus: 'failed' }, 'PAID');
        // The id in the request is somebody else's card.
        const body = { checkoutMessageId: String(name === 'verify first' ? stranger._id : mine._id) };
        if (steps) for (const step of steps) await step('chat', order, step === verify ? body : undefined);
        else await Promise.all([webhook('chat', order), verify('chat', order, body), webhook('chat', order)]);

        const status = (message) => db.Message.one({ _id: message._id }).checkoutDetails.checkoutStatus;
        assert.deepEqual([status(mine), status(sameAgain), status(stranger)], ['paid', 'paid', 'pending'], name);
        const said = db.Message.rows.filter((row) => row.messageType === 'text');
        assert.equal(said.length, 1, name);
        assert.match(said[0].message, /Payment Confirmed/);
        assert.equal(String(db.Chat.rows[0].lastMessageId), String(said[0]._id));
    }
});

test('the seller and the buyer are told at once, and a fault in the chat does not undo the payment', async () => {
    const sent = [];
    mock.method(socketManager, 'isReady', () => true);
    mock.method(socketManager, 'emitToUser', (userId, name, data) => sent.push([String(userId), name, String(data.messageId)]));
    mock.method(socketManager, 'emitToChat', (chatId, name) => sent.push([String(chatId), name]));
    const old = chatWithCard();
    addCard({ timestamp: new Date(Date.now() + 1000) });
    await verify('chat', placeOrder('chat', {}, 'PAID'), { checkoutMessageId: String(old._id) });
    assert.deepEqual(sent, [[CHAT, 'new_message'], [SELLER, 'checkout_paid', String(old._id)], [BUYER, 'checkout_status_updated', String(old._id)]]);
    const said = db.Message.rows.find((row) => row.messageType === 'text');
    assert.deepEqual([String(said.sender), said.readBy.map(String)], [BUYER, [BUYER]]);
    assert.match(said.message, /₹499/);

    empty('Order', 'EscrowWallet');
    for (const name of ['Chat', 'Message']) db[name].fail = () => true;
    const order = placeOrder('chat', {}, 'PAID');
    assert.equal((await verify('chat', order)).status, 200);
    settledOnce('chat', order);
});

test('the chat does not say paid for a payment that goes back', async () => {
    const mine = chatWithCard();
    const order = placeOrder('chat', { paymentStatus: 'failed' }, 'PAID');
    db.Post.rows.length = 0;
    refundAnswer = async () => { throw new Error('timeout'); };
    await webhook('chat', order);
    await verify('chat', order, { checkoutMessageId: String(mine._id) });
    assert.equal(db.Message.rows.length, 1);
    assert.equal(db.Message.rows[0].checkoutDetails.checkoutStatus, 'pending');
});

test('a plan is given by the webhook when the buyer does not come back, and given once', async () => {
    db.Business.add({ userId: SELLER, businessName: 'Asha Silks', plan: 'plan1' });
    const plan = { cashfreeOrderId: 'CF-PLAN' };
    mock.method(axios, 'get', async (url) => ({
        data: url.endsWith('/payments') ? [{ payment_status: 'SUCCESS', cf_payment_id: 'pay-CF-PLAN' }] : {
            order_id: 'CF-PLAN', order_status: 'PAID', order_amount: 19,
            order_note: 'FinderNate Pro Subscription', customer_details: { customer_id: SELLER },
        },
    }));
    const notify = () => run(handlers.subscriptionWebhook, signed(event(plan, { amount: 19 })));
    await notify();
    assert.equal(db.Subscription.rows.length, 1, 'given');
    const until = db.Subscription.rows[0].endDate.getTime();
    await notify();
    await run(handlers.verifySubscriptionPayment, { user: { _id: new mongoose.Types.ObjectId(SELLER) }, body: { cashfreeOrderId: 'CF-PLAN', plan: db.Subscription.rows[0].plan } });
    assert.equal(db.Subscription.rows[0].endDate.getTime(), until);
});

test('the script that looks for lost payments finds them, and writes nothing', async () => {
    const { findLostPayments } = await import('../../scripts/find-lost-payments.js');
    const old = { minutesAgo: 3 * 24 * 60 };
    const lost = [placeOrder('link', { ...old, paymentStatus: 'failed' }, 'PAID'), placeOrder('store', { ...old, buyerId: null }, 'PAID')];
    placeOrder('link', { ...old, paymentStatus: 'failed' }, 'EXPIRED');
    placeOrder('link', old, 'ACTIVE');
    placeOrder('link', { minutesAgo: 5 }, 'PAID');
    placeOrder('link', { minutesAgo: 400 * 24 * 60, paymentStatus: 'failed' }, 'PAID');
    const done = placeOrder('link', { ...old, paymentStatus: 'held' }, 'PAID');
    const back = placeOrder('link', { ...old, paymentStatus: 'failed' }, 'PAID');
    cashfree.get(back.cashfreeOrderId).refunds = [{ refund_status: 'SUCCESS' }];
    const silent = placeOrder('link', { ...old, paymentStatus: 'failed' });
    cashfree.delete(silent.cashfreeOrderId);

    // A failed refund was none. Nobody else's order, and nothing else bought, counts as "paid again".
    const failedRefund = placeOrder('chat', { minutesAgo: 170 * 24 * 60, paymentStatus: 'failed', buyerId: hex(9) }, 'PAID');
    cashfree.get(failedRefund.cashfreeOrderId).refunds = [{ refund_status: 'FAILED' }];
    placeOrder('chat', { ...old, paymentStatus: 'released', buyerId: hex(9), postId: hex(8) }, 'PAID');
    const refundsUnknown = placeOrder('link', { ...old, paymentStatus: 'failed' }, 'PAID');
    answering(`/${refundsUnknown.cashfreeOrderId}/refunds`, () => { throw new Error('timeout'); });
    lost.push(failedRefund);

    const before = JSON.stringify(db.Order.rows);
    db.Order.calls.length = 0;
    const found = await findLostPayments(mongoose.models.Order.collection);
    assert.deepEqual(found.lost.map((order) => order.orderNumber).sort(), lost.map((order) => order.orderNumber).sort());
    const alsoPaid = (order) => found.lost.find((row) => row.orderNumber === order.orderNumber).alsoPaid;
    assert.deepEqual([alsoPaid(lost[0]), alsoPaid(failedRefund)], [done.orderNumber, '']);
    assert.deepEqual(found.lost.map((order) => order.paidAmount), [499, 499, 499]);
    assert.deepEqual([found.checked, found.refunded.length], [8, 1]);
    assert.deepEqual(found.unknown.map((order) => order.orderNumber).sort(), [silent.orderNumber, refundsUnknown.orderNumber].sort());
    assert.equal(JSON.stringify(db.Order.rows), before);
    assert.deepEqual([...new Set(db.Order.calls.map((call) => call.name))].sort(), ['find', 'findOne']);
    assert.equal(refunds.length, 0);
});

// ── Webhook and buyer at the same moment, in every order the database allows ─────────

test('overlapping calls in random order: one order or one refund, and nobody is told anything else', async () => {
    slowDatabase(3);
    chatWithCard();
    const post = db.Post.rows[0];
    for (let i = 0; i < 60; i += 1) {
        const checkout = ['chat', 'store', 'shareable'][i % 3];
        const gone = i % 2 === 1;
        const isGuest = checkout !== 'chat' && i % 4 < 2;
        empty('Order', 'EscrowWallet', 'Message');
        db.User.rows.splice(0, db.User.rows.length, ...db.User.rows.filter((row) => row.email !== 'mina@example.test'));
        db.Post.rows.splice(0, 1, ...(gone ? [] : [post]));
        addCard();
        const fields = { paymentStatus: 'failed' };
        const order = isGuest ? placeGuestOrder(checkout, fields) : placeOrder(checkout, fields, 'PAID');
        const later = async (step) => { await sleep(Math.random() * 40); return step(checkout, order); };
        const [, answer] = await Promise.all([later(webhook), later(verify), later(webhook)]);

        const name = `${i}: ${checkout}${isGuest ? ' guest' : ''}${gone ? ', item gone' : ''}`;
        if (gone) {
            refundedOnce(checkout, order, 'listing_deleted');
            assert.deepEqual([answer.status, wallet().held, confirmations(), accounts()], [400, 0, 0, 0], name);
        } else {
            settledOnce(checkout, order);
            assert.deepEqual([answer.status, confirmations(), accounts()], [200, checkout === 'chat' ? 1 : 0, isGuest ? 1 : 0], name);
            if (isGuest) assert.equal(answer.body.data.guestAccount.status, 'created', name);
        }
        assert.equal(stored(order).settlingSince, undefined, name);
    }
});

test('two overlapping payments of one buyer: always one order and one refund', async () => {
    slowDatabase(3);
    for (let i = 0; i < 40; i += 1) {
        const checkout = ['link', 'chat', 'store', 'shareable'][i % 4];
        empty('Order', 'EscrowWallet');
        const orders = [placeOrder(checkout, { minutesAgo: 9 }, 'PAID'), placeOrder(checkout, { minutesAgo: 2 }, 'PAID')];
        const later = async (step, order) => { await sleep(Math.random() * 15); return step(checkout, order); };
        await Promise.all(orders.flatMap((order) => [later(webhook, order), later(verify, order)]));
        assert.deepEqual(orders.map((order) => stored(order).paymentStatus).sort(), [CHECKOUTS[checkout].settled, 'refunded'].sort(), `${i}: ${checkout}`);
        assert.deepEqual([refunds.length, wallet().held], [1, 499]);
    }
});

test('a guest refund that takes long is asked for once, whoever looks meanwhile', async () => {
    refundAnswer = async () => { await sleep(150); return { refund_status: 'PENDING' }; };
    const [a, b] = [placeGuestOrder('store'), placeGuestOrder('store')];
    await webhook('store', a);
    const first = webhook('store', b);
    await until(() => refunds.length === 1);
    const answer = await verify('store', b);
    assert.equal(answer.body.data.guestAccount.status, 'refunded');
    await webhook('store', b);
    await first;
    assert.deepEqual([stored(b).paymentStatus, stored(b).guestSettlement.status, refunds.length], ['refunded', 'auto_refunded', 1]);
    assert.equal(stored(b).refundId, refunds[0].refund_id);
    assert.equal((await alerts()).length, 0);
});

test('a guest refund that failed is not asked for again', async () => {
    refundAnswer = async () => { throw new Error('timeout'); };
    const [a, b] = [placeGuestOrder('shareable'), placeGuestOrder('shareable')];
    for (const order of [a, b, b]) await webhook('shareable', order);
    await verify('shareable', b);
    assert.deepEqual([refunds.length, stored(b).guestSettlement.status, stored(b).refundId], [1, 'refund_failed_admin_review', refunds[0].refund_id]);
});

// ── The server stops half way ─────────────────────────────────────────────────────────

const HALF_WAY = {
    'before the escrow entry': (name, update) => name === 'EscrowWallet' && Boolean(update?.$inc),
    'after the escrow entry': (name, update) => name === 'Order' && (Boolean(update?.$set?.autoRefund) || 'settlingSince' in (update?.$unset || {})),
};
for (const [when, stopsAt] of Object.entries(HALF_WAY)) {
    for (const gone of [false, true]) {
        test(`the server stops ${when}, ${gone ? 'the item is gone' : 'the item is there'}: the next webhook carries on`, async () => {
            chatWithCard();
            if (gone) db.Post.rows.length = 0;
            const order = placeOrder('chat', { paymentStatus: 'failed' }, 'PAID');
            // From that moment on nothing of this call happens any more.
            const stop = (name) => (operation, _filter, update) => stopsAt(name, update);
            const never = new Promise(() => {});
            for (const name of ['Order', 'EscrowWallet']) {
                const { collection } = mongoose.models[name];
                for (const operation of ['updateOne', 'findOneAndUpdate']) {
                    const real = collection[operation];
                    mock.method(collection, operation, async (...args) => (stopped === false && stop(name)(operation, ...args) ? never : real(...args)));
                }
            }
            let stopped = false;
            webhook('chat', order);
            await until(() => stored(order).settlingSince);
            await sleep(30);
            stopped = true;

            // So soon it could still be busy: Cashfree is told to send the webhook again.
            assert.equal((await webhook('chat', order)).status, 503);
            assert.equal(confirmations(), 0);
            stored(order).settlingSince = new Date(Date.now() - 2 * MINUTE);
            await Promise.all([webhook('chat', order), verify('chat', order)]);
            if (gone) {
                refundedOnce('chat', order, 'listing_deleted');
                assert.deepEqual([wallet(), confirmations()], [{ held: 0, entries: ['hold', 'refund'] }, 0]);
            } else {
                settledOnce('chat', order);
                assert.equal(confirmations(), 1);
            }
        });
    }
}

test('the server stops while Cashfree is asked for the refund: a person hears of it, and it is not asked again', async () => {
    for (const field of ['autoRefund', 'guestSettlement']) {
        empty('Order', 'EscrowWallet');
        mails.length = 0;
        const waiting = { paymentStatus: 'held', orderStatus: 'cancelled', refundId: 'refund-1', [field]: { status: 'auto_refund_in_progress', reason: 'already_paid', refundId: 'refund-1' } };
        const order = field === 'autoRefund' ? placeOrder('link', waiting, 'PAID') : placeGuestOrder('link', waiting);
        stored(order)[field].startedAt = new Date(Date.now() - 2 * MINUTE);
        // Not a 200: after that there would be no webhook to tell a person.
        assert.equal((await webhook('link', order)).status, 503);
        assert.equal((await alerts()).length, 0);
        stored(order)[field].startedAt = new Date(Date.now() - 60 * MINUTE);
        await webhook('link', order);
        await webhook('link', order);
        await verify('link', order);
        assert.equal(stored(order)[field].status, 'refund_failed_admin_review');
        const [alert, ...more] = await alerts();
        assert.match(alert.text, /refund-1/);
        assert.deepEqual([more.length, refunds.length], [0, 0]);
    }
});

test('a refund that was marked and never sent goes out with the next webhook', async () => {
    const order = placeOrder('link', { paymentStatus: 'held', orderStatus: 'cancelled', autoRefund: { status: 'auto_refund_pending', reason: 'listing_deleted' } }, 'PAID');
    await webhook('link', order);
    refundedOnce('link', order, 'listing_deleted');
});

test('a refund that could not be started because the database failed is not answered with 200', async () => {
    db.Post.rows.length = 0;
    const order = placeOrder('store', { paymentStatus: 'failed' }, 'PAID');
    db.Order.fail = (operation, _filter, update) => operation === 'findOneAndUpdate' && update?.$set?.['autoRefund.status'] === 'auto_refund_in_progress';
    assert.equal((await webhook('store', order)).status, 503);
    db.Order.fail = null;
    assert.equal((await webhook('store', order)).status, 200);
    refundedOnce('store', order, 'listing_deleted');
    assert.equal(wallet().held, 0);
});

test('a guest whose account could not be made is refunded, and never gets the order as well', async () => {
    const possibleAgain = noAccounts();
    refundAnswer = async () => { throw new Error('timeout'); };
    const order = placeGuestOrder('shareable');
    await webhook('shareable', order);
    assert.deepEqual([stored(order).guestSettlement.status, refunds.length], ['refund_failed_admin_review', 1]);
    possibleAgain();
    // Also when it is picked up after a stop.
    for (const settlingSince of [undefined, new Date(Date.now() - 2 * MINUTE)]) {
        stored(order).settlingSince = settlingSince;
        await webhook('shareable', order);
        await verify('shareable', order);
        assert.deepEqual([stored(order).buyerId ?? null, accounts(), refunds.length], [null, 0, 1]);
    }
});

test('a guest whose account could not be made because the database failed gets the order on the next try', async () => {
    const order = placeGuestOrder('shareable');
    db.User.fail = (operation) => operation.startsWith('insert');
    await webhook('shareable', order);
    assert.deepEqual([stored(order).paymentStatus, stored(order).buyerId ?? null], ['held', null]);
    db.User.fail = null;
    assert.equal((await verify('shareable', order)).body.data.accountCreated, true);
    settledOnce('shareable', order);
    assert.equal(accounts(), 1);
});

test('a guest refund that was queued and never sent goes out', async () => {
    db.User.add({ uid: 'mina', username: 'mina', fullName: 'Mina', email: 'mina@example.test', password: 'x' });
    const order = placeGuestOrder('store', { paymentStatus: 'paid', orderStatus: 'payment_received', guestSettlement: { status: 'auto_refund_pending', detectedAt: new Date(Date.now() - 5 * MINUTE) } });
    await webhook('store', order);
    assert.deepEqual([stored(order).paymentStatus, refunds.length], ['refunded', 1]);
});

test('an order the seller has already shipped is finished after a stop, never taken back', async () => {
    db.Post.rows[0].customization.product.inStock = false;
    const order = placeOrder('store', { paymentStatus: 'paid', orderStatus: 'shipped', minutesAgo: 60, paymentReceivedAt: new Date(Date.now() - 9 * MINUTE), settlingSince: new Date(Date.now() - 9 * MINUTE) }, 'PAID');
    await webhook('store', order);
    assert.deepEqual([stored(order).orderStatus, stored(order).settlingSince, refunds.length], ['shipped', undefined, 0]);
});

// ── A person has to act ───────────────────────────────────────────────────────────────

test('a person hears of a refused refund, a wrong amount and a missing escrow entry', async () => {
    refundAnswer = async () => { throw new Error('timeout'); };
    const post = db.Post.rows.splice(0);
    const refused = placeOrder('link', { paymentStatus: 'failed' }, 'PAID');
    await webhook('link', refused);
    let told = await alerts();
    assert.equal(told.length, 1);
    assert.match(told[0].text, new RegExp(stored(refused).refundId));

    db.Post.rows.push(...post);
    mails.length = 0;
    await webhook('store', placeOrder('store', {}, 'PAID'), { amount: 1 });
    assert.equal((await alerts()).length, 1);

    mails.length = 0;
    db.EscrowWallet.fail = () => true;
    const order = placeOrder('store', {}, 'PAID');
    assert.equal((await webhook('store', order)).status, 200);
    told = await alerts();
    assert.deepEqual([told.length, stored(order).paymentStatus], [1, 'paid']);
});

const byAdmin = (handler, order, body = {}) => {
    mock.method(mongoose, 'startSession', async () => ({ withTransaction: async (work) => work(), endSession: async () => {} }));
    return run(handlers[handler], { user: { _id: new mongoose.Types.ObjectId(hex(50)) }, params: { orderId: String(order._id) }, body: { reason: 'test', ...body } });
};
test('admin: a payment that has to go back cannot be released, and is refunded in full, once', async () => {
    for (const answer of ['never arrived at Cashfree', 'went through, but the answer was lost', 'made by hand in the dashboard']) {
        empty('Order', 'EscrowWallet');
        db.Post.rows.length = 0;
        refundAnswer = async () => { throw new Error('timeout'); };
        const order = placeOrder('chat', { paymentStatus: 'failed' }, 'PAID');
        await webhook('chat', order);
        assert.equal((await byAdmin('manualReleasePayment', order)).status, 409);
        assert.equal(stored(order).paymentStatus, 'held');

        const sent = { 'never arrived at Cashfree': null, 'went through, but the answer was lost': refunds[0].refund_id, 'made by hand in the dashboard': 'by-hand' }[answer];
        if (sent) cashfree.get(order.cashfreeOrderId).refunds = [{ refund_id: sent, refund_status: 'SUCCESS', refund_amount: 499 }];
        refunds.length = 0;
        refundAnswer = async () => ({ refund_status: 'PENDING' });
        const done = await byAdmin('manualRefundPayment', order);
        assert.equal(done.status, 200, `${answer}: ${done.error?.message}`);
        assert.deepEqual(refunds.map((refund) => refund.refund_amount), sent ? [] : [499], answer);
        const row = stored(order);
        assert.deepEqual([row.paymentStatus, row.autoRefund.status, wallet().held], ['refunded', 'auto_refunded', 0], answer);
        if (sent) assert.equal(row.refundId, sent);
    }
});
test('admin: the same for a guest order, for a dispute, and when Cashfree has only a failed or a partial refund', async () => {
    for (const [kind, listed] of [['guest', []], ['FAILED', [{ refund_status: 'FAILED', refund_amount: 499 }]], ['CANCELLED', [{ refund_status: 'CANCELLED', refund_amount: 499 }]], ['partial', [{ refund_id: 'small', refund_status: 'SUCCESS', refund_amount: 100 }]]]) {
        empty('Order', 'EscrowWallet');
        refundAnswer = async () => { throw new Error('timeout'); };
        const possibleAgain = kind === 'guest' ? noAccounts() : () => {};
        db.Post.rows.length = 0;
        const order = kind === 'guest' ? placeGuestOrder('shareable') : placeOrder('chat', { paymentStatus: 'failed' }, 'PAID');
        await webhook('chat', order);
        possibleAgain();
        const used = stored(order).refundId;
        assert.ok(used, kind);
        cashfree.get(order.cashfreeOrderId).refunds = listed.map((refund) => ({ refund_id: used, ...refund }));

        // The buyer waits for the money and reports a problem.
        const before = stored(order).orderStatus;
        Object.assign(stored(order), { orderStatus: 'disputed', dispute: { status: 'open' } });
        for (const action of ['release_seller', 'refund_buyer']) assert.equal((await byAdmin('resolveDispute', order, { action })).status, 409, kind);
        assert.equal((await byAdmin('manualReleasePayment', order)).status, 409, kind);
        stored(order).orderStatus = before;

        refunds.length = 0;
        refundAnswer = async () => ({ refund_status: 'SUCCESS' });
        const done = await byAdmin('manualRefundPayment', order);
        assert.equal(done.status, 200, `${kind}: ${done.error?.message}`);
        assert.deepEqual(refunds.map((refund) => refund.refund_amount), [499], kind);
        // Cashfree takes each refund id once.
        if (['FAILED', 'CANCELLED'].includes(kind)) assert.notEqual(refunds[0].refund_id, used);
        assert.deepEqual([stored(order).paymentStatus, wallet().held], ['refunded', 0], kind);
    }
});
test('admin: nothing is sent when Cashfree cannot say whether it was refunded, or a refund has just been queued', async () => {
    const order = placeOrder('chat', { paymentStatus: 'held', autoRefund: { status: 'refund_failed_admin_review', reason: 'already_paid' } }, 'PAID');
    answering('/refunds', () => { throw new Error('timeout'); });
    assert.equal((await byAdmin('manualRefundPayment', order)).status, 502);
    assert.equal(refunds.length, 0);

    const other = placeOrder('chat', {}, 'PAID');
    await webhook('chat', other);
    const real = mongoose.models.Order.collection.findOneAndUpdate;
    mock.method(mongoose.models.Order.collection, 'findOneAndUpdate', async (...args) => {
        stored(other).autoRefund = { status: 'auto_refund_pending' };
        return real(...args);
    });
    assert.equal((await byAdmin('manualReleasePayment', other)).status, 400);
    assert.equal(stored(other).paymentStatus, 'held');
});
test('admin: a refund pressed while the automatic one is being asked for is in the ledger once', async () => {
    for (const kind of ['late', 'guest']) {
        empty('Order', 'EscrowWallet');
        await webhook('store', placeOrder('store', { buyerId: hex(9), postId: hex(8) }, 'PAID')); // somebody else's money
        const possibleAgain = kind === 'guest' ? noAccounts() : () => {};
        const order = kind === 'late' ? placeOrder('store', { paymentStatus: 'failed', postId: hex(7) }, 'PAID') : placeGuestOrder('store');
        refundAnswer = async () => {
            cashfree.get(order.cashfreeOrderId).refunds = [{ refund_id: refunds[0].refund_id, refund_status: 'PENDING', refund_amount: 499 }];
            assert.equal((await byAdmin('manualRefundPayment', order)).status, 200);
            return { refund_status: 'PENDING' };
        };
        await webhook('store', order);
        possibleAgain();
        assert.deepEqual([stored(order).paymentStatus, refunds.length, wallet().held], ['refunded', 1, 499], kind);
        assert.deepEqual(wallet().entries, ['credit', 'credit', 'refund'], kind);
    }
});
test('admin: an ordinary order is released and refunded as before', async () => {
    const [a, b] = [placeOrder('chat', {}, 'PAID'), placeOrder('shareable', { postId: undefined }, 'PAID')];
    await webhook('chat', a);
    await webhook('shareable', b);
    assert.equal((await byAdmin('manualReleasePayment', a)).status, 200);
    const { feeBreakdown } = (await byAdmin('manualRefundPayment', b)).body.data;
    assert.equal(feeBreakdown.buyerRefund < 499, true); // the fees are kept
    assert.deepEqual([stored(a).paymentStatus, stored(b).paymentStatus], ['released', 'refunded']);
});

test('the buyer is told once about the refund, why, and how much; a guest by email', async () => {
    const toBuyer = (address) => mails.filter((mail) => String(mail.to).includes(address));
    refundAnswer = async () => ({ refund_status: 'SUCCESS' });
    await webhook('link', placeOrder('link', { paymentStatus: 'held' }, 'PAID'));
    const twice = placeOrder('link', {}, 'PAID');
    await webhook('link', twice);
    refundedOnce('link', twice, 'already_paid');
    db.Post.rows.length = 0;
    const gone = placeGuestOrder('store', { paymentStatus: 'failed' });
    await webhook('store', gone);
    await webhook('store', gone);
    const [ravi, mina] = [toBuyer('ravi@'), toBuyer('mina@')];
    assert.deepEqual([ravi.length, mina.length], [1, 1]);
    assert.match(ravi[0].text, /already paid for this in another order[^]*₹499\.00/);
    assert.match(mina[0].text, /seller removed this item[^]*₹499\.00/);
    assert.match(db.Notification.rows[0].message, /₹499\.00.*already paid/);
    assert.match((await verify('link', twice)).error.message, /already paid for this in another order/);
});

test('a refund that Cashfree never answers is given up after a while', async () => {
    let limit;
    mock.method(axios, 'post', async (_url, _body, options) => { limit = options.timeout; return { data: { refund_status: 'PENDING' } }; });
    db.Post.rows.length = 0;
    await webhook('link', placeOrder('link', { paymentStatus: 'failed' }, 'PAID'));
    assert.equal(limit > 0 && limit <= 60000, true);
});

test('when the database fails for a moment, Cashfree is not told that all is well', async () => {
    for (const checkout of ['store', 'chat']) {
        empty('Order', 'EscrowWallet');
        const order = placeOrder(checkout, {}, 'PAID');
        db.Order.fail = (operation) => operation === 'findOneAndUpdate';
        assert.ok((await webhook(checkout, order)).error, checkout);
        db.Order.fail = null;
        await webhook(checkout, order);
        settledOnce(checkout, order);
    }
});

// ── Requests that are not what they should be ─────────────────────────────────────────

test('a payment of the same price for another order completes nothing, and tells nothing', async () => {
    const paid = placeOrder('link', {}, 'PAID');
    const orders = [
        placeOrder('link'), placeOrder('link', { paymentStatus: 'failed' }), placeOrder('link', { paymentStatus: 'held' }),
        placeGuestOrder('store', { paymentStatus: 'refunded', orderStatus: 'refunded', guestSettlement: { status: 'auto_refunded' } }),
    ];
    for (const order of orders) {
        const before = JSON.stringify(stored(order));
        for (const txnId of [paid.cashfreeOrderId, 'x', { $ne: null }, `${order.cashfreeOrderId}?a`]) {
            for (const checkout of ['link', 'store']) {
                const answer = await verify(checkout, order, { txnId });
                assert.deepEqual([answer.status, answer.body, answer.error.message], [400, null, 'This payment does not belong to this order.']);
            }
        }
        assert.equal(JSON.stringify(stored(order)), before);
        assert.equal((await verify('link', order, { orderId: { $ne: null } })).body ?? null, null);
    }
});

test('the chat checkout of somebody else cannot be completed', async () => {
    const order = placeOrder('chat', { buyerId: hex(9) }, 'PAID');
    assert.equal((await verify('chat', order)).status, 403);
    assert.equal(stored(order).paymentStatus, 'pending');
});

test('all webhook addresses are told about every payment: the order decides, not the address', async () => {
    const others = { store: 'chatCashfreeWebhook', shareable: 'cashfreeWebhook', chat: 'cashfreeWebhook' };
    for (const [checkout, handler] of Object.entries(others)) {
        empty('Order', 'EscrowWallet');
        const order = placeOrder(checkout, {}, 'PAID');
        await run(handlers[handler], signed(event(order)));
        await webhook(checkout, order);
        await run(handlers.subscriptionWebhook, signed(event(order)));
        settledOnce(checkout, order);
    }
    assert.equal(db.Subscription.rows.length, 0);
    // And a payment that is not for an order at all.
    assert.equal((await webhook('chat', { cashfreeOrderId: 'CF-PLAN' })).status, 200);
});

// ── Cashfree is slow, or does not answer ──────────────────────────────────────────────

test('the webhook completes the order while verify is still being told that it expired', async () => {
    const order = placeOrder('chat', {}, 'EXPIRED');
    const usual = axios.get;
    mock.method(axios, 'get', async (...args) => { const answer = await usual(...args); await sleep(30); return answer; });
    await Promise.all([verify('chat', order), webhook('chat', order)]);
    settledOnce('chat', order);
});

test('whether a late order was refunded by hand cannot be asked: nothing happens until it can', async () => {
    const order = placeOrder('link', { paymentStatus: 'failed' }, 'PAID');
    let down = true;
    const usual = axios.get;
    mock.method(axios, 'get', async (url, ...rest) => {
        if (down && url.endsWith('/refunds')) throw new Error('timeout');
        return usual(url, ...rest);
    });
    assert.equal((await verify('link', order)).error.message, 'Failed to fetch order status from Cashfree');
    assert.ok((await webhook('link', order)).error, 'Cashfree has to send it again');
    assert.deepEqual([stored(order).paymentStatus, wallet().held], ['failed', 0]);
    down = false;
    assert.equal((await webhook('link', order)).status, 200);
    settledOnce('link', order);
});

test('a refund by hand that failed was no refund, and one on its way is one', async () => {
    for (const [refund_status, paymentStatus] of [['FAILED', 'held'], ['CANCELLED', 'held'], ['PENDING', 'failed'], ['ONHOLD', 'failed']]) {
        empty('Order', 'EscrowWallet');
        const order = placeOrder('link', { paymentStatus: 'failed' }, 'PAID');
        cashfree.get(order.cashfreeOrderId).refunds = [{ refund_status }];
        await verify('link', order);
        assert.equal(stored(order).paymentStatus, paymentStatus, refund_status);
    }
});

test('the payment id is the one of the payment that succeeded, and the order can do without it', async () => {
    answering('/payments', () => ({ data: [{ payment_status: 'FAILED', cf_payment_id: 1 }, { payment_status: 'SUCCESS', cf_payment_id: 2 }] }));
    const order = placeOrder('link', { postId: undefined }, 'PAID');
    await verify('link', order);
    assert.equal(stored(order).cashfreePaymentId, '2');
    answering('/payments', () => { throw new Error('timeout'); });
    assert.equal((await verify('store', placeOrder('store', {}, 'PAID'))).status, 200);
});

// ── What is and what is not a reason to refund ────────────────────────────────────────

test('late begins when the checkout has closed, and not knowing is no reason to refund', async () => {
    db.Post.rows.length = 0;
    const [inTime, late] = [19, 21].map((minutesAgo) => placeOrder('store', { minutesAgo, buyerId: null }, 'PAID'));
    await webhook('store', late);
    await webhook('store', inTime);
    assert.deepEqual([stored(inTime).paymentStatus, stored(late).paymentStatus], ['paid', 'refunded']);

    empty('Order', 'EscrowWallet');
    db.Post.fail = () => true;
    const order = placeOrder('link', { paymentStatus: 'failed' }, 'PAID');
    await webhook('link', order);
    settledOnce('link', order);
});

test('a chat link for something without a post, and a service, are completed late', async () => {
    const order = placeOrder('chat', { paymentStatus: 'failed', postId: undefined }, 'PAID');
    await webhook('chat', order);
    settledOnce('chat', order);
    empty('Order', 'EscrowWallet');
    Object.assign(db.Post.rows[0], { contentType: 'service', customization: { product: { inStock: false } } });
    const service = placeOrder('shareable', { paymentStatus: 'failed' }, 'PAID');
    await webhook('shareable', service);
    settledOnce('shareable', service);
});

test('what counts as paid already: released and old orders, not one that is going back or cost something else', async () => {
    const other = {
        held: [{ paymentStatus: 'held' }, 1],
        released: [{ paymentStatus: 'released' }, 1],
        refunded: [{ paymentStatus: 'refunded' }, 0],
        'going back': [{ paymentStatus: 'held', orderStatus: 'cancelled', autoRefund: { status: 'refund_failed_admin_review', reason: 'listing_deleted' } }, 0],
        'another price': [{ paymentStatus: 'held', amount: 300, paymentLinkId: hex(6) }, 0],
    };
    for (const checkout of ['chat', 'shareable']) {
        for (const [name, [fields, expected]] of Object.entries(other)) {
            empty('Order', 'EscrowWallet');
            placeOrder(checkout, { ...fields, minutesAgo: 60 });
            await webhook(checkout, placeOrder(checkout, {}, 'PAID'));
            assert.equal(refunds.length, expected, `${checkout}: ${name}`);
        }
    }
});

// ── Plans ─────────────────────────────────────────────────────────────────────────────

const planShop = (orders, { payments = () => true } = {}) => {
    db.Business.add({ userId: SELLER, businessName: 'Asha Silks', plan: 'plan1' });
    mock.method(axios, 'get', async (url) => {
        const path = url.split('/orders/')[1];
        const id = path.split(/[/?]/)[0]; // as Cashfree reads it
        if (/^[^?]*\/payments$/.test(path)) {
            if (!payments()) throw new Error('timeout');
            return { data: [{ payment_status: 'SUCCESS', cf_payment_id: `pay-${id}` }] };
        }
        const { note, amount, status = 'PAID', at = Date.now() } = orders[id];
        return { data: { order_id: id, order_status: status, order_amount: amount, order_note: note, created_at: new Date(at).toISOString(), customer_details: { customer_id: SELLER } } };
    });
};
const PRO = { note: 'FinderNate Pro Subscription', amount: 19 };
const PREMIUM = { note: 'FinderNate Premium Subscription', amount: 29 };
const planWebhook = (id, amount, options, secret) => run(handlers.subscriptionWebhook, signed(event({ cashfreeOrderId: id }, { amount, ...options }), secret));
const planVerify = (id, plan) => run(handlers.verifySubscriptionPayment, { user: { _id: new mongoose.Types.ObjectId(SELLER) }, body: { cashfreeOrderId: id, plan } });
const planDays = () => Math.round((db.Subscription.rows[0].endDate - Date.now()) / (24 * 60 * MINUTE));

test('plan: one payment is one month, however the order id is written and whatever Cashfree leaves out', async () => {
    let answers = true;
    planShop({ 'CF-PRO': PRO }, { payments: () => answers });
    await planWebhook('CF-PRO', 19);
    const days = planDays();
    for (const id of ['CF-PRO', 'CF-PRO?a', 'CF-PRO?b', 'CF-PRO#c']) await planVerify(id, 'small_business');
    answers = false;
    await planVerify('CF-PRO', 'small_business');
    assert.equal(planDays(), days);

    // The payment has arrived, but its id cannot be had: not "failed", and not given twice later.
    db.Subscription.rows.length = 0;
    const answer = await planVerify('CF-PRO', 'small_business');
    assert.deepEqual([answer.status, db.Subscription.rows.length], [503, 0]);
    assert.match(answer.error.message, /do not pay again/);
    answers = true;
    await planVerify('CF-PRO', 'small_business');
    assert.equal(planDays(), days);
});

test('plan: a passing fault makes Cashfree send the webhook again, a final refusal does not', async () => {
    planShop({ 'CF-PRO': PRO, 'CF-CHEAP': { ...PRO, amount: 1 }, 'CF-SHOP': { note: 'Payment for Silk scarf', amount: 499 } });
    const usual = axios.get;
    mock.method(axios, 'get', async () => { throw new Error('timeout'); });
    assert.equal((await planWebhook('CF-PRO', 19)).status, 503);
    mock.method(axios, 'get', usual);
    db.Subscription.fail = (operation) => operation.startsWith('insert');
    assert.equal((await planWebhook('CF-PRO', 19)).status, 503);
    db.Subscription.fail = null;
    for (const id of ['CF-CHEAP', 'CF-SHOP']) assert.equal((await planWebhook(id, 1)).status, 200);
    assert.equal(db.Subscription.rows.length, 0);
    assert.equal((await planWebhook('CF-PRO', 19)).status, 200);
    assert.equal(planDays() < 32, true);
});

test('plan: paid twice for the same plan is two months', async () => {
    planShop({ 'CF-ONE': { ...PRO, at: Date.now() - 10 * MINUTE }, 'CF-TWO': PRO });
    await planWebhook('CF-TWO', 19);
    const days = planDays();
    await planWebhook('CF-ONE', 19);
    assert.equal(planDays() >= days + 28, true);
});

test('plan: the webhook and the success page together give it once, and both say so', async () => {
    slowDatabase(3);
    planShop({ 'CF-PRO': PRO });
    for (let i = 0; i < 25; i += 1) {
        db.Subscription.rows.length = 0;
        const [, answer] = await Promise.all([
            sleep(Math.random() * 15).then(() => planWebhook('CF-PRO', 19)),
            sleep(Math.random() * 15).then(() => planVerify('CF-PRO', 'small_business')),
        ]);
        assert.equal(answer.status, 200, answer.error?.message);
        assert.equal(db.Subscription.rows.length, 1);
        assert.equal(planDays() < 32, true);
    }
});

test('plan: a late payment for a lower plan does not take the higher one away, a later order does', async () => {
    planShop({ 'CF-PRO': { ...PRO, at: Date.now() - 10 * MINUTE }, 'CF-TOP': PREMIUM, 'CF-DOWN': { ...PRO, at: Date.now() + MINUTE } });
    await planWebhook('CF-TOP', 29);
    await planWebhook('CF-PRO', 19);
    assert.equal(db.Subscription.rows[0].plan, 'corporate');
    assert.equal((await planVerify('CF-PRO', 'small_business')).status, 409);
    assert.equal((await alerts()).some((mail) => /CF-PRO/.test(mail.text)), true);
    await planWebhook('CF-DOWN', 19);
    assert.equal(db.Subscription.rows[0].plan, 'small_business');

    // The higher plan was not bought since, but renewed since.
    db.Subscription.rows.length = 0;
    await planWebhook('CF-TOP', 29);
    const day = 24 * 60 * MINUTE;
    Object.assign(db.Subscription.rows[0], { startDate: new Date(Date.now() - 28 * day), lastPaidAt: new Date(Date.now() - 28 * day), paymentId: 'before', redeemedPaymentIds: ['before'] });
    await planWebhook('CF-TOP', 29);
    await planWebhook('CF-PRO', 19);
    assert.equal(db.Subscription.rows[0].plan, 'corporate');
});

test('plan: a webhook that is not signed, not a success, or that Cashfree does not confirm gives nothing', async () => {
    planShop({ 'CF-PRO': PRO, 'CF-OPEN': { ...PRO, status: 'ACTIVE' } });
    await planWebhook('CF-OPEN', 19);
    await planWebhook('CF-PRO', 19, { status: 'FAILED' });
    assert.equal((await planWebhook('CF-PRO', 19, {}, 'another-secret')).status, 401);
    assert.equal(db.Subscription.rows.length, 0);
});
