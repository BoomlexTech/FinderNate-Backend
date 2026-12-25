import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';

// Calls on an iPhone: while the app is closed nothing but the push itself can
// ring, and nothing but another push can take the banner down again. Android and
// the website must notice nothing of it.

// Firebase is switched on by its environment variables, read when the module
// loads. The key is made here and opens nothing.
Object.assign(process.env, {
    FIREBASE_PROJECT_ID: 'test',
    FIREBASE_CLIENT_EMAIL: 'test@example.test',
    FIREBASE_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey,
});
const { getMessaging } = await import('../../src/config/firebase-admin.config.js');
const { validateMessage } = (await import('../../node_modules/firebase-admin/lib/messaging/messaging-internal.js')).default;
const { messageForTarget, getPushTargets, sendFcmToTargets } = await import('../../src/services/pushTargets.service.js');
// The controller starts its sweep when it loads, which would keep the test running.
const { setInterval: realInterval } = globalThis;
globalThis.setInterval = (...args) => realInterval(...args).unref();
const { initiateCall, acceptCall, declineCall, endCall, forceEndActiveCalls } = await import('../../src/controllers/call.controllers.js');
globalThis.setInterval = realInterval;
const { default: socketManager } = await import('../../src/config/socket.js');
const { default: UserDevice } = await import('../../src/models/userDevice.models.js');
const { default: Call } = await import('../../src/models/call.models.js');

const CALLER = '64b7f0c2a1d3e4f5a6b7c8d9';
const CALLED = '64b7f0c2a1d3e4f5a6b7c8da';
const CHAT = '64b7f0c2a1d3e4f5a6b7c006';
const id = (hex) => new mongoose.Types.ObjectId(hex);
const caller = { _id: id(CALLER), username: 'asha', fullName: 'Asha Rao', profileImageUrl: 'https://cdn.test/asha.jpg' };
const called = { _id: id(CALLED), username: 'ravi', fullName: 'Ravi Kumar' };

let db;
let sent;
let sendFails;

before(offline);
beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    db.User.add({ ...caller, uid: 'a', email: 'a@example.test', password: 'x' });
    db.User.add({ ...called, uid: 'r', email: 'r@example.test', password: 'x' });
    db.Chat.add({ _id: CHAT, participants: [CALLER, CALLED], createdBy: CALLER, status: 'active' });

    // The one thing fakeMongo cannot do: the grouping in getPushTargets.
    mock.method(UserDevice, 'aggregate', async ([{ $match }, { $group }]) => $match.token.$in.map((token) => {
        const rows = db.UserDevice.rows.filter((row) => row.token === token);
        return rows.length && { _id: token, n: rows.length, ...($group.platforms ? { platforms: [...new Set(rows.map((row) => row.platform))] } : {}) };
    }).filter(Boolean));
    mock.method(mongoose, 'startSession', async () => ({ withTransaction: (work) => work(), endSession: async () => {} }));

    sent = [];
    sendFails = null;
    mock.method(getMessaging(), 'send', async (message) => {
        // What Firebase itself would refuse, and what it makes of the message.
        validateMessage(message);
        if (sendFails) throw sendFails;
        sent.push(JSON.parse(JSON.stringify(message)));
        return 'ok';
    });
});
afterEach(async () => {
    await settle();
    mock.restoreAll();
});

const settle = () => new Promise((resolve) => { setTimeout(resolve, 40); });
const device = (userId, token, platform) => db.UserDevice.add({ userId, token, platform });
const forToken = (token) => sent.filter((message) => message.token === token);

const startCall = async (callType = 'voice') => {
    const out = await run(initiateCall, { user: caller, body: { receiverId: CALLED, chatId: CHAT, callType } });
    assert.equal(out.status, 201, out.error?.message);
    await settle();
    return String(out.body.data._id);
};

// ── Ringing ─────────────────────────────────────────────────────────────────

test('a call rings on an iPhone: caller, kind of call, ringtone, and a time limit', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall('video');

    assert.equal(sent.length, 1);
    const [push] = sent;
    assert.deepEqual(push.apns.payload.aps, {
        alert: { title: 'Asha Rao', body: 'Incoming video call' },
        sound: 'findernate_ring.caf',
        'content-available': 1,
    });
    const { 'apns-expiration': expires, ...headers } = push.apns.headers;
    assert.deepEqual(headers, { 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': callId });
    const left = Number(expires) - Date.now() / 1000;
    assert.ok(left > 40 && left <= 45, `expires in ${left} s`);
    // Everything the app needs to bring the call up when the banner is tapped.
    assert.deepEqual(push.data, {
        callId, callerId: CALLER, callerName: 'Asha Rao', callerImage: 'https://cdn.test/asha.jpg', chatId: CHAT, callType: 'video',
        status: 'ringing', type: 'incoming_call', accountId: CALLED, accountUsername: 'ravi',
        title: 'Asha Rao', body: 'Incoming video call',
    });
    assert.equal(push.notification, undefined);
});

test('a phone with several accounts says who is being called', async () => {
    device(CALLED, 'iphone', 'ios');
    device('64b7f0c2a1d3e4f5a6b7c8db', 'iphone', 'ios');
    await startCall();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].apns.payload.aps.alert.title, 'Asha Rao · @ravi');
});

test('an iPhone that is also in the old single token field rings once', async () => {
    device(CALLED, 'iphone', 'ios');
    db.User.rows[1].fcmToken = 'iphone';
    await startCall();
    assert.equal(sent.length, 1);
});

// ── The quiet line in its place ─────────────────────────────────────────────

const replaced = (callId, body) => {
    const [ring, quiet, ...more] = forToken('iphone');
    assert.deepEqual(more, []);
    assert.equal(ring.data.type, 'incoming_call');
    assert.deepEqual(quiet.apns, {
        headers: { 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': callId },
        payload: { aps: { alert: { title: 'Asha Rao', body }, 'content-available': 1, 'interruption-level': 'passive' } },
    });
    return quiet.data;
};

test('hung up before it was answered: one quiet "missed" line, however often the end is reported', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    for (let i = 0; i < 3; i += 1) assert.equal((await run(endCall, { user: caller, params: { callId }, body: { endReason: 'cancelled' } })).status, 200);
    await settle();
    const data = replaced(callId, 'Missed voice call');
    assert.deepEqual([data.type, data.reason, data.shouldDismiss, data.callId], ['call_ended', 'missed', 'true', callId]);
});

test('declined on another phone: the banner goes quiet', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    await run(declineCall, { user: called, params: { callId } });
    await settle();
    const data = replaced(callId, 'Call declined');
    assert.deepEqual([data.type, data.reason], ['call_ended', 'declined']);
});

test('answered: the banner goes quiet, and nothing tells the phone in the call to hang up', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    for (let i = 0; i < 2; i += 1) assert.equal((await run(acceptCall, { user: called, params: { callId } })).status, 200);
    await settle();
    const data = replaced(callId, 'Call answered');
    // "call_ended" with this id would end the running call in the app.
    assert.notEqual(data.type, 'call_ended');
    assert.equal(data.callId, undefined);
    assert.deepEqual([data.type, data.chatId, data.senderId, data.senderName], ['message', CHAT, CALLER, 'Asha Rao']);

    // Hanging up later sends nothing more.
    await run(endCall, { user: caller, params: { callId }, body: {} });
    await settle();
    assert.equal(sent.length, 2);
});

test('nobody hung up: the sweep closes the call and the banner goes quiet', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    db.Call.rows[0].initiatedAt = new Date(Date.now() - 60_000);
    // The next call clears what was left open.
    await startCall();
    const quiet = forToken('iphone').filter((message) => message.apns.headers['apns-collapse-id'] === callId)[1];
    assert.equal(quiet.apns.payload.aps.alert.body, 'Missed voice call');
});

test('the caller loses the connection while it rings: the banner goes quiet', async () => {
    device(CALLED, 'iphone', 'ios');
    device(CALLED, 'android', 'android');
    const callId = await startCall();
    await socketManager.endActiveCallsForUser(CALLER, { _id: CALLER });
    await settle();
    replaced(callId, 'Missed voice call');
    assert.equal(forToken('android').length, 1);

    // An answered call has no banner any more.
    const next = await startCall();
    await run(acceptCall, { user: called, params: { callId: next } });
    await settle();
    const before = sent.length;
    await socketManager.endActiveCallsForUser(CALLER, { _id: CALLER });
    await settle();
    assert.equal(sent.length, before);
});

test('a locked phone loses its connection while it rings: the call goes on ringing', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    await socketManager.endActiveCallsForUser(CALLED, { _id: CALLED });
    await settle();
    assert.equal(db.Call.rows[0].status, 'ringing');
    assert.equal(sent.length, 1);

    // Once it was answered, the person who is gone ends it, as before.
    await run(acceptCall, { user: called, params: { callId } });
    await socketManager.endActiveCallsForUser(CALLED, { _id: CALLED });
    assert.equal(db.Call.rows[0].status, 'ended');
});

test('"end all my calls" quiets the phones it was ringing on', async () => {
    device(CALLED, 'iphone', 'ios');
    const callId = await startCall();
    await run(forceEndActiveCalls, { user: caller });
    await settle();
    replaced(callId, 'Missed voice call');
});

test('hung up while the ring was still on its way: the quiet line comes last', async () => {
    device(CALLED, 'iphone', 'ios');
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    mock.method(getMessaging(), 'send', async (message) => {
        validateMessage(message);
        if (message.data.type === 'incoming_call') await slow;
        sent.push(message);
    });
    const callId = await startCall();
    await run(endCall, { user: caller, params: { callId }, body: { endReason: 'cancelled' } });
    await settle();
    release();
    await settle();
    assert.deepEqual(sent.map((message) => message.data.type), ['call_ended', 'incoming_call', 'call_ended']);
});

test('only the phones of the person who was called are told', async () => {
    device(CALLED, 'iphone', 'ios');
    device(CALLER, 'callers-iphone', 'ios');
    const callId = await startCall();
    // The person called may also "end" a ringing call instead of declining it.
    await run(endCall, { user: called, params: { callId }, body: { endReason: 'declined' } });
    await settle();
    assert.equal(forToken('callers-iphone').length, 0);
    assert.equal(forToken('iphone').length, 2);
});

test('a refused message does not cost an iPhone its token, a dead token still goes', async () => {
    device(CALLED, 'iphone', 'ios');
    sendFails = Object.assign(new Error('bad'), { code: 'messaging/invalid-argument' });
    await startCall();
    assert.equal(db.UserDevice.rows.length, 1);
    sendFails = Object.assign(new Error('gone'), { code: 'messaging/registration-token-not-registered' });
    await sendFcmToTargets(await getPushTargets([CALLED]), { title: 'A', body: 'B', type: 'incoming_call', iphone: { title: 'A', body: 'B', headers: {}, aps: {} } });
    assert.equal(db.UserDevice.rows.length, 0);
});

// ── Android and the website: exactly as before ──────────────────────────────

/** sendFcmToTargets as it was before iPhones got their own calls (Dec 2026). */
const messageBefore = (() => {
    const stringifyData = (data = {}) => Object.entries(data).reduce((acc, [key, value]) => {
        if (value === null || value === undefined) return acc;
        acc[key] = String(value);
        return acc;
    }, {});
    const CHANNEL_BY_TYPE = {
        message: 'messages', incoming_call: 'calls', call_ended: 'calls', call_accepted: 'calls', call_declined: 'calls',
        subscription: 'subscription', like: 'likes', unlike: 'likes', comment: 'comments',
    };
    const HIGH_PRIORITY = new Set(['message', 'incoming_call', 'call_ended', 'call_accepted', 'call_declined']);
    const titleFor = (title, target) => (target?.sharedDevice && target.username ? `${title} · @${target.username}` : title);
    return (t, { title, body, type, data = {}, dataOnly = false, androidDataOnly = false, ttlMs } = {}) => {
        const fullData = stringifyData({ ...data, type, accountId: t.userId, accountUsername: t.username });
        const shownTitle = titleFor(title, t);
        const message = {
            token: t.token,
            data: dataOnly ? { ...fullData, title: shownTitle, body: body || '' } : fullData,
            android: { priority: 'high', ...(ttlMs ? { ttl: ttlMs } : {}) },
            apns: { payload: { aps: { contentAvailable: true, sound: 'default', ...(HIGH_PRIORITY.has(type) ? { badge: 1 } : {}) } } },
        };
        if (androidDataOnly && !dataOnly) {
            message.data = { ...fullData, title: shownTitle, body: body || '' };
            message.apns.payload.aps.alert = { title: shownTitle, body };
        } else if (!dataOnly) {
            message.notification = { title: shownTitle, body };
            message.android.notification = {
                channelId: CHANNEL_BY_TYPE[type] || 'follows',
                priority: HIGH_PRIORITY.has(type) ? 'high' : 'default',
                defaultVibrateTimings: true,
                sound: 'default',
            };
            message.apns.payload.aps.alert = { title: shownTitle, body };
        }
        return message;
    };
})();

const TYPES = ['message', 'incoming_call', 'call_ended', 'call_accepted', 'call_declined', 'subscription', 'like', 'unlike', 'comment', 'follow',
    'follow_request', 'mention', 'contact_request', 'app_update', 'collab_invite', 'something_new', undefined];

test('every other phone gets the same bytes as before, for every type', () => {
    const iphone = { title: 'X', body: 'Y', headers: { 'apns-priority': '10' }, aps: { sound: 'ring.caf' } };
    let compared = 0;
    for (const type of TYPES) {
        for (const sharedDevice of [false, true]) {
            for (const flags of [{}, { dataOnly: true }, { androidDataOnly: true }, { androidDataOnly: true, ttlMs: 30_000 }, { dataOnly: true, androidDataOnly: true }]) {
                for (const body of ['Hello', undefined]) {
                    // Android, and phones we know nothing about (older apps).
                    for (const isIphone of [false, undefined]) {
                        const target = { userId: CALLED, token: 't', source: 'device', username: 'ravi', sharedDevice, isIphone };
                        const payload = { title: 'T', body, type, data: { chatId: id(CHAT), n: 3, none: null, missing: undefined }, ...flags };
                        const now = JSON.stringify(messageForTarget(target, { ...payload, iphone }));
                        assert.equal(now, JSON.stringify(messageBefore(target, payload)));
                        compared += 1;
                    }
                }
            }
        }
    }
    assert.equal(compared, TYPES.length * 2 * 5 * 2 * 2);
});

test('Android during a call: the same pushes as before, and no new ones', async () => {
    device(CALLED, 'android', 'android');
    db.User.rows[1].fcmToken = 'old-android'; // an app from before the device register
    const callId = await startCall();
    await run(endCall, { user: caller, params: { callId }, body: { endReason: 'cancelled' } });
    await settle();

    const ring = {
        title: 'Incoming voice call', body: 'Asha Rao is calling you...', type: 'incoming_call', androidDataOnly: true, ttlMs: 30_000,
        data: { callId, callerId: CALLER, callerName: 'Asha Rao', callerImage: 'https://cdn.test/asha.jpg', chatId: CHAT, callType: 'voice', status: 'ringing' },
    };
    const missed = {
        title: 'Missed call', body: 'You missed a call from Asha Rao', type: 'call_ended', androidDataOnly: true,
        data: { callId, callerName: 'Asha Rao', reason: 'missed', shouldDismiss: 'true' },
    };
    for (const token of ['android', 'old-android']) {
        const expected = [ring, missed].map((payload) => {
            const message = messageBefore({ userId: CALLED, token, username: 'ravi' }, payload);
            validateMessage(message);
            return JSON.stringify(message);
        });
        assert.deepEqual(forToken(token).map((message) => JSON.stringify(message)), expected);
    }
});

test('Android hears nothing new when a call is answered or declined', async () => {
    device(CALLED, 'android', 'android');
    const first = await startCall();
    await run(declineCall, { user: called, params: { callId: first } });
    const second = await startCall();
    await run(acceptCall, { user: called, params: { callId: second } });
    await settle();
    assert.deepEqual(sent.map((message) => message.data.type), ['incoming_call', 'incoming_call']);
});

test('no fixed number on the icon of an iPhone', () => {
    const target = { userId: CALLED, token: 't', username: 'ravi' };
    for (const type of TYPES) {
        const payload = { title: 'T', body: 'B', type };
        const forIphone = messageForTarget({ ...target, isIphone: true }, payload);
        assert.equal('badge' in forIphone.apns.payload.aps, false, type);
        // Nothing else about it changes.
        const before = messageBefore(target, payload);
        delete before.apns.payload.aps.badge;
        assert.equal(JSON.stringify(forIphone), JSON.stringify(before));
    }
});

test('a token counts as an iPhone\'s only when the iPhone app registered it', async () => {
    device(CALLED, 'a', 'ios');
    device(CALLED, 'b', 'android');
    device(CALLED, 'c', 'other');
    db.User.rows[1].fcmToken = 'd';
    const targets = await getPushTargets([CALLED]);
    assert.deepEqual(targets.map((target) => [target.token, target.isIphone]), [['a', true], ['b', false], ['c', false], ['d', false]]);
    assert.equal(await Call.countDocuments({}), 0);
});
