import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Read receipts (29 Nov 2026, tested app ↔ website): opening a chat on the
// website calls PATCH /chats/:id/read-all, which added the reader to readBy
// only. The sender's ticks stayed grey, and PATCH /read then skipped those
// messages ("already in readBy") for good.

const source = readFileSync(
    new URL('../../src/controllers/chat/message.controllers.js', import.meta.url),
    'utf8',
);

const handler = (name) => {
    const start = source.indexOf(`export const ${name} = asyncHandler(`);
    assert.ok(start >= 0, `${name} not found`);
    const next = source.indexOf('export const ', start + 1);
    return source.slice(start, next === -1 ? undefined : next);
};

test('read-all marks the messages seen and tells the senders', () => {
    const readAll = handler('markChatAsRead');
    assert.match(readAll, /notSeenBy\(currentUserId\)/);
    assert.match(readAll, /'deliveryStatus\.\$\[elem\]\.status': 'seen'/);
    assert.match(readAll, /arrayFilters: \[\{ 'elem\.userId': currentUserId \}\]/);
    assert.match(readAll, /safeEmitToChat\(chatId, 'messages_read'/);
});

test('read also takes messages already in readBy but not seen', () => {
    const read = handler('markMessagesRead');
    assert.equal((read.match(/\.\.\.notSeenByMe/g) || []).length, 2);
    assert.doesNotMatch(read, /readBy: \{ \$ne: currentUserId \}\s*\}/);
});

test('"not seen": not in readBy, or a delivery entry that is not seen', () => {
    const helper = source.slice(
        source.indexOf('const notSeenBy = '),
        source.indexOf('export const markMessagesRead'),
    );
    assert.match(helper, /\{ readBy: \{ \$ne: userId \} \}/);
    assert.match(helper, /\{ deliveryStatus: \{ \$elemMatch: \{ userId, status: \{ \$ne: 'seen' \} \} \} \}/);
});
