/**
 * Finds orders whose payment went through at Cashfree while our own order still says
 * "failed" or "pending": the buyer paid and got nothing.
 *
 *   node scripts/find-lost-payments.js              the last 180 days
 *   node scripts/find-lost-payments.js --days=30
 *   node scripts/find-lost-payments.js --csv        for a spreadsheet
 *
 * READ-ONLY. It reads the orders with the plain MongoDB driver (no models are loaded, so
 * not even an index can be created) and only sends GET requests to Cashfree. It repairs
 * nothing. It uses MONGODB_URI and the CASHFREE_* settings from .env.
 */

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { getCashfreeOrderStatus, getCashfreeRefunds } from '../src/config/cashfree.config.js';

const MINUTE = 60 * 1000;
const FIELDS = { orderNumber: 1, cashfreeOrderId: 1, amount: 1, paymentStatus: 1, orderStatus: 1, buyerId: 1, sellerId: 1, postId: 1, createdAt: 1 };

/**
 * [orders] is the MongoDB collection. [progress] is told how many have been checked.
 * Resolves to { checked, lost, refunded, unknown }.
 */
export const findLostPayments = async (orders, { days = 180, atOnce = 4, progress = () => {} } = {}) => {
    const now = Date.now();
    const rows = await orders.find(
        {
            paymentStatus: { $in: ['failed', 'pending'] },
            cashfreeOrderId: { $type: 'string' },
            // The newest ones may simply still be paying.
            createdAt: { $gte: new Date(now - days * 24 * 60 * MINUTE), $lt: new Date(now - 30 * MINUTE) },
        },
        { projection: FIELDS, sort: { createdAt: -1 } }
    ).toArray();

    const result = { checked: rows.length, lost: [], refunded: [], unknown: [] };
    const check = async (order) => {
        try {
            const cashfree = await getCashfreeOrderStatus(order.cashfreeOrderId);
            if (cashfree?.order_status !== 'PAID') return;
            const refunds = await getCashfreeRefunds(order.cashfreeOrderId);
            if ((refunds || []).some((refund) => !['CANCELLED', 'FAILED'].includes(refund?.refund_status))) {
                result.refunded.push(order);
                return;
            }
            // Paid again after this one failed? Then this money is probably to be refunded.
            const again = order.buyerId && order.postId && await orders.findOne(
                { buyerId: order.buyerId, postId: order.postId, paymentStatus: { $in: ['paid', 'held', 'released'] } },
                { projection: { orderNumber: 1 } }
            );
            result.lost.push({ ...order, paidAmount: cashfree.order_amount, alsoPaid: again?.orderNumber || '' });
        } catch (error) {
            // An order of the other Cashfree mode, or Cashfree not answering. Never "not lost".
            result.unknown.push({ ...order, error: error?.response?.data?.message || error?.message });
        }
    };

    let next = 0;
    await Promise.all(Array.from({ length: atOnce }, async () => {
        while (next < rows.length) {
            const order = rows[next];
            next += 1;
            await check(order);
            progress(next, rows.length);
        }
    }));
    result.lost.sort((a, b) => b.createdAt - a.createdAt);
    return result;
};

const main = async () => {
    const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}`));
    const days = Number(option('days')?.split('=')[1] ?? 180);
    if (!Number.isFinite(days) || days <= 0) throw new Error('--days needs a number, for example --days=30');
    for (const name of ['MONGODB_URI', 'CASHFREE_APP_ID', 'CASHFREE_SECRET_KEY']) {
        if (!process.env[name]) throw new Error(`${name} is not set. Run this where the server's .env is.`);
    }

    const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI, { readPreference: 'secondaryPreferred' });
    try {
        await client.connect();
        const { checked, lost, refunded, unknown } = await findLostPayments(client.db().collection('orders'), {
            days, progress: (done, all) => { if (done % 50 === 0) console.error(`${done} of ${all}`); },
        });

        const cells = lost.map((order) => ({
            order: order.orderNumber, cashfree: order.cashfreeOrderId, amount: order.paidAmount, date: order.createdAt.toISOString().slice(0, 16),
            ours: `${order.paymentStatus}/${order.orderStatus}`, buyer: order.buyerId ? String(order.buyerId) : 'guest', seller: String(order.sellerId), alsoPaid: order.alsoPaid,
        }));
        if (option('csv')) {
            console.log(['order', 'cashfree', 'amount', 'date', 'ours', 'buyer', 'seller', 'alsoPaid'].join(','));
            for (const row of cells) console.log(Object.values(row).join(','));
        } else if (cells.length) {
            console.table(cells);
        }

        const total = lost.reduce((sum, order) => sum + Number(order.paidAmount || 0), 0);
        console.error(`\nCashfree mode: ${process.env.CASHFREE_ENV || 'sandbox'}. Orders looked at (last ${days} days): ${checked}`);
        console.error(`Paid, but not completed here: ${lost.length}, together ₹${total.toFixed(2)}`);
        console.error(`Paid, and already refunded in Cashfree: ${refunded.length}`);
        console.error(`Cashfree could not tell: ${unknown.length}${unknown.length ? '. Look these up in Cashfree, or run this again:' : ''}`);
        for (const order of unknown) console.error(`  ${order.orderNumber} ${order.cashfreeOrderId}: ${order.error}`);
        console.error('Not looked at: plan and advert payments, and orders that no longer exist here.');
        console.error('Nothing was changed. Check an order again right before refunding or completing it.');
    } finally {
        await client.close();
    }
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    main().catch((error) => {
        console.error(error?.message || error);
        process.exitCode = 1;
    });
}
