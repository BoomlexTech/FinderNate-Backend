import fs from 'fs';
import axios from 'axios';
import nodemailer from 'nodemailer';
import { GoogleAuth } from 'google-auth-library';
import Subscription from '../../../src/models/subscription.models.js';
import Business from '../../../src/models/business.models.js';
import { User } from '../../../src/models/user.models.js';
import Notification from '../../../src/models/notification.models.js';
import PushSubscription from '../../../src/models/pushSubscription.models.js';
import UserDevice from '../../../src/models/userDevice.models.js';
import Setting from '../../../src/models/settings.models.js';
import { clearSettingCache } from '../../../src/utils/appSettings.utils.js';
import { MetricsCollector } from '../../../src/utils/monitoring.utils.js';
import { appStore } from '../../../src/config/appStore.config.js';
import { AppStoreError } from '../../../src/utils/appStore.rules.js';
import { appStoreDeps } from '../../../src/controllers/subscription/appStore.js';
import { whenNoticesSettled } from '../../../src/controllers/subscription/notices.js';
import { memoryMongo } from './memoryMongo.js';
import { ALICE, BOB, subscription as appleSubscription } from './apple.js';

/**
 * Everything around the billing code, made up: the database (memoryMongo), what
 * Apple and Google Play would answer, the mailbox of the owner. Nothing leaves the
 * process. See billing() for what a test gets.
 */

const BUSINESS_ID = { [ALICE]: '64b7f0c2a1d3e4f5a6b70001', [BOB]: '64b7f0c2a1d3e4f5a6b70002' };

/**
 * What Google gives out for asking Play anything; null: it gives nothing. Shared by all
 * tests of a file, because the server keeps the client it got first.
 */
export const googleAuth = { token: 'test' };

export const billing = (mock, { models = [] } = {}) => {
    // Quiet: the code under test logs every purchase.
    const lines = [];
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, (...args) => { lines.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')); });

    // The payment logs go to files; a test keeps what would have been written.
    const logged = [];
    mock.method(fs, 'appendFileSync', (file, entry) => { logged.push(entry); });

    clearSettingCache();
    MetricsCollector.resetMetrics();
    mock.method(MetricsCollector, 'saveMetrics', () => {});

    const db = memoryMongo(mock, [Subscription, Business, User, Notification, PushSubscription, UserDevice, Setting, ...models]);

    // No test reaches a payment service, also on a machine whose .env has real keys.
    for (const method of ['get', 'post']) {
        mock.method(axios, method, async (url) => { throw new Error(`a test tried to reach ${new URL(url).hostname}`); });
    }

    const alerts = [];
    mock.method(appStoreDeps, 'sendAdminAlertOnce', async (key, alert) => { alerts.push({ key, ...alert }); return { success: true }; });
    const mails = [];
    mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (mail) => { mails.push(mail); return { messageId: 'test' }; } }));

    // ── Apple ──
    // What the app would post ("jws" -> what is inside it), and what Apple says now
    // about each subscription, by its original transaction id.
    const apple = { posted: {}, now: {}, notifications: {}, down: false, asked: [] };
    const mustAnswer = () => { if (apple.down) throw new AppStoreError('Apple is not answering', { temporary: true }); };
    mock.method(appStore, 'verifyTransaction', async (jws) => {
        mustAnswer();
        const transaction = apple.posted[jws];
        if (!transaction) throw new AppStoreError('Apple signature check: VERIFICATION_FAILURE');
        return { transaction, environment: transaction.environment };
    });
    mock.method(appStore, 'verifyNotification', async (payload) => {
        mustAnswer();
        const notification = apple.notifications[payload];
        if (!notification) throw new AppStoreError('Apple signature check: VERIFICATION_FAILURE');
        return { notification, environment: notification.data?.environment || 'Production' };
    });
    mock.method(appStore, 'readTransaction', async (jws) => apple.posted[jws]);
    mock.method(appStore, 'getSubscription', async (id, environment) => {
        apple.asked.push([id, environment]);
        mustAnswer();
        const answer = typeof apple.now[id] === 'function' ? await apple.now[id]() : apple.now[id];
        if (!answer) throw new AppStoreError('App Store Server API: HTTP 404', { temporary: true });
        return structuredClone(answer);
    });

    /** Apple knows this subscription; the app holds its transaction as [jws]. */
    const appleHas = (options = {}, jws = 'jws') => {
        const answer = appleSubscription(options);
        apple.now[answer.transaction.originalTransactionId] = answer;
        apple.posted[jws] = answer.transaction;
        return answer;
    };

    /** The body Apple posts for [type], about the transaction the app holds as [jws]. */
    const notice = (type, jws = 'jws') => {
        const id = `${type}:${jws}`;
        apple.notifications[id] = {
            notificationType: type,
            data: jws ? { signedTransactionInfo: jws, environment: apple.posted[jws]?.environment || 'Production' } : undefined,
        };
        return { signedPayload: id };
    };

    // ── Google Play ──
    // token -> what purchases.subscriptionsv2.get answers. Off until a test needs it.
    const play = { purchases: {}, acknowledged: [] };
    const playAnswers = (purchases) => {
        Object.assign(play.purchases, purchases);
        process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = '{"type":"service_account"}';
        mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: googleAuth.token }) }));
        mock.method(axios, 'get', async (url) => {
            const token = decodeURIComponent(url.split('/tokens/')[1] || '');
            const data = play.purchases[token];
            if (!data) throw Object.assign(new Error('not found'), { response: { status: 404 } });
            return { data: structuredClone(data) };
        });
        mock.method(axios, 'post', async (url) => {
            const [, token] = url.match(/\/tokens\/([^:]+):acknowledge$/) || [];
            if (token) play.acknowledged.push(decodeURIComponent(token));
            return { data: {} };
        });
    };

    /** An account, by default a business with a finished profile. */
    const account = (id, over = {}) => {
        const name = id === ALICE ? 'alice' : 'bob';
        db.User.add({
            _id: id, uid: `uid-${name}`, username: name, fullName: name, email: `${name}@example.test`,
            isBusinessProfile: true, businessProfileId: BUSINESS_ID[id], ...over,
        });
        if (over.isBusinessProfile !== false) db.Business.add({ _id: BUSINESS_ID[id], userId: id, businessName: `${name}'s shop`, isVerified: false });
        return { _id: id, username: name, fullName: name, email: `${name}@example.test` };
    };

    const row = (userId = ALICE) => db.Subscription.rows.find((r) => String(r.userId) === userId) || null;
    const shop = (userId = ALICE) => db.Business.rows.find((r) => String(r.userId) === userId) || null;
    const notices = (userId = ALICE) => db.Notification.rows.filter((n) => String(n.receiverId) === userId).map((n) => n.message);
    const switchOn = (on = true) => { db.Setting.rows.push({ key: 'IOS_PURCHASES_ENABLED', value: on }); clearSettingCache(); };

    return {
        db, apple, appleHas, notice, play, playAnswers, account, row, shop, notices, alerts, mails, lines, logged, switchOn,
        metrics: () => MetricsCollector.getMetrics(),
        settled: whenNoticesSettled,
    };
};

/** Undoes what mock.restoreAll() does not know about. */
export const afterBilling = async () => {
    await whenNoticesSettled();
    googleAuth.token = 'test';
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
    delete process.env.PLANS_COMING_SOON;
    clearSettingCache();
};
