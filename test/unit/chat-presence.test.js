import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Presence (29 Nov 2026, tested app ↔ website): only "offline" was ever sent,
// so after a page reload or a dropped connection the other side kept showing
// "last seen …" while the person was online again.

const source = readFileSync(new URL('../../src/config/socket.js', import.meta.url), 'utf8');

const method = (name) => {
    const start = source.indexOf(`    async ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    const end = source.indexOf('\n    }\n', start);
    return source.slice(start, end);
};

test('a new connection announces "online"', () => {
    const onConnect = source.slice(source.indexOf("const userRoom = `user_${socket.userId}`;"));
    assert.match(onConnect.slice(0, 400), /this\.emitUserOnline\(socket\)/);
});

test('"online" goes once, to one-to-one chat partners, as the privacy settings allow', () => {
    const body = method('emitUserOnline');
    // only the account's first connection
    assert.match(body, /if \(await this\.hasOtherSockets\(userId, socket\.id\)\) return;/);
    // the user's own setting: nobody → no one, followers → followers only
    assert.match(body, /if \(setting === 'nobody'\) return;/);
    assert.match(body, /if \(setting === 'followers'\)/);
    assert.match(body, /Follower\.find\(\{ userId, followerId: \{ \$in: viewerIds \} \}\)/);
    // whoever hides their own online status does not see others'
    assert.match(body, /'messagingPrivacy\.onlineStatus': 'nobody'/);
    // accepted one-to-one chats only (no requests, no groups)
    assert.match(body, /chatType: 'direct', status: 'active'/);
    // to each allowed person, in the shape the app and website already read
    assert.match(body, /this\.io\.to\(viewerIds\.map\(id => `user_\$\{id\}`\)\)\.emit\('user_status_changed'/);
    assert.match(body, /status: 'online'/);
});
