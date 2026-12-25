import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import { clearSettingCache } from '../../src/utils/appSettings.utils.js';
import { getChatMessages } from '../../src/controllers/chat/message.controllers.js';

// "End-to-end encrypted" is a promise to the person reading it. It was shown in
// every one-to-one chat, also in those the server can read.

const ME = '64b7f0c2a1d3e4f5a6b7c8d9';
const OTHER = '64b7f0c2a1d3e4f5a6b7c8da';
const CHAT = '64b7f0c2a1d3e4f5a6b7c006';

let db;
const switchedOn = process.env.E2EE_ENABLED;

before(offline);
beforeEach(() => {
    clearSettingCache();
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    process.env.E2EE_ENABLED = 'true';
});
afterEach(() => {
    mock.restoreAll();
    clearSettingCache();
    if (switchedOn === undefined) delete process.env.E2EE_ENABLED;
    else process.env.E2EE_ENABLED = switchedOn;
});

const noteOf = async ({ encrypted, chatType = 'direct', setting }) => {
    db.Chat.rows.length = 0;
    db.Setting.rows.length = 0;
    clearSettingCache();
    db.Chat.add({ _id: CHAT, participants: [ME, OTHER], createdBy: ME, chatType, status: 'active', e2ee: { enabled: encrypted } });
    if (setting !== undefined) db.Setting.raw({ key: 'E2EE_INDICATOR', value: setting });
    const out = await run(getChatMessages, { user: { _id: new mongoose.Types.ObjectId(ME) }, params: { chatId: CHAT } });
    assert.equal(out.status, 200, out.error?.message);
    const { e2ee, e2eeIndicator } = out.body.data;
    return { e2ee, e2eeIndicator };
};

test('the note is only there when the chat really is encrypted', async () => {
    assert.deepEqual(await noteOf({ encrypted: true }), { e2ee: true, e2eeIndicator: true });
    assert.deepEqual(await noteOf({ encrypted: false }), { e2ee: false, e2eeIndicator: false });
    assert.deepEqual(await noteOf({ encrypted: false, chatType: 'group' }), { e2ee: false, e2eeIndicator: false });
});

test('E2EE_INDICATOR can take the note away, never put it there', async () => {
    assert.deepEqual(await noteOf({ encrypted: true, setting: false }), { e2ee: true, e2eeIndicator: false });
    assert.deepEqual(await noteOf({ encrypted: true, setting: true }), { e2ee: true, e2eeIndicator: true });
    assert.deepEqual(await noteOf({ encrypted: false, setting: true }), { e2ee: false, e2eeIndicator: false });
});

test('with encryption switched off on the server there is no note', async () => {
    process.env.E2EE_ENABLED = 'false';
    assert.deepEqual(await noteOf({ encrypted: true, setting: true }), { e2ee: false, e2eeIndicator: false });
});
