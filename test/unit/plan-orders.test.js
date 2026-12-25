import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
// Loaded on the way otherwise, after the pretend database has been put in place.
import '../../src/models/business.models.js';
import '../../src/controllers/notification.controllers.js';

// One payment pays for one thing. A plan is only given for an order that was made
// to buy that plan, never for a paid order that bought something else.

const hex = (n) => n.toString(16).padStart(24, '64b7f0c2a1d3e4f5a6b70000');
const SHOP = hex(1);

let db;
let verify;
let createOrder;
let orders;

before(async () => {
    await offline();
    Object.assign(process.env, { CASHFREE_APP_ID: 'test', CASHFREE_SECRET_KEY: 'test' });
    ({ verifySubscriptionPayment: verify, createSubscriptionOrder: createOrder } = await import('../../src/controllers/subscription/payment.js'));
});

beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    db.User.add({ _id: SHOP, uid: 'shop', username: 'shop', fullName: 'Asha', email: 'shop@example.test', password: 'x', isBusinessProfile: true });
    db.Business.add({ userId: SHOP, businessName: 'Asha Silks', plan: 'plan1' });
    // Cashfree, as far as this needs it: it gives back the order it was sent.
    orders = new Map();
    mock.method(axios, 'post', async (_url, body) => {
        orders.set(body.order_id, { ...body, order_status: 'PAID' });
        return { data: { ...body, payment_session_id: 'session' } };
    });
    mock.method(axios, 'get', async (url) => {
        const [, id, payments] = url.match(/\/orders\/([^/]+)(\/payments)?$/);
        return { data: payments ? [{ payment_status: 'SUCCESS', cf_payment_id: `pay-${id}` }] : orders.get(id) };
    });
});
afterEach(async () => {
    // The notice about a new plan goes out after the answer. Let it finish.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    mock.restoreAll();
});

const req = (body) => ({ user: { _id: new mongoose.Types.ObjectId(SHOP) }, body });
const paidOrder = (order_note, order_amount) => {
    const order_id = `CF-${orders.size}`;
    orders.set(order_id, { order_id, order_note, order_amount, order_status: 'PAID', customer_details: { customer_id: SHOP } });
    return order_id;
};

for (const [plan, price] of [['basic', 9], ['small_business', 19], ['corporate', 29]]) {
    test(`a plan bought on the website is given: ${plan}`, async () => {
        const started = await run(createOrder, req({ plan }));
        assert.equal(started.status, 200);
        const { cashfreeOrderId } = started.body.data;
        assert.equal(orders.get(cashfreeOrderId).order_amount, price);

        const done = await run(verify, req({ cashfreeOrderId, plan }));
        assert.equal(done.status, 200, done.error?.message);
        assert.deepEqual([db.Subscription.rows[0].plan, db.Subscription.rows[0].status], [plan, 'active']);
    });
}

test('an order from before the plans were renamed is still given', async () => {
    for (const [note, amount, plan] of [['FinderNate Small Business Subscription', 499, 'small_business'], ['FinderNate Corporate Subscription', 999, 'corporate']]) {
        const done = await run(verify, req({ cashfreeOrderId: paidOrder(note, amount), plan }));
        assert.equal(done.status, 200, done.error?.message);
        assert.equal(db.Subscription.rows[0].plan, plan);
    }
});

test('a paid order for something else is not a plan', async () => {
    const others = [
        // What each of the other checkouts writes.
        ['Payment for Premium cotton shirt', 499],
        ['Payment for order ORD-1001', 29],
        ['Findernate Product listing for 30 days', 117.82],
        ['Findernate Findernate Plus for 30 days', 19],
        ['Findernate Ad for 1 day', 118],
        ['Payment order CF-1', 9],
        // A product may have any name.
        ['Payment for Basic Subscription', 9],
        ['Payment for FinderNate Pro Subscription', 19],
        ['Payment for x\nFinderNate Premium Subscription', 29],
        ['', 9], [undefined, 19], [null, 29],
    ];
    for (const [note, amount] of others) {
        const cashfreeOrderId = paidOrder(note, amount);
        for (const plan of ['basic', 'small_business', 'corporate']) {
            const answer = await run(verify, req({ cashfreeOrderId, plan }));
            assert.equal(answer.status, 400, `${note} (${amount}) as ${plan}`);
        }
    }
    assert.equal(db.Subscription.rows.length, 0);
    assert.equal(db.Business.rows[0].plan, 'plan1');
});
